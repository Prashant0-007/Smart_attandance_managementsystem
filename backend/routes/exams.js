// Examination scheduling, marks entry, verification, publication and analysis.
const express = require('express');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { asyncHandler, parsePagination, round } = require('../utils/helpers');
const { validatePayload, str, num, id, date, bool, enumOf } = require('../utils/validate');
const { requirePermission, getProfile } = require('../middleware/auth');
const { logAudit } = require('../services/audit');
const { notifyRole, notifyMany, notify } = require('../services/notifications');
const { getSettings, gradeFor } = require('../services/settings');
const { query } = require('../db');

const router = express.Router();

const ADMIN_ROLES = ['super_admin', 'principal'];
const isAdmin = (u) => ADMIN_ROLES.includes(u.role);

const EXAM_POPULATE = {
  departmentId: { collection: 'departments', select: ['name', 'code'] },
  courseId: { collection: 'courses', select: ['name', 'code'] },
  academicYearId: { collection: 'academicYears', select: ['name'] },
};

const RESULT_POPULATE = {
  studentId: { collection: 'students', select: ['studentId', 'rollNo', 'name', 'departmentId', 'courseId', 'semester', 'section'] },
  subjectId: { collection: 'subjects', select: ['name', 'code', 'credits', 'semester'] },
  examinationId: { collection: 'examinations', select: ['name', 'type', 'semester', 'published', 'status'] },
};

const examRules = {
  name: str({ required: true, maxLength: 120, label: 'Exam name' }),
  type: enumOf(['internal', 'semester', 'practical', 'model'], { default: 'internal', label: 'Exam type' }),
  departmentId: id({ optional: true, ref: 'departments', label: 'Department' }),
  courseId: id({ optional: true, ref: 'courses', label: 'Course' }),
  semester: num({ required: true, min: 1, max: 12, label: 'Semester' }),
  academicYearId: id({ optional: true, ref: 'academicYears', label: 'Academic year' }),
  startDate: date({ optional: true, label: 'Start date' }),
  endDate: date({ optional: true, label: 'End date' }),
  schedule: { type: 'array', items: 'object', maxItems: 40, label: 'Schedule' },
  status: enumOf(['scheduled', 'ongoing', 'completed', 'cancelled'], { default: 'scheduled' }),
};

function validateSchedule(schedule, errors) {
  if (!Array.isArray(schedule)) return [];
  const out = [];
  for (const [i, slot] of schedule.entries()) {
    if (!slot || typeof slot !== 'object') {
      errors.push({ field: `schedule.${i}`, message: 'Invalid schedule entry' });
      continue;
    }
    const item = {
      subjectId: String(slot.subjectId || ''),
      date: slot.date ? new Date(slot.date) : null,
      startTime: String(slot.startTime || ''),
      endTime: String(slot.endTime || ''),
      room: String(slot.room || '').slice(0, 40),
      maxMarks: Number(slot.maxMarks) || 100,
      passMarks: Number(slot.passMarks) || 40,
    };
    if (!/^[a-zA-Z0-9_-]{3,64}$/.test(item.subjectId)) errors.push({ field: `schedule.${i}.subjectId`, message: 'Subject is required' });
    if (!item.date || Number.isNaN(item.date.getTime())) errors.push({ field: `schedule.${i}.date`, message: 'Valid exam date is required' });
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(item.startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(item.endTime)) {
      errors.push({ field: `schedule.${i}.time`, message: 'Start and end times must be HH:MM' });
    } else if (item.startTime >= item.endTime) {
      errors.push({ field: `schedule.${i}.time`, message: 'End time must be after start time' });
    }
    if (item.maxMarks <= 0 || item.maxMarks > 1000) errors.push({ field: `schedule.${i}.maxMarks`, message: 'Max marks must be between 1 and 1000' });
    if (item.passMarks < 0 || item.passMarks > item.maxMarks) errors.push({ field: `schedule.${i}.passMarks`, message: 'Pass marks cannot exceed max marks' });
    out.push(item);
  }
  // Duplicate subject slots are not useful
  const seen = new Set();
  for (const item of out) {
    if (seen.has(item.subjectId)) errors.push({ field: 'schedule', message: 'Each subject can appear only once in the schedule' });
    seen.add(item.subjectId);
  }
  return out;
}

/* ------------------------------- examinations ------------------------------ */

router.get(
  '/examinations',
  requirePermission('exams.read'),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = {};
    if (req.query.departmentId) filter.departmentId = String(req.query.departmentId);
    if (req.query.semester) filter.semester = Number(req.query.semester);
    if (req.query.type) filter.type = String(req.query.type);
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.academicYearId) filter.academicYearId = String(req.query.academicYearId);
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      filter.semester = Number(student.semester);
      filter.departmentId = student.departmentId;
    } else if (req.user.role === 'hod' && req.user.departmentId && !req.query.departmentId) {
      filter.departmentId = req.user.departmentId;
    }
    const { items, total } = await db.paginate('examinations', { filter, sort: { startDate: -1, createdAt: -1 }, skip, limit });
    await db.populate(items, EXAM_POPULATE);
    res.json({ success: true, data: items, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  })
);

router.get(
  '/examinations/:id',
  requirePermission('exams.read'),
  asyncHandler(async (req, res) => {
    const exam = await db.findById('examinations', req.params.id);
    if (!exam) throw ApiError.notFound('Examination not found');
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (Number(student.semester) !== Number(exam.semester) || (exam.departmentId && exam.departmentId !== student.departmentId)) {
        throw ApiError.forbidden('This examination is not available to you');
      }
    }
    await db.populate(exam, EXAM_POPULATE);
    const subjectIds = Array.from(new Set((exam.schedule || []).map((s) => s.subjectId).filter(Boolean)));
    const subjects = [];
    for (const sid of subjectIds) {
      // eslint-disable-next-line no-await-in-loop
      const subject = await db.findById('subjects', sid);
      if (subject) subjects.push({ _id: subject._id, name: subject.name, code: subject.code, credits: subject.credits });
    }
    const schedule = (exam.schedule || []).map((slot) => ({ ...slot, subject: subjects.find((s) => s._id === slot.subjectId) || null }));
    let stats = null;
    if (req.user.role !== 'student') {
      const results = await db.find('results', { examinationId: exam._id });
      const graded = results.filter((r) => r.maxMarks > 0);
      stats = {
        entered: results.length,
        verified: results.filter((r) => ['verified', 'published'].includes(r.status)).length,
        published: results.filter((r) => r.status === 'published').length,
        passed: graded.filter((r) => r.status !== 'rejected' && Number(r.marksObtained) >= Number(r.passMarks)).length,
        averagePercentage: graded.length ? round(graded.reduce((sum, r) => sum + (Number(r.marksObtained) / Number(r.maxMarks)) * 100, 0) / graded.length, 2) : 0,
      };
    }
    res.json({ success: true, data: { ...exam, schedule, stats } });
  })
);

router.post(
  '/examinations',
  requirePermission('exams.manage'),
  asyncHandler(async (req, res) => {
    const { errors, data } = validatePayload(req.body, examRules);
    const schedule = validateSchedule(req.body.schedule || [], errors);
    if (errors.length) throw ApiError.unprocessable(errors);
    if (req.user.role === 'hod' && req.user.departmentId) data.departmentId = req.user.departmentId;
    if (data.startDate && data.endDate && data.startDate > data.endDate) throw ApiError.badRequest('End date must be after start date');
    // Validate subject references
    for (const slot of schedule) {
      // eslint-disable-next-line no-await-in-loop
      const subject = await db.findById('subjects', slot.subjectId);
      if (!subject) throw ApiError.badRequest(`Subject ${slot.subjectId} does not exist`);
    }
    data.schedule = schedule;
    data.published = false;
    data.createdBy = req.user._id;
    const exam = await db.insert('examinations', data);
    await logAudit(req, { action: 'create', collection: 'examinations', documentId: exam._id, description: `Created examination ${exam.name}` });
    res.status(201).json({ success: true, data: exam });
  })
);

router.patch(
  '/examinations/:id',
  requirePermission('exams.manage'),
  asyncHandler(async (req, res) => {
    const exam = await db.findById('examinations', req.params.id);
    if (!exam) throw ApiError.notFound('Examination not found');
    if (req.user.role === 'hod' && req.user.departmentId && exam.departmentId !== req.user.departmentId) {
      throw ApiError.forbidden('You can only manage examinations for your department');
    }
    const patch = { ...req.body };
    delete patch._id;
    delete patch.published;
    delete patch.publishedAt;
    if (req.user.role === 'hod') delete patch.departmentId;
    if (exam.published) {
      // Publishing locks the schedule; only status/metadata may change afterwards.
      delete patch.schedule;
      delete patch.semester;
    }
    const merged = { ...exam, ...patch };
    const { errors, data } = validatePayload(merged, examRules);
    const schedule = validateSchedule(patch.schedule ? patch.schedule : exam.schedule || [], errors);
    if (errors.length) throw ApiError.unprocessable(errors);
    if (patch.schedule) data.schedule = schedule;
    const updated = await db.updateById('examinations', exam._id, data);
    await logAudit(req, { action: 'update', collection: 'examinations', documentId: exam._id, description: `Updated examination ${updated.name}` });
    res.json({ success: true, data: updated });
  })
);

router.delete(
  '/examinations/:id',
  requirePermission('exams.manage'),
  asyncHandler(async (req, res) => {
    const exam = await db.findById('examinations', req.params.id);
    if (!exam) throw ApiError.notFound('Examination not found');
    if (req.user.role === 'hod' && req.user.departmentId && exam.departmentId !== req.user.departmentId) {
      throw ApiError.forbidden('You can only manage examinations for your department');
    }
    const existing = await db.find('results', { examinationId: exam._id });
    if (existing.length) throw ApiError.conflict('This examination already has marks recorded. Remove or archive it instead of deleting.');
    await db.deleteById('examinations', exam._id);
    await logAudit(req, { action: 'delete', collection: 'examinations', documentId: exam._id });
    res.json({ success: true, message: 'Examination deleted' });
  })
);

/* --------------------------------- results --------------------------------- */

function computeResult(marksObtained, maxMarks, passMarks, settings) {
  const pct = maxMarks > 0 ? round((Number(marksObtained) / Number(maxMarks)) * 100, 2) : 0;
  const grade = gradeFor(pct, settings);
  return {
    marksObtained: Number(marksObtained),
    maxMarks: Number(maxMarks),
    passMarks: Number(passMarks),
    grade: grade.grade,
    gradePoint: grade.gradePoint,
  };
}

async function classUserIds(exam, students) {
  return students.map((s) => s.userId).filter(Boolean);
}

async function scopeStudentsForExam(exam) {
  const filter = { semester: Number(exam.semester) };
  if (exam.departmentId) filter.departmentId = exam.departmentId;
  if (exam.courseId) filter.courseId = exam.courseId;
  return db.find('students', filter);
}

// Entry / update of a batch of marks for one subject of an examination.
router.post(
  '/results/entry',
  requirePermission('exams.marks'),
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const examId = String(body.examinationId || '');
    const subjectId = String(body.subjectId || '');
    const exam = await db.findById('examinations', examId);
    if (!exam) throw ApiError.badRequest('Examination not found');
    if (exam.published) throw ApiError.conflict('This examination is published and locked');
    if (req.user.role === 'faculty' || req.user.role === 'hod') {
      if (req.user.role === 'hod' && req.user.departmentId && exam.departmentId && exam.departmentId !== req.user.departmentId) {
        throw ApiError.forbidden('You can only enter marks for your department');
      }
    }
    const slot = (exam.schedule || []).find((s) => s.subjectId === subjectId);
    if (!slot) throw ApiError.badRequest('Subject is not part of this examination schedule');
    const subject = await db.findById('subjects', subjectId);
    if (!subject) throw ApiError.badRequest('Subject not found');
    if (req.user.role === 'faculty' && subject.facultyId) {
      const { faculty: profile } = await getProfile(req);
      if (profile && profile._id && subject.facultyId !== profile._id) {
        throw ApiError.forbidden('You are not assigned to this subject');
      }
    }
    const records = body.records;
    if (!Array.isArray(records) || !records.length) throw ApiError.badRequest('Records array is required');
    if (records.length > 500) throw ApiError.badRequest('Too many records in one request');
    const settings = await getSettings();
    const eligible = await scopeStudentsForExam(exam);
    const eligibleIds = new Set(eligible.map((s) => s._id));
    const maxMarks = Number(body.maxMarks ?? slot.maxMarks) || 100;
    const passMarks = Number(body.passMarks ?? slot.passMarks) || Math.round(maxMarks * 0.4);
    if (maxMarks <= 0 || maxMarks > 1000) throw ApiError.badRequest('Max marks must be between 1 and 1000');
    if (passMarks < 0 || passMarks > maxMarks) throw ApiError.badRequest('Pass marks cannot exceed max marks');

    const saved = [];
    const errors = [];
    for (const rec of records) {
      const studentId = String(rec?.studentId || '');
      const marks = Number(rec?.marksObtained);
      if (!eligibleIds.has(studentId)) {
        errors.push({ field: `records.${studentId}`, message: 'Student does not belong to this examination cohort' });
        continue;
      }
      if (rec?.marksObtained === '' || rec?.marksObtained === null || rec?.marksObtained === undefined || Number.isNaN(marks) || marks < 0 || marks > maxMarks) {
        errors.push({ field: `records.${studentId}`, message: `Marks must be between 0 and ${maxMarks}` });
        continue;
      }
      const computed = computeResult(marks, maxMarks, passMarks, settings);
      const existing = await db.findOne('results', { examinationId: examId, studentId, subjectId });
      if (existing) {
        if (existing.status === 'published') {
          errors.push({ field: `records.${studentId}`, message: 'Result is already published' });
          continue;
        }
        const updated = await db.updateById('results', existing._id, {
          ...computed,
          status: 'entered',
          enteredBy: req.user._id,
          verifiedBy: null,
          verifiedAt: null,
          remarks: typeof rec.remarks === 'string' ? rec.remarks.slice(0, 500) : existing.remarks || '',
        });
        saved.push(updated);
      } else {
        const created = await db.insert('results', {
          examinationId: examId,
          studentId,
          subjectId,
          ...computed,
          status: 'entered',
          enteredBy: req.user._id,
          remarks: typeof rec.remarks === 'string' ? rec.remarks.slice(0, 500) : '',
        });
        saved.push(created);
      }
    }
    if (errors.length && !saved.length) throw ApiError.unprocessable(errors);
    await logAudit(req, {
      action: 'marks_entry',
      collection: 'results',
      documentId: examId,
      description: `Entered ${saved.length} marks for ${subject.code || subject.name} in ${exam.name}`,
    });
    await notifyRole('hod', { type: 'exams', title: 'Marks entered', message: `${saved.length} marks entered for ${subject.name} (${exam.name}); verification pending.`, link: '/exams' }, { departmentId: exam.departmentId || null });
    res.json({ success: true, data: saved, errors, message: `${saved.length} marks saved` });
  })
);

// Verify recorded marks before publication.
router.post(
  '/results/verify',
  requirePermission('exams.verify'),
  asyncHandler(async (req, res) => {
    const { examinationId, subjectId, studentIds } = req.body || {};
    if (!examinationId) throw ApiError.badRequest('examinationId is required');
    const exam = await db.findById('examinations', String(examinationId));
    if (!exam) throw ApiError.notFound('Examination not found');
    if (req.user.role === 'hod' && req.user.departmentId && exam.departmentId && exam.departmentId !== req.user.departmentId) {
      throw ApiError.forbidden('You can only verify results for your department');
    }
    if (exam.published) throw ApiError.conflict('This examination is already published');
    const filter = { examinationId: exam._id, status: 'entered' };
    if (subjectId) filter.subjectId = String(subjectId);
    if (Array.isArray(studentIds) && studentIds.length) filter.studentId = { $in: studentIds.map(String) };
    const pending = await db.find('results', filter);
    if (!pending.length) throw ApiError.badRequest('No entered results are awaiting verification');
    const ids = pending.map((r) => r._id);
    let changed = 0;
    for (const rid of ids) {
      // eslint-disable-next-line no-await-in-loop
      const updated = await db.updateById('results', rid, { status: 'verified', verifiedBy: req.user._id, verifiedAt: new Date() });
      if (updated) changed += 1;
    }
    await logAudit(req, { action: 'verify', collection: 'results', documentId: exam._id, description: `Verified ${changed} results for ${exam.name}` });
    res.json({ success: true, data: { verified: changed }, message: `${changed} results verified` });
  })
);

// Publish all verified results for an examination.
router.post(
  '/results/publish',
  requirePermission('results.publish'),
  asyncHandler(async (req, res) => {
    const { examinationId } = req.body || {};
    const exam = await db.findById('examinations', String(examinationId || ''));
    if (!exam) throw ApiError.notFound('Examination not found');
    const verified = await db.find('results', { examinationId: exam._id, status: 'verified' });
    if (!verified.length) throw ApiError.badRequest('Verify the entered results before publishing');
    const now = new Date();
    for (const r of verified) {
      // eslint-disable-next-line no-await-in-loop
      await db.updateById('results', r._id, { status: 'published', publishedAt: now });
    }
    await db.updateById('examinations', exam._id, { published: true, publishedAt: now, status: exam.status === 'cancelled' ? exam.status : 'completed' });
    await logAudit(req, { action: 'publish', collection: 'examinations', documentId: exam._id, description: `Published results for ${exam.name}` });
    const students = await scopeStudentsForExam(exam);
    const userIds = await classUserIds(exam, students);
    await notifyMany(userIds, { type: 'results', title: 'Results published', message: `Results for ${exam.name} are now available.`, link: '/exams/results' });
    res.json({ success: true, data: { published: verified.length }, message: `Published ${verified.length} results` });
  })
);

// Re-open a published examination (result.publish) — moves published results back to verified.
router.post(
  '/results/unpublish',
  requirePermission('results.publish'),
  asyncHandler(async (req, res) => {
    const { examinationId } = req.body || {};
    const exam = await db.findById('examinations', String(examinationId || ''));
    if (!exam) throw ApiError.notFound('Examination not found');
    const published = await db.find('results', { examinationId: exam._id, status: 'published' });
    for (const r of published) {
      // eslint-disable-next-line no-await-in-loop
      await db.updateById('results', r._id, { status: 'verified', publishedAt: null });
    }
    await db.updateById('examinations', exam._id, { published: false, publishedAt: null });
    await logAudit(req, { action: 'unpublish', collection: 'examinations', documentId: exam._id, description: `Reopened published results for ${exam.name}` });
    res.json({ success: true, message: 'Results re-opened for correction' });
  })
);

router.get(
  '/results',
  requirePermission('exams.read'),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = {};
    if (req.query.examinationId) filter.examinationId = String(req.query.examinationId);
    if (req.query.subjectId) filter.subjectId = String(req.query.subjectId);
    if (req.query.status) filter.status = String(req.query.status);
    if (!isAdmin(req.user) && req.user.role !== 'student') {
      if (req.query.status) delete filter.status;
    }
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      filter.studentId = student._id;
      filter.status = 'published';
    } else if (req.query.studentId) {
      const student = await db.findById('students', String(req.query.studentId));
      if (!student) throw ApiError.notFound('Student not found');
      if ((req.user.role === 'faculty' || req.user.role === 'hod') && student.departmentId !== req.user.departmentId) {
        throw ApiError.forbidden('You can only view results of students in your department');
      }
      filter.studentId = student._id;
    }
    let { items, total } = await db.paginate('results', { filter, sort: { createdAt: -1 }, skip, limit });
    if (req.user.role === 'student') {
      items = items.filter((r) => r.status === 'published');
      total = items.length;
    }
    await db.populate(items, RESULT_POPULATE);
    res.json({ success: true, data: items, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  })
);

// Student result dashboard: published results grouped by examination, with SGPA/CGPA and internal vs semester split.
router.get(
  '/results/dashboard',
  requirePermission('exams.read'),
  asyncHandler(async (req, res) => {
    let studentId = req.query.studentId ? String(req.query.studentId) : null;
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      studentId = student._id;
    } else if (!studentId) {
      throw ApiError.badRequest('studentId is required');
    }
    const student = await db.findById('students', studentId);
    if (!student) throw ApiError.notFound('Student not found');
    if (!['student', 'super_admin', 'principal'].includes(req.user.role)) {
      if (req.user.role === 'hod' && req.user.departmentId && student.departmentId !== req.user.departmentId) {
        throw ApiError.forbidden('You can only view results of students in your department');
      }
    }
    const results = (await db.find('results', { studentId })).filter((r) =>
      req.user.role === 'student' ? r.status === 'published' : r.status !== 'rejected'
    );
    await db.populate(results, RESULT_POPULATE);
    const settings = await getSettings();
    const examsMap = new Map();
    const subjectMap = new Map();
    for (const r of results) {
      const ex = r.examinationId && typeof r.examinationId === 'object' ? r.examinationId : null;
      const key = ex ? ex._id : String(r.examinationId);
      if (!examsMap.has(key)) {
        examsMap.set(key, {
          examination: ex || { _id: key, name: 'Examination', type: 'internal' },
          rows: [],
          totalCredits: 0,
          weightedPoints: 0,
          marksObtained: 0,
          maxMarks: 0,
        });
      }
      const group = examsMap.get(key);
      const subject = r.subjectId && typeof r.subjectId === 'object' ? r.subjectId : null;
      const credits = Number(subject?.credits) || 0;
      group.rows.push({
        _id: r._id,
        subject,
        marksObtained: r.marksObtained,
        maxMarks: r.maxMarks,
        passMarks: r.passMarks,
        percentage: r.maxMarks ? round((r.marksObtained / r.maxMarks) * 100, 2) : 0,
        grade: r.grade,
        gradePoint: r.gradePoint,
        status: r.status,
        remarks: r.remarks,
      });
      if (r.status === 'published' && credits > 0) {
        group.totalCredits += credits;
        group.weightedPoints += Number(r.gradePoint || 0) * credits;
      }
      group.marksObtained += Number(r.marksObtained || 0);
      group.maxMarks += Number(r.maxMarks || 0);

      const sKey = subject ? subject._id : String(r.subjectId);
      if (!subjectMap.has(sKey)) subjectMap.set(sKey, { subject: subject || { _id: sKey, name: 'Subject' }, rows: [] });
      subjectMap.get(sKey).rows.push({ examination: ex, marksObtained: r.marksObtained, maxMarks: r.maxMarks, percentage: r.maxMarks ? round((r.marksObtained / r.maxMarks) * 100, 2) : 0, grade: r.grade, gradePoint: r.gradePoint, type: ex?.type || 'internal' });
    }
    const examinations = Array.from(examsMap.values()).map((g) => {
      const sgpa = g.totalCredits > 0 ? round(g.weightedPoints / g.totalCredits, 2) : null;
      return {
        examination: g.examination,
        rows: g.rows,
        percentage: g.maxMarks ? round((g.marksObtained / g.maxMarks) * 100, 2) : 0,
        marksObtained: g.marksObtained,
        maxMarks: g.maxMarks,
        sgpa,
        credits: g.totalCredits,
      };
    });
    const semesters = examinations.filter((e) => e.examination.type === 'semester' && e.sgpa !== null);
    const totalCredits = semesters.reduce((s, e) => s + e.credits, 0);
    const cgpa = totalCredits > 0 ? round(semesters.reduce((s, e) => s + e.sgpa * e.credits, 0) / totalCredits, 2) : null;
    const internals = examinations.filter((e) => e.examination.type === 'internal');
    res.json({
      success: true,
      data: {
        student: { _id: student._id, studentId: student.studentId, name: student.name, rollNo: student.rollNo, semester: student.semester },
        examinations,
        subjects: Array.from(subjectMap.values()),
        cgpa,
        gradingScale: settings.gradingScale,
        passPercentage: settings.passPercentage,
      },
    });
  })
);

// Subject/exam performance analysis for authorised staff.
router.get(
  '/results/analysis',
  requirePermission('exams.read'),
  asyncHandler(async (req, res) => {
    const { examinationId } = req.query;
    if (!examinationId) throw ApiError.badRequest('examinationId is required');
    if (req.user.role === 'student') throw ApiError.forbidden('Not available to students');
    const exam = await db.findById('examinations', String(examinationId));
    if (!exam) throw ApiError.notFound('Examination not found');
    if (req.user.role === 'hod' && req.user.departmentId && exam.departmentId && exam.departmentId !== req.user.departmentId) {
      throw ApiError.forbidden('You can only analyse examinations in your department');
    }
    const results = await db.find('results', { examinationId: exam._id, status: { $ne: 'rejected' } });
    const bySubject = new Map();
    for (const r of results) {
      if (!bySubject.has(r.subjectId)) bySubject.set(r.subjectId, []);
      bySubject.get(r.subjectId).push(r);
    }
    const subjects = [];
    for (const [subjectId, rows] of bySubject.entries()) {
      // eslint-disable-next-line no-await-in-loop
      const subject = await db.findById('subjects', subjectId);
      const pcts = rows.map((r) => (r.maxMarks ? (r.marksObtained / r.maxMarks) * 100 : 0));
      const passed = rows.filter((r) => Number(r.marksObtained) >= Number(r.passMarks)).length;
      const gradeDist = {};
      for (const r of rows) gradeDist[r.grade || 'NA'] = (gradeDist[r.grade || 'NA'] || 0) + 1;
      subjects.push({
        subject: subject ? { _id: subject._id, name: subject.name, code: subject.code } : { _id: subjectId, name: 'Subject', code: '' },
        count: rows.length,
        averagePercentage: pcts.length ? round(pcts.reduce((a, b) => a + b, 0) / pcts.length, 2) : 0,
        highestPercentage: pcts.length ? round(Math.max(...pcts), 2) : 0,
        lowestPercentage: pcts.length ? round(Math.min(...pcts), 2) : 0,
        passPercentage: rows.length ? round((passed / rows.length) * 100, 2) : 0,
        gradeDistribution: gradeDist,
      });
    }
    const overall = results.map((r) => (r.maxMarks ? (r.marksObtained / r.maxMarks) * 100 : 0));
    res.json({
      success: true,
      data: {
        examination: { _id: exam._id, name: exam.name, type: exam.type, semester: exam.semester, published: !!exam.published },
        subjects,
        overall: {
          records: results.length,
          averagePercentage: overall.length ? round(overall.reduce((a, b) => a + b, 0) / overall.length, 2) : 0,
          passPercentage: results.length ? round((results.filter((r) => r.marksObtained >= r.passMarks).length / results.length) * 100, 2) : 0,
        },
      },
    });
  })
);

router.patch(
  '/results/:id',
  requirePermission('exams.marks'),
  asyncHandler(async (req, res) => {
    const result = await db.findById('results', req.params.id);
    if (!result) throw ApiError.notFound('Result not found');
    if (result.status === 'published') throw ApiError.conflict('Published results cannot be edited; re-open the examination first');
    const exam = await db.findById('examinations', result.examinationId);
    if (!exam) throw ApiError.notFound('Examination not found');
    if (exam.published) throw ApiError.conflict('This examination is published and locked');
    if (req.user.role === 'hod' && req.user.departmentId && exam.departmentId && exam.departmentId !== req.user.departmentId) {
      throw ApiError.forbidden('You can only edit results for your department');
    }
    const subject = await db.findById('subjects', result.subjectId);
    if (req.user.role === 'faculty' && subject?.facultyId) {
      const { faculty: profile } = await getProfile(req);
      if (profile?._id && subject.facultyId !== profile._id) throw ApiError.forbidden('You are not assigned to this subject');
    }
    const marks = Number(req.body?.marksObtained);
    const maxMarks = req.body?.maxMarks !== undefined ? Number(req.body.maxMarks) : result.maxMarks;
    const passMarks = req.body?.passMarks !== undefined ? Number(req.body.passMarks) : result.passMarks;
    if (Number.isNaN(marks) || marks < 0 || marks > maxMarks) throw ApiError.badRequest(`Marks must be between 0 and ${maxMarks}`);
    if (maxMarks <= 0 || maxMarks > 1000) throw ApiError.badRequest('Max marks must be between 1 and 1000');
    if (passMarks < 0 || passMarks > maxMarks) throw ApiError.badRequest('Pass marks cannot exceed max marks');
    const settings = await getSettings();
    const computed = computeResult(marks, maxMarks, passMarks, settings);
    const updated = await db.updateById('results', result._id, {
      ...computed,
      status: 'entered',
      enteredBy: req.user._id,
      verifiedBy: null,
      verifiedAt: null,
      remarks: typeof req.body?.remarks === 'string' ? req.body.remarks.slice(0, 500) : result.remarks || '',
    });
    await logAudit(req, { action: 'update', collection: 'results', documentId: result._id, description: `Updated result marks (${result.marksObtained} → ${marks})` });
    res.json({ success: true, data: updated });
  })
);

module.exports = router;
