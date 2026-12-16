// Scholarship listings, student applications and verification workflow.
const express = require('express');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { asyncHandler, parsePagination, escapeRegex } = require('../utils/helpers');
const { validatePayload, str, num, id, date, enumOf } = require('../utils/validate');
const { authenticate, requirePermission, getProfile } = require('../middleware/auth');
const { notify, notifyRole } = require('../services/notifications');
const { logAudit } = require('../services/audit');

const router = express.Router();
router.use(authenticate);

const PROVIDERS = ['government', 'institutional', 'private', 'ngo'];
const APP_STATUSES = ['submitted', 'under_verification', 'approved', 'rejected', 'disbursed'];
const SCHOLARSHIP_POPULATE = { departmentId: { collection: 'departments', select: ['name', 'code'] } };
const APP_POPULATE = {
  scholarshipId: { collection: 'scholarships', select: ['name', 'provider', 'amount', 'deadline', 'status'] },
  studentId: { collection: 'students', select: ['name', 'studentId', 'rollNo', 'departmentId', 'semester', 'userId'] },
  verifiedBy: { collection: 'users', select: ['name', 'role'] },
};

const SCHOLARSHIP_RULES = {
  name: str({ required: true, maxLength: 160, label: 'Scholarship name' }),
  provider: enumOf(PROVIDERS, { required: true, label: 'Provider type' }),
  amount: num({ required: true, min: 0, max: 10000000, label: 'Amount' }),
  eligibility: str({ maxLength: 2000, label: 'Eligibility' }),
  description: str({ maxLength: 3000, label: 'Description' }),
  requiredDocuments: { type: 'array', items: 'string', maxItems: 15, label: 'Required documents' },
  deadline: date({ required: true, label: 'Deadline' }),
  applyUrl: str({ maxLength: 400, label: 'Application portal link' }),
  status: enumOf(['open', 'closed'], { label: 'Status' }),
  departmentId: id({ ref: 'departments', label: 'Department' }),
};

const appShape = async (docs) => {
  await db.populate(docs, APP_POPULATE);
  const scholarship = [];
  return docs;
};

/* ---------------------------------- listings --------------------------------- */

router.get(
  '/',
  requirePermission('scholarships.read'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query);
    const filter = {};
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.provider) filter.provider = String(req.query.provider);
    if (req.query.departmentId) filter.departmentId = String(req.query.departmentId);
    const q = String(req.query.q || '').trim();
    if (q) {
      const rx = escapeRegex(q);
      filter.$or = [{ name: { $regex: rx, $options: 'i' } }, { eligibility: { $regex: rx, $options: 'i' } }, { description: { $regex: rx, $options: 'i' } }];
    }
    if (req.query.openOnly === '1') {
      filter.status = 'open';
      filter.deadline = { $gte: new Date().toISOString() };
    }
    const result = await db.paginate('scholarships', filter, { page, limit, sort: { deadline: 1 } });

    // Annotate with the requesting student's application status (when applicable)
    const studentId = req.user.role === 'student' ? (await getProfile(req)).student?._id : null;
    const apps = studentId ? await db.find('scholarshipApplications', { studentId }) : [];
    const mine = new Map(apps.map((a) => [String(a.scholarshipId), a]));
    result.items = result.items.map((s) => ({
      ...s,
      myApplication: mine.get(String(s._id))
        ? { _id: mine.get(String(s._id))._id, status: mine.get(String(s._id)).status, remarks: mine.get(String(s._id)).remarks || '' }
        : null,
    }));
    res.json({ success: true, ...result, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

router.get(
  '/applications',
  requirePermission('scholarships.read', 'scholarships.apply', 'scholarships.manage'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query);
    const filter = {};
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.scholarshipId) filter.scholarshipId = String(req.query.scholarshipId);
    if (req.query.studentId) filter.studentId = String(req.query.studentId);
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student) return res.json({ success: true, items: [], total: 0, page, limit, pages: 1 });
      filter.studentId = student._id;
    }
    let sort = { createdAt: -1 };
    const result = await db.paginate('scholarshipApplications', filter, { page, limit, sort });
    await appShape(result.items);
    res.json({ success: true, ...result, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

router.get(
  '/stats/overview',
  requirePermission('scholarships.manage', 'scholarships.read'),
  asyncHandler(async (req, res) => {
    const apps = await db.find('scholarshipApplications', {});
    await db.populate(apps, { studentId: { collection: 'students', select: ['name', 'studentId', 'departmentId'] } });
    const byStatus = Object.fromEntries(APP_STATUSES.map((s) => [s, 0]));
    const byDepartment = new Map();
    let sanctionedAmount = 0;
    for (const a of apps) {
      byStatus[a.status] = (byStatus[a.status] || 0) + 1;
      const dept = a.studentId?.departmentId ? String(a.studentId.departmentId) : 'unassigned';
      if (!byDepartment.has(dept)) byDepartment.set(dept, { departmentId: dept === 'unassigned' ? null : dept, total: 0, approved: 0, rejected: 0, pending: 0 });
      const d = byDepartment.get(dept);
      d.total += 1;
      if (a.status === 'approved' || a.status === 'disbursed') {
        d.approved += 1;
        if (a.status === 'disbursed' || a.disbursedAt) sanctionedAmount += Number(a.amount || 0);
      } else if (a.status === 'rejected') d.rejected += 1;
      else d.pending += 1;
    }
    const deptRows = await Promise.all(
      Array.from(byDepartment.values()).map(async (d) => {
        const dept = d.departmentId ? await db.findById('departments', d.departmentId) : null;
        return { ...d, departmentName: dept?.name || 'Unassigned' };
      })
    );
    const total = await db.count('scholarships', {});
    const open = await db.find('scholarships', { status: 'open', deadline: { $gte: new Date().toISOString() } });
    res.json({ success: true, data: { totalScholarships: total, openScholarships: open.length, applications: apps.length, byStatus, byDepartment: deptRows, disbursedAmount: sanctionedAmount } });
  })
);

router.get(
  '/:id',
  requirePermission('scholarships.read'),
  asyncHandler(async (req, res) => {
    const doc = await db.findById('scholarships', req.params.id);
    if (!doc) throw ApiError.notFound('Scholarship not found');
    res.json({ success: true, data: doc });
  })
);

router.post(
  '/',
  requirePermission('scholarships.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(SCHOLARSHIP_RULES, req.body);
    const doc = await db.insert('scholarships', { ...payload, status: payload.status || 'open', createdBy: req.user._id, departmentId: payload.departmentId || null });
    await logAudit(req, { action: 'create', resource: 'scholarship', resourceId: doc._id, description: `Scholarship created: ${doc.name}` });
    // Notify students about the new opportunity
    await notifyRole('student', { title: 'New scholarship available', message: `${doc.name} — apply before ${String(doc.deadline).slice(0, 10)}`, type: 'scholarship', link: '/scholarships' });
    res.status(201).json({ success: true, data: doc });
  })
);

router.patch(
  '/:id',
  requirePermission('scholarships.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('scholarships', req.params.id);
    if (!existing) throw ApiError.notFound('Scholarship not found');
    const payload = validatePayload(SCHOLARSHIP_RULES, req.body, { partial: true });
    if (!Object.keys(payload).length) throw ApiError.badRequest('No fields provided to update');
    const updated = await db.updateById('scholarships', existing._id, payload);
    await logAudit(req, { action: 'update', resource: 'scholarship', resourceId: existing._id, description: `Scholarship updated: ${existing.name}` });
    res.json({ success: true, data: updated });
  })
);

router.delete(
  '/:id',
  requirePermission('scholarships.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('scholarships', req.params.id);
    if (!existing) throw ApiError.notFound('Scholarship not found');
    const appCount = await db.count('scholarshipApplications', { scholarshipId: existing._id });
    if (appCount > 0) throw ApiError.badRequest('Cannot delete a scholarship that has applications. Close it instead.');
    await db.deleteById('scholarships', existing._id);
    await logAudit(req, { action: 'delete', resource: 'scholarship', resourceId: existing._id, description: `Scholarship deleted: ${existing.name}` });
    res.json({ success: true, message: 'Scholarship deleted' });
  })
);

/* -------------------------------- applications -------------------------------- */

router.post(
  '/:id/apply',
  requirePermission('scholarships.apply'),
  asyncHandler(async (req, res) => {
    const scholarship = await db.findById('scholarships', req.params.id);
    if (!scholarship) throw ApiError.notFound('Scholarship not found');
    if (scholarship.status !== 'open') throw ApiError.badRequest('This scholarship is closed');
    if (scholarship.deadline && new Date(scholarship.deadline) < new Date()) throw ApiError.badRequest('The application deadline has passed');
    const { student } = await getProfile(req);
    if (!student) throw ApiError.badRequest('Only enrolled students can apply for scholarships');
    const existing = await db.findOne('scholarshipApplications', { scholarshipId: scholarship._id, studentId: student._id });
    if (existing) throw ApiError.conflict('You have already applied for this scholarship');
    const payload = validatePayload(
      {
        documents: { type: 'array', items: 'object', maxItems: 10, label: 'Documents' },
        remarks: str({ maxLength: 1000, label: 'Remarks' }),
      },
      req.body
    );
    const app = await db.insert('scholarshipApplications', {
      scholarshipId: scholarship._id,
      studentId: student._id,
      status: 'submitted',
      documents: payload.documents || [],
      remarks: payload.remarks || '',
      amount: scholarship.amount,
    });
    const studentUser = await db.findById('students', student._id);
    if (studentUser?.userId) {
      await notify(studentUser.userId, { title: `Application submitted: ${scholarship.name}`, message: 'Your scholarship application is now under review.', type: 'scholarship', link: '/scholarships' });
    }
    await notifyRole('admin_staff', { title: 'New scholarship application', message: `${student.name || student.studentId} applied for ${scholarship.name}`, type: 'scholarship', link: '/scholarships' });
    await logAudit(req, { action: 'create', resource: 'scholarshipApplication', resourceId: app._id, description: `Scholarship application for ${scholarship.name}` });
    res.status(201).json({ success: true, data: app });
  })
);

router.patch(
  '/applications/:id',
  requirePermission('scholarships.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('scholarshipApplications', req.params.id);
    if (!existing) throw ApiError.notFound('Application not found');
    const payload = validatePayload(
      {
        status: enumOf(APP_STATUSES, { required: true, label: 'Status' }),
        remarks: str({ maxLength: 1000, label: 'Remarks' }),
        amount: num({ min: 0, max: 10000000, label: 'Amount' }),
      },
      req.body
    );
    const patch = {
      status: payload.status,
      remarks: payload.remarks ?? existing.remarks ?? '',
      verifiedBy: req.user._id,
      verifiedAt: new Date(),
    };
    if (payload.amount !== undefined) patch.amount = payload.amount;
    if (payload.status === 'disbursed') patch.disbursedAt = new Date();
    const updated = await db.updateById('scholarshipApplications', existing._id, patch);
    const student = await db.findById('students', existing.studentId);
    if (student?.userId) {
      await notify(student.userId, {
        title: `Scholarship application ${payload.status.replace('_', ' ')}`,
        message: `Your scholarship application status changed to "${payload.status}".${payload.remarks ? ` Remarks: ${payload.remarks}` : ''}`,
        type: 'scholarship',
        link: '/scholarships',
      });
    }
    await logAudit(req, { action: 'update', resource: 'scholarshipApplication', resourceId: existing._id, description: `Application marked ${payload.status}`, meta: { status: payload.status, amount: payload.amount } });
    await appShape(updated);
    res.json({ success: true, data: updated });
  })
);

router.delete(
  '/applications/:id',
  requirePermission('scholarships.apply', 'scholarships.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('scholarshipApplications', req.params.id);
    if (!existing) throw ApiError.notFound('Application not found');
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student || String(student._id) !== String(existing.studentId)) throw ApiError.notFound('Application not found');
      if (existing.status !== 'submitted') throw ApiError.badRequest('Applications under review cannot be withdrawn');
    }
    await db.deleteById('scholarshipApplications', existing._id);
    res.json({ success: true, message: 'Application withdrawn' });
  })
);

module.exports = router;
