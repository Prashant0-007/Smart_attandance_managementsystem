// Grievance & help desk: ticket lifecycle, assignment, remarks, resolution analytics.
const express = require('express');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { asyncHandler, parsePagination, escapeRegex, round } = require('../utils/helpers');
const { validatePayload, str, id, enumOf } = require('../utils/validate');
const { authenticate, requirePermission, getProfile } = require('../middleware/auth');
const { nextTicketNo } = require('../services/ids');
const { notify, notifyRole } = require('../services/notifications');
const { logAudit } = require('../services/audit');

const router = express.Router();
router.use(authenticate);

const CATEGORIES = ['bonafide', 'examination', 'fees', 'scholarship', 'id_card', 'attendance', 'academic', 'technical', 'other'];
const STATUSES = ['submitted', 'assigned', 'under_review', 'resolved', 'rejected'];
const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
const CATEGORY_LABELS = {
  bonafide: 'Bonafide Certificate',
  examination: 'Examination Form',
  fees: 'Fees',
  scholarship: 'Scholarship Query',
  id_card: 'ID Card',
  attendance: 'Attendance Correction',
  academic: 'Academic Issue',
  technical: 'Technical Issue',
  other: 'Other',
};

const POPULATE = {
  studentId: { collection: 'students', select: ['name', 'studentId', 'rollNo', 'departmentId', 'semester', 'userId'] },
  departmentId: { collection: 'departments', select: ['name', 'code'] },
  assignedTo: { collection: 'users', select: ['name', 'email', 'role'] },
};

const canManage = (user) => ['super_admin', 'principal', 'admin_staff', 'hod'].includes(user.role);

async function shape(docs) {
  await db.populate(docs, POPULATE);
  for (const g of Array.isArray(docs) ? docs : [docs]) {
    if (!g) continue;
    g.categoryLabel = CATEGORY_LABELS[g.category] || g.category;
    if (!g.studentId && g.userId) {
      // eslint-disable-next-line no-await-in-loop
      const u = await db.findById('users', g.userId);
      g.requester = u ? { _id: u._id, name: u.name, email: u.email, role: u.role } : null;
    } else if (g.studentId) {
      g.requester = g.studentId;
    }
  }
}

function resolveHours(g) {
  if (!g.resolvedAt) return null;
  const start = new Date(g.createdAt || g._id && Date.now());
  const end = new Date(g.resolvedAt);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  return round(Math.max(0, end.getTime() - start.getTime()) / 3600000, 2);
}

/* ------------------------------------ list ------------------------------------ */

router.get(
  '/',
  requirePermission('grievances.read', 'grievances.write', 'grievances.manage'),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = {};
    if (req.query.status) {
      if (!STATUSES.includes(req.query.status)) throw ApiError.badRequest('Invalid status filter');
      filter.status = req.query.status;
    }
    if (req.query.category) filter.category = String(req.query.category);
    if (req.query.priority) filter.priority = String(req.query.priority);
    if (req.query.departmentId) filter.departmentId = String(req.query.departmentId);

    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student) return res.json({ success: true, data: [], pagination: { page, limit, total: 0, pages: 1 } });
      filter.studentId = student._id;
    } else if (req.user.role === 'hod' && req.user.departmentId) {
      filter.departmentId = req.user.departmentId;
    }
    if (req.query.mine === '1') {
      filter.assignedTo = req.user._id;
      delete filter.assignedTo;
      filter.assignedTo = String(req.user._id);
    }
    const q = String(req.query.q || '').trim();
    if (q) {
      const rx = escapeRegex(q);
      filter.$or = [{ ticketNo: { $regex: rx, $options: 'i' } }, { subject: { $regex: rx, $options: 'i' } }, { description: { $regex: rx, $options: 'i' } }];
    }
    const sort = req.query.sort === 'priority' ? { priority: 1, createdAt: -1 } : { createdAt: -1 };
    const result = await db.paginate('grievances', filter, { page, limit, sort });
    await shape(result.items);
    res.json({ success: true, ...result, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

router.get(
  '/stats/overview',
  requirePermission('grievances.manage', 'grievances.read'),
  asyncHandler(async (req, res) => {
    const filter = {};
    if (req.user.role === 'hod' && req.user.departmentId) filter.departmentId = req.user.departmentId;
    if (req.query.departmentId) filter.departmentId = String(req.query.departmentId);
    const all = await db.find('grievances', filter);
    const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    const byCategory = {};
    let totalResolveHours = 0;
    let resolvedCount = 0;
    for (const g of all) {
      byStatus[g.status] = (byStatus[g.status] || 0) + 1;
      byCategory[g.category] = (byCategory[g.category] || 0) + 1;
      const h = resolveHours(g);
      if (h !== null) {
        totalResolveHours += h;
        resolvedCount += 1;
      }
    }
    res.json({
      success: true,
      data: {
        total: all.length,
        byStatus,
        byCategory,
        pending: all.length - (byStatus.resolved || 0) - (byStatus.rejected || 0),
        avgResolutionHours: resolvedCount ? round(totalResolveHours / resolvedCount, 2) : null,
        resolvedCount,
      },
    });
  })
);

/* ----------------------------------- create ----------------------------------- */

router.post(
  '/',
  requirePermission('grievances.write', 'grievances.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(
      {
        category: enumOf(CATEGORIES, { required: true, label: 'Category' }),
        subject: str({ required: true, maxLength: 150, label: 'Subject' }),
        description: str({ required: true, minLength: 10, maxLength: 3000, label: 'Description' }),
        priority: enumOf(PRIORITIES, { label: 'Priority' }),
        departmentId: id({ label: 'Department' }),
        attachments: { type: 'array', items: 'object', maxItems: 5, label: 'Attachments' },
      },
      req.body
    );
    const { student } = await getProfile(req);
    const ticketNo = await nextTicketNo();
    const doc = await db.insert('grievances', {
      ticketNo,
      userId: req.user._id,
      studentId: student ? student._id : null,
      category: payload.category,
      subject: payload.subject,
      description: payload.description,
      priority: payload.priority || (req.user.role === 'student' ? 'medium' : 'low'),
      departmentId: payload.departmentId || student?.departmentId || req.user.departmentId || null,
      status: 'submitted',
      remarks: [
        { by: req.user._id, byName: req.user.name, role: req.user.role, text: 'Ticket submitted', at: new Date().toISOString() },
      ],
      attachments: payload.attachments || [],
    });
    await notifyRole('admin_staff', {
      title: `New grievance ${ticketNo}`,
      message: `${CATEGORY_LABELS[payload.category] || payload.category}: ${payload.subject}`,
      type: 'grievance',
      link: '/grievances',
    });
    if (req.user.role !== 'super_admin' && payload.departmentId) {
      await notifyRole('hod', { title: `New grievance ${ticketNo}`, message: payload.subject, type: 'grievance', link: '/grievances' }, { departmentId: payload.departmentId });
    }
    await logAudit(req, { action: 'create', resource: 'grievance', resourceId: doc._id, description: `Grievance ${ticketNo} submitted`, meta: { category: payload.category } });
    await shape(doc);
    res.status(201).json({ success: true, data: doc });
  })
);

/* ------------------------------------- get ------------------------------------- */

router.get(
  '/:id',
  requirePermission('grievances.read', 'grievances.write', 'grievances.manage'),
  asyncHandler(async (req, res) => {
    const doc = await db.findById('grievances', req.params.id);
    if (!doc) throw ApiError.notFound('Ticket not found');
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student || String(doc.studentId) !== String(student._id)) throw ApiError.notFound('Ticket not found');
    } else if (req.user.role === 'hod' && req.user.departmentId && doc.departmentId && doc.departmentId !== req.user.departmentId) {
      throw ApiError.forbidden('This ticket belongs to another department');
    }
    await shape(doc);
    doc.resolutionHours = resolveHours(doc);
    res.json({ success: true, data: doc });
  })
);

/* ----------------------------------- update ----------------------------------- */

const validateStatusStep = (from, to) => {
  const allowed = {
    submitted: ['assigned', 'under_review', 'resolved', 'rejected'],
    assigned: ['under_review', 'resolved', 'rejected', 'assigned'],
    under_review: ['resolved', 'rejected', 'under_review'],
    resolved: ['under_review'],
    rejected: ['under_review'],
  };
  return (allowed[from] || []).includes(to);
};

router.patch(
  '/:id',
  requirePermission('grievances.manage'),
  asyncHandler(async (req, res) => {
    const doc = await db.findById('grievances', req.params.id);
    if (!doc) throw ApiError.notFound('Ticket not found');
    if (req.user.role === 'hod' && req.user.departmentId && doc.departmentId && doc.departmentId !== req.user.departmentId) {
      throw ApiError.forbidden('This ticket belongs to another department');
    }
    const payload = validatePayload(
      {
        status: enumOf(STATUSES, { label: 'Status' }),
        priority: enumOf(PRIORITIES, { label: 'Priority' }),
        assignedTo: id({ label: 'Staff member' }),
        departmentId: id({ label: 'Department' }),
        remark: str({ maxLength: 2000, label: 'Remark' }),
      },
      req.body,
      { partial: true }
    );
    if (!Object.keys(payload).length) throw ApiError.badRequest('No fields provided to update');
    const patch = {};
    if (payload.priority) patch.priority = payload.priority;
    if (payload.departmentId) patch.departmentId = payload.departmentId;

    let assignedUser = null;
    if (payload.assignedTo) {
      assignedUser = await db.findById('users', payload.assignedTo);
      if (!assignedUser || !assignedUser.isActive === false) {
        if (!assignedUser) throw ApiError.badRequest('Assigned staff member not found');
      }
      patch.assignedTo = assignedUser._id;
    }

    const nextStatus = payload.status || (patch.assignedTo && doc.status === 'submitted' ? 'assigned' : null);
    if (nextStatus && nextStatus !== doc.status) {
      if (!validateStatusStep(doc.status, nextStatus)) {
        throw ApiError.badRequest(`Cannot change status from "${doc.status}" to "${nextStatus}"`);
      }
      patch.status = nextStatus;
      if (nextStatus === 'resolved' || nextStatus === 'rejected') patch.resolvedAt = new Date();
      else patch.resolvedAt = null;
    } else if (payload.status) {
      patch.status = payload.status;
    }

    if (payload.remark) {
      const remarks = Array.isArray(doc.remarks) ? [...doc.remarks] : [];
      remarks.push({ by: req.user._id, byName: req.user.name, role: req.user.role, text: payload.remark, at: new Date().toISOString(), status: payload.status || doc.status });
      patch.remarks = remarks;
    }
    const updated = await db.updateById('grievances', doc._id, patch);

    if (doc.userId) {
      await notify(doc.userId, {
        title: `Grievance ${doc.ticketNo} updated`,
        message: `Your ticket is now "${updated.status}".${payload.remark ? ` Remark: ${payload.remark.slice(0, 200)}` : ''}`,
        type: 'grievance',
        link: `/grievances/${doc._id}`,
        sendEmail: false,
      });
    }
    if (assignedUser && String(assignedUser._id) !== String(req.user._id)) {
      await notify(assignedUser._id, {
        title: `Grievance ${doc.ticketNo} assigned to you`,
        message: `${CATEGORY_LABELS[doc.category] || doc.category}: ${doc.subject}`,
        type: 'grievance',
        link: `/grievances/${doc._id}`,
      });
    }
    await logAudit(req, { action: 'update', resource: 'grievance', resourceId: doc._id, description: `Updated grievance ${doc.ticketNo}`, meta: payload });
    await shape(updated);
    updated.resolutionHours = resolveHours(updated);
    res.json({ success: true, data: updated });
  })
);

// Student / requester adds a follow-up remark
router.post(
  '/:id/remarks',
  requirePermission('grievances.read', 'grievances.write', 'grievances.manage'),
  asyncHandler(async (req, res) => {
    const doc = await db.findById('grievances', req.params.id);
    if (!doc) throw ApiError.notFound('Ticket not found');
    const isOwner = String(doc.userId) === String(req.user._id);
    if (req.user.role === 'student' && !isOwner) throw ApiError.notFound('Ticket not found');
    if (!isOwner && !canManage(req.user)) throw ApiError.forbidden();
    const payload = validatePayload({ text: str({ required: true, minLength: 2, maxLength: 2000, label: 'Remark' }) }, req.body);
    const remarks = Array.isArray(doc.remarks) ? [...doc.remarks] : [];
    remarks.push({ by: req.user._id, byName: req.user.name, role: req.user.role, text: payload.text, at: new Date().toISOString() });
    const updated = await db.updateById('grievances', doc._id, { remarks });
    if (!isOwner && doc.userId) {
      await notify(doc.userId, { title: `Grievance ${doc.ticketNo}: new remark`, message: payload.text.slice(0, 240), type: 'grievance', link: `/grievances/${doc._id}` });
    } else if (doc.assignedTo) {
      await notify(doc.assignedTo, { title: `Grievance ${doc.ticketNo}: student replied`, message: payload.text.slice(0, 240), type: 'grievance', link: `/grievances/${doc._id}` });
    }
    await shape(updated);
    res.status(201).json({ success: true, data: updated });
  })
);

module.exports = router;
