// Digital attendance: marking, reports, defaulters, shortage alerts and correction workflow.
const express = require('express');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { asyncHandler, parsePagination, startOfDay, endOfDay, round, percentage } = require('../utils/helpers');
const { validatePayload, str, num, id, date, enumOf } = require('../utils/validate');
const { requirePermission, getProfile } = require('../middleware/auth');
const { logAudit } = require('../services/audit');
const { notify, notifyMany } = require('../services/notifications');
const { getSettings } = require('../services/settings');
const { sendMail } = require('../services/mailer');

const router = express.Router();

const STATUSES = ['present', 'absent', 'late', 'excused'];
const ADMIN_ROLES = ['super_admin', 'principal'];
const isAdmin = (u) => ADMIN_ROLES.includes(u.role);

const POPULATE_ATT = {
  subjectId: { collection: 'subjects', select: ['name', 'code', 'semester', 'courseId'] },
  facultyId: { collection: 'faculty', select: ['employeeId', 'designation', 'userId'] },
  departmentId: { collection: 'departments', select: ['name', 'code'] },
};

const POPULATE_ATT_FULL = { ...POPULATE_ATT, userId: undefined, facultyId: { collection: 'faculty', select: ['employeeId', 'designation', 'userId'] } };

async function decorateAttendance(docs) {
  await db.populate(docs, POPULATE_ATT);
  await db.populate(docs, { facultyId: { collection: 'faculty', select: ['employeeId', 'designation', 'userId'] } });
  const facs = (Array.isArray(docs) ? docs : [docs]).map((d) => d.faculty).filter(Boolean);
  if (facs.length) await db.populate(facs, { userId: { collection: 'users', select: ['name'] } });
  for (const d of Array.isArray(docs) ? docs : [docs]) {
    if (!d) continue;
    d.facultyName = d.faculty?.user?.name || '';
    d.subjectName = d.subject?.name || '';
    d.subjectCode = d.subject?.code || '';
    d.departmentName = d.department?.name || '';
  }
  return docs;
}

async function facultyOf(req) {
  const { faculty } = await getProfile(req);
  return faculty;
}

function countsFor(records) {
  let conducted = 0;
  let attended = 0;
  for (const r of records) {
    if (r.status === 'excused') continue;
    conducted += 1;
    if (r.status === 'present' || r.status === 'late') attended += 1;
  }
  return { conducted, attended, percentage: percentage(attended, conducted) };
}

const monthKey = (d) => new Date(d).toISOString().slice(0, 7);

/* ---------------------------------- Mark attendance ---------------------------------- */
router.post(
  '/attendance',
  requirePermission('attendance.write', 'attendance.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(
      {
        subjectId: id({ required: true, label: 'Subject' }),
        date: date({ required: true, label: 'Date' }),
        period: num({ min: 1, max: 10, label: 'Period' }),
        topic: str({ maxLength: 200 }),
        section: str({ maxLength: 8 }),
        records: { type: 'array', items: 'object', required: true, minItems: 1, maxItems: 300 },
      },
      req.body
    );
    const subject = await db.findById('subjects', payload.subjectId);
    if (!subject) throw ApiError.badRequest('Subject not found');
    const faculty = await facultyOf(req);
    if (req.user.role === 'faculty') {
      if (!faculty) throw ApiError.forbidden('Your account is not linked to a faculty profile');
      if (String(subject.facultyId) !== String(faculty._id)) throw ApiError.forbidden('You can only mark attendance for subjects allocated to you');
    } else if (req.user.role === 'hod') {
      if (req.user.departmentId && String(subject.departmentId) !== String(req.user.departmentId)) throw ApiError.forbidden('This subject belongs to another department');
    }
    if (req.user.role === 'hod' && !faculty) throw ApiError.forbidden('Your account is not linked to a faculty profile');
    const facultyId = faculty?._id || subject.facultyId;
    if (!facultyId) throw ApiError.badRequest('No faculty member is allocated to this subject');

    const date = startOfDay(payload.date);
    const period = payload.period || 1;
    const section = (payload.section || 'A').toString();

    // Validate the record list: unique students of the same class, valid statuses.
    const seen = new Set();
    const records = [];
    for (const r of payload.records) {
      const sid = String(r.studentId || '');
      const status = String(r.status || '').toLowerCase();
      if (!/^[a-zA-Z0-9_-]{3,64}$/.test(sid)) throw ApiError.badRequest('Every attendance record needs a valid student');
      if (!STATUSES.includes(status)) throw ApiError.badRequest(`Invalid attendance status. Allowed: ${STATUSES.join(', ')}`);
      if (seen.has(sid)) throw ApiError.badRequest('A student appears more than once in the attendance sheet');
      seen.add(sid);
      records.push({ studentId: sid, status, remarks: String(r.remarks || '').slice(0, 200) });
    }
    const students = await db.find('students', { _id: { $in: records.map((r) => r.studentId) } });
    if (students.length !== records.length) throw ApiError.badRequest('One or more students do not exist');
    const byId = new Map(students.map((s) => [String(s._id), s]));
    for (const r of records) {
      const s = byId.get(r.studentId);
      if (s.semester !== subject.semester) throw ApiError.badRequest(`${s.studentId} is not enrolled in semester ${subject.semester} for this subject`);
    }

    const existing = await db.findOne('attendance', { subjectId: subject._id, date, period, section });
    if (existing?.locked) throw ApiError.conflict('Attendance for this lecture is locked');
    const conducted = countsFor(records).conducted;

    let doc;
    if (existing) {
      const changes = records.map((r) => {
        const prev = (existing.records || []).find((p) => String(p.studentId) === r.studentId);
        return { studentId: r.studentId, from: prev?.status || null, to: r.status };
      }).filter((c) => c.from !== c.to);
      const editHistory = [
        ...(existing.editHistory || []),
        ...(changes.length ? [{ by: req.user._id, byName: req.user.name, at: new Date(), changes, reason: 'Attendance re-submitted' }] : []),
      ];
      doc = await db.updateById('attendance', existing._id, {
        records,
        conducted,
        facultyId,
        topic: payload.topic ?? existing.topic ?? '',
        edited: (existing.edited || false) || changes.length > 0,
        editHistory,
      });
    } else {
      doc = await db.insert('attendance', {
        subjectId: subject._id,
        facultyId,
        departmentId: subject.departmentId,
        courseId: subject.courseId,
        semester: subject.semester,
        section,
        date,
        period,
        topic: payload.topic || '',
        conducted,
        records,
        edited: false,
        editHistory: [],
        locked: false,
      });
    }

    // Shortage alerts: notify students who dropped below the threshold with this lecture.
    const settings = await getSettings();
    const threshold = Number(settings.attendanceThreshold) || 75;
    const subjectDocs = await db.find('attendance', { subjectId: subject._id });
    let alerts = 0;
    for (const r of records) {
      const before = subjectDocs.filter((d) => !(String(d._id) === String(doc._id) && existing)).map((d) => ({
        status: (d.records || []).find((x) => String(x.studentId) === r.studentId)?.status,
      })).filter((x) => x.status);
      const beforePct = countsFor(before).percentage;
      const after = subjectDocs.map((d) => ({ status: (d.records || []).find((x) => String(x.studentId) === r.studentId)?.status })).filter((x) => x.status);
      const c = countsFor(after);
      const afterPct = c.percentage;
      if (c.conducted > 0 && afterPct < threshold && (beforePct >= threshold || before.length === 0)) {
        const st = byId.get(r.studentId);
        if (st?.userId) {
          await notify(st.userId, {
            title: `Attendance shortage: ${subject.name}`,
            message: `Your attendance in ${subject.name} (${subject.code}) is ${afterPct}% (${c.attended}/${c.conducted}), below the required ${threshold}%. Please meet your faculty member.`,
            type: 'warning',
            link: '/attendance/me',
            sendEmail: true,
            email: (await db.findById('users', st.userId))?.email,
          });
          alerts += 1;
        }
      }
    }
    await logAudit(req, { action: existing ? 'update' : 'create', resource: 'Attendance', resourceId: doc._id, description: `Attendance ${subject.code} ${new Date(date).toISOString().slice(0, 10)} period ${period} (${records.length} students)` });
    await decorateAttendance(doc);
    res.status(existing ? 200 : 201).json({ success: true, data: doc, alerts, message: 'Attendance saved successfully' });
  })
);

/* ---------------------------------- Read attendance ---------------------------------- */
router.get(
  '/attendance',
  requirePermission('attendance.read'),
  asyncHandler(async (req, res) => {
    if (req.user.role === 'student') throw ApiError.forbidden('Use the personal attendance view');
    const { page, limit } = parsePagination(req.query, 10);
    const filter = {};
    const faculty = await facultyOf(req);
    if (req.user.role === 'faculty') {
      if (!faculty) return res.json({ success: true, data: [], meta: { total: 0, page, limit, pages: 0 } });
      filter.facultyId = faculty._id;
    } else if (req.user.role === 'hod' && req.user.departmentId) {
      filter.departmentId = req.user.departmentId;
    }
    if (req.query.subjectId) filter.subjectId = String(req.query.subjectId);
    if (req.query.departmentId && (isAdmin(req.user) || req.user.role === 'iqac_coordinator')) filter.departmentId = String(req.query.departmentId);
    if (req.query.semester) filter.semester = Number(req.query.semester);
    if (req.query.facultyId && !['faculty'].includes(req.user.role)) filter.facultyId = String(req.query.facultyId);
    if (req.query.from || req.query.to) {
      filter.date = {};
      if (req.query.from) filter.date.$gte = startOfDay(req.query.from);
      if (req.query.to) filter.date.$lte = endOfDay(req.query.to);
    } else if (req.query.date) {
      filter.date = { $gte: startOfDay(req.query.date), $lte: endOfDay(req.query.date) };
    }
    const result = await db.paginate('attendance', filter, { page, limit, sort: { date: -1, period: 1 } });
    await decorateAttendance(result.items);
    res.json({ success: true, data: result.items, meta: { total: result.total, page: result.page, limit: result.limit, pages: result.pages } });
  })
);

router.get(
  '/attendance/me',
  requirePermission('attendance.read'),
  asyncHandler(async (req, res) => {
    let studentId = req.query.studentId ? String(req.query.studentId) : null;
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student) throw ApiError.notFound('Student profile not found');
      studentId = String(student._id);
    } else {
      if (!studentId) throw ApiError.badRequest('studentId is required');
      const target = await db.findById('students', studentId);
      if (!target) throw ApiError.notFound('Student not found');
      if (['hod', 'faculty'].includes(req.user.role) && req.user.departmentId && String(target.departmentId) !== String(req.user.departmentId)) {
        throw ApiError.forbidden('This student belongs to another department');
      }
    }
    const student = await db.findById('students', studentId);
    if (!student) throw ApiError.notFound('Student not found');
    await db.populate(student, {
      departmentId: { collection: 'departments', select: ['name', 'code'] },
      courseId: { collection: 'courses', select: ['name', 'code'] },
    });
    const subjectDocs = await db.find('subjects', { courseId: student.courseId, semester: student.semester, isActive: { $ne: false } });
    const attendance = await db.find('attendance', { subjectId: { $in: subjectDocs.map((s) => s._id) } }, { sort: { date: 1 } });
    const settings = await getSettings();
    const threshold = Number(settings.attendanceThreshold) || 75;
    const subjects = subjectDocs.map((sub) => {
      const mine = [];
      for (const doc of attendance) {
        if (String(doc.subjectId) !== String(sub._id)) continue;
        const rec = (doc.records || []).find((r) => String(r.studentId) === studentId);
        if (rec) mine.push({ ...rec, date: doc.date, topic: doc.topic, period: doc.period });
      }
      const c = countsFor(mine);
      return {
        subjectId: sub._id,
        name: sub.name,
        code: sub.code,
        credits: sub.credits || 0,
        attended: c.attended,
        conducted: c.conducted,
        percentage: c.percentage,
        requiredToReachThreshold: c.conducted > 0 || c.attended > 0 ? Math.max(0, Math.ceil((threshold / 100) * c.conducted - c.attended)) : null,
        status: c.conducted === 0 ? 'no_data' : c.percentage < threshold - 10 ? 'critical' : c.percentage < threshold ? 'warning' : 'ok',
        history: mine.map((m) => ({ date: m.date, period: m.period, status: m.status, topic: m.topic || '' })),
      };
    });
    const allRecords = [];
    for (const doc of attendance) {
      const rec = (doc.records || []).find((r) => String(r.studentId) === studentId);
      if (rec) allRecords.push(rec);
    }
    const overallCounts = countsFor(allRecords);
    const trendMap = new Map();
    for (const doc of attendance) {
      const rec = (doc.records || []).find((r) => String(r.studentId) === studentId);
      if (!rec) continue;
      const key = monthKey(doc.date);
      if (!trendMap.has(key)) trendMap.set(key, []);
      trendMap.get(key).push(rec);
    }
    const trend = [...trendMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([month, recs]) => {
      const c = countsFor(recs);
      return { month, attended: c.attended, conducted: c.conducted, percentage: c.percentage };
    });
    res.json({
      success: true,
      data: {
        student: { _id: student._id, studentId: student.studentId, name: student.user?.name || '', semester: student.semester, department: student.department?.name || '', course: student.course?.name || '' },
        threshold,
        overall: { ...overallCounts, percentage: overallCounts.percentage, status: overallCounts.conducted === 0 ? 'no_data' : overallCounts.percentage < threshold ? 'warning' : 'ok' },
        subjects,
        trend,
      },
    });
  })
);

// Faculty/HOD/student sees attendance percentages for a whole subject.
router.get(
  '/attendance/subject-summary',
  requirePermission('attendance.read'),
  asyncHandler(async (req, res) => {
    const subjectId = String(req.query.subjectId || '');
    if (!subjectId) throw ApiError.badRequest('subjectId is required');
    const subject = await db.findById('subjects', subjectId);
    if (!subject) throw ApiError.notFound('Subject not found');
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student || String(student.courseId) !== String(subject.courseId) || Number(student.semester) !== Number(subject.semester)) throw ApiError.forbidden();
    } else if (req.user.role === 'faculty') {
      const faculty = await facultyOf(req);
      if (!faculty || String(subject.facultyId) !== String(faculty._id)) throw ApiError.forbidden();
    } else if (req.user.role === 'hod' && req.user.departmentId && String(subject.departmentId) !== String(req.user.departmentId)) {
      throw ApiError.forbidden();
    }
    const docs = await db.find('attendance', { subjectId: subject._id });
    const studentFilter = { courseId: subject.courseId, semester: subject.semester, status: 'active' };
    if (req.query.section) studentFilter.section = String(req.query.section);
    const students = await db.find('students', studentFilter);
    await db.populate(students, { userId: { collection: 'users', select: ['name'] } });
    const settings = await getSettings();
    const threshold = Number(settings.attendanceThreshold) || 75;
    const dates = docs.map((d) => ({ _id: d._id, date: d.date, period: d.period, topic: d.topic || '', conducted: d.conducted || 0 }));
    const rows = students.map((s) => {
      let attended = 0;
      let conducted = 0;
      for (const d of docs) {
        const rec = (d.records || []).find((r) => String(r.studentId) === String(s._id));
        if (!rec || rec.status === 'excused') continue;
        conducted += 1;
        if (rec.status === 'present' || rec.status === 'late') attended += 1;
      }
      const pct = percentage(attended, conducted);
      return {
        studentId: s._id,
        studentCode: s.studentId,
        name: s.user?.name || s.studentId,
        section: s.section || '',
        attended,
        conducted,
        percentage: pct,
        status: conducted === 0 ? 'no_data' : pct < threshold ? 'shortage' : 'ok',
        history: docs.map((d) => (d.records || []).find((r) => String(r.studentId) === String(s._id))?.status || '-'),
      };
    });
    rows.sort((a, b) => a.percentage - b.percentage);
    const classAttended = rows.reduce((s, r) => s + r.attended, 0);
    const classConducted = rows.reduce((s, r) => s + r.conducted, 0);
    res.json({
      success: true,
      data: {
        subject: { _id: subject._id, name: subject.name, code: subject.code, semester: subject.semester },
        threshold,
        lectures: dates.sort((a, b) => new Date(a.date) - new Date(b.date)),
        students: rows,
        classAverage: percentage(classAttended, classConducted),
      },
    });
  })
);

/* ---------------------------------- Correct an attendance record (audited) ---------------------------------- */
router.patch(
  '/attendance/:id',
  requirePermission('attendance.correct', 'attendance.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('attendance', req.params.id);
    if (!existing) throw ApiError.notFound('Attendance record not found');
    if (req.user.role === 'faculty') {
      const faculty = await facultyOf(req);
      if (!faculty || String(existing.facultyId) !== String(faculty._id)) throw ApiError.forbidden('You can only correct attendance for your own lectures');
    } else if (req.user.role === 'hod' && req.user.departmentId && String(existing.departmentId) !== String(req.user.departmentId)) {
      throw ApiError.forbidden('This lecture belongs to another department');
    }
    if (existing.locked) throw ApiError.conflict('Attendance for this lecture is locked');
    const payload = validatePayload(
      {
        studentId: id({ required: true }),
        status: enumOf(STATUSES, { required: true }),
        reason: str({ required: true, minLength: 3, maxLength: 300 }),
        remarks: str({ maxLength: 200 }),
      },
      req.body
    );
    const records = [...(existing.records || [])];
    const idx = records.findIndex((r) => String(r.studentId) === payload.studentId);
    if (idx === -1) throw ApiError.notFound('This student is not part of the attendance sheet');
    const from = records[idx].status;
    if (from === payload.status) throw ApiError.badRequest('The student already has this attendance status');
    records[idx] = { ...records[idx], status: payload.status, remarks: payload.remarks ?? records[idx].remarks ?? '' };
    const editHistory = [...(existing.editHistory || []), { by: req.user._id, byName: req.user.name, at: new Date(), changes: [{ studentId: payload.studentId, from, to: payload.status }], reason: payload.reason }];
    const updated = await db.updateById('attendance', existing._id, { records, conducted: countsFor(records).conducted, edited: true, editHistory });
    const student = await db.findById('students', payload.studentId);
    if (student?.userId) {
      await notify(student.userId, {
        title: 'Attendance corrected',
        message: `Your attendance for ${new Date(existing.date).toLocaleDateString()} period ${existing.period} was changed from ${from} to ${payload.status}. Reason: ${payload.reason}`,
        type: 'info',
        link: '/attendance/me',
      });
    }
    await logAudit(req, { action: 'correct', resource: 'Attendance', resourceId: existing._id, description: `Attendance corrected for ${student?.studentId || payload.studentId}: ${from} → ${payload.status}`, meta: { reason: payload.reason } });
    await decorateAttendance(updated);
    res.json({ success: true, data: updated, message: 'Attendance corrected with audit trail' });
  })
);

/* ---------------------------------- Defaulters & shortage alerts ---------------------------------- */
router.get(
  '/attendance/defaulters',
  requirePermission('attendance.read'),
  asyncHandler(async (req, res) => {
    if (req.user.role === 'student') throw ApiError.forbidden();
    const settings = await getSettings();
    const threshold = req.query.threshold ? Number(req.query.threshold) : Number(settings.attendanceThreshold) || 75;
    const filter = {};
    const faculty = await facultyOf(req);
    if (req.user.role === 'faculty') {
      if (!faculty) return res.json({ success: true, data: [], meta: { threshold } });
      filter.facultyId = faculty._id;
    } else if (req.user.role === 'hod' && req.user.departmentId) filter.departmentId = req.user.departmentId;
    else if (req.query.departmentId) filter.departmentId = String(req.query.departmentId);
    if (req.query.subjectId) filter.subjectId = String(req.query.subjectId);
    if (req.query.semester) filter.semester = Number(req.query.semester);
    const docs = await db.find('attendance', filter);
    const subjects = await db.find('subjects', { _id: { $in: [...new Set(docs.map((d) => d.subjectId))].filter(Boolean) } });
    const students = await db.find('students', { _id: { $in: [...new Set(docs.flatMap((d) => (d.records || []).map((r) => String(r.studentId))))] } });
    await db.populate(students, {
      userId: { collection: 'users', select: ['name', 'email'] },
      departmentId: { collection: 'departments', select: ['name', 'code'] },
    });
    const sMap = new Map(students.map((s) => [String(s._id), s]));
    const subMap = new Map(subjects.map((s) => [String(s._id), s]));
    const agg = new Map();
    for (const d of docs) {
      for (const r of d.records || []) {
        if (r.status === 'excused') continue;
        const key = `${d.subjectId}:${r.studentId}`;
        if (!agg.has(key)) agg.set(key, { subjectId: d.subjectId, studentId: String(r.studentId), attended: 0, conducted: 0, late: 0, absent: 0 });
        const a = agg.get(key);
        a.conducted += 1;
        if (r.status === 'present') a.attended += 1;
        else if (r.status === 'late') { a.attended += 1; a.late += 1; }
        else a.absent += 1;
      }
    }
    const defaulterList = [];
    for (const a of agg.values()) {
      const pct = percentage(a.attended, a.conducted);
      if (a.conducted > 0 && pct < threshold) {
        const st = sMap.get(a.studentId);
        const sub = subMap.get(a.subjectId);
        defaulterList.push({
          ...a,
          percentage: pct,
          shortfall: round(threshold - pct, 2),
          lecturesNeeded: Math.max(0, Math.ceil((threshold / 100) * a.conducted - a.attended)),
          level: pct < threshold - 10 ? 'critical' : 'warning',
          studentCode: st?.studentId || '',
          name: st?.user?.name || '',
          email: st?.user?.email || '',
          guardianEmail: st?.guardianEmail || '',
          guardianPhone: st?.guardianPhone || '',
          department: st?.department?.name || '',
          semester: st?.semester || null,
          subject: sub?.name || '',
          subjectCode: sub?.code || '',
        });
      }
    }
    defaulterList.sort((a, b) => a.percentage - b.percentage);
    res.json({ success: true, data: defaulterList, meta: { threshold, count: defaulterList.length } });
  })
);

router.post(
  '/attendance/notify-shortage',
  requirePermission('attendance.write', 'attendance.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(
      { subjectId: id({ required: false }), threshold: num({ min: 0, max: 100 }), notifyParents: { type: 'boolean' }, sendEmail: { type: 'boolean' } },
      req.body
    );
    const settings = await getSettings();
    const threshold = payload.threshold ?? Number(settings.attendanceThreshold) ?? 75;
    const filter = {};
    const faculty = await facultyOf(req);
    if (req.user.role === 'faculty') {
      if (!faculty) throw ApiError.forbidden();
      filter.facultyId = faculty._id;
      if (payload.subjectId) {
        const sub = await db.findById('subjects', payload.subjectId);
        if (!sub) throw ApiError.notFound('Subject not found');
        if (String(sub.facultyId) !== String(faculty._id)) throw ApiError.forbidden('You can only notify for subjects allocated to you');
        filter.subjectId = sub._id;
      }
    } else if (req.user.role === 'hod' && req.user.departmentId) {
      filter.departmentId = req.user.departmentId;
      if (payload.subjectId) filter.subjectId = payload.subjectId;
    } else if (payload.subjectId) filter.subjectId = payload.subjectId;

    const docs = await db.find('attendance', filter);
    const subjects = await db.find('subjects', { _id: { $in: [...new Set(docs.map((d) => d.subjectId))].filter(Boolean) } });
    const subMap = new Map(subjects.map((s) => [String(s._id), s]));
    const students = await db.find('students', { _id: { $in: [...new Set(docs.flatMap((d) => (d.records || []).map((r) => String(r.studentId))))] } });
    const sMap = new Map(students.map((s) => [String(s._id), s]));
    const agg = new Map();
    for (const d of docs) {
      for (const r of d.records || []) {
        if (r.status === 'excused') continue;
        const key = `${d.subjectId}:${r.studentId}`;
        if (!agg.has(key)) agg.set(key, { subjectId: d.subjectId, studentId: String(r.studentId), attended: 0, conducted: 0 });
        const a = agg.get(key);
        a.conducted += 1;
        if (r.status === 'present' || r.status === 'late') a.attended += 1;
      }
    }
    // Group findings per student.
    const perStudent = new Map();
    for (const a of agg.values()) {
      if (a.conducted === 0) continue;
      const pct = percentage(a.attended, a.conducted);
      if (pct >= threshold) continue;
      const sub = subMap.get(a.subjectId);
      if (!perStudent.has(a.studentId)) perStudent.set(a.studentId, { list: [], worst: pct });
      const entry = perStudent.get(a.studentId);
      entry.list.push(`${sub?.name || 'Subject'} (${pct}%, ${a.attended}/${a.conducted})`);
      entry.worst = Math.min(entry.worst, pct);
    }
    let notified = 0;
    let emailed = 0;
    for (const [studentId, entry] of perStudent.entries()) {
      const st = sMap.get(studentId);
      const user = st?.userId ? await db.findById('users', st.userId) : null;
      const message = `Attendance shortage alert (threshold ${threshold}%): ${entry.list.join('; ')}. Please attend classes regularly and contact your faculty mentor.`;
      if (user) {
        await notify(user._id, {
          title: 'Attendance shortage alert',
          message,
          type: 'warning',
          link: '/attendance/me',
          sendEmail: !!payload.sendEmail,
          email: user.email,
        });
        notified += 1;
        if (payload.sendEmail && user.email) emailed += 1;
      }
      if (payload.notifyParents && st?.guardianEmail && payload.sendEmail) {
        await sendMail({ to: st.guardianEmail, subject: 'Attendance shortage notice', text: `Dear Parent/Guardian of ${user?.name || st.studentId} (${st.studentId}),\n\n${message}\n\n— Smart Management System` });
        emailed += 1;
      }
    }
    await logAudit(req, { action: 'notify_shortage', resource: 'Attendance', description: `Shortage alerts sent to ${notified} student(s)`, meta: { threshold, subjectId: payload.subjectId || null } });
    res.json({ success: true, notified, emailed, message: `Shortage alerts sent to ${notified} student(s)` });
  })
);

/* ---------------------------------- Correction requests ---------------------------------- */
router.get(
  '/attendance-corrections',
  requirePermission('attendance.read'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query, 10);
    const filter = {};
    if (req.user.role === 'student') filter.requestedBy = req.user._id;
    else if (req.query.status) filter.status = String(req.query.status);
    if (req.query.status && req.user.role === 'student') filter.status = String(req.query.status);
    const result = await db.paginate('attendanceCorrections', filter, {
      page,
      limit,
      sort: { createdAt: -1 },
      populate: {
        studentId: { collection: 'students', select: ['studentId', 'semester', 'section', 'userId', 'departmentId'] },
        subjectId: { collection: 'subjects', select: ['name', 'code', 'facultyId'] },
        requestedBy: { collection: 'users', select: ['name', 'email'] },
        reviewedBy: { collection: 'users', select: ['name'] },
      },
    });
    const items = result.items.map((c) => {
      if (['hod', 'faculty'].includes(req.user.role) && req.user.departmentId && c.student?.departmentId !== req.user.departmentId) return null;
      if (req.user.role === 'faculty' && c.subject?.facultyId) {
        const cf = c.subject.facultyId;
        if (!req._facultyId) return c;
      }
      return c;
    }).filter(Boolean).map((c) => ({
      ...c,
      studentName: c.student?.user?.name || '',
      studentCode: c.student?.studentId || '',
      subject: c.subject ? { _id: c.subject._id, name: c.subject.name, code: c.subject.code } : null,
      requesterName: c.requestedBy?.name || '',
      reviewerName: c.reviewedBy?.name || '',
      student: undefined,
    }));
    res.json({ success: true, data: items, meta: { total: result.total, page: result.page, limit: result.limit, pages: result.pages } });
  })
);

router.post(
  '/attendance-corrections',
  requirePermission('attendance.correct.request'),
  asyncHandler(async (req, res) => {
    if (req.user.role !== 'student') throw ApiError.forbidden('Correction requests are submitted by students');
    const payload = validatePayload(
      { attendanceId: id({ required: true }), requestedStatus: enumOf(['present', 'absent', 'late'], { required: true }), reason: str({ required: true, minLength: 5, maxLength: 600 }) },
      req.body
    );
    const { student } = await getProfile(req);
    if (!student) throw ApiError.notFound('Student profile not found');
    const att = await db.findById('attendance', payload.attendanceId);
    if (!att) throw ApiError.notFound('Attendance record not found');
    const rec = (att.records || []).find((r) => String(r.studentId) === String(student._id));
    if (!rec) throw ApiError.forbidden('This lecture does not include you');
    if (rec.status === payload.requestedStatus) throw ApiError.badRequest('Your attendance already has the requested status');
    const open = await db.findOne('attendanceCorrections', { attendanceId: att._id, studentId: student._id, status: 'pending' });
    if (open) throw ApiError.conflict('You already have a pending correction request for this lecture');
    const correction = await db.insert('attendanceCorrections', {
      attendanceId: att._id,
      studentId: student._id,
      requestedBy: req.user._id,
      subjectId: att.subjectId,
      currentStatus: rec.status,
      requestedStatus: payload.requestedStatus,
      reason: payload.reason,
      status: 'pending',
    });
    const subject = await db.findById('subjects', att.subjectId);
    const faculty = att.facultyId ? await db.findById('faculty', att.facultyId) : subject?.facultyId ? await db.findById('faculty', subject.facultyId) : null;
    if (faculty?.userId) {
      await notify(faculty.userId, {
        title: 'Attendance correction request',
        message: `${req.user.name} (${student.studentId}) requested ${payload.requestedStatus} for ${subject?.name || 'a lecture'} on ${new Date(att.date).toLocaleDateString()}.`,
        type: 'info',
        link: '/attendance/corrections',
      });
    }
    await logAudit(req, { action: 'request', resource: 'AttendanceCorrection', resourceId: correction._id, description: `Attendance correction requested (${rec.status} → ${payload.requestedStatus})` });
    res.status(201).json({ success: true, data: correction, message: 'Correction request submitted' });
  })
);

router.patch(
  '/attendance-corrections/:id',
  requirePermission('attendance.correct', 'attendance.manage'),
  asyncHandler(async (req, res) => {
    const correction = await db.findById('attendanceCorrections', req.params.id);
    if (!correction) throw ApiError.notFound('Correction request not found');
    if (correction.status !== 'pending') throw ApiError.conflict('This request has already been processed');
    const payload = validatePayload({ status: enumOf(['approved', 'rejected']), reviewRemarks: str({ maxLength: 400 }) }, req.body);
    const att = await db.findById('attendance', correction.attendanceId);
    if (!att) throw ApiError.notFound('The related attendance record no longer exists');
    if (req.user.role === 'faculty') {
      const faculty = await facultyOf(req);
      if (!faculty || String(att.facultyId) !== String(faculty._id)) throw ApiError.forbidden('You can only review corrections for your own lectures');
    } else if (req.user.role === 'hod' && req.user.departmentId && String(att.departmentId) !== String(req.user.departmentId)) {
      throw ApiError.forbidden('This lecture belongs to another department');
    }
    if (att.locked) throw ApiError.conflict('Attendance for this lecture is locked');
    if (payload.status === 'approved') {
      const records = [...(att.records || [])];
      const idx = records.findIndex((r) => String(r.studentId) === String(correction.studentId));
      if (idx === -1) throw ApiError.conflict('The student is no longer part of this attendance sheet');
      const from = records[idx].status;
      records[idx] = { ...records[idx], status: correction.requestedStatus };
      const editHistory = [...(att.editHistory || []), { by: req.user._id, byName: req.user.name, at: new Date(), changes: [{ studentId: correction.studentId, from, to: correction.requestedStatus }], reason: `Approved correction request: ${correction.reason}` }];
      await db.updateById('attendance', att._id, { records, conducted: countsFor(records).conducted, edited: true, editHistory });
      await logAudit(req, { action: 'approve', resource: 'Attendance', resourceId: att._id, description: `Approved attendance correction (${from} → ${correction.requestedStatus})`, meta: { correctionId: correction._id, reason: correction.reason } });
    }
    const updated = await db.updateById('attendanceCorrections', correction._id, {
      status: payload.status,
      reviewRemarks: payload.reviewRemarks || '',
      reviewedBy: req.user._id,
      resolvedAt: new Date(),
    });
    await notify(correction.requestedBy, {
      title: `Attendance correction ${payload.status}`,
      message: `Your attendance correction request was ${payload.status} by ${req.user.name}${payload.reviewRemarks ? `: ${payload.reviewRemarks}` : '.'}`,
      type: payload.status === 'approved' ? 'success' : 'warning',
      link: '/attendance/corrections',
    });
    res.json({ success: true, data: updated, message: `Correction request ${payload.status}` });
  })
);

module.exports = router;
