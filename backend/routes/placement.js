// Placement & career management: companies, drives, applications, resume builder,
// skill-gap analysis, aptitude practice and placement analytics.
const express = require('express');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { asyncHandler, parsePagination, escapeRegex, round } = require('../utils/helpers');
const { validatePayload, str, num, id, date, enumOf } = require('../utils/validate');
const { authenticate, requirePermission, getProfile } = require('../middleware/auth');
const { getSettings } = require('../services/settings');
const { notify, notifyRole } = require('../services/notifications');
const { logAudit } = require('../services/audit');
const { sendPdf, pdfHeading } = require('../utils/exports');

const router = express.Router();
router.use(authenticate);

const APP_STATUSES = ['applied', 'shortlisted', 'interview', 'selected', 'rejected', 'withdrawn'];
const JOB_STATUSES = ['open', 'closed', 'completed', 'cancelled'];
const arrOfObject = (extra = {}) => ({ type: 'array', items: 'object', ...extra });
const arrOfString = (extra = {}) => ({ type: 'array', items: 'string', ...extra });

const COMPANY_RULES = {
  name: str({ required: true, maxLength: 160, label: 'Company name' }),
  industry: str({ maxLength: 120, label: 'Industry' }),
  website: str({ maxLength: 200, label: 'Website' }),
  hrName: str({ maxLength: 120, label: 'HR contact' }),
  hrEmail: str({ maxLength: 160, label: 'HR email' }),
  hrPhone: str({ maxLength: 30, label: 'HR phone' }),
  location: str({ maxLength: 120, label: 'Location' }),
  description: str({ maxLength: 2000, label: 'Description' }),
  status: enumOf(['active', 'blacklisted', 'inactive'], { label: 'Status' }),
};

const JOB_RULES = {
  companyId: id({ required: true, ref: 'companies', label: 'Company' }),
  title: str({ required: true, maxLength: 160, label: 'Job title' }),
  type: enumOf(['job', 'internship'], { label: 'Type' }),
  description: str({ maxLength: 4000, label: 'Description' }),
  role: str({ maxLength: 120, label: 'Role' }),
  location: str({ maxLength: 120, label: 'Location' }),
  package: str({ maxLength: 60, label: 'Package' }),
  stipend: str({ maxLength: 60, label: 'Stipend' }),
  openings: num({ min: 1, max: 10000, label: 'Openings' }),
  requirements: arrOfString({ maxItems: 40, label: 'Requirements' }),
  minCgpa: num({ min: 0, max: 10, label: 'Minimum CGPA' }),
  eligibleDepartments: { type: 'array', items: 'id', maxItems: 50, label: 'Eligible departments' },
  eligibleSemesters: arrOfString({ maxItems: 12, label: 'Eligible semesters' }),
  deadline: date({ required: true, label: 'Deadline' }),
  driveDate: date({ label: 'Drive date' }),
  status: enumOf(JOB_STATUSES, { label: 'Status' }),
};

const APP_POP = {
  studentId: { collection: 'students', select: ['name', 'studentId', 'rollNo', 'departmentId', 'courseId', 'semester', 'cgpa', 'skills', 'userId', 'email'] },
  jobId: { collection: 'jobs', select: ['title', 'type', 'companyId', 'package', 'stipend', 'location', 'deadline', 'driveDate', 'status', 'requirements'] },
};

const normaliseSkills = (list = []) => {
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const parts = String(raw || '').split(/[,\n;]/);
    for (const p of parts) {
      const s = p.trim();
      if (!s) continue;
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s.slice(0, 60));
      if (out.length >= 40) return out;
    }
  }
  return out;
};

const requirementSkills = (job) =>
  normaliseSkills(
    (Array.isArray(job.requirements) ? job.requirements : []).map((r) => (r && typeof r === 'object' ? r.skill || r.name || '' : r))
  );

const knowledgeBase = (skill) => {
  const s = skill.toLowerCase();
  if (/react|angular|vue|frontend|html|css|javascript|typescript/.test(s)) return 'Practice on small UI projects, learn state management and component testing.';
  if (/node|express|backend|api|java|spring|python|django|flask/.test(s)) return 'Build a REST API with authentication, validation and tests; deploy it publicly.';
  if (/sql|mongo|database|dbms/.test(s)) return 'Practise schema design, indexing and 30 query exercises on sample datasets.';
  if (/machine|ml|ai|data|pandas|numpy|tensorflow|pytorch/.test(s)) return 'Work through a dataset end-to-end: cleaning, modelling, evaluation and a short report.';
  if (/cloud|aws|azure|docker|kubernetes|devops|linux/.test(s)) return 'Containerise a small app, deploy it and document a CI/CD pipeline.';
  if (/communication|team|leadership|presentation|aptitude|problem.solving|dsa|algorithm/.test(s)) return 'Join mock interviews and solve timed aptitude/coding sets weekly.';
  return 'Take a structured course, then apply it in a portfolio project and record the outcome.';
};

function eligibilityReasons(student, job) {
  const reasons = [];
  if (job.minCgpa !== undefined && job.minCgpa !== null && job.minCgpa !== '' && Number(student.cgpa || 0) < Number(job.minCgpa)) {
    reasons.push(`Minimum CGPA ${job.minCgpa} required (yours: ${student.cgpa ?? 'not recorded'})`);
  }
  const depts = (Array.isArray(job.eligibleDepartments) ? job.eligibleDepartments : []).map(String);
  if (depts.length && !depts.includes(String(student.departmentId))) reasons.push('Your department is not eligible for this drive');
  const sems = (Array.isArray(job.eligibleSemesters) ? job.eligibleSemesters : []).map((s) => Number(s)).filter((n) => !Number.isNaN(n));
  if (sems.length && !sems.includes(Number(student.semester))) reasons.push(`Open to semester(s): ${sems.join(', ')}`);
  if (job.deadline && new Date(job.deadline).getTime() < Date.now()) reasons.push('Application deadline has passed');
  return reasons;
}

const parseMoney = (value) => {
  if (value === null || value === undefined) return null;
  const m = String(value).match(/(\d+(?:\.\d+)?)/);
  if (!m) return null;
  let n = Number(m[1]);
  if (/k/i.test(String(value)) && !/lpa|lac/i.test(String(value))) n /= 100;
  if (/^lpa|per annum|annum/i.test(String(value)) || /\blpa\b/i.test(String(value))) n = n * 100000;
  return n;
};

/* ----------------------------------- companies --------------------------------- */

router.get(
  '/companies',
  requirePermission('placements.read', 'placements.manage'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query);
    const filter = {};
    if (req.query.status) filter.status = String(req.query.status);
    const q = String(req.query.q || '').trim();
    if (q) filter.$or = [{ name: { $regex: escapeRegex(q), $options: 'i' } }, { industry: { $regex: escapeRegex(q), $options: 'i' } }, { location: { $regex: escapeRegex(q), $options: 'i' } }];
    const result = await db.paginate('companies', filter, { page, limit, sort: { name: 1 } });
    res.json({ success: true, ...result, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

router.post(
  '/companies',
  requirePermission('placements.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(COMPANY_RULES, req.body);
    const clash = await db.findOne('companies', { name: payload.name });
    if (clash) throw ApiError.conflict('A company with this name already exists');
    const doc = await db.insert('companies', { ...payload, status: payload.status || 'active' });
    await logAudit(req, { action: 'create', resource: 'company', resourceId: doc._id, description: `Company added: ${doc.name}` });
    res.status(201).json({ success: true, data: doc });
  })
);

router.patch(
  '/companies/:id',
  requirePermission('placements.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('companies', req.params.id);
    if (!existing) throw ApiError.notFound('Company not found');
    const payload = validatePayload(COMPANY_RULES, req.body, { partial: true });
    if (!Object.keys(payload).length) throw ApiError.badRequest('No fields provided to update');
    const updated = await db.updateById('companies', existing._id, payload);
    await logAudit(req, { action: 'update', resource: 'company', resourceId: existing._id, description: `Company updated: ${existing.name}` });
    res.json({ success: true, data: updated });
  })
);

router.delete(
  '/companies/:id',
  requirePermission('placements.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('companies', req.params.id);
    if (!existing) throw ApiError.notFound('Company not found');
    const jobs = await db.count('jobs', { companyId: existing._id });
    if (jobs > 0) throw ApiError.badRequest('Remove or reassign the company’s drives before deleting it');
    await db.deleteById('companies', existing._id);
    await logAudit(req, { action: 'delete', resource: 'company', resourceId: existing._id, description: `Company removed: ${existing.name}` });
    res.json({ success: true, message: 'Company deleted' });
  })
);

/* ------------------------------------- jobs ------------------------------------ */

router.get(
  '/jobs',
  requirePermission('placements.read', 'placements.manage'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query);
    const filter = {};
    if (req.query.type) filter.type = String(req.query.type);
    if (req.query.companyId) filter.companyId = String(req.query.companyId);
    if (req.query.status) filter.status = String(req.query.status);
    else if (req.user.role === 'student') filter.status = 'open';
    const q = String(req.query.q || '').trim();
    if (q) filter.$or = [{ title: { $regex: escapeRegex(q), $options: 'i' } }, { role: { $regex: escapeRegex(q), $options: 'i' } }, { location: { $regex: escapeRegex(q), $options: 'i' } }];
    const result = await db.paginate('jobs', filter, { page, limit, sort: { deadline: 1 } });
    await db.populate(result.items, { companyId: { collection: 'companies', select: ['name', 'industry', 'location', 'website', 'hrName', 'hrEmail'] }, postedBy: { collection: 'users', select: ['name'] } });
    let student = null;
    if (req.user.role === 'student') {
      student = (await getProfile(req)).student;
    }
    const apps = await db.find('applications', req.user.role === 'student' && student ? { studentId: student._id } : {});
    const appCount = new Map();
    const appliedSet = new Set();
    for (const a of apps) {
      appCount.set(String(a.jobId), (appCount.get(String(a.jobId)) || 0) + 1);
      if (student && String(a.studentId) === String(student._id)) appliedSet.add(String(a.jobId));
    }
    const items = result.items.map((j) => ({
      ...j,
      applicationCount: appCount.get(String(j._id)) || 0,
      applied: appliedSet.has(String(j._id)),
      eligibility: student ? { eligible: eligibilityReasons(student, j).length === 0, reasons: eligibilityReasons(student, j) } : null,
    }));
    res.json({ success: true, ...result, items, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

router.post(
  '/jobs',
  requirePermission('placements.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(JOB_RULES, req.body);
    const company = await db.findById('companies', payload.companyId);
    if (!company) throw ApiError.badRequest('Selected company not found');
    const doc = await db.insert('jobs', {
      ...payload,
      type: payload.type || 'job',
      requirements: normaliseSkills(payload.requirements || []),
      eligibleDepartments: payload.eligibleDepartments || [],
      eligibleSemesters: payload.eligibleSemesters || [],
      status: payload.status || 'open',
      postedBy: req.user._id,
    });
    await notifyRole('student', { title: `New ${doc.type}: ${doc.title}`, message: `${company.name} is hiring. Apply before ${new Date(doc.deadline).toISOString().slice(0, 10)}.`, type: 'placement', link: '/placement' });
    await logAudit(req, { action: 'create', resource: 'job', resourceId: doc._id, description: `${doc.type === 'internship' ? 'Internship' : 'Job'} posted: ${doc.title}` });
    res.status(201).json({ success: true, data: doc });
  })
);

router.patch(
  '/jobs/:id',
  requirePermission('placements.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('jobs', req.params.id);
    if (!existing) throw ApiError.notFound('Job drive not found');
    const payload = validatePayload(JOB_RULES, req.body, { partial: true });
    if (!Object.keys(payload).length) throw ApiError.badRequest('No fields provided to update');
    if (payload.requirements) payload.requirements = normaliseSkills(payload.requirements);
    const updated = await db.updateById('jobs', existing._id, payload);
    if (payload.status && payload.status !== existing.status) {
      await notifyRole('student', { title: `Drive update: ${existing.title}`, message: `Status changed to ${payload.status}.`, type: 'placement', link: '/placement' });
    }
    await logAudit(req, { action: 'update', resource: 'job', resourceId: existing._id, description: `Job updated: ${existing.title}` });
    res.json({ success: true, data: updated });
  })
);

router.delete(
  '/jobs/:id',
  requirePermission('placements.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('jobs', req.params.id);
    if (!existing) throw ApiError.notFound('Job drive not found');
    const apps = await db.count('applications', { jobId: existing._id });
    if (apps > 0) throw ApiError.badRequest('Applications exist for this drive. Close the drive instead of deleting it.');
    await db.deleteById('jobs', existing._id);
    await logAudit(req, { action: 'delete', resource: 'job', resourceId: existing._id, description: `Job removed: ${existing.title}` });
    res.json({ success: true, message: 'Job drive deleted' });
  })
);

/* ---------------------------------- applications -------------------------------- */

router.post(
  '/jobs/:id/apply',
  requirePermission('placements.apply'),
  asyncHandler(async (req, res) => {
    const { student } = await getProfile(req);
    if (!student) throw ApiError.forbidden('Only students with a profile can apply to drives');
    const payload = validatePayload({ coverNote: str({ maxLength: 1500, label: 'Cover note' }) }, req.body);
    const job = await db.findById('jobs', req.params.id);
    if (!job) throw ApiError.notFound('Job drive not found');
    if (job.status !== 'open') throw ApiError.badRequest('This drive is not accepting applications');
    const reasons = eligibilityReasons(student, job);
    if (reasons.length) throw ApiError.badRequest(reasons.join('. '));
    const dup = await db.findOne('applications', { jobId: job._id, studentId: student._id });
    if (dup) throw ApiError.conflict('You have already applied to this drive');
    const doc = await db.insert('applications', {
      jobId: job._id,
      studentId: student._id,
      status: 'applied',
      coverNote: payload.coverNote || '',
      resumeUrl: `/api/placement/resume?student=${student._id}`,
      timeline: [{ status: 'applied', at: new Date(), by: req.user._id, byName: req.user.name, note: 'Application submitted' }],
    });
    const company = await db.findById('companies', job.companyId);
    await notifyRole('placement_officer', { title: 'New placement application', message: `${student.name} applied for ${job.title}${company ? ` at ${company.name}` : ''}.`, type: 'placement', link: '/placement' });
    await notify(student.userId, { title: `Application received: ${job.title}`, message: `Your application was submitted successfully. Track its status in the Placement portal.`, type: 'placement', link: '/placement' });
    await logAudit(req, { action: 'create', resource: 'application', resourceId: doc._id, description: `Applied to ${job.title}` });
    res.status(201).json({ success: true, data: doc });
  })
);

router.get(
  '/applications',
  requirePermission('placements.read', 'placements.manage', 'placements.apply'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query);
    const filter = {};
    if (req.query.jobId) filter.jobId = String(req.query.jobId);
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.studentId) filter.studentId = String(req.query.studentId);
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student) return res.json({ success: true, items: [], total: 0, page, limit, pages: 1 });
      filter.studentId = student._id;
    }
    const result = await db.paginate('applications', filter, { page, limit, sort: { createdAt: -1 } });
    await db.populate(result.items, APP_POP);
    let items = result.items;
    if (req.query.companyId) {
      items = items.filter((a) => String(a.jobId?.companyId) === String(req.query.companyId));
    }
    const q = String(req.query.q || '').trim().toLowerCase();
    if (q) items = items.filter((a) => `${a.studentId?.name || ''} ${a.studentId?.studentId || ''} ${a.jobId?.title || ''}`.toLowerCase().includes(q));
    if (items.length) {
      const companyIds = [...new Set(items.map((a) => a.jobId?.companyId).filter(Boolean).map(String))];
      const companies = await db.find('companies', { _id: { $in: companyIds } });
      const cmap = new Map(companies.map((c) => [String(c._id), c]));
      items = items.map((a) => ({ ...a, company: a.jobId?.companyId ? cmap.get(String(a.jobId.companyId)) || null : null }));
    }
    res.json({ success: true, ...result, items, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

router.patch(
  '/applications/:id/status',
  requirePermission('placements.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(
      {
        status: enumOf(APP_STATUSES, { required: true, label: 'Status' }),
        note: str({ maxLength: 500, label: 'Note' }),
        interview: arrOfObject({ label: 'Interview' }),
      },
      { ...req.body, interview: req.body.interview && typeof req.body.interview === 'object' && !Array.isArray(req.body.interview) ? undefined : undefined }
    );
    const app = await db.findById('applications', req.params.id);
    if (!app) throw ApiError.notFound('Application not found');
    if (app.status === 'withdrawn') throw ApiError.badRequest('Withdrawn applications cannot be updated');
    const patch = { status: payload.status };
    if (req.body.interview && typeof req.body.interview === 'object' && !Array.isArray(req.body.interview)) {
      const iv = req.body.interview;
      const dateStr = iv.date ? new Date(iv.date) : null;
      if (iv.date && Number.isNaN(dateStr.getTime())) throw ApiError.badRequest('Interview date is invalid');
      patch.interview = {
        date: dateStr,
        mode: String(iv.mode || 'in-person').slice(0, 40),
        location: String(iv.location || '').slice(0, 160),
        notes: String(iv.notes || '').slice(0, 500),
        scheduledBy: req.user._id,
        scheduledAt: new Date(),
      };
      if (iv.date && payload.status === 'shortlisted') patch.status = 'interview';
    }
    if (payload.status === 'selected' || patch.status === 'selected') {
      // positioned check is advisory: warn when openings are full
      const job = await db.findById('jobs', app.jobId);
      if (job && job.openings) {
        const selectedCount = await db.count('applications', { jobId: app.jobId, status: 'selected', _id: { $ne: app._id } });
        if (selectedCount >= job.openings) {
          // still allow but record note
          payload.note = `${payload.note ? `${payload.note} ` : ''}(Note: openings of ${job.openings} already filled)`.trim();
        }
      }
    }
    const timeline = Array.isArray(app.timeline) ? [...app.timeline] : [];
    timeline.push({ status: patch.status, at: new Date(), by: req.user._id, byName: req.user.name, note: payload.note || '' });
    patch.timeline = timeline;
    const updated = await db.updateById('applications', app._id, patch);
    const job = await db.findById('jobs', patch.status ? app.jobId : null);
    await db.populate(updated, APP_POP);
    if (updated.studentId?.userId) {
      const when = updated.interview?.date ? ` Interview scheduled on ${new Date(updated.interview.date).toISOString().slice(0, 10)}${updated.interview.mode ? ` (${updated.interview.mode})` : ''}.` : '';
      await notify(updated.studentId.userId, {
        title: `Application update: ${updated.jobId?.title || 'Placement drive'}`,
        message: `Your application status changed to ${updated.status}.${when}${payload.note ? ` Note: ${payload.note}` : ''}`,
        type: 'placement',
        link: '/placement',
        sendEmail: true,
      });
    }
    await logAudit(req, { action: 'update', resource: 'application', resourceId: app._id, description: `Application moved to ${app.status} → ${updated.status}`, meta: { job: job?.title } });
    res.json({ success: true, data: updated });
  })
);

router.post(
  '/applications/:id/withdraw',
  requirePermission('placements.apply'),
  asyncHandler(async (req, res) => {
    const app = await db.findById('applications', req.params.id);
    if (!app) throw ApiError.notFound('Application not found');
    const { student } = await getProfile(req);
    if (!student || String(app.studentId) !== String(student._id)) throw ApiError.notFound('Application not found');
    if (['selected', 'withdrawn'].includes(app.status)) throw ApiError.badRequest(`Application is already ${app.status}`);
    const timeline = [...(app.timeline || []), { status: 'withdrawn', at: new Date(), by: req.user._id, byName: req.user.name, note: 'Withdrawn by student' }];
    const updated = await db.updateById('applications', app._id, { status: 'withdrawn', timeline });
    res.json({ success: true, data: updated });
  })
);

/* ------------------------------ career profile & resume ------------------------------ */

router.get(
  '/profile',
  requirePermission('placements.read', 'placements.apply'),
  asyncHandler(async (req, res) => {
    const { student } = await getProfile(req);
    if (!student) throw ApiError.notFound('Student profile not found');
    await db.populate(student, { departmentId: { collection: 'departments', select: ['name', 'code'] }, courseId: { collection: 'courses', select: ['name', 'code'] } });
    const apps = await db.count('applications', { studentId: student._id });
    const certs = await db.count('certifications', { studentId: student._id });
    res.json({ success: true, data: { student, stats: { applications: apps, certifications: certs, skills: (student.skills || []).length } } });
  })
);

router.patch(
  '/profile',
  requirePermission('placements.apply'),
  asyncHandler(async (req, res) => {
    const { student } = await getProfile(req);
    if (!student) throw ApiError.notFound('Student profile not found');
    const payload = validatePayload({ skills: { type: 'array', items: 'string', maxItems: 40, label: 'Skills' } }, req.body);
    const skills = normaliseSkills(payload.skills || []);
    const updated = await db.updateById('students', student._id, { skills });
    res.json({ success: true, data: { skills: updated.skills || [] } });
  })
);

router.get(
  '/resume',
  requirePermission('placements.read', 'placements.apply'),
  asyncHandler(async (req, res) => {
    let student;
    const targetId = req.query.student ? String(req.query.student) : null;
    if (targetId && ['super_admin', 'principal', 'placement_officer'].includes(req.user.role)) {
      student = await db.findById('students', targetId);
    } else {
      student = (await getProfile(req)).student || (targetId ? await db.findById('students', targetId).catch(() => null) : null);
    }
    if (!student) throw ApiError.notFound('Student not registered yet');
    const settings = await getSettings();
    await db.populate(student, { departmentId: { collection: 'departments', select: ['name'] }, courseId: { collection: 'courses', select: ['name'] } });
    const certs = await db.find('certifications', { studentId: student._id });
    const skills = Array.isArray(student.skills) ? student.skills : [];
    const filename = `resume-${student.studentId || 'student'}.pdf`;
    await sendPdf(res, filename, (doc) => {
      pdfHeading(doc, { title: student.name || 'Student Resume', subtitle: `${student.courseId?.name || ''} • Semester ${student.semester || '-'} • ${student.departmentId?.name || ''}`, institution: settings.institutionName });
      doc.fontSize(9).fillColor('#334155');
      doc.text(`Student ID: ${student.studentId || '-'}   Roll No: ${student.rollNo || '-'}   CGPA: ${student.cgpa ?? '-'}`);
      doc.text(`Email: ${student.email || '-'}   Phone: ${student.phone || student.mobile || '-'}   Location: ${[student.city, student.state].filter(Boolean).join(', ') || '-'}`);
      doc.moveDown(0.6);
      doc.fillColor('#14213D').font('Helvetica-Bold').fontSize(11).text('Career Objective');
      doc.font('Helvetica').fontSize(9.5).fillColor('#0F172A').text('Motivated student seeking internship and placement opportunities to apply academic learning to real-world challenges.', { width: 500 });
      doc.moveDown(0.4);
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#14213D').text('Skills');
      doc.font('Helvetica').fontSize(9.5).fillColor('#0F172A').text(skills.length ? skills.join(' • ') : 'Add your skills from the Placement career profile.', { width: 500 });
      doc.moveDown(0.4);
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#14213D').text('Achievements & Certifications');
      if (certs.length) {
        certs.slice(0, 12).forEach((c) => {
          doc.font('Helvetica').fontSize(9.5).fillColor('#0F172A').text(`• ${c.title}${c.issuer ? ` — ${c.issuer}` : ''}${c.date ? ` (${new Date(c.date).toISOString().slice(0, 10)})` : ''}`, { width: 500 });
        });
      } else {
        doc.font('Helvetica').fontSize(9.5).text('No achievements recorded yet.', { width: 500 });
      }
      doc.moveDown(0.4);
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#14213D').text('Academic Background');
      doc.font('Helvetica').fontSize(9.5).fillColor('#0F172A').text(`${student.courseId?.name || 'Programme'} — ${settings.institutionName || 'Institution'}, batch ${student.batch || student.admissionYear || '-'}, CGPA ${student.cgpa ?? '-'}`, { width: 500 });
      doc.moveDown(1);
      doc.fontSize(8).fillColor('#64748B').text('Generated by Smart Management System — Resume Builder', { align: 'center' });
    });
  })
);

router.get(
  '/skill-gap/:jobId',
  requirePermission('placements.apply', 'placements.read'),
  asyncHandler(async (req, res) => {
    const { student } = await getProfile(req);
    if (!student) throw ApiError.notFound('Student profile not found');
    const job = await db.findById('jobs', req.params.jobId);
    if (!job) throw ApiError.notFound('Job drive not found');
    await db.populate(job, { companyId: { collection: 'companies', select: ['name'] } });
    const mine = normaliseSkills(student.skills || []);
    const mineLower = mine.map((s) => s.toLowerCase());
    const required = requirementSkills(job);
    const matched = [];
    const missing = [];
    for (const reqSkill of required) {
      const rl = reqSkill.toLowerCase();
      const hit = mineLower.some((m) => m === rl || m.includes(rl) || rl.includes(m));
      if (hit) matched.push(reqSkill);
      else missing.push(reqSkill);
    }
    const matchPercent = required.length ? round((matched.length / required.length) * 100, 1) : 100;
    const roadmap = missing.map((skill, idx) => ({ step: idx + 1, skill, action: knowledgeBase(skill) }));
    const recommendations = required
      .map((r) => ({ skill: r, resource: knowledgeBase(r) }))
      .filter((r) => matched.includes(r.skill));
    res.json({ success: true, data: { job: { _id: job._id, title: job.title, company: job.companyId?.name || '' }, required, matched, missing, matchPercent, roadmap, recommendations } });
  })
);

/* ---------------------------------------------------------------------- aptitude */

router.get(
  '/aptitude/questions',
  requirePermission('placements.read', 'placements.apply', 'placements.manage'),
  asyncHandler(async (req, res) => {
    const count = Math.min(20, Math.max(1, Number(req.query.count) || 10));
    const filter = {};
    if (req.query.category) filter.category = String(req.query.category);
    if (req.query.difficulty) filter.difficulty = String(req.query.difficulty);
    const all = await db.find('aptitudeQuestions', filter);
    const shuffled = [...all].sort(() => Math.random() - 0.5).slice(0, count);
    res.json({
      success: true,
      data: shuffled.map((q) => ({ _id: q._id, question: q.question, options: q.options || [], category: q.category || 'General', difficulty: q.difficulty || 'medium' })),
      categories: [...new Set(all.map((q) => q.category || 'General'))],
    });
  })
);

router.post(
  '/aptitude/attempts',
  requirePermission('placements.read', 'placements.apply', 'placements.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(
      {
        category: str({ maxLength: 60, label: 'Category' }),
        durationSec: num({ min: 0, max: 7200, label: 'Duration' }),
        answers: { type: 'array', items: 'object', required: true, maxItems: 50, label: 'Answers' },
      },
      req.body
    );
    const answers = [];
    let score = 0;
    for (const a of payload.answers) {
      const qid = String(a.questionId || '');
      // eslint-disable-next-line no-await-in-loop
      const q = await db.findById('aptitudeQuestions', qid);
      if (!q) continue;
      const selectedIndex = Number.isInteger(Number(a.selectedIndex)) ? Number(a.selectedIndex) : -1;
      const correct = selectedIndex === Number(q.correctIndex);
      if (correct) score += 1;
      answers.push({ questionId: q._id, selectedIndex, correct, correctIndex: q.correctIndex, explanation: q.explanation || '' });
    }
    if (!answers.length) throw ApiError.badRequest('No valid questions were submitted');
    const attempt = await db.insert('quizAttempts', {
      userId: req.user._id,
      category: payload.category || 'General',
      score,
      total: answers.length,
      answers,
      durationSec: payload.durationSec || 0,
    });
    res.status(201).json({ success: true, data: { attemptId: attempt._id, score, total: answers.length, percentage: round((score / answers.length) * 100, 1), answers } });
  })
);

router.get(
  '/aptitude/attempts',
  requirePermission('placements.read', 'placements.apply', 'placements.manage'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query);
    const filter = req.query.all === '1' && ['placement_officer', 'principal', 'super_admin'].includes(req.user.role) ? {} : { userId: req.user._id };
    const result = await db.paginate('quizAttempts', filter, { page, limit, sort: { createdAt: -1 } });
    res.json({ success: true, ...result, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

/* ------------------------------------- stats ------------------------------------ */

router.get(
  '/stats/overview',
  requirePermission('placements.read', 'placements.manage'),
  asyncHandler(async (req, res) => {
    const [companies, jobs, applications, students, departments] = await Promise.all([
      db.find('companies', {}),
      db.find('jobs', {}),
      db.find('applications', {}),
      db.find('students', {}),
      db.find('departments', {}),
    ]);
    const deptName = new Map(departments.map((d) => [String(d._id), d.name]));
    const studentById = new Map(students.map((s) => [String(s._id), s]));
    const companyById = new Map(companies.map((c) => [String(c._id), c]));
    const jobById = new Map(jobs.map((j) => [String(j._id), j]));
    const byStatus = {};
    for (const s of APP_STATUSES) byStatus[s] = 0;
    for (const a of applications) byStatus[a.status] = (byStatus[a.status] || 0) + 1;
    const selected = applications.filter((a) => a.status === 'selected');
    const placedStudents = new Set(selected.map((a) => String(a.studentId)));
    const packages = [];
    const topRecruiters = new Map();
    const byDepartment = {};
    for (const s of students) {
      const dn = deptName.get(String(s.departmentId)) || 'Unassigned';
      if (!byDepartment[dn]) byDepartment[dn] = { total: 0, placed: 0 };
      byDepartment[dn].total += 1;
    }
    for (const a of selected) {
      const st = studentById.get(String(a.studentId));
      if (st) {
        const dn = deptName.get(String(st.departmentId)) || 'Unassigned';
        if (byDepartment[dn]) byDepartment[dn].placed += 1;
      }
      const job = jobById.get(String(a.jobId));
      const company = job ? companyById.get(String(job.companyId)) : null;
      if (company) topRecruiters.set(company.name, (topRecruiters.get(company.name) || 0) + 1);
      const pkg = parseMoney(job?.package);
      if (pkg) packages.push({ pkg, company: company?.name || '', title: job?.title || '', student: st?.name || '' });
    }
    const avgPackage = packages.length ? Math.round(packages.reduce((s, p) => s + p.pkg, 0) / packages.length) : 0;
    const highest = packages.length ? packages.reduce((best, p) => (p.pkg > best.pkg ? p : best), packages[0]) : null;
    const placementRate = students.length ? round((placedStudents.size / students.length) * 100, 1) : 0;
    res.json({
      success: true,
      data: {
        companies: companies.length,
        activeCompanies: companies.filter((c) => c.status === 'active').length,
        jobs: jobs.length,
        openJobs: jobs.filter((j) => j.status === 'open').length,
        internships: jobs.filter((j) => j.type === 'internship').length,
        applications: applications.length,
        byStatus,
        placedStudents: placedStudents.size,
        placementRate,
        totalStudents: students.length,
        avgPackage: avgPackage ? `₹${(avgPackage / 100000).toFixed(1)} LPA` : null,
        avgPackageValue: avgPackage || null,
        highestPackage: highest ? { value: `₹${(highest.pkg / 100000).toFixed(1)} LPA`, company: highest.company, student: highest.student, title: highest.title } : null,
        topRecruiters: [...topRecruiters.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([name, offers]) => ({ name, offers })),
        byDepartment,
      },
    });
  })
);

module.exports = router;
