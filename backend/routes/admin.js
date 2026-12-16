// Administration: institution settings, audit log viewer, system status,
// super-admin analytics dashboard and database backup export.
const express = require('express');
const db = require('../db');
const env = require('../config/env');
const ApiError = require('../utils/apiError');
const { asyncHandler, parsePagination, escapeRegex, round } = require('../utils/helpers');
const { validatePayload, str, num, id, bool, enumOf } = require('../utils/validate');
const { authenticate, requirePermission, requireRole } = require('../middleware/auth');
const { getSettings, updateSettings, DEFAULT_GRADING_SCALE } = require('../services/settings');
const { logAudit } = require('../services/audit');
const { ROLES, ROLE_LABELS, ROLE_PERMISSIONS, permissionsFor } = require('../config/permissions');

const router = express.Router();
router.use(authenticate);

const pct = (part, total) => (total > 0 ? round((part / total) * 100, 2) : 0);

/* ---------------------------------- settings ---------------------------------- */

const SETTINGS_RULES = {
  name: str({ required: true, maxLength: 120, label: 'Institution name' }),
  code: str({ maxLength: 12, label: 'Institution code' }),
  tagline: str({ maxLength: 200, label: 'Tagline' }),
  address: str({ maxLength: 300, label: 'Address' }),
  phone: str({ maxLength: 30, label: 'Phone' }),
  email: { type: 'email', label: 'Email' },
  website: str({ maxLength: 200, label: 'Website' }),
  academicYearId: id({ ref: 'academicYears', label: 'Current academic year' }),
  attendanceThreshold: num({ min: 0, max: 100, label: 'Attendance threshold' }),
  passPercentage: num({ min: 0, max: 100, label: 'Pass percentage' }),
  finePerDay: num({ min: 0, max: 10000, label: 'Library fine per day' }),
  libraryLoanDays: num({ min: 1, max: 180, label: 'Library loan days' }),
  maxBooksPerUser: num({ min: 1, max: 20, label: 'Max books per user' }),
  lateSubmissionPenaltyPerDay: num({ min: 0, max: 100, label: 'Late submission penalty' }),
  allowSelfRegistration: bool({ label: 'Allow self registration' }),
  maxSemesters: num({ min: 1, max: 16, label: 'Max semesters' }),
  riskThresholds: { type: 'object', label: 'Risk thresholds' },
  gradingScale: { type: 'array', items: 'object', maxItems: 20, label: 'Grading scale' },
};

function normalizeSettings(doc) {
  return {
    ...doc,
    gradingScale: Array.isArray(doc.gradingScale) && doc.gradingScale.length ? doc.gradingScale : DEFAULT_GRADING_SCALE,
    riskThresholds: doc.riskThresholds || { attendanceMin: 75, marksMin: 40, assignmentCompletionMin: 60 },
  };
}

router.get(
  '/settings',
  asyncHandler(async (req, res) => {
    const settings = await getSettings({ fresh: true });
    res.json({ success: true, data: normalizeSettings(settings) });
  })
);

router.put(
  '/settings',
  requirePermission('settings.write'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(SETTINGS_RULES, req.body, { partial: true });
    if (!Object.keys(payload).length) throw ApiError.badRequest('No settings provided to update');
    if (payload.riskThresholds) {
      const t = payload.riskThresholds;
      const next = {};
      for (const [k, label] of [['attendanceMin', 'Attendance minimum'], ['marksMin', 'Marks minimum'], ['assignmentCompletionMin', 'Assignment completion minimum']]) {
        if (t[k] !== undefined) {
          const n = Number(t[k]);
          if (!Number.isFinite(n) || n < 0 || n > 100) throw ApiError.badRequest(`${label} must be between 0 and 100`);
          next[k] = n;
        }
      }
      payload.riskThresholds = next;
    }
    if (payload.gradingScale) {
      const seen = new Set();
      payload.gradingScale = payload.gradingScale.map((row, i) => {
        const min = Number(row?.min);
        const grade = String(row?.grade || '').trim();
        const points = Number(row?.points ?? 0);
        if (!grade) throw ApiError.badRequest(`Grading row ${i + 1}: grade is required`);
        if (!Number.isFinite(min) || min < 0 || min > 100) throw ApiError.badRequest(`Grading row ${i + 1}: minimum percentage must be 0–100`);
        if (seen.has(min)) throw ApiError.badRequest(`Grading row ${i + 1}: duplicate minimum percentage ${min}`);
        seen.add(min);
        return { min, grade, points: Number.isFinite(points) ? points : 0, description: String(row?.description || '') };
      });
    }
    const updated = await updateSettings(payload);
    await logAudit(req, { action: 'update', resource: 'settings', resourceId: updated._id, description: 'Institution settings updated', meta: { fields: Object.keys(payload) } });
    res.json({ success: true, data: normalizeSettings(updated) });
  })
);

router.get(
  '/roles',
  requirePermission('settings.read'),
  asyncHandler(async (req, res) => {
    res.json({
      success: true,
      items: ROLES.map((role) => ({ role, label: ROLE_LABELS[role] || role, permissions: permissionsFor(role) })),
    });
  })
);

/* ---------------------------------- audit logs --------------------------------- */

router.get(
  '/audit-logs',
  requirePermission('audit.read'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query);
    const filter = {};
    if (req.query.action) filter.action = String(req.query.action);
    if (req.query.resource) filter.resource = String(req.query.resource);
    if (req.query.role) filter.role = String(req.query.role);
    if (req.query.userId) filter.userId = String(req.query.userId);
    if (req.query.from || req.query.to) {
      const range = {};
      if (req.query.from) range.$gte = new Date(req.query.from).toISOString();
      if (req.query.to) {
        const to = new Date(req.query.to);
        to.setHours(23, 59, 59, 999);
        range.$lte = to.toISOString();
      }
      filter.createdAt = range;
    }
    const q = String(req.query.q || '').trim();
    if (q) {
      const rx = escapeRegex(q);
      filter.$or = [{ userName: { $regex: rx, $options: 'i' } }, { description: { $regex: rx, $options: 'i' } }, { resource: { $regex: rx, $options: 'i' } }];
    }
    const result = await db.paginate('auditLogs', filter, { page, limit, sort: { createdAt: -1 } });
    res.json({ success: true, ...result, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

/* ---------------------------------- system ------------------------------------ */

const COLLECTION_LIST = [
  'users', 'departments', 'courses', 'semesters', 'subjects', 'academicYears', 'students', 'faculty',
  'attendance', 'attendanceCorrections', 'assignments', 'submissions', 'examinations', 'results', 'timetables',
  'notices', 'notifications', 'grievances', 'companies', 'jobs', 'applications', 'certifications',
  'scholarships', 'scholarshipApplications', 'events', 'eventRegistrations', 'libraryBooks', 'libraryTransactions',
  'feeStructures', 'feeRecords', 'feedbacks', 'iqacRecords', 'aptitudeQuestions', 'quizAttempts', 'chatHistory', 'auditLogs',
];

router.get(
  '/system',
  requirePermission('settings.read'),
  asyncHandler(async (req, res) => {
    const counts = {};
    for (const coll of COLLECTION_LIST) {
      counts[coll] = await db.count(coll, {});
    }
    const info = db.storeInfo();
    res.json({
      success: true,
      data: {
        store: {
          mode: info.mode,
          mongodbConfigured: info.mongodbConfigured,
          connectionError: info.connectionError,
        },
        ai: { configured: Boolean(env.OPENAI_API_KEY || env.AI_API_KEY || env.OPENROUTER_API_KEY), provider: env.AI_PROVIDER || (env.OPENAI_API_KEY || env.AI_API_KEY ? 'openai' : 'none') },
        email: { configured: Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS) },
        node: process.version,
        uptimeSeconds: Math.round(process.uptime()),
        counts,
      },
    });
  })
);

/* ---------------------------------- backup ------------------------------------ */

const SENSITIVE_FIELDS = ['password', 'apiKey', 'token', 'secret'];

router.get(
  '/backup',
  requireRole('super_admin'),
  asyncHandler(async (req, res) => {
    const data = {};
    for (const coll of COLLECTION_LIST) {
      const rows = await db.find(coll, {});
      data[coll] = rows.map((row) => {
        const clean = { ...row };
        for (const f of SENSITIVE_FIELDS) delete clean[f];
        return clean;
      });
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = { generatedAt: new Date().toISOString(), institution: (await getSettings()).name, version: 1, collections: data };
    await logAudit(req, { action: 'backup', resource: 'system', description: 'Database backup exported' });
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="sms-backup-${stamp}.json"`);
    res.json(backup);
  })
);

/* --------------------------------- dashboard ---------------------------------- */

router.get(
  '/dashboard',
  requirePermission('analytics.read'),
  asyncHandler(async (req, res) => {
    const [students, faculty, departments, courses, users, attendance, grievances, jobs, applications, exams, results, notices, feeRecords, iqac] = await Promise.all([
      db.find('students', {}),
      db.find('faculty', {}),
      db.find('departments', {}),
      db.find('courses', {}),
      db.find('users', {}),
      db.find('attendance', {}),
      db.find('grievances', {}),
      db.find('jobs', {}),
      db.find('applications', {}),
      db.find('examinations', {}),
      db.find('results', {}),
      db.find('notices', {}),
      db.find('feeRecords', {}),
      db.find('iqacRecords', {}),
    ]);

    let conducted = 0;
    let attended = 0;
    for (const a of attendance) {
      const recs = Array.isArray(a.records) ? a.records : [];
      conducted += recs.length || Number(a.conducted || 0) || 0;
      attended += recs.filter((r) => r && (r.status === 'present' || r.status === 'late' || r.present === true)).length;
    }

    const activeStudents = students.filter((s) => s.status === 'active');
    const pendingGrievances = grievances.filter((g) => ['submitted', 'assigned', 'under_review'].includes(g.status));
    const pendingLeaves = await db.count('leaveRequests', { status: 'pending' });
    const pendingScholarships = await db.count('scholarshipApplications', { status: { $in: ['submitted', 'under_verification'] } });
    const selectedApps = applications.filter((a) => a.status === 'selected');
    const placedStudents = new Set(selectedApps.map((a) => String(a.studentId)));
    const deptStudents = departments.map((d) => ({
      departmentId: d._id,
      name: d.name,
      code: d.code,
      students: students.filter((s) => String(s.departmentId) === String(d._id)).length,
      faculty: faculty.filter((f) => String(f.departmentId) === String(d._id)).length,
      courses: courses.filter((c) => String(c.departmentId) === String(d._id)).length,
    }));
    const publishedResults = results.filter((r) => r.publishedAt);
    const avgMarks = publishedResults.length
      ? round(
          publishedResults.reduce((sum, r) => sum + (Number(r.maxMarks) > 0 ? (Number(r.marksObtained || 0) / Number(r.maxMarks)) * 100 : 0), 0) / publishedResults.length,
          2
        )
      : 0;
    const feeTotal = feeRecords.reduce((s, f) => s + (Number(f.totalAmount) || 0), 0);
    const feePaid = feeRecords.reduce((s, f) => s + (Number(f.paidAmount) || 0), 0);
    const rolesCount = {};
    for (const u of users) rolesCount[u.role] = (rolesCount[u.role] || 0) + 1;

    res.json({
      success: true,
      data: {
        stats: {
          totalStudents: students.length,
          activeStudents: activeStudents.length,
          totalFaculty: faculty.length,
          totalDepartments: departments.length,
          totalCourses: courses.length,
          totalUsers: users.length,
          totalNotices: notices.length,
          pendingGrievances: pendingGrievances.length,
          pendingLeaves,
          pendingScholarships,
          pendingRequests: pendingGrievances.length + pendingLeaves + pendingScholarships,
          overallAttendance: pct(attended, conducted),
          conductedLectures: conducted,
          placementRate: activeStudents.length ? round((placedStudents.size / activeStudents.length) * 100, 2) : 0,
          placedStudents: placedStudents.size,
          totalApplications: applications.length,
          selectedApplications: selectedApps.length,
          openJobs: jobs.filter((j) => j.status === 'open').length,
          examinations: exams.length,
          publishedResults: publishedResults.length,
          averageMarksPercent: avgMarks,
          feeCollectionRate: pct(feePaid, feeTotal),
          feeOutstanding: feeTotal - feePaid,
          iqacRecords: iqac.length,
          iqacVerified: iqac.filter((r) => r.status === 'verified').length,
        },
        departmentDistribution: deptStudents,
        rolesDistribution: Object.entries(rolesCount).map(([role, count]) => ({ role, label: ROLE_LABELS[role] || role, count })),
        grievancesByStatus: ['submitted', 'assigned', 'under_review', 'resolved', 'rejected'].map((status) => ({
          status,
          count: grievances.filter((g) => g.status === status).length,
        })),
      },
    });
  })
);

module.exports = router;
module.exports.COLLECTION_LIST = COLLECTION_LIST;
