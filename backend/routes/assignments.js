// Assignment lifecycle: create → submit (with files) → evaluate / reject → feedback.
const express = require('express');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { asyncHandler, parsePagination, addDays, round } = require('../utils/helpers');
const { validatePayload, str, num, id, date, enumOf } = require('../utils/validate');
const { requirePermission, getProfile } = require('../middleware/auth');
const { upload, describeUploaded } = require('../middleware/upload');
const { logAudit } = require('../services/audit');
const { notify, notifyMany } = require('../services/notifications');

const router = express.Router();
const isAdmin = (u) => ['super_admin', 'principal'].includes(u.role);

const ASSIGNMENT_RULES = {
  title: str({ required: true, minLength: 3, maxLength: 160 }),
  description: str({ maxLength: 4000 }),
  subjectId: id({ required: true }),
  section: str({ maxLength: 8 }),
  dueDate: date({ required: true }),
  maxMarks: num({ min: 1, max: 500 }),
  status: enumOf(['active', 'closed', 'draft']),
  attachments: { type: 'array', items: 'object' },
};

async function facultyOf(req) {
  const { faculty } = await getProfile(req);
  return faculty;
}

function studentScope(student) {
  const base = { courseId: student.courseId, semester: student.semester, status: 'active' };
  if (student.section) base.section = student.section;
  return base;
}

async function decorateAssignments(docs) {
  await db.populate(docs, {
    subjectId: { collection: 'subjects', select: ['name', 'code', 'semester'] },
    facultyId: { collection: 'faculty', select: ['employeeId', 'designation', 'userId'] },
    departmentId: { collection: 'departments', select: ['name', 'code'] },
  });
  const facs = (Array.isArray(docs) ? docs : [docs]).filter(Boolean).map((d) => d.faculty).filter(Boolean);
  if (facs.length) await db.populate(facs, { userId: { collection: 'users', select: ['name'] } });
  for (const d of Array.isArray(docs) ? docs : [docs]) {
    if (!d) continue;
    d.subjectName = d.subject?.name || '';
    d.subjectCode = d.subject?.code || '';
    d.facultyName = d.faculty?.user?.name || '';
    d.departmentName = d.department?.name || '';
  }
  return docs;
}

async function assignmentView(assignment, req) {
  await decorateAssignments(assignment);
  const submissions = await db.find('submissions', { assignmentId: assignment._id });
  const evaluated = submissions.filter((s) => s.status === 'evaluated');
  assignment.stats = {
    total: submissions.filter((s) => s.status !== 'draft').length,
    submitted: submissions.filter((s) => s.status === 'submitted' || s.status === 'late').length,
    evaluated: evaluated.length,
    late: submissions.filter((s) => s.status === 'late').length,
    rejected: submissions.filter((s) => s.status === 'rejected').length,
    pending: submissions.filter((s) => s.status === 'pending').length,
    averageMarks: evaluated.length ? round(evaluated.reduce((sum, s) => sum + (Number(s.marks) || 0), 0) / evaluated.length, 2) : null,
  };
  assignment.submissions = submissions;
  return assignment;
}

/* ---------------------------------- List ---------------------------------- */
router.get(
  '/assignments',
  requirePermission('assignments.read'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query, 12);
    const filter = {};
    let student = null;
    const faculty = await facultyOf(req);
    if (req.user.role === 'student') {
      const profile = await getProfile(req);
      student = profile.student;
      if (!student) return res.json({ success: true, data: [], meta: { total: 0, page, limit, pages: 0 } });
      Object.assign(filter, studentScope(student));
    } else if (req.user.role === 'faculty') {
      if (req.query.scope === 'all') {
        // faculty can browse every assignment in their subjects
        const subs = await db.find('subjects', { facultyId: faculty?._id || '__none__' }, { select: '_id' });
        filter.subjectId = { $in: subs.map((s) => s._id) };
      } else {
        filter.facultyId = faculty?._id || '__none__';
      }
    } else if (req.user.role === 'hod' && req.user.departmentId) {
      filter.departmentId = req.user.departmentId;
      if (req.query.mine === 'true' && faculty) filter.facultyId = faculty._id;
    } else if (req.query.departmentId) filter.departmentId = String(req.query.departmentId);
    if (req.query.subjectId) filter.subjectId = String(req.query.subjectId);
    if (req.query.semester) filter.semester = Number(req.query.semester);
    if (req.query.status) filter.status = String(req.query.status);
    const q = String(req.query.q || '').trim();
    if (q) filter.title = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    const result = await db.paginate('assignments', filter, { page, limit, sort: { dueDate: 1, createdAt: -1 } });
    await decorateAssignments(result.items);
    const allSubs = await db.find('submissions', { assignmentId: { $in: result.items.map((a) => a._id) } });
    for (const a of result.items) {
      const mine = student ? allSubs.find((s) => String(s.assignmentId) === String(a._id) && String(s.studentId) === String(student._id)) : null;
      if (student) {
        const overdue = new Date(a.dueDate) < new Date();
        a.mySubmission = mine ? { ...mine } : null;
        a.myStatus = mine?.status || (overdue ? 'missing' : 'pending');
        a.daysLeft = Math.ceil((new Date(a.dueDate).getTime() - Date.now()) / 86400000);
      } else {
        const subs = allSubs.filter((s) => String(s.assignmentId) === String(a._id));
        a.stats = {
          submitted: subs.filter((s) => s.status !== 'pending').length,
          evaluated: subs.filter((s) => s.status === 'evaluated').length,
          late: subs.filter((s) => s.status === 'late').length,
          rejected: subs.filter((s) => s.status === 'rejected').length,
        };
      }
    }
    res.json({ success: true, data: result.items, meta: { total: result.total, page: result.page, limit: result.limit, pages: result.pages } });
  })
);

/* ---------------------------------- Create ---------------------------------- */
router.post(
  '/assignments',
  requirePermission('assignments.write'),
  upload.array('files', 4),
  asyncHandler(async (req, res) => {
    const body = { ...req.body };
    if (typeof body.maxMarks === 'string') body.maxMarks = Number(body.maxMarks) || undefined;
    const payload = validatePayload(ASSIGNMENT_RULES, body);
    const subject = await db.findById('subjects', payload.subjectId);
    if (!subject) throw ApiError.badRequest('Subject not found');
    const faculty = await facultyOf(req);
    if (req.user.role === 'faculty') {
      if (!faculty) throw ApiError.forbidden('Your account is not linked to a faculty profile');
      if (String(subject.facultyId) !== String(faculty._id)) throw ApiError.forbidden('You can only create assignments for subjects allocated to you');
    } else if (req.user.role === 'hod' && req.user.departmentId && String(subject.departmentId) !== String(req.user.departmentId)) {
      throw ApiError.forbidden('This subject belongs to another department');
    }
    const attachments = [...(payload.attachments || []), ...describeUploaded(req.files || [])];
    const assignment = await db.insert('assignments', {
      title: payload.title,
      description: payload.description || '',
      subjectId: subject._id,
      departmentId: subject.departmentId,
      courseId: subject.courseId,
      semester: subject.semester,
      section: payload.section || '',
      facultyId: faculty?._id || subject.facultyId || null,
      dueDate: payload.dueDate,
      maxMarks: payload.maxMarks || 20,
      attachments,
      status: payload.status || 'active',
      createdBy: req.user._id,
    });
    // Notify all eligible students.
    if (assignment.status === 'active') {
      const fields = { departmentId: subject.departmentId, courseId: subject.courseId, semester: subject.semester, status: 'active' };
      if (assignment.section) fields.section = assignment.section;
      const students = await db.find('students', fields);
      const userIds = students.map((s) => s.userId).filter(Boolean).filter((u) => u !== req.user._id);
      await notifyMany(userIds, {
        title: `New assignment: ${assignment.title}`,
        message: `${subject.name} (${subject.code}) — due ${new Date(assignment.dueDate).toLocaleString()}. Max marks: ${assignment.maxMarks}.`,
        type: 'assignment',
        link: `/assignments/${assignment._id}`,
      });
      assignment.notified = userIds.length;
    }
    await logAudit(req, { action: 'create', resource: 'Assignment', resourceId: assignment._id, description: `Created assignment "${assignment.title}" for ${subject.code}` });
    await decorateAssignments(assignment);
    res.status(201).json({ success: true, data: assignment, message: 'Assignment created and students notified' });
  })
);

/* ---------------------------------- Detail ---------------------------------- */
router.get(
  '/assignments/:id',
  requirePermission('assignments.read'),
  asyncHandler(async (req, res) => {
    const assignment = await db.findById('assignments', req.params.id);
    if (!assignment) throw ApiError.notFound('Assignment not found');
    const isStaff = ['super_admin', 'principal', 'hod', 'faculty'].includes(req.user.role);
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student) throw ApiError.forbidden();
      if (String(student.courseId) !== String(assignment.courseId) || Number(student.semester) !== Number(assignment.semester)) {
        throw ApiError.forbidden('This assignment is not part of your class');
      }
      if (assignment.section && student.section && assignment.section !== student.section) throw ApiError.forbidden('This assignment is for another section');
      await assignmentView(assignment, req);
      assignment.submissions = (assignment.submissions || []).filter((s) => String(s.studentId) === String(student._id));
      assignment.stats = undefined;
    } else if (req.user.role === 'hod' && req.user.departmentId && String(assignment.departmentId) !== String(req.user.departmentId)) {
      throw ApiError.forbidden('This assignment belongs to another department');
    } else if (!isStaff) {
      throw ApiError.forbidden();
    } else {
      const faculty = await facultyOf(req);
      const owns = faculty && String(assignment.facultyId) === String(faculty._id);
      if (req.user.role === 'faculty' && !owns) throw ApiError.forbidden('You can only view assignments you created');
    }
    await decorateAssignments(assignment);
    // Attach student details for staff views.
    const subs = assignment.submissions || [];
    if (subs.length) {
      const sts = await db.find('students', { _id: { $in: [...new Set(subs.map((s) => s.studentId))] } });
      await db.populate(sts, { userId: { collection: 'users', select: ['name', 'email'] } });
      const map = new Map(sts.map((s) => [String(s._id), s]));
      for (const s of subs) {
        const st = map.get(String(s.studentId));
        s.studentName = st?.user?.name || '';
        s.studentCode = st?.studentId || '';
        s.section = st?.section || '';
      }
    }
    res.json({ success: true, data: assignment });
  })
);

/* ---------------------------------- Update / delete ---------------------------------- */
async function loadOwnedAssignment(req) {
  const assignment = await db.findById('assignments', req.params.id);
  if (!assignment) throw ApiError.notFound('Assignment not found');
  if (req.user.role === 'faculty') {
    const faculty = await facultyOf(req);
    if (!faculty || String(assignment.facultyId) !== String(faculty._id)) throw ApiError.forbidden('You can only modify assignments you created');
  } else if (req.user.role === 'hod' && req.user.departmentId && String(assignment.departmentId) !== String(req.user.departmentId)) {
    throw ApiError.forbidden('This assignment belongs to another department');
  } else if (!isAdmin(req.user) && req.user.role !== 'hod') {
    throw ApiError.forbidden();
  }
  return assignment;
}

router.patch(
  '/assignments/:id',
  requirePermission('assignments.write'),
  upload.array('files', 4),
  asyncHandler(async (req, res) => {
    const assignment = await loadOwnedAssignment(req);
    const body = { ...req.body };
    if (typeof body.maxMarks === 'string') body.maxMarks = Number(body.maxMarks) || undefined;
    const payload = validatePayload(ASSIGNMENT_RULES, body, { partial: true });
    if (payload.dueDate && assignment.dueDate && new Date(payload.dueDate).getTime() !== new Date(assignment.dueDate).getTime()) {
      const subsCount = await db.count('submissions', { assignmentId: assignment._id, status: { $in: ['submitted', 'late', 'evaluated'] } });
      if (subsCount > 0) throw ApiError.conflict('Deadline cannot be changed after students have started submitting');
    }
    if (payload.maxMarks && payload.maxMarks < (assignment.maxMarks || 0)) {
      const maxAwarded = (await db.find('submissions', { assignmentId: assignment._id, status: 'evaluated' })).reduce((m, s) => Math.max(m, Number(s.marks) || 0), 0);
      if (payload.maxMarks < maxAwarded) throw ApiError.conflict('Max marks cannot be lower than marks already awarded');
    }
    const attachments = [...(assignment.attachments || []), ...describeUploaded(req.files || [])];
    const updated = await db.updateById('assignments', assignment._id, { ...payload, attachments });
    await logAudit(req, { action: 'update', resource: 'Assignment', resourceId: assignment._id, description: `Updated assignment "${updated.title}"` });
    await decorateAssignments(updated);
    res.json({ success: true, data: updated, message: 'Assignment updated' });
  })
);

router.delete(
  '/assignments/:id',
  requirePermission('assignments.write'),
  asyncHandler(async (req, res) => {
    const assignment = await loadOwnedAssignment(req);
    const evaluated = await db.count('submissions', { assignmentId: assignment._id, status: 'evaluated' });
    if (evaluated > 0 && !isAdmin(req.user)) throw ApiError.conflict('This assignment already has evaluated submissions. Ask an administrator to remove it.');
    const subs = await db.find('submissions', { assignmentId: assignment._id });
    for (const s of subs) await db.deleteById('submissions', s._id);
    await db.deleteById('assignments', assignment._id);
    await logAudit(req, { action: 'delete', resource: 'Assignment', resourceId: assignment._id, description: `Deleted assignment "${assignment.title}"` });
    res.json({ success: true, message: 'Assignment deleted' });
  })
);

/* ---------------------------------- Student submission ---------------------------------- */
router.post(
  '/assignments/:id/submit',
  requirePermission('assignments.submit'),
  upload.array('files', 3),
  asyncHandler(async (req, res) => {
    if (req.user.role !== 'student') throw ApiError.forbidden('Only students can submit assignments');
    const assignment = await db.findById('assignments', req.params.id);
    if (!assignment) throw ApiError.notFound('Assignment not found');
    if (assignment.status !== 'active') throw ApiError.conflict('This assignment is closed and no longer accepts submissions');
    const { student } = await getProfile(req);
    if (!student) throw ApiError.notFound('Student profile not found');
    if (String(student.courseId) !== String(assignment.courseId) || Number(student.semester) !== Number(assignment.semester)) {
      throw ApiError.forbidden('This assignment is not part of your class');
    }
    if (assignment.section && student.section && assignment.section !== student.section) throw ApiError.forbidden('This assignment is for another section');
    const payload = validatePayload({ textAnswer: str({ maxLength: 8000 }) }, req.body);
    const files = describeUploaded(req.files || []);
    if (!files.length && !(payload.textAnswer || '').trim()) throw ApiError.badRequest('Attach a file or write an answer before submitting');

    const existing = await db.findOne('submissions', { assignmentId: assignment._id, studentId: student._id });
    if (existing?.status === 'evaluated') throw ApiError.conflict('Your submission has already been evaluated and cannot be changed');
    const now = new Date();
    const due = new Date(assignment.dueDate);
    const lateDays = now > due ? Math.max(1, Math.ceil((now - due) / 86400000)) : 0;
    const status = lateDays > 0 ? 'late' : 'submitted';
    const data = {
      assignmentId: assignment._id,
      studentId: student._id,
      submittedAt: now,
      textAnswer: payload.textAnswer || '',
      files: [...(existing?.files || []), ...files].slice(-6),
      status,
      lateByDays: lateDays,
      marks: null,
      feedback: '',
    };
    const submission = existing ? await db.updateById('submissions', existing._id, data) : await db.insert('submissions', data);
    const faculty = assignment.facultyId ? await db.findById('faculty', assignment.facultyId) : null;
    if (faculty?.userId) {
      await notify(faculty.userId, {
        title: status === 'late' ? 'Late assignment submission' : 'Assignment submitted',
        message: `${req.user.name} (${student.studentId}) ${status === 'late' ? `submitted late (${lateDays} day${lateDays > 1 ? 's' : ''})` : 'submitted'} "${assignment.title}".`,
        type: status === 'late' ? 'warning' : 'info',
        link: `/assignments/${assignment._id}`,
      });
    }
    await logAudit(req, { action: 'submit', resource: 'Submission', resourceId: submission._id, description: `Submitted assignment "${assignment.title}"${lateDays ? ` (late ${lateDays}d)` : ''}` });
    res.status(201).json({ success: true, data: submission, message: lateDays ? `Submitted late by ${lateDays} day(s)` : 'Assignment submitted successfully' });
  })
);

/* ---------------------------------- Faculty evaluation ---------------------------------- */
router.get(
  '/assignments/:id/submissions',
  requirePermission('assignments.read'),
  asyncHandler(async (req, res) => {
    const assignment = await loadOwnedAssignment(req);
    await decorateAssignments(assignment);
    const fields = { courseId: assignment.courseId, semester: assignment.semester, status: 'active' };
    if (assignment.section) fields.section = assignment.section;
    let students = await db.find('students', fields);
    if (req.query.departmentId) students = students.filter((s) => String(s.departmentId) === String(req.query.departmentId));
    await db.populate(students, { userId: { collection: 'users', select: ['name', 'email'] } });
    const subs = await db.find('submissions', { assignmentId: assignment._id });
    const map = new Map(subs.map((s) => [String(s.studentId), s]));
    const rows = students.map((s) => {
      const sub = map.get(String(s._id));
      return {
        studentId: s._id,
        studentCode: s.studentId,
        name: s.user?.name || s.studentId,
        email: s.user?.email || '',
        submissionId: sub?._id || null,
        status: sub?.status || 'pending',
        submittedAt: sub?.submittedAt || null,
        lateByDays: sub?.lateByDays || 0,
        marks: sub?.marks ?? null,
        feedback: sub?.feedback || '',
        textAnswer: sub?.textAnswer || '',
        files: sub?.files || [],
        evaluatedAt: sub?.evaluatedAt || null,
      };
    });
    const order = { submitted: 0, late: 1, evaluated: 2, rejected: 3, pending: 4 };
    rows.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));
    res.json({ success: true, data: { assignment: { _id: assignment._id, title: assignment.title, maxMarks: assignment.maxMarks, dueDate: assignment.dueDate, subjectName: assignment.subjectName, subjectCode: assignment.subjectCode }, rows } });
  })
);

async function loadSubmissionForEvaluation(req) {
  const assignment = await loadOwnedAssignment(req);
  const sub = await db.findById('submissions', req.params.submissionId);
  if (!sub || String(sub.assignmentId) !== String(assignment._id)) throw ApiError.notFound('Submission not found');
  return { assignment, sub };
}

router.patch(
  '/assignments/:id/submissions/:submissionId/evaluate',
  requirePermission('assignments.evaluate'),
  asyncHandler(async (req, res) => {
    const { assignment, sub } = await loadSubmissionForEvaluation(req);
    if (!['submitted', 'late', 'rejected'].includes(sub.status)) throw ApiError.conflict('Only submitted or rejected submissions can be evaluated');
    const payload = validatePayload(
      { marks: num({ required: true, min: 0, max: assignment.maxMarks, label: 'Marks' }), feedback: str({ maxLength: 1500 }) },
      req.body
    );
    if (payload.marks > assignment.maxMarks) throw ApiError.badRequest(`Marks cannot exceed the maximum of ${assignment.maxMarks}`);
    const faculty = await facultyOf(req);
    const updated = await db.updateById('submissions', sub._id, {
      marks: payload.marks,
      feedback: payload.feedback || '',
      status: 'evaluated',
      evaluatedBy: faculty?._id || null,
      evaluatedAt: new Date(),
    });
    const student = await db.findById('students', sub.studentId);
    if (student?.userId) {
      await notify(student.userId, {
        title: 'Assignment evaluated',
        message: `"${assignment.title}" has been evaluated. Marks: ${payload.marks}/${assignment.maxMarks}.${payload.feedback ? ` Feedback: ${payload.feedback.slice(0, 160)}` : ''}`,
        type: 'success',
        link: `/assignments/${assignment._id}`,
      });
    }
    await logAudit(req, { action: 'evaluate', resource: 'Submission', resourceId: sub._id, description: `Evaluated submission for "${assignment.title}" — ${payload.marks}/${assignment.maxMarks}` });
    res.json({ success: true, data: updated, message: 'Submission evaluated' });
  })
);

router.patch(
  '/assignments/:id/submissions/:submissionId/reject',
  requirePermission('assignments.evaluate'),
  asyncHandler(async (req, res) => {
    const { assignment, sub } = await loadSubmissionForEvaluation(req);
    if (!['submitted', 'late'].includes(sub.status)) throw ApiError.conflict('Only new submissions can be rejected');
    const payload = validatePayload({ feedback: str({ required: true, minLength: 3, maxLength: 1500, label: 'Reason' }) }, req.body);
    const updated = await db.updateById('submissions', sub._id, { status: 'rejected', feedback: payload.feedback, marks: null, evaluatedAt: null });
    const student = await db.findById('students', sub.studentId);
    if (student?.userId) {
      await notify(student.userId, {
        title: 'Assignment submission rejected',
        message: `Your submission for "${assignment.title}" was rejected. Reason: ${payload.feedback}`,
        type: 'danger',
        link: `/assignments/${assignment._id}`,
      });
    }
    await logAudit(req, { action: 'reject', resource: 'Submission', resourceId: sub._id, description: `Rejected submission for "${assignment.title}"` });
    res.json({ success: true, data: updated, message: 'Submission rejected' });
  })
);

module.exports = router;
module.exports.decorateAssignments = decorateAssignments;
