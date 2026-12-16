// Fees & accounting: structures, student fee records, payments, receipts, reminders.
// Never accepts or stores raw card data — only gateway/offline reference numbers.
const express = require('express');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { asyncHandler, parsePagination, escapeRegex, round } = require('../utils/helpers');
const { validatePayload, str, num, id, date, bool, enumOf } = require('../utils/validate');

const arrayOfObject = (extra = {}) => ({ type: 'array', items: 'object', ...extra });
const { authenticate, requirePermission, getProfile, departmentScope } = require('../middleware/auth');
const { getSettings } = require('../services/settings');
const { notify, notifyMany } = require('../services/notifications');
const { logAudit } = require('../services/audit');
const { sendPdf, pdfTable, pdfHeading } = require('../utils/exports');

const router = express.Router();
router.use(authenticate);

const STUDENT_POP = { studentId: { collection: 'students', select: ['name', 'studentId', 'rollNo', 'departmentId', 'courseId', 'semester', 'userId', 'email', 'guardianPhone'] } };
const METHODS = ['cash', 'cheque', 'dd', 'upi', 'netbanking', 'card', 'gateway', 'other'];
const FORBIDDEN_KEYS = /card.?number|cvv|cvc|expiry|pin|pan\b|full.?card/i;

function assertNoCardData(body) {
  const walk = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    for (const [k, v] of Object.entries(obj)) {
      if (FORBIDDEN_KEYS.test(k)) throw ApiError.badRequest('Raw payment card details are never accepted. Use the payment gateway reference instead.');
      walk(v);
    }
  };
  walk(body);
}

const itemsTotal = (items = []) => round(items.reduce((s, it) => s + Number(it.amount || 0), 0), 2);
const statusFor = (total, paid) => (paid <= 0 ? 'pending' : paid < total ? 'partial' : 'paid');

const normaliseItems = (items) =>
  (items || []).map((it, idx) => ({
    name: String(it.name || `Item ${idx + 1}`).slice(0, 120),
    amount: round(Number(it.amount || 0), 2),
    description: String(it.description || '').slice(0, 240),
  }));

const STRUCTURE_RULES = {
  courseId: id({ required: true, ref: 'courses', label: 'Course' }),
  departmentId: id({ ref: 'departments', label: 'Department' }),
  semester: num({ required: true, min: 1, max: 12, label: 'Semester' }),
  academicYearId: id({ ref: 'academicYears', label: 'Academic year' }),
  name: str({ required: true, maxLength: 160, label: 'Name' }),
  items: arrayOfObject({ required: true, maxItems: 30, label: 'Fee items' }),
  dueDate: date({ label: 'Due date' }),
  isActive: bool({ label: 'Active' }),
};

/* --------------------------------- structures --------------------------------- */

router.get(
  '/structures',
  requirePermission('fees.read', 'fees.manage'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query);
    const filter = {};
    if (req.query.courseId) filter.courseId = String(req.query.courseId);
    if (req.query.semester) filter.semester = Number(req.query.semester);
    if (req.query.academicYearId) filter.academicYearId = String(req.query.academicYearId);
    if (req.query.active === '1') filter.isActive = true;
    const q = String(req.query.q || '').trim();
    if (q) filter.name = { $regex: escapeRegex(q), $options: 'i' };
    const result = await db.paginate('feeStructures', filter, { page, limit, sort: { createdAt: -1 } });
    await db.populate(result.items, { courseId: { collection: 'courses', select: ['name', 'code'] }, departmentId: { collection: 'departments', select: ['name'] }, academicYearId: { collection: 'academicYears', select: ['name'] } });
    res.json({ success: true, ...result, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

router.post(
  '/structures',
  requirePermission('fees.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(STRUCTURE_RULES, req.body);
    const items = normaliseItems(payload.items);
    if (!items.length || items.some((it) => it.amount < 0)) throw ApiError.badRequest('Fee items must have valid non-negative amounts');
    const doc = await db.insert('feeStructures', { ...payload, items, totalAmount: itemsTotal(items), isActive: payload.isActive !== false });
    await logAudit(req, { action: 'create', resource: 'feeStructure', resourceId: doc._id, description: `Fee structure created: ${doc.name}` });
    res.status(201).json({ success: true, data: doc });
  })
);

router.patch(
  '/structures/:id',
  requirePermission('fees.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('feeStructures', req.params.id);
    if (!existing) throw ApiError.notFound('Fee structure not found');
    const payload = validatePayload(STRUCTURE_RULES, req.body, { partial: true });
    if (!Object.keys(payload).length) throw ApiError.badRequest('No fields provided to update');
    if (payload.items) {
      payload.items = normaliseItems(payload.items);
      payload.totalAmount = itemsTotal(payload.items);
    }
    const updated = await db.updateById('feeStructures', existing._id, payload);
    await logAudit(req, { action: 'update', resource: 'feeStructure', resourceId: existing._id, description: `Fee structure updated: ${existing.name}` });
    res.json({ success: true, data: updated });
  })
);

router.delete(
  '/structures/:id',
  requirePermission('fees.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('feeStructures', req.params.id);
    if (!existing) throw ApiError.notFound('Fee structure not found');
    await db.deleteById('feeStructures', existing._id);
    await logAudit(req, { action: 'delete', resource: 'feeStructure', resourceId: existing._id, description: `Fee structure removed: ${existing.name}` });
    res.json({ success: true, message: 'Fee structure deleted' });
  })
);

/* ----------------------------------- records ----------------------------------- */

router.get(
  '/records',
  requirePermission('fees.read', 'fees.manage'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query);
    const filter = {};
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.semester) filter.semester = Number(req.query.semester);
    if (req.query.academicYearId) filter.academicYearId = String(req.query.academicYearId);
    if (req.query.studentId) filter.studentId = String(req.query.studentId);

    let studentIdsFilter = null;
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student) return res.json({ success: true, items: [], total: 0, page, limit, pages: 1 });
      filter.studentId = student._id;
    } else if (req.query.departmentId || req.query.courseId || req.query.q) {
      const scopeDept = departmentScope(req);
      const studentFilter = {};
      if (req.query.departmentId || scopeDept) studentFilter.departmentId = String(req.query.departmentId || scopeDept);
      if (req.query.courseId) studentFilter.courseId = String(req.query.courseId);
      if (req.query.q) studentFilter.$or = [{ name: { $regex: escapeRegex(String(req.query.q)), $options: 'i' } }, { studentId: { $regex: escapeRegex(String(req.query.q)), $options: 'i' } }];
      const students = await db.find('students', studentFilter);
      studentIdsFilter = students.map((s) => s._id);
      if (!studentIdsFilter.length) return res.json({ success: true, items: [], total: 0, page, limit, pages: 1 });
      filter.studentId = filter.studentId ? { $in: studentIdsFilter.filter((x) => x === filter.studentId) } : { $in: studentIdsFilter };
    }

    const result = await db.paginate('feeRecords', filter, { page, limit, sort: { createdAt: -1 } });
    await db.populate(result.items, STUDENT_POP);
    const items = result.items.map((r) => ({
      ...r,
      balance: round(Number(r.totalAmount || 0) - Number(r.paidAmount || 0), 2),
      isOverdue: r.status !== 'paid' && r.dueDate && new Date(r.dueDate) < new Date(),
    }));
    res.json({ success: true, ...result, items, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

router.post(
  '/records',
  requirePermission('fees.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(
      {
        studentId: id({ required: true, ref: 'students', label: 'Student' }),
        academicYearId: id({ ref: 'academicYears', label: 'Academic year' }),
        semester: num({ required: true, min: 1, max: 12, label: 'Semester' }),
        items: arrayOfObject({ required: true, maxItems: 30, label: 'Fee items' }),
        dueDate: date({ label: 'Due date' }),
      },
      req.body
    );
    const student = await db.findById('students', payload.studentId);
    if (!student) throw ApiError.notFound('Student not found');
    const items = normaliseItems(payload.items);
    const totalAmount = itemsTotal(items);
    const doc = await db.insert('feeRecords', {
      studentId: student._id,
      academicYearId: payload.academicYearId || student.academicYearId || null,
      semester: payload.semester,
      items,
      totalAmount,
      paidAmount: 0,
      dueDate: payload.dueDate || null,
      status: 'pending',
      payments: [],
      reminders: [],
    });
    await notify(student.userId, { title: 'Fee record created', message: `A fee record of ₹${totalAmount} has been created for semester ${payload.semester}.`, type: 'fee', link: '/fees' });
    await logAudit(req, { action: 'create', resource: 'feeRecord', resourceId: doc._id, description: `Fee record created for ${student.name}` });
    res.status(201).json({ success: true, data: doc });
  })
);

// Generate fee records from a structure for all eligible students (skips existing).
router.post(
  '/records/generate',
  requirePermission('fees.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(
      {
        structureId: id({ required: true, ref: 'feeStructures', label: 'Fee structure' }),
        dueDate: date({ label: 'Due date' }),
        semester: num({ min: 1, max: 12, label: 'Semester' }),
        departmentId: id({ ref: 'departments', label: 'Department' }),
      },
      req.body
    );
    const structure = await db.findById('feeStructures', payload.structureId);
    if (!structure) throw ApiError.notFound('Fee structure not found');
    const studentFilter = { courseId: structure.courseId, semester: payload.semester || structure.semester };
    if (payload.departmentId || structure.departmentId) studentFilter.departmentId = payload.departmentId || structure.departmentId;
    if (req.user.role === 'hod' && req.user.departmentId) studentFilter.departmentId = req.user.departmentId;
    const students = await db.find('students', studentFilter);
    let created = 0;
    for (const student of students) {
      // eslint-disable-next-line no-await-in-loop
      const existing = await db.findOne('feeRecords', {
        studentId: student._id,
        semester: studentFilter.semester,
        ...(structure.academicYearId ? { academicYearId: structure.academicYearId } : {}),
        totalAmount: structure.totalAmount,
      });
      if (existing) continue;
      // eslint-disable-next-line no-await-in-loop
      await db.insert('feeRecords', {
        studentId: student._id,
        academicYearId: structure.academicYearId || null,
        semester: studentFilter.semester,
        items: structure.items || [],
        totalAmount: Number(structure.totalAmount || 0),
        paidAmount: 0,
        dueDate: payload.dueDate || structure.dueDate || null,
        status: 'pending',
        payments: [],
        reminders: [],
      });
      created += 1;
    }
    await logAudit(req, { action: 'create', resource: 'feeRecord', description: `Generated ${created} fee record(s) from "${structure.name}"` });
    res.json({ success: true, data: { generated: created, eligible: students.length } });
  })
);

router.post(
  '/records/:id/payment',
  requirePermission('fees.manage'),
  asyncHandler(async (req, res) => {
    assertNoCardData(req.body);
    const payload = validatePayload(
      {
        amount: num({ required: true, min: 0.01, max: 100000000, label: 'Amount' }),
        method: enumOf(METHODS, { required: true, label: 'Payment method' }),
        reference: str({ maxLength: 80, label: 'Reference' }),
        note: str({ maxLength: 240, label: 'Note' }),
        date: date({ label: 'Payment date' }),
      },
      req.body
    );
    const record = await db.findById('feeRecords', req.params.id);
    if (!record) throw ApiError.notFound('Fee record not found');
    const balance = round(Number(record.totalAmount || 0) - Number(record.paidAmount || 0), 2);
    if (balance <= 0) throw ApiError.badRequest('This fee record is already fully paid');
    if (payload.amount > balance + 0.001) throw ApiError.badRequest(`Amount exceeds outstanding balance of ₹${balance}`);
    const payments = Array.isArray(record.payments) ? [...record.payments] : [];
    const receiptNo = `RCPT-${String(Date.now()).slice(-8)}-${String(payments.length + 1).padStart(3, '0')}`;
    const entry = {
      amount: round(payload.amount, 2),
      method: payload.method,
      reference: payload.reference || '',
      note: payload.note || '',
      date: payload.date || new Date(),
      receiptNo,
      recordedBy: req.user._id,
      recordedByName: req.user.name,
    };
    payments.push(entry);
    const paidAmount = round(Number(record.paidAmount || 0) + entry.amount, 2);
    const status = statusFor(Number(record.totalAmount || 0), paidAmount);
    const updated = await db.updateById('feeRecords', record._id, { paidAmount, status, payments });
    const student = await db.findById('students', record.studentId);
    if (student?.userId) {
      await notify(student.userId, {
        title: 'Fee payment received',
        message: `Payment of ₹${entry.amount} recorded (receipt ${receiptNo}). ${status === 'paid' ? 'Your fees are fully paid.' : `Outstanding balance: ₹${round(record.totalAmount - paidAmount, 2)}`}`,
        type: 'fee',
        link: '/fees',
        sendEmail: true,
      });
    }
    await logAudit(req, { action: 'update', resource: 'feeRecord', resourceId: record._id, description: `Payment ₹${entry.amount} recorded (${receiptNo})`, meta: { receiptNo, amount: entry.amount, method: entry.method } });
    res.json({ success: true, data: { record: updated, payment: entry } });
  })
);

router.get(
  '/records/:id/receipt',
  requirePermission('fees.read', 'fees.manage'),
  asyncHandler(async (req, res) => {
    const record = await db.findById('feeRecords', req.params.id);
    if (!record) throw ApiError.notFound('Fee record not found');
    const settings = await getSettings();
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student || String(student._id) !== String(record.studentId)) throw ApiError.notFound('Fee record not found');
    }
    await db.populate(record, STUDENT_POP);
    const payments = Array.isArray(record.payments) ? record.payments : [];
    const paid = Number(record.paidAmount || 0);
    const balance = round(Number(record.totalAmount || 0) - paid, 2);
    const filename = `fee-receipt-${record.studentId?.studentId || 'student'}-${String(Date.now()).slice(-6)}.pdf`;
    await sendPdf(res, filename, (doc) => {
      pdfHeading(doc, { title: 'Fee Receipt', subtitle: `Semester ${record.semester} • ${record.status.toUpperCase()} • Generated ${new Date().toISOString().slice(0, 10)}`, institution: settings.institutionName });
      doc.fontSize(10).fillColor('#0F172A');
      doc.text(`Student: ${record.studentId?.name || '-'} (${record.studentId?.studentId || '-'})`);
      doc.text(`Roll No: ${record.studentId?.rollNo || '-'}`);
      doc.moveDown(0.4);
      doc.font('Helvetica-Bold').fontSize(11).text('Fee items');
      doc.moveDown(0.2);
      pdfTable(doc, {
        columns: [
          { key: 'name', label: 'Item', flex: 2 },
          { key: 'amount', label: 'Amount (INR)', flex: 1 },
        ],
        rows: (record.items || []).map((it) => ({ name: it.name, amount: Number(it.amount || 0).toFixed(2) })),
      });
      doc.moveDown(0.6);
      doc.font('Helvetica-Bold').fontSize(11).text('Payments received');
      doc.moveDown(0.2);
      pdfTable(doc, {
        columns: [
          { key: 'receiptNo', label: 'Receipt No', flex: 1.4 },
          { key: 'date', label: 'Date', flex: 1 },
          { key: 'method', label: 'Method', flex: 1 },
          { key: 'reference', label: 'Reference', flex: 1.4 },
          { key: 'amount', label: 'Amount (INR)', flex: 1 },
        ],
        rows: payments.map((p) => ({ ...p, amount: Number(p.amount || 0).toFixed(2) })),
      });
      doc.moveDown(0.6);
      doc.font('Helvetica').fontSize(10);
      doc.text(`Total payable: INR ${Number(record.totalAmount || 0).toFixed(2)}`, { align: 'right' });
      doc.text(`Total paid: INR ${paid.toFixed(2)}`, { align: 'right' });
      doc.font('Helvetica-Bold').text(`Balance: INR ${balance.toFixed(2)}`, { align: 'right' });
      doc.moveDown(1);
      doc.font('Helvetica').fontSize(8).fillColor('#64748B').text('This is a computer-generated receipt from Smart Management System. No raw card data is stored.', { align: 'center' });
    });
  })
);

router.post(
  '/records/remind',
  requirePermission('fees.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload({ recordIds: { type: 'array', items: 'id', required: true, maxItems: 500, label: 'Records' } }, req.body);
    let sent = 0;
    for (const recordId of payload.recordIds) {
      // eslint-disable-next-line no-await-in-loop
      const record = await db.findById('feeRecords', recordId);
      if (!record || record.status === 'paid') continue;
      // eslint-disable-next-line no-await-in-loop
      const student = await db.findById('students', record.studentId);
      if (!student?.userId) continue;
      const balance = round(Number(record.totalAmount || 0) - Number(record.paidAmount || 0), 2);
      // eslint-disable-next-line no-await-in-loop
      await notify(student.userId, {
        title: 'Fee payment reminder',
        message: `Outstanding fee balance of ₹${balance} for semester ${record.semester}${record.dueDate ? ` (due ${new Date(record.dueDate).toISOString().slice(0, 10)})` : ''}. Please pay at the accounts office or portal.`,
        type: 'fee',
        link: '/fees',
        sendEmail: true,
      });
      // eslint-disable-next-line no-await-in-loop
      const reminders = Array.isArray(record.reminders) ? [...record.reminders] : [];
      reminders.push({ sentAt: new Date(), sentBy: req.user._id });
      // eslint-disable-next-line no-await-in-loop
      await db.updateById('feeRecords', record._id, { reminders });
      sent += 1;
    }
    res.json({ success: true, data: { sent } });
  })
);

/* ------------------------------------ stats ----------------------------------- */

router.get(
  '/stats/overview',
  requirePermission('fees.read', 'fees.manage'),
  asyncHandler(async (req, res) => {
    const filter = {};
    if (req.query.academicYearId) filter.academicYearId = String(req.query.academicYearId);
    const records = await db.find('feeRecords', filter);
    const students = await db.find('students', {});
    const deptMap = new Map(students.map((s) => [String(s._id), s.departmentId]));
    const departments = await db.find('departments', {});
    const deptName = new Map(departments.map((d) => [String(d._id), d.name]));
    const totalBilled = round(records.reduce((s, r) => s + Number(r.totalAmount || 0), 0), 2);
    const totalCollected = round(records.reduce((s, r) => s + Number(r.paidAmount || 0), 0), 2);
    const pending = round(totalBilled - totalCollected, 2);
    const byStatus = { paid: 0, partial: 0, pending: 0 };
    const byDept = {};
    let overdueCount = 0;
    for (const r of records) {
      byStatus[r.status] = (byStatus[r.status] || 0) + 1;
      if (r.status !== 'paid' && r.dueDate && new Date(r.dueDate) < new Date()) overdueCount += 1;
      const dn = deptName.get(String(deptMap.get(String(r.studentId)))) || 'Unassigned';
      if (!byDept[dn]) byDept[dn] = { billed: 0, collected: 0, pending: 0, students: 0 };
      byDept[dn].billed = round(byDept[dn].billed + Number(r.totalAmount || 0), 2);
      byDept[dn].collected = round(byDept[dn].collected + Number(r.paidAmount || 0), 2);
      byDept[dn].pending = round(byDept[dn].billed - byDept[dn].collected, 2);
      byDept[dn].students += 1;
    }
    res.json({ success: true, data: { records: records.length, totalBilled, totalCollected, pending, byStatus, overdueCount, byDepartment: byDept } });
  })
);

module.exports = router;
