// Timetable builder with conflict detection (faculty, classroom and class clashes).
const express = require('express');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { asyncHandler, DAYS } = require('../utils/helpers');
const { validatePayload, str, num, id, enumOf } = require('../utils/validate');
const { requirePermission, getProfile } = require('../middleware/auth');
const { logAudit } = require('../services/audit');
const { notify, notifyMany } = require('../services/notifications');

const router = express.Router();

const POPULATE = {
  subjectId: { collection: 'subjects', select: ['name', 'code', 'semester', 'courseId'] },
  facultyId: { collection: 'faculty', select: ['name', 'employeeId', 'departmentId'] },
  departmentId: { collection: 'departments', select: ['name', 'code'] },
  courseId: { collection: 'courses', select: ['name', 'code'] },
  room: null,
};

const rules = {
  departmentId: id({ required: true, ref: 'departments', label: 'Department' }),
  courseId: id({ required: true, ref: 'courses', label: 'Course' }),
  semester: num({ required: true, min: 1, max: 12, label: 'Semester' }),
  section: str({ optional: true, maxLength: 12, default: 'A' }),
  day: enumOf(DAYS, { required: true, label: 'Day' }),
  period: num({ required: true, min: 1, max: 10, label: 'Period' }),
  startTime: str({ required: true, maxLength: 5, pattern: /^([01]\d|2[0-3]):[0-5]\d$/, label: 'Start time' }),
  endTime: str({ required: true, maxLength: 5, pattern: /^([01]\d|2[0-3]):[0-5]\d$/, label: 'End time' }),
  subjectId: id({ required: true, ref: 'subjects', label: 'Subject' }),
  facultyId: id({ required: true, ref: 'faculty', label: 'Faculty' }),
  room: str({ required: true, maxLength: 40, label: 'Classroom' }),
  academicYearId: id({ optional: true, ref: 'academicYears', label: 'Academic year' }),
};

const sameClass = (a, b) =>
  a.departmentId === b.departmentId &&
  a.courseId === b.courseId &&
  Number(a.semester) === Number(b.semester) &&
  String(a.section || 'A').toUpperCase() === String(b.section || 'A').toUpperCase();

function overlaps(a, b) {
  return a.day === b.day && a.startTime < b.endTime && b.startTime < a.endTime;
}

async function checkConflicts(candidate, excludeId = null) {
  if (candidate.startTime >= candidate.endTime) {
    throw ApiError.badRequest('End time must be after start time');
  }
  const dayEntries = await db.find('timetables', { day: candidate.day });
  const conflicts = [];
  for (const entry of dayEntries) {
    if (excludeId && entry._id === excludeId) continue;
    if (!overlaps(candidate, entry)) continue;
    if (entry.facultyId === candidate.facultyId) {
      conflicts.push({ type: 'faculty', message: `Faculty already has a lecture on ${entry.day} ${entry.startTime}–${entry.endTime}`, entryId: entry._id });
    }
    if (String(entry.room).trim().toLowerCase() === String(candidate.room).trim().toLowerCase()) {
      conflicts.push({ type: 'room', message: `Classroom ${entry.room} is already booked on ${entry.day} ${entry.startTime}–${entry.endTime}`, entryId: entry._id });
    }
    if (sameClass(entry, candidate)) {
      conflicts.push({ type: 'class', message: `This class already has a lecture on ${entry.day} ${entry.startTime}–${entry.endTime}`, entryId: entry._id });
    }
  }
  if (conflicts.length) {
    throw new ApiError(409, conflicts[0].message, { conflicts });
  }
}

async function shape(list) {
  await db.populate(list, POPULATE);
  const sorted = [...(Array.isArray(list) ? list : [list])].sort(
    (a, b) => DAYS.indexOf(a.day) - DAYS.indexOf(b.day) || Number(a.period) - Number(b.period) || a.startTime.localeCompare(b.startTime)
  );
  return sorted;
}

async function classStudentUserIds(departmentId, courseId, semester, section) {
  const students = await db.find('students', {
    departmentId,
    courseId,
    semester: Number(semester),
    section: String(section || 'A').toUpperCase(),
    status: 'active',
  });
  return students.map((s) => s.userId);
}

async function validateRefs(data) {
  const [dept, course, subject, faculty] = await Promise.all([
    db.findById('departments', data.departmentId),
    db.findById('courses', data.courseId),
    db.findById('subjects', data.subjectId),
    db.findById('faculty', data.facultyId),
  ]);
  if (!dept) throw ApiError.badRequest('Department not found');
  if (!course) throw ApiError.badRequest('Course not found');
  if (!subject) throw ApiError.badRequest('Subject not found');
  if (!faculty) throw ApiError.badRequest('Faculty not found');
}

async function notifyClassAboutEntry(entry, title, message) {
  const userIds = [entry.facultyId ? (await db.findById('faculty', entry.facultyId))?.userId : null, ...(await classStudentUserIds(entry.departmentId, entry.courseId, entry.semester, entry.section))];
  await notifyMany(userIds.filter(Boolean), { type: 'timetable', title, message, link: '/timetable' });
}

// GET /api/timetables — staff can filter freely; students always see their own class timetable.
router.get(
  '/',
  requirePermission('timetable.read'),
  asyncHandler(async (req, res) => {
    const user = req.user;
    const filter = {};
    if (req.query.departmentId) filter.departmentId = String(req.query.departmentId);
    if (req.query.courseId) filter.courseId = String(req.query.courseId);
    if (req.query.semester) filter.semester = Number(req.query.semester);
    if (req.query.section) filter.section = String(req.query.section).toUpperCase();
    if (req.query.facultyId) filter.facultyId = String(req.query.facultyId);
    if (req.query.day) filter.day = String(req.query.day);

    if (user.role === 'student') {
      const { student } = await getProfile(req);
      Object.assign(filter, {
        departmentId: student.departmentId,
        courseId: student.courseId,
        semester: Number(student.semester),
        section: String(student.section || 'A').toUpperCase(),
      });
      delete filter.facultyId;
    } else if (user.role === 'faculty' || req.query.mine === '1') {
      const { faculty: profile } = await getProfile(req);
      if (profile && profile._id) filter.facultyId = profile._id;
    }
    if (user.role === 'hod' && !req.query.departmentId && user.departmentId) {
      filter.departmentId = user.departmentId;
    }

    const list = await shape(await db.find('timetables', filter));
    res.json({ success: true, data: list, days: DAYS });
  })
);

// GET /api/timetables/me — convenience endpoint for the signed-in faculty member.
router.get(
  '/me',
  requirePermission('timetable.read'),
  asyncHandler(async (req, res) => {
    const { faculty: profile } = await getProfile(req);
    if (!profile || !profile._id) return res.json({ success: true, data: [], days: DAYS });
    const list = await shape(await db.find('timetables', { facultyId: profile._id }));
    res.json({ success: true, data: list, days: DAYS });
  })
);

router.post(
  '/',
  requirePermission('timetable.write'),
  asyncHandler(async (req, res) => {
    const { errors, data } = validatePayload(req.body, rules);
    if (errors.length) throw ApiError.unprocessable(errors);
    data.section = String(data.section || 'A').toUpperCase();
    if (req.user.role === 'hod' && req.user.departmentId) {
      data.departmentId = req.user.departmentId;
    }
    await validateRefs(data);
    await checkConflicts(data);
    const entry = await db.insert('timetables', data);
    await logAudit(req, { action: 'create', collection: 'timetables', documentId: entry._id, description: `Scheduled ${data.day} ${data.startTime}` });
    await notifyClassAboutEntry(entry, 'Timetable updated', `New lecture scheduled on ${entry.day} ${entry.startTime}–${entry.endTime} in ${entry.room}.`);
    res.status(201).json({ success: true, data: (await shape(entry))[0] });
  })
);

router.patch(
  '/:id',
  requirePermission('timetable.write'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('timetables', req.params.id);
    if (!existing) throw ApiError.notFound('Timetable entry not found');
    if (req.user.role === 'hod' && req.user.departmentId && existing.departmentId !== req.user.departmentId) {
      throw ApiError.forbidden('You can only edit timetables for your department');
    }
    const patch = { ...req.body };
    delete patch._id;
    for (const key of ['departmentId', 'courseId', 'semester']) {
      if (req.user.role === 'hod' && req.user.departmentId) delete patch[key];
    }
    const merged = { ...existing, ...patch };
    const { errors, data } = validatePayload(merged, rules);
    if (errors.length) throw ApiError.unprocessable(errors);
    data.section = String(data.section || 'A').toUpperCase();
    await validateRefs(data);
    await checkConflicts(data, existing._id);
    const updated = await db.updateById('timetables', existing._id, data);
    await logAudit(req, { action: 'update', collection: 'timetables', documentId: existing._id, description: `Updated timetable ${data.day} ${data.startTime}` });
    await notifyClassAboutEntry(updated, 'Timetable changed', `Lecture on ${updated.day} ${updated.startTime}–${updated.endTime} was updated.`);
    res.json({ success: true, data: (await shape(updated))[0] });
  })
);

router.delete(
  '/:id',
  requirePermission('timetable.write'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('timetables', req.params.id);
    if (!existing) throw ApiError.notFound('Timetable entry not found');
    if (req.user.role === 'hod' && req.user.departmentId && existing.departmentId !== req.user.departmentId) {
      throw ApiError.forbidden('You can only delete timetables for your department');
    }
    await db.deleteById('timetables', existing._id);
    await logAudit(req, { action: 'delete', collection: 'timetables', documentId: existing._id });
    await notifyClassAboutEntry(existing, 'Timetable changed', `Lecture on ${existing.day} ${existing.startTime}–${existing.endTime} was cancelled.`);
    res.json({ success: true, message: 'Timetable entry removed' });
  })
);

module.exports = router;
