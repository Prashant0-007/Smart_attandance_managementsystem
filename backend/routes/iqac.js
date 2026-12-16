// IQAC & NAAC management: structured institutional documentation with evidence uploads,
// verification workflow, department-wise progress and feedback collection/analysis.
const express = require('express');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { asyncHandler, parsePagination, escapeRegex, round } = require('../utils/helpers');
const { validatePayload, str, num, id, date, bool, enumOf } = require('../utils/validate');
const { authenticate, requirePermission, getProfile, departmentScope } = require('../middleware/auth');
const { upload, describeUploaded } = require('../middleware/upload');
const { logAudit } = require('../services/audit');
const { notify, notifyRole } = require('../services/notifications');

const router = express.Router();
router.use(authenticate);

const CATEGORIES = ['research', 'workshop', 'seminar', 'extension', 'faculty_achievement', 'student_achievement', 'student_progression', 'placement', 'documentation', 'feedback', 'other'];
const CATEGORY_LABELS = {
  research: 'Research activities',
  workshop: 'Workshops',
  seminar: 'Seminars',
  extension: 'Extension activities',
  faculty_achievement: 'Faculty achievements',
  student_achievement: 'Student achievements',
  student_progression: 'Student progression',
  placement: 'Placement records',
  documentation: 'Department documentation',
  feedback: 'Feedback reports',
  other: 'Other',
};
const EXPECTED_CATEGORIES = CATEGORIES.filter((c) => c !== 'other');
const VERIFIER_ROLES = ['principal', 'super_admin', 'iqac_coordinator'];

const RECORD_RULES = {
  departmentId: id({ ref: 'departments', label: 'Department' }),
  category: enumOf(CATEGORIES, { required: true, label: 'Category' }),
  title: str({ required: true, maxLength: 200, label: 'Title' }),
  description: str({ maxLength: 4000, label: 'Description' }),
  academicYearId: id({ ref: 'academicYears', label: 'Academic year' }),
  date: date({ label: 'Date' }),
  supportingDocuments: { type: 'array', items: 'object', maxItems: 10, label: 'Supporting documents' },
  metrics: { type: 'object', label: 'Metrics' },
  status: enumOf(['draft', 'submitted', 'verified', 'rejected'], { label: 'Status' }),
};

const RECORD_POP = {
  departmentId: { collection: 'departments', select: ['name', 'code'] },
  academicYearId: { collection: 'academicYears', select: ['name'] },
  submittedBy: { collection: 'users', select: ['name', 'role'] },
  verifiedBy: { collection: 'users', select: ['name', 'role'] },
};

function canVerify(req) {
  return VERIFIER_ROLES.includes(req.user.role);
}

/* ----------------------------------- records ----------------------------------- */

router.get(
  '/records',
  requirePermission('iqac.read', 'iqac.write'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query);
    const filter = {};
    if (req.query.category) filter.category = String(req.query.category);
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.academicYearId) filter.academicYearId = String(req.query.academicYearId);
    const deptScope = departmentScope(req);
    const dept = req.query.departmentId || deptScope;
    if (dept) filter.departmentId = String(dept);
    const q = String(req.query.q || '').trim();
    if (q) {
      const rx = escapeRegex(q);
      filter.$or = [{ title: { $regex: rx, $options: 'i' } }, { description: { $regex: rx, $options: 'i' } }];
    }
    const result = await db.paginate('iqacRecords', filter, { page, limit, sort: { date: -1, createdAt: -1 } });
    await db.populate(result.items, RECORD_POP);
    res.json({
      success: true,
      ...result,
      categories: CATEGORIES.map((c) => ({ value: c, label: CATEGORY_LABELS[c] })),
      pagination: { page, limit, total: result.total, pages: result.pages },
    });
  })
);

router.post(
  '/records',
  requirePermission('iqac.write'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(RECORD_RULES, req.body);
    const departmentId = payload.departmentId || departmentScope(req) || (req.user.role === 'faculty' ? (await getProfile(req)).faculty?.departmentId : null) || req.user.departmentId || null;
    const doc = await db.insert('iqacRecords', {
      ...payload,
      departmentId,
      supportingDocuments: Array.isArray(payload.supportingDocuments) ? payload.supportingDocuments : [],
      metrics: payload.metrics && typeof payload.metrics === 'object' ? payload.metrics : {},
      status: payload.status === 'submitted' ? 'submitted' : 'draft',
      submittedBy: req.user._id,
    });
    await logAudit(req, { action: 'create', resource: 'iqacRecord', resourceId: doc._id, description: `IQAC record created: ${doc.title}` });
    res.status(201).json({ success: true, data: doc });
  })
);

router.post(
  '/records/:id/files',
  requirePermission('iqac.write'),
  upload.array('files', 5),
  asyncHandler(async (req, res) => {
    const record = await db.findById('iqacRecords', req.params.id);
    if (!record) throw ApiError.notFound('IQAC record not found');
    const files = describeUploaded(req.files || []);
    if (!files.length) throw ApiError.badRequest('Attach at least one file');
    const supportingDocuments = [...(Array.isArray(record.supportingDocuments) ? record.supportingDocuments : []), ...files];
    if (supportingDocuments.length > 20) throw ApiError.badRequest('A record may hold at most 20 supporting documents');
    const updated = await db.updateById('iqacRecords', record._id, { supportingDocuments });
    await logAudit(req, { action: 'update', resource: 'iqacRecord', resourceId: record._id, description: `${files.length} evidence file(s) uploaded to "${record.title}"` });
    res.json({ success: true, data: updated });
  })
);

router.patch(
  '/records/:id',
  requirePermission('iqac.write'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('iqacRecords', req.params.id);
    if (!existing) throw ApiError.notFound('IQAC record not found');
    if (req.user.role === 'hod' && existing.departmentId && String(existing.departmentId) !== String(req.user.departmentId)) {
      throw ApiError.forbidden('You can only manage records for your own department');
    }
    const payload = validatePayload(
      {
        ...RECORD_RULES,
        category: enumOf(CATEGORIES, { label: 'Category' }),
        title: str({ maxLength: 200, label: 'Title' }),
        status: enumOf(['draft', 'submitted', 'verified', 'rejected'], { label: 'Status' }),
        verificationNote: str({ maxLength: 500, label: 'Verification note' }),
      },
      req.body,
      { partial: true }
    );
    if (!Object.keys(payload).length) throw ApiError.badRequest('No fields provided to update');
    if (payload.status) {
      const next = payload.status;
      if (next === 'verified' || next === 'rejected') {
        if (!canVerify(req)) throw ApiError.forbidden('Only the IQAC coordinator, Principal or Super Admin can verify records');
        if (existing.status !== 'submitted') throw ApiError.badRequest('Only submitted records can be verified or rejected');
        payload.verifiedBy = req.user._id;
        payload.verifiedAt = new Date();
      }
      if (next === 'submitted' && ['verified', 'rejected'].includes(existing.status) && !canVerify(req)) {
        throw ApiError.badRequest('This record has already been reviewed');
      }
    }
    if (payload.departmentId && req.user.role === 'hod' && String(payload.departmentId) !== String(req.user.departmentId)) throw ApiError.forbidden();
    const patch = { ...payload };
    delete patch.verificationNote;
    const updated = await db.updateById('iqacRecords', existing._id, patch);
    if (payload.status === 'submitted') {
      await notifyRole('iqac_coordinator', { title: 'IQAC evidence submitted', message: `"${existing.title}" (${CATEGORY_LABELS[existing.category] || existing.category}) awaits verification.`, type: 'iqac', link: '/iqac' });
    } else if (payload.status === 'verified' || payload.status === 'rejected') {
      await notify(existing.submittedBy, {
        title: `IQAC record ${payload.status}`,
        message: `"${existing.title}" was ${payload.status}${payload.verificationNote ? `: ${payload.verificationNote}` : '.'}`,
        type: 'iqac',
        link: '/iqac',
      });
    }
    await logAudit(req, { action: 'update', resource: 'iqacRecord', resourceId: existing._id, description: `IQAC record updated: ${existing.title}${payload.status ? ` → ${payload.status}` : ''}` });
    res.json({ success: true, data: updated });
  })
);

router.delete(
  '/records/:id',
  requirePermission('iqac.write'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('iqacRecords', req.params.id);
    if (!existing) throw ApiError.notFound('IQAC record not found');
    if (req.user.role === 'hod' && existing.departmentId && String(existing.departmentId) !== String(req.user.departmentId)) {
      throw ApiError.forbidden('You can only delete records for your own department');
    }
    if (existing.status === 'verified' && !['principal', 'super_admin'].includes(req.user.role)) {
      throw ApiError.forbidden('Verified records can only be removed by the Principal or Super Admin');
    }
    await db.deleteById('iqacRecords', existing._id);
    await logAudit(req, { action: 'delete', resource: 'iqacRecord', resourceId: existing._id, description: `IQAC record removed: ${existing.title}` });
    res.json({ success: true, message: 'IQAC record deleted' });
  })
);

router.get(
  '/summary',
  requirePermission('iqac.read', 'iqac.write'),
  asyncHandler(async (req, res) => {
    const filter = {};
    if (req.query.academicYearId) filter.academicYearId = String(req.query.academicYearId);
    const [records, departments, years] = await Promise.all([
      db.find('iqacRecords', filter),
      db.find('departments', {}),
      db.find('academicYears', {}),
    ]);
    const byCategory = {};
    for (const c of CATEGORIES) byCategory[c] = { total: 0, verified: 0, submitted: 0, draft: 0, rejected: 0 };
    const byDepartment = {};
    for (const d of departments) {
      byDepartment[String(d._id)] = { departmentId: d._id, name: d.name, total: 0, verified: 0, submitted: 0, draft: 0, rejected: 0, categories: {}, documents: 0 };
    }
    const overall = { total: records.length, verified: 0, submitted: 0, draft: 0, rejected: 0, documents: 0 };
    for (const r of records) {
      const status = r.status || 'draft';
      overall.total += 0 + 0;
      if (overall[status] !== undefined) overall[status] += 1;
      overall.documents += Array.isArray(r.supportingDocuments) ? r.supportingDocuments.length : 0;
      if (byCategory[r.category]) {
        byCategory[r.category].total += 1;
        if (byCategory[r.category][status] !== undefined) byCategory[r.category][status] += 1;
      }
      const deptKey = String(r.departmentId || 'unassigned');
      if (!byDepartment[deptKey]) {
        const dept = departments.find((d) => String(d._id) === deptKey);
        byDepartment[deptKey] = { departmentId: r.departmentId || null, name: dept?.name || 'Unassigned', total: 0, verified: 0, submitted: 0, draft: 0, rejected: 0, categories: {}, documents: 0 };
      }
      const d = byDepartment[deptKey];
      d.total += 1;
      if (d[status] !== undefined) d[status] += 1;
      d.categories[r.category] = (d.categories[r.category] || 0) + 1;
      d.documents += Array.isArray(r.supportingDocuments) ? r.supportingDocuments.length : 0;
    }
    const departmentsOut = Object.values(byDepartment).map((d) => {
      const covered = EXPECTED_CATEGORIES.filter((c) => (d.categories[c] || 0) > 0);
      return {
        ...d,
        coveredCategories: covered.length,
        expectedCategories: EXPECTED_CATEGORIES.length,
        progress: round((covered.length / EXPECTED_CATEGORIES.length) * 100, 1),
        verifiedProgress: d.total ? round((d.verified / d.total) * 100, 1) : 0,
      };
    });
    const coveredOverall = EXPECTED_CATEGORIES.filter((c) => (byCategory[c]?.total || 0) > 0).length;
    res.json({
      success: true,
      data: {
        overall: {
          ...overall,
          verifiedPercent: overall.total ? round((overall.verified / overall.total) * 100, 1) : 0,
          documentationProgress: round((coveredOverall / EXPECTED_CATEGORIES.length) * 100, 1),
        },
        byCategory: CATEGORIES.map((c) => ({ category: c, label: CATEGORY_LABELS[c], ...byCategory[c], progress: byCategory[c].total ? round((byCategory[c].verified / byCategory[c].total) * 100, 1) : 0 })),
        departments: departmentsOut.sort((a, b) => b.total - a.total),
        academicYears: years.map((y) => ({ _id: y._id, name: y.name })),
      },
    });
  })
);

/* ----------------------------------- feedback ---------------------------------- */

router.post(
  '/feedback',
  asyncHandler(async (req, res) => {
    const payload = validatePayload(
      {
        category: enumOf(['faculty', 'course', 'facility', 'administration', 'institution'], { required: true, label: 'Category' }),
        rating: num({ required: true, min: 1, max: 5, label: 'Rating' }),
        comments: str({ maxLength: 2000, label: 'Comments' }),
        anonymous: bool({ label: 'Anonymous' }),
        subjectId: id({ ref: 'subjects', label: 'Subject' }),
        facultyId: id({ ref: 'faculty', label: 'Faculty' }),
        departmentId: id({ ref: 'departments', label: 'Department' }),
        academicYearId: id({ ref: 'academicYears', label: 'Academic year' }),
      },
      req.body
    );
    const { student } = await getProfile(req);
    const anonymous = payload.anonymous === true;
    const doc = await db.insert('feedbacks', {
      category: payload.category,
      rating: round(payload.rating, 1),
      comments: payload.comments || '',
      anonymous,
      respondentId: anonymous ? null : req.user._id,
      studentId: anonymous ? null : student?._id || null,
      departmentId: payload.departmentId || student?.departmentId || req.user.departmentId || null,
      subjectId: payload.subjectId || null,
      facultyId: payload.facultyId || null,
      academicYearId: payload.academicYearId || null,
      sharedWith: anonymous ? 'none' : 'iqac',
    });
    res.status(201).json({ success: true, data: { _id: doc._id, message: 'Thank you — your feedback has been recorded.' } });
  })
);

router.get(
  '/feedback/mine',
  asyncHandler(async (req, res) => {
    const docs = await db.find('feedbacks', { respondentId: req.user._id });
    res.json({ success: true, items: docs.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)) });
  })
);

router.get(
  '/feedback/summary',
  requirePermission('iqac.read', 'iqac.write'),
  asyncHandler(async (req, res) => {
    const docs = await db.find('feedbacks', {});
    const categories = ['faculty', 'course', 'facility', 'administration', 'institution'];
    const byCategory = categories.map((c) => {
      const list = docs.filter((f) => f.category === c);
      const avg = list.length ? round(list.reduce((s, f) => s + Number(f.rating || 0), 0) / list.length, 2) : 0;
      const dist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
      for (const f of list) dist[Math.round(Number(f.rating || 0))] = (dist[Math.round(Number(f.rating || 0))] || 0) + 1;
      return { category: c, count: list.length, average: avg, distribution: dist };
    });
    const facultyDocs = docs.filter((f) => f.facultyId && f.rating);
    const facMap = new Map();
    for (const f of facultyDocs) {
      const key = String(f.facultyId);
      if (!facMap.has(key)) facMap.set(key, { facultyId: f.facultyId, count: 0, sum: 0 });
      const row = facMap.get(key);
      row.count += 1;
      row.sum += Number(f.rating || 0);
    }
    const facultyRows = await Promise.all(
      [...facMap.values()].map(async (row) => {
        const fac = await db.findById('faculty', row.facultyId);
        return { facultyId: row.facultyId, name: fac?.name || 'Unknown faculty', count: row.count, average: round(row.sum / row.count, 2) };
      })
    );
    const recentComments = docs
      .filter((f) => f.comments && String(f.comments).trim())
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 20)
      .map((f) => ({ _id: f._id, category: f.category, rating: f.rating, comments: f.comments, anonymous: !!f.anonymous, createdAt: f.createdAt }));
    const overallAvg = docs.length ? round(docs.reduce((s, f) => s + Number(f.rating || 0), 0) / docs.length, 2) : 0;
    res.json({ success: true, data: { total: docs.length, overallAverage: overallAvg, byCategory, faculty: facultyRows.sort((a, b) => b.average - a.average), recentComments } });
  })
);

router.get(
  '/feedback',
  requirePermission('iqac.read', 'iqac.write'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query);
    const filter = {};
    if (req.query.category) filter.category = String(req.query.category);
    const result = await db.paginate('feedbacks', filter, { page, limit, sort: { createdAt: -1 } });
    res.json({ success: true, ...result, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

module.exports = router;
module.exports.CATEGORIES = CATEGORIES;
module.exports.CATEGORY_LABELS = CATEGORY_LABELS;
