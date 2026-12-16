// Library management: catalogue, issue/return, renewals, fines and reports.
const express = require('express');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { asyncHandler, parsePagination, escapeRegex, round, addDays } = require('../utils/helpers');
const { validatePayload, str, num, id, date, enumOf } = require('../utils/validate');
const { authenticate, requirePermission, getProfile } = require('../middleware/auth');
const { getSettings } = require('../services/settings');
const { notify, notifyRole } = require('../services/notifications');
const { logAudit } = require('../services/audit');

const router = express.Router();
router.use(authenticate);

const DAY_MS = 24 * 60 * 60 * 1000;
const daysOverdue = (dueDate, now = new Date()) => {
  if (!dueDate) return 0;
  const diff = Math.floor((now.getTime() - new Date(dueDate).getTime()) / DAY_MS);
  return diff > 0 ? diff : 0;
};

const TX_POPULATE = {
  bookId: { collection: 'libraryBooks', select: ['title', 'author', 'isbn', 'category', 'shelf'] },
  studentId: { collection: 'students', select: ['name', 'studentId', 'rollNo', 'departmentId', 'semester', 'userId'] },
  userId: { collection: 'users', select: ['name', 'email', 'role'] },
};

async function shapeTx(docs, settings) {
  const list = Array.isArray(docs) ? docs : [docs];
  await db.populate(list, TX_POPULATE);
  for (const t of list) {
    if (!t) continue;
    if (t.status === 'issued') {
      const od = daysOverdue(t.dueDate);
      if (od > 0) {
        t.isOverdue = true;
        t.overdueDays = od;
        t.fine = round(od * Number(settings.finePerDay ?? 2), 2);
        t.status = 'overdue';
        // persist overdue status lazily so listings stay accurate without a scheduler
        db.updateById('libraryTransactions', t._id, { status: 'overdue', fine: t.fine }).catch(() => {});
      } else {
        t.isOverdue = false;
        t.overdueDays = 0;
        t.fine = Number(t.fine || 0);
      }
    } else {
      t.isOverdue = false;
      t.overdueDays = 0;
    }
  }
  return list;
}

const BOOK_RULES = {
  title: str({ required: true, maxLength: 200, label: 'Title' }),
  author: str({ maxLength: 140, label: 'Author' }),
  isbn: str({ maxLength: 30, label: 'ISBN' }),
  publisher: str({ maxLength: 140, label: 'Publisher' }),
  edition: str({ maxLength: 40, label: 'Edition' }),
  category: str({ maxLength: 80, label: 'Category' }),
  year: num({ min: 1400, max: new Date().getFullYear() + 1, label: 'Year' }),
  shelf: str({ maxLength: 40, label: 'Shelf' }),
  copiesTotal: num({ required: true, min: 1, max: 10000, label: 'Total copies' }),
  type: enumOf(['book', 'journal', 'reference'], { label: 'Type' }),
};

/* ---------------------------------- catalogue --------------------------------- */

router.get(
  '/books',
  requirePermission('library.read', 'library.manage'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query);
    const filter = {};
    if (req.query.category) filter.category = String(req.query.category);
    if (req.query.type) filter.type = String(req.query.type);
    if (req.query.available === '1') filter.copiesAvailable = { $gt: 0 };
    const q = String(req.query.q || '').trim();
    if (q) {
      const rx = escapeRegex(q);
      filter.$or = [{ title: { $regex: rx, $options: 'i' } }, { author: { $regex: rx, $options: 'i' } }, { isbn: { $regex: rx, $options: 'i' } }, { category: { $regex: rx, $options: 'i' } }];
    }
    const result = await db.paginate('libraryBooks', filter, { page, limit, sort: { title: 1 } });
    res.json({ success: true, ...result, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

router.post(
  '/books',
  requirePermission('library.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(BOOK_RULES, req.body);
    if (payload.isbn) {
      const clash = await db.findOne('libraryBooks', { isbn: payload.isbn });
      if (clash) throw ApiError.conflict('A book with this ISBN already exists');
    }
    const doc = await db.insert('libraryBooks', { ...payload, copiesAvailable: payload.copiesTotal, type: payload.type || 'book' });
    await logAudit(req, { action: 'create', resource: 'libraryBook', resourceId: doc._id, description: `Book added: ${doc.title}` });
    res.status(201).json({ success: true, data: doc });
  })
);

router.patch(
  '/books/:id',
  requirePermission('library.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('libraryBooks', req.params.id);
    if (!existing) throw ApiError.notFound('Book not found');
    const payload = validatePayload(BOOK_RULES, req.body, { partial: true });
    if (!Object.keys(payload).length) throw ApiError.badRequest('No fields provided to update');
    if (payload.copiesTotal !== undefined) {
      const issued = Number(existing.copiesTotal || 0) - Number(existing.copiesAvailable || 0);
      if (payload.copiesTotal < issued) throw ApiError.badRequest(`${issued} copies are currently issued; total copies cannot be lower than that`);
      payload.copiesAvailable = payload.copiesTotal - issued;
    }
    const updated = await db.updateById('libraryBooks', existing._id, payload);
    await logAudit(req, { action: 'update', resource: 'libraryBook', resourceId: existing._id, description: `Book updated: ${existing.title}` });
    res.json({ success: true, data: updated });
  })
);

router.delete(
  '/books/:id',
  requirePermission('library.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('libraryBooks', req.params.id);
    if (!existing) throw ApiError.notFound('Book not found');
    const active = await db.count('libraryTransactions', { bookId: existing._id, status: { $in: ['issued', 'overdue'] } });
    if (active > 0) throw ApiError.badRequest('Cannot delete a book with copies currently on loan');
    await db.deleteById('libraryBooks', existing._id);
    await logAudit(req, { action: 'delete', resource: 'libraryBook', resourceId: existing._id, description: `Book removed: ${existing.title}` });
    res.json({ success: true, message: 'Book deleted' });
  })
);

/* -------------------------------- transactions -------------------------------- */

router.get(
  '/transactions',
  requirePermission('library.read', 'library.manage', 'library.borrow'),
  asyncHandler(async (req, res) => {
    const settings = await getSettings();
    const { page, limit } = parsePagination(req.query);
    const filter = {};
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.bookId) filter.bookId = String(req.query.bookId);
    if (req.query.studentId) filter.studentId = String(req.query.studentId);
    if (req.query.userId) filter.userId = String(req.query.userId);
    if (req.query.active === '1') filter.status = { $in: ['issued', 'overdue'] };
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student) return res.json({ success: true, items: [], total: 0, page, limit, pages: 1 });
      filter.studentId = student._id;
    }
    const result = await db.paginate('libraryTransactions', filter, { page, limit, sort: { issueDate: -1 } });
    await shapeTx(result.items, settings);
    if (req.query.status === 'overdue' || req.query.overdue === '1') {
      result.items = result.items.filter((t) => t.isOverdue);
    }
    res.json({ success: true, ...result, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

router.post(
  '/transactions/issue',
  requirePermission('library.manage', 'library.borrow'),
  asyncHandler(async (req, res) => {
    const settings = await getSettings();
    const payload = validatePayload(
      { bookId: id({ required: true, ref: 'libraryBooks', label: 'Book' }), studentId: id({ ref: 'students', label: 'Student' }), userId: id({ ref: 'users', label: 'User' }) },
      req.body
    );
    let student = null;
    if (payload.studentId) student = await db.findById('students', payload.studentId);
    else if (payload.userId) student = await db.findOne('students', { userId: payload.userId });
    const user = student ? await db.findById('users', student.userId) : payload.userId ? await db.findById('users', payload.userId) : null;
    if (!user) throw ApiError.badRequest('Select a valid borrower');
    const borrowerId = user._id;
    const active = await db.find('libraryTransactions', { userId: borrowerId, status: { $in: ['issued', 'overdue'] } });
    if (active.length >= Number(settings.maxBooksPerUser ?? 3)) {
      throw ApiError.badRequest(`Borrowing limit reached (${settings.maxBooksPerUser ?? 3} books). Return a book first.`);
    }
    const book = await db.findById('libraryBooks', payload.bookId);
    if (!book) throw ApiError.notFound('Book not found');
    if (Number(book.copiesAvailable) <= 0) throw ApiError.badRequest('No copies available right now');
    if (active.some((t) => String(t.bookId) === String(book._id))) throw ApiError.badRequest('This borrower already has a copy of this title');
    const issueDate = new Date();
    const dueDate = addDays(issueDate, Number(settings.libraryLoanDays ?? 14));
    const tx = await db.insert('libraryTransactions', {
      bookId: book._id,
      userId: borrowerId,
      studentId: student ? student._id : null,
      issueDate,
      dueDate,
      returnDate: null,
      fine: 0,
      status: 'issued',
      issuedBy: req.user._id,
      renewals: 0,
    });
    await db.updateById('libraryBooks', book._id, { copiesAvailable: Number(book.copiesAvailable) - 1 });
    await notify(borrowerId, { title: `Book issued: ${book.title}`, message: `Due date: ${dueDate.toISOString().slice(0, 10)}`, type: 'library', link: '/library' });
    await logAudit(req, { action: 'create', resource: 'libraryTransaction', resourceId: tx._id, description: `Issued "${book.title}"` });
    await shapeTx(tx, settings);
    res.status(201).json({ success: true, data: tx });
  })
);

router.post(
  '/transactions/:id/return',
  requirePermission('library.manage', 'library.borrow'),
  asyncHandler(async (req, res) => {
    const settings = await getSettings();
    const tx = await db.findById('libraryTransactions', req.params.id);
    if (!tx) throw ApiError.notFound('Transaction not found');
    if (tx.status === 'returned') throw ApiError.badRequest('This book is already returned');
    const now = new Date();
    const od = daysOverdue(tx.dueDate, now);
    const fine = round(od * Number(settings.finePerDay ?? 2), 2);
    const updated = await db.updateById('libraryTransactions', tx._id, {
      status: 'returned',
      returnDate: now,
      fine,
      receivedBy: req.user._id,
      ...(od > 0 ? { overdueDays: od } : {}),
    });
    const book = await db.findById('libraryBooks', tx.bookId);
    if (book) await db.updateById('libraryBooks', book._id, { copiesAvailable: Math.min(Number(book.copiesTotal) || 0, Number(book.copiesAvailable || 0) + 1) });
    await notify(tx.userId, {
      title: `Book returned: ${book?.title || 'Library book'}`,
      message: fine > 0 ? `Returned late by ${od} day(s). Fine payable: ₹${fine}` : 'Returned on time. Thank you!',
      type: 'library',
      link: '/library',
    });
    await logAudit(req, { action: 'update', resource: 'libraryTransaction', resourceId: tx._id, description: `Book returned${fine > 0 ? ` with fine ₹${fine}` : ''}`, meta: { fine, overdueDays: od } });
    res.json({ success: true, data: updated });
  })
);

router.post(
  '/transactions/:id/renew',
  requirePermission('library.manage', 'library.read', 'library.borrow'),
  asyncHandler(async (req, res) => {
    const settings = await getSettings();
    const tx = await db.findById('libraryTransactions', req.params.id);
    if (!tx) throw ApiError.notFound('Transaction not found');
    if (!['issued', 'overdue'].includes(tx.status)) throw ApiError.badRequest('Only books on loan can be renewed');
    if (req.user.role === 'student' && String(tx.userId) !== String(req.user._id)) throw ApiError.notFound('Transaction not found');
    if (daysOverdue(tx.dueDate) > 0) throw ApiError.badRequest('Overdue books must be returned before renewing');
    if (Number(tx.renewals || 0) >= 2) throw ApiError.badRequest('Renewal limit reached');
    if (await db.findOne('libraryTransactions', { bookId: tx.bookId, status: { $in: ['issued', 'overdue'] }, _id: { $ne: tx._id } })) {
      // another reader waiting: still allow but note policy
    }
    const newDue = addDays(tx.dueDate || new Date(), Number(settings.libraryLoanDays ?? 14));
    const updated = await db.updateById('libraryTransactions', tx._id, { dueDate: newDue, renewals: Number(tx.renewals || 0) + 1 });
    res.json({ success: true, data: updated });
  })
);

/* ------------------------------------ stats ----------------------------------- */

router.get(
  '/stats/overview',
  requirePermission('library.read', 'library.manage'),
  asyncHandler(async (req, res) => {
    const settings = await getSettings();
    const books = await db.find('libraryBooks', {});
    const txs = await db.find('libraryTransactions', {});
    const active = txs.filter((t) => t.status !== 'returned');
    const overdue = active.filter((t) => daysOverdue(t.dueDate) > 0);
    const finesCollected = txs.filter((t) => t.status === 'returned').reduce((s, t) => s + Number(t.fine || 0), 0);
    const finesPending = overdue.reduce((s, t) => s + round(daysOverdue(t.dueDate) * Number(settings.finePerDay ?? 2), 2), 0);
    const popular = new Map();
    for (const t of txs) popular.set(String(t.bookId), (popular.get(String(t.bookId)) || 0) + 1);
    const top = await Promise.all(
      Array.from(popular.entries()).sort((a, b) => b[1] - a[1]).slice(0, 5).map(async ([bookId, loans]) => {
        const b = await db.findById('libraryBooks', bookId);
        return { bookId, title: b?.title || 'Unknown', author: b?.author || '', loans };
      })
    );
    const categories = {};
    for (const b of books) categories[b.category || 'General'] = (categories[b.category || 'General'] || 0) + Number(b.copiesTotal || 0);
    res.json({
      success: true,
      data: {
        titles: books.length,
        copiesTotal: books.reduce((s, b) => s + Number(b.copiesTotal || 0), 0),
        copiesAvailable: books.reduce((s, b) => s + Number(b.copiesAvailable || 0), 0),
        onLoan: active.length,
        overdue: overdue.length,
        finesCollected: round(finesCollected, 2),
        finesPending: round(finesPending, 2),
        totalLoans: txs.length,
        topBooks: top,
        categories,
      },
    });
  })
);

router.post(
  '/reminders',
  requirePermission('library.manage'),
  asyncHandler(async (req, res) => {
    const settings = await getSettings();
    const active = await db.find('libraryTransactions', { status: { $in: ['issued', 'overdue'] } });
    let sent = 0;
    for (const tx of active) {
      const od = daysOverdue(tx.dueDate);
      if (od <= 0) continue;
      const book = await db.findById('libraryBooks', tx.bookId);
      // eslint-disable-next-line no-await-in-loop
      await notify(tx.userId, {
        title: `Overdue book: ${book?.title || 'Library book'}`,
        message: `Overdue by ${od} day(s). Fine so far ₹${round(od * Number(settings.finePerDay ?? 2), 2)}. Please return it to the library.`,
        type: 'library',
        link: '/library',
        sendEmail: true,
      });
      sent += 1;
    }
    await notifyRole('librarian', { title: 'Overdue reminders sent', message: `${sent} borrower reminder(s) dispatched.`, type: 'library' });
    res.json({ success: true, data: { sent } });
  })
);

module.exports = router;
