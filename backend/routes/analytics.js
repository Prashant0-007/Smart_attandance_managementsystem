// Academic analytics: student progress, institutional overview and academic risk detection.
const express = require('express');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { asyncHandler, round, percentage } = require('../utils/helpers');
const { requirePermission, getProfile } = require('../middleware/auth');
const { getSettings } = require('../services/settings');
const { notifyMany, notifyRole } = require('../services/notifications');
const { logAudit } = require('../services/audit');

const router = express.Router();

const isPrivileged = (user) => ['super_admin', 'principal'].includes(user.role);

/* -------------------------------- shared helpers -------------------------------- */

function attendanceTally(docs) {
  // Map studentId -> { attended, conducted, bySubject: Map(subjectId -> {attended, conducted}) , monthly: Map('YYYY-MM' -> {attended, conducted}) }
  const map = new Map();
  const get = (sid) => {
    if (!map.has(sid)) map.set(sid, { attended: 0, conducted: 0, bySubject: new Map(), monthly: new Map() });
    return map.get(sid);
  };
  for (const doc of docs) {
    const month = doc.date ? new Date(doc.date).toISOString().slice(0, 7) : null;
    for (const rec of doc.records || []) {
      if (rec.status === 'excused') continue;
      const attended = rec.status === 'present' || rec.status === 'late';
      const entry = get(String(rec.studentId));
      entry.conducted += 1;
      if (attended) entry.attended += 1;
      const subKey = String(doc.subjectId);
      if (!entry.bySubject.has(subKey)) entry.bySubject.set(subKey, { attended: 0, conducted: 0 });
      const sub = entry.bySubject.get(subKey);
      sub.conducted += 1;
      if (attended) sub.attended += 1;
      if (month) {
        if (!entry.monthly.has(month)) entry.monthly.set(month, { attended: 0, conducted: 0 });
        const m = entry.monthly.get(month);
        m.conducted += 1;
        if (attended) m.attended += 1;
      }
    }
  }
  return map;
}

async function attendanceForStudents(studentIds) {
  const all = await db.find('attendance', {});
  const tally = attendanceTally(all);
  const ids = studentIds.map(String);
  const out = new Map();
  for (const id of ids) out.set(id, tally.get(id) || { attended: 0, conducted: 0, bySubject: new Map(), monthly: new Map() });
  return out;
}

async function assignmentCompletion(student) {
  const filter = { status: 'published' };
  if (student.departmentId) filter.departmentId = student.departmentId;
  if (student.courseId) filter.courseId = student.courseId;
  filter.semester = Number(student.semester);
  if (student.section) filter.section = String(student.section || 'A').toUpperCase();
  const relevant = (await db.find('assignments', filter)).filter((a) => !a.section || String(a.section).toUpperCase() === String(student.section || 'A').toUpperCase());
  if (!relevant.length) return { assigned: 0, submitted: 0, evaluated: 0, late: 0, completion: null, pending: 0 };
  const subs = await db.find('submissions', { studentId: student._id });
  const subByAssignment = new Map(subs.map((s) => [String(s.assignmentId), s]));
  let submitted = 0;
  let evaluated = 0;
  let late = 0;
  for (const a of relevant) {
    const sub = subByAssignment.get(String(a._id));
    if (!sub) continue;
    if (sub.status !== 'rejected') submitted += 1;
    if (sub.status === 'evaluated') evaluated += 1;
    if (sub.status === 'late' || sub.lateByDays > 0) late += 1;
  }
  return {
    assigned: relevant.length,
    submitted,
    evaluated,
    late,
    pending: relevant.length - submitted,
    completion: percentage(submitted, relevant.length),
  };
}

async function resultsForStudent(studentId, { publishedOnly = false } = {}) {
  const rows = (await db.find('results', { studentId })).filter((r) => {
    if (r.status === 'rejected') return false;
    return publishedOnly ? r.status === 'published' : true;
  });
  await db.populate(rows, {
    subjectId: { collection: 'subjects', select: ['name', 'code', 'credits', 'semester'] },
    examinationId: { collection: 'examinations', select: ['name', 'type', 'semester', 'published'] },
  });
  return rows;
}

function marksSummary(rows) {
  const graded = rows.filter((r) => Number(r.maxMarks) > 0);
  if (!graded.length) return { average: null, best: null, weakest: null, passed: 0, failed: 0, count: 0 };
  const pcts = graded.map((r) => ({ pct: (Number(r.marksObtained) / Number(r.maxMarks)) * 100, row: r }));
  const avg = pcts.reduce((sum, p) => sum + p.pct, 0) / pcts.length;
  const sorted = [...pcts].sort((a, b) => a.pct - b.pct);
  const passed = graded.filter((r) => Number(r.marksObtained) >= Number(r.passMarks)).length;
  return {
    average: round(avg, 2),
    best: { subject: sorted[sorted.length - 1].row.subject?.name || 'Subject', percentage: round(sorted[sorted.length - 1].pct, 2) },
    weakest: { subject: sorted[0].row.subject?.name || 'Subject', percentage: round(sorted[0].pct, 2) },
    passed,
    failed: graded.length - passed,
    count: graded.length,
  };
}

function riskFromIndicators({ attendance, marks, completion }, thresholds) {
  const indicators = [];
  const attendanceValue = attendance.conducted > 0 ? round((attendance.attended / attendance.conducted) * 100, 2) : null;
  const marksValue = marks.average;
  const completionValue = completion.completion;
  if (attendanceValue !== null && attendanceValue < thresholds.attendanceMin) {
    indicators.push({ key: 'attendance', label: 'Low attendance', value: attendanceValue, threshold: thresholds.attendanceMin });
  }
  if (marksValue !== null && marksValue < thresholds.marksMin) {
    indicators.push({ key: 'marks', label: 'Low marks', value: marksValue, threshold: thresholds.marksMin });
  }
  if (completionValue !== null && completionValue < thresholds.assignmentCompletionMin) {
    indicators.push({ key: 'assignments', label: 'Low assignment completion', value: completionValue, threshold: thresholds.assignmentCompletionMin });
  }
  const score = indicators.length;
  return {
    level: score >= 2 ? 'high' : score === 1 ? 'medium' : 'low',
    indicators,
    attendancePercentage: attendanceValue,
    marksPercentage: marksValue,
    assignmentCompletion: completionValue,
  };
}

async function computeStudentAnalytics(student) {
  const settings = await getSettings();
  const attendanceMap = await attendanceForStudents([student._id]);
  const attendance = attendanceMap.get(String(student._id));
  const results = await resultsForStudent(student._id, { publishedOnly: false });
  const completion = await assignmentCompletion(student);
  const thresholds = settings.riskThresholds || { attendanceMin: 75, marksMin: 40, assignmentCompletionMin: 60 };
  const overall = marksSummary(results);
  const risk = riskFromIndicators({ attendance, marks: overall, completion }, thresholds);

  // Subject-wise attendance
  const subjectAttendance = [];
  for (const [subjectId, counts] of attendance.bySubject.entries()) {
    // eslint-disable-next-line no-await-in-loop
    const subject = await db.findById('subjects', subjectId);
    subjectAttendance.push({
      subjectId,
      subjectName: subject?.name || 'Subject',
      code: subject?.code || '',
      attended: counts.attended,
      conducted: counts.conducted,
      percentage: percentage(counts.attended, counts.conducted),
      threshold: settings.attendanceThreshold,
      shortage: counts.conducted > 0 && percentage(counts.attended, counts.conducted) < settings.attendanceThreshold,
    });
  }
  subjectAttendance.sort((a, b) => a.percentage - b.percentage);

  // Subject-wise performance inside every exam type
  const subjectPerformance = new Map();
  for (const r of results) {
    const sKey = r.subjectId?._id || String(r.subjectId);
    if (!subjectPerformance.has(sKey)) {
      subjectPerformance.set(sKey, { subjectId: sKey, subjectName: r.subjectId?.name || 'Subject', code: r.subjectId?.code || '', credits: r.subjectId?.credits || 0, entries: [] });
    }
    subjectPerformance.get(sKey).entries.push({
      examination: r.examinationId?.name || 'Examination',
      type: r.examinationId?.type || 'internal',
      marksObtained: r.marksObtained,
      maxMarks: r.maxMarks,
      percentage: r.maxMarks ? round((r.marksObtained / r.maxMarks) * 100, 2) : 0,
      grade: r.grade,
    });
  }
  const subjects = Array.from(subjectPerformance.values()).map((s) => ({
    ...s,
    average: round(s.entries.reduce((sum, e) => sum + e.percentage, 0) / s.entries.length, 2),
  }));

  // Internal vs external split
  const internal = marksSummary(results.filter((r) => ['internal', 'practical', 'model'].includes(r.examinationId?.type)));
  const semester = marksSummary(results.filter((r) => r.examinationId?.type === 'semester'));

  // Semester-wise performance
  const semMap = new Map();
  for (const r of results) {
    const sem = Number(r.subjectId?.semester ?? r.examinationId?.semester ?? student.semester);
    if (!semMap.has(sem)) semMap.set(sem, { semester: sem, rows: [], credits: 0, weightedPoints: 0 });
    const g = semMap.get(sem);
    g.rows.push(r);
    if (r.status === 'published') {
      const credits = Number(r.subjectId?.credits) || 0;
      g.credits += credits;
      g.weightedPoints += Number(r.gradePoint || 0) * credits;
    }
  }
  const semesterWise = Array.from(semMap.values())
    .map((g) => ({
      semester: g.semester,
      summary: marksSummary(g.rows),
      sgpa: g.credits > 0 ? round(g.weightedPoints / g.credits, 2) : null,
    }))
    .sort((a, b) => a.semester - b.semester);

  // Attendance trend (monthly)
  const attendanceTrend = Array.from(attendance.monthly.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, c]) => ({ month, percentage: percentage(c.attended, c.conducted), attended: c.attended, conducted: c.conducted }));

  // Attendance vs performance comparison
  const attendancePercentage = attendance.conducted > 0 ? round((attendance.attended / attendance.conducted) * 100, 2) : null;

  return {
    student: {
      _id: student._id,
      studentId: student.studentId,
      name: student.name,
      rollNo: student.rollNo,
      departmentId: student.departmentId,
      courseId: student.courseId,
      semester: student.semester,
      section: student.section,
      cgpa: student.cgpa,
    },
    attendance: {
      attended: attendance.attended,
      conducted: attendance.conducted,
      percentage: attendancePercentage,
      threshold: settings.attendanceThreshold,
      shortage: attendance.conducted > 0 && attendancePercentage < settings.attendanceThreshold,
      subjects: subjectAttendance,
      trend: attendanceTrend,
    },
    performance: {
      overall,
      internal,
      semester,
      subjects,
      semesterWise,
    },
    assignments: completion,
    comparison: {
      attendancePercentage,
      marksPercentage: overall.average,
      aligned: attendancePercentage !== null && overall.average !== null
        ? Math.abs(attendancePercentage - overall.average) <= 15
        : null,
    },
    risk,
    thresholds,
  };
}

/* ------------------------------- student analytics ------------------------------- */

router.get(
  '/student/:id',
  requirePermission('analytics.read'),
  asyncHandler(async (req, res) => {
    const target = await db.findById('students', req.params.id);
    if (!target) throw ApiError.notFound('Student not found');
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student || student._id !== target._id) throw ApiError.forbidden('You can only view your own analytics');
    } else if (req.user.role === 'hod' && req.user.departmentId && target.departmentId !== req.user.departmentId) {
      throw ApiError.forbidden('You can only view analytics for your department');
    }
    const data = await computeStudentAnalytics(target);
    if (req.user.role === 'student') {
      // Students only ever see their own published results detail
      const publishedOnly = await resultsForStudent(target._id, { publishedOnly: true });
      data.performance.publishedSummary = marksSummary(publishedOnly);
    }
    res.json({ success: true, data });
  })
);

/* --------------------------------- student risk --------------------------------- */

router.get(
  '/risk',
  requirePermission('risk.read'),
  asyncHandler(async (req, res) => {
    const settings = await getSettings();
    const thresholds = settings.riskThresholds || { attendanceMin: 75, marksMin: 40, assignmentCompletionMin: 60 };
    const filter = { status: 'active' };
    if (req.query.departmentId) filter.departmentId = String(req.query.departmentId);
    if (req.query.semester) filter.semester = Number(req.query.semester);
    if (req.query.courseId) filter.courseId = String(req.query.courseId);
    if (req.query.section) filter.section = String(req.query.section).toUpperCase();
    if (req.user.role === 'hod' && req.user.departmentId && !req.query.departmentId) filter.departmentId = req.user.departmentId;
    if (req.user.role === 'faculty') {
      const { faculty } = await getProfile(req);
      if (faculty?.departmentId) filter.departmentId = faculty.departmentId;
    }
    const students = await db.find('students', filter);
    const attendanceMap = await attendanceForStudents(students.map((s) => s._id));
    const allResults = await db.find('results', { studentId: { $in: students.map((s) => s._id) }, status: { $ne: 'rejected' } });
    const resultsByStudent = new Map();
    for (const r of allResults) {
      const k = String(r.studentId);
      if (!resultsByStudent.has(k)) resultsByStudent.set(k, []);
      resultsByStudent.get(k).push(r);
    }
    const assignmentsAll = await db.find('assignments', { status: 'published' });
    const relevantAssignmentIds = new Set(assignmentsAll.map((a) => String(a._id)));
    const subsAll = await db.find('submissions', { studentId: { $in: students.map((s) => s._id) } });
    const subsByStudent = new Map();
    for (const s of subsAll) {
      if (!relevantAssignmentIds.has(String(s.assignmentId))) continue;
      const k = String(s.studentId);
      if (!subsByStudent.has(k)) subsByStudent.set(k, new Map());
      subsByStudent.get(k).set(String(s.assignmentId), s);
    }
    const rows = [];
    for (const s of students) {
      const attendance = attendanceMap.get(String(s._id)) || { attended: 0, conducted: 0, bySubject: new Map(), monthly: new Map() };
      const marks = marksSummary(resultsByStudent.get(String(s._id)) || []);
      const relevant = assignmentsAll.filter(
        (a) =>
          Number(a.semester) === Number(s.semester) &&
          (!a.departmentId || a.departmentId === s.departmentId) &&
          (!a.courseId || a.courseId === s.courseId) &&
          String(a.section || 'A').toUpperCase() === String(s.section || 'A').toUpperCase()
      );
      const studentSubs = subsByStudent.get(String(s._id)) || new Map();
      let submitted = 0;
      for (const a of relevant) {
        const sub = studentSubs.get(String(a._id));
        if (sub && sub.status !== 'rejected') submitted += 1;
      }
      const completion = {
        assigned: relevant.length,
        submitted,
        completion: relevant.length ? percentage(submitted, relevant.length) : null,
      };
      const risk = riskFromIndicators({ attendance, marks, completion }, thresholds);
      if (!risk.indicators.length) continue;
      rows.push({
        student: { _id: s._id, studentId: s.studentId, name: s.name, rollNo: s.rollNo, departmentId: s.departmentId, semester: s.semester, section: s.section, guardianEmail: s.guardianEmail },
        ...risk,
      });
    }
    rows.sort((a, b) => (b.level === 'high' ? 2 : b.level === 'medium' ? 1 : 0) - (a.level === 'high' ? 2 : a.level === 'medium' ? 1 : 0) || b.indicators.length - a.indicators.length);
    await db.populate(rows.map((r) => r.student), { departmentId: { collection: 'departments', select: ['name', 'code'] } });
    for (const r of rows) r.student.departmentName = r.student.departmentId?.name || '';
    res.json({
      success: true,
      data: rows,
      meta: {
        thresholds,
        totalEvaluated: students.length,
        flagged: rows.length,
        high: rows.filter((r) => r.level === 'high').length,
        medium: rows.filter((r) => r.level === 'medium').length,
        note: 'Risk indicators are decision-support suggestions only. No automatic penalty is applied.',
      },
    });
  })
);

// Generate / refresh support alerts to faculty and HODs for flagged students.
router.post(
  '/risk/alerts',
  requirePermission('risk.read'),
  asyncHandler(async (req, res) => {
    const departmentId = req.user.role === 'hod' && req.user.departmentId ? req.user.departmentId : req.body?.departmentId || null;
    const settings = await getSettings();
    const thresholds = settings.riskThresholds || { attendanceMin: 75, marksMin: 40, assignmentCompletionMin: 60 };
    const filter = { status: 'active' };
    if (departmentId) filter.departmentId = String(departmentId);
    if (req.body?.semester) filter.semester = Number(req.body.semester);
    const students = await db.find('students', filter);
    if (!students.length) return res.json({ success: true, data: { flagged: 0, notified: 0 }, message: 'No active students in scope' });
    const attendanceMap = await attendanceForStudents(students.map((s) => s._id));
    const allResults = await db.find('results', { studentId: { $in: students.map((s) => s._id) }, status: { $ne: 'rejected' } });
    const resultsByStudent = new Map();
    for (const r of allResults) {
      const k = String(r.studentId);
      if (!resultsByStudent.has(k)) resultsByStudent.set(k, []);
      resultsByStudent.get(k).push(r);
    }
    const flagged = [];
    for (const s of students) {
      const attendance = attendanceMap.get(String(s._id));
      const marks = marksSummary(resultsByStudent.get(String(s._id)) || []);
      const risk = riskFromIndicators({ attendance: attendance || { attended: 0, conducted: 0 }, marks, completion: { completion: null } }, thresholds);
      if (risk.indicators.length >= 2) flagged.push({ student: s, risk });
    }
    if (!flagged.length) return res.json({ success: true, data: { flagged: 0, notified: 0 }, message: 'No students currently match multiple risk indicators' });
    const payload = {
      type: 'risk',
      title: 'Academic risk alerts',
      message: `${flagged.length} student(s) show multiple risk indicators (attendance, marks, assignments). Please review and offer academic support.`,
      link: '/analytics/risk',
    };
    const hods = await db.find('users', { role: 'hod', isActive: true, ...(departmentId ? { departmentId } : {}) });
    await notifyMany(hods.map((u) => u._id), payload);
    if (!hods.length) await notifyRole('principal', payload);
    for (const f of flagged) {
      const depts = departmentId ? [departmentId] : [f.student.departmentId];
      for (const d of depts) {
        // eslint-disable-next-line no-await-in-loop
        const faculty = await db.find('users', { role: 'faculty', isActive: true, departmentId: d });
        // eslint-disable-next-line no-await-in-loop
        await notifyMany(faculty.map((u) => u._id), {
          type: 'risk',
          title: 'Student needs academic support',
          message: `${f.student.name} (${f.student.studentId}) flagged: ${f.risk.indicators.map((i) => i.label).join(', ')}.`,
          link: '/analytics/risk',
        });
      }
    }
    await logAudit(req, { action: 'risk_alerts', collection: 'notifications', description: `Generated support alerts for ${flagged.length} at-risk students`, meta: { flagged: flagged.length } });
    res.json({ success: true, data: { flagged: flagged.length, notified: hods.length }, message: `Support alerts sent for ${flagged.length} student(s)` });
  })
);

/* ------------------------------ institutional overview ------------------------------ */

async function buildOverview({ academicYearId = null, departmentId = null } = {}) {
  const studentFilter = {};
  if (departmentId) studentFilter.departmentId = departmentId;
  if (academicYearId) studentFilter.academicYearId = academicYearId;
  const students = await db.find('students', studentFilter);
  const faculty = await db.find('faculty', departmentId ? { departmentId } : {});
  const departments = await db.find('departments', {});
  const courses = await db.find('courses', departmentId ? { departmentId } : {});
  const attendance = await db.find('attendance', departmentId ? { departmentId } : {});
  const studentIds = new Set(students.map((s) => String(s._id)));
  const attendanceTallyMap = attendanceTally(attendance);

  let attended = 0;
  let conducted = 0;
  for (const sid of studentIds) {
    const t = attendanceTallyMap.get(sid);
    if (t) {
      attended += t.attended;
      conducted += t.conducted;
    }
  }

  // Monthly attendance trend across all students in scope
  const monthMap = new Map();
  for (const doc of attendance) {
    const month = doc.date ? new Date(doc.date).toISOString().slice(0, 7) : null;
    if (!month) continue;
    if (!monthMap.has(month)) monthMap.set(month, { attended: 0, conducted: 0 });
    const m = monthMap.get(month);
    for (const rec of doc.records || []) {
      if (!studentIds.has(String(rec.studentId)) || rec.status === 'excused') continue;
      m.conducted += 1;
      if (rec.status === 'present' || rec.status === 'late') m.attended += 1;
    }
  }
  const attendanceTrend = Array.from(monthMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, c]) => ({ month, percentage: percentage(c.attended, c.conducted), attended: c.attended, conducted: c.conducted }));

  // Students by department
  const deptCounts = new Map();
  for (const s of students) {
    const k = String(s.departmentId || 'unassigned');
    deptCounts.set(k, (deptCounts.get(k) || 0) + 1);
  }
  const studentsByDepartment = departments.map((d) => ({ departmentId: d._id, name: d.name, code: d.code, students: deptCounts.get(String(d._id)) || 0 }));

  // Academic performance from results of in-scope students (published + verified, not rejected)
  const results = (await db.find('results', { studentId: { $in: students.map((s) => s._id) }, status: { $ne: 'rejected' } }));
  const graded = results.filter((r) => Number(r.maxMarks) > 0);
  const gradedIds = new Set(students.map((s) => String(s._id)));
  const scopedGraded = graded.filter((r) => gradedIds.has(String(r.studentId)));
  const overallAverage = scopedGraded.length ? round(scopedGraded.reduce((sum, r) => sum + (r.marksObtained / r.maxMarks) * 100, 0) / scopedGraded.length, 2) : 0;
  const overallPass = scopedGraded.length ? percentage(scopedGraded.filter((r) => r.marksObtained >= r.passMarks).length, scopedGraded.length).value ?? percentage(scopedGraded.filter((r) => r.marksObtained >= r.passMarks).length, scopedGraded.length) : 0;

  const gradeDist = new Map();
  for (const r of scopedGraded) gradeDist.set(r.grade || 'NA', (gradeDist.get(r.grade || 'NA') || 0) + 1);
  const gradeDistribution = Array.from(gradeDist.entries()).map(([grade, count]) => ({ grade, count })).sort((a, b) => a.grade.localeCompare(b.grade));

  // Placement statistics from applications (selected / shortlisted / interview) — only join in-scope students
  const applications = await db.find('applications', { studentId: { $in: students.map((s) => s._id) } });
  const selected = applications.filter((a) => a.status === 'selected');
  const interviews = applications.filter((a) => a.interview && a.interview.date);
  const jobs = await db.find('jobs', {});
  const internships = jobs.filter((j) => j.type === 'internship').length;
  const jobOpenings = jobs.filter((j) => j.type === 'job').length;

  // Grievances
  const grievances = await db.find('grievances', departmentId ? { departmentId } : {});
  const pendingGrievances = grievances.filter((g) => ['submitted', 'assigned', 'under_review'].includes(g.status)).length;
  const resolvedGrievances = grievances.filter((g) => g.status === 'resolved');
  const avgResolutionHours = resolvedGrievances.length
    ? round(
        resolvedGrievances.reduce((sum, g) => sum + Math.max(0, (new Date(g.resolvedAt || g.updatedAt || g.createdAt).getTime() - new Date(g.createdAt).getTime()) / 3600000), 0) /
          resolvedGrievances.length,
        1
      )
    : null;

  // Scholarships
  const scholarshipApps = await db.find('scholarshipApplications', { studentId: { $in: students.map((s) => s._id) } });
  const scholarships = await db.find('scholarships', {});
  const scholarshipStats = {
    listed: scholarships.length,
    open: scholarships.filter((s) => s.status === 'open').length,
    applications: scholarshipApps.length,
    approved: scholarshipApps.filter((a) => a.status === 'approved').length,
    disbursed: scholarshipApps.filter((a) => a.status === 'disbursed').length,
    pendingVerification: scholarshipApps.filter((a) => ['submitted', 'under_verification'].includes(a.status)).length,
  };

  // Institutional activities
  const events = await db.find('events', {});
  const registrations = await db.find('eventRegistrations', { studentId: { $in: students.map((s) => s._id) } });
  const activities = {
    total: events.length,
    upcoming: events.filter((e) => e.status === 'upcoming').length,
    completed: events.filter((e) => e.status === 'completed').length,
    registrations: registrations.length,
    byType: Array.from(
      events.reduce((m, e) => m.set(e.type || 'other', (m.get(e.type || 'other') || 0) + 1), new Map()).entries()
    ).map(([type, count]) => ({ type, count })),
  };

  // Faculty workload (timetable lectures + subjects allocated)
  const timetables = await db.find('timetables', departmentId ? { departmentId } : {});
  const subjects = await db.find('subjects', departmentId ? { departmentId } : {});
  const facultyWorkload = faculty.map((f) => ({
    facultyId: f._id,
    name: f.name,
    employeeId: f.employeeId,
    departmentId: f.departmentId,
    designation: f.designation,
    lectures: timetables.filter((t) => t.facultyId === f._id).length,
    subjects: subjects.filter((s) => s.facultyId === f._id).length,
  }));

  // IQAC documentation progress
  const iqac = await db.find('iqacRecords', departmentId ? { departmentId } : {});
  const iqacCategories = ['research', 'workshop', 'seminar', 'extension', 'faculty_achievement', 'student_achievement', 'student_progression', 'placement', 'documentation'];
  const iqacProgress = {
    total: iqac.length,
    verified: iqac.filter((r) => r.status === 'verified').length,
    submitted: iqac.filter((r) => r.status === 'submitted').length,
    draft: iqac.filter((r) => r.status === 'draft').length,
    byCategory: iqacCategories.map((category) => ({
      category,
      count: iqac.filter((r) => r.category === category).length,
      verified: iqac.filter((r) => r.category === category && r.status === 'verified').length,
    })),
  };

  return {
    filters: { academicYearId, departmentId },
    students: { total: students.length, active: students.filter((s) => s.status === 'active').length, byDepartment: studentsByDepartment },
    faculty: { total: faculty.length, active: faculty.filter((f) => f.status === 'active').length },
    departments: { total: departments.length },
    courses: { total: courses.length },
    attendance: { percentage: conducted > 0 ? round((attended / conducted) * 100, 2) : null, attended, conducted, trend: attendanceTrend },
    academics: { averagePercentage: overallAverage, passPercentage: overallPass, gradeDistribution, resultsRecorded: scopedGraded.length },
    placements: {
      totalApplications: applications.length,
      selected: selected.length,
      inInterview: interviews.length,
      placementRate: students.length ? round((new Set(selected.map((a) => String(a.studentId))).size / students.filter((s) => s.status === 'active').length) * 100, 2) : 0,
      jobs: jobOpenings,
      internships,
      internshipsFilled: applications.filter((a) => a.status === 'selected').length,
      companies: (await db.find('companies', {})).length,
    },
    grievances: { total: grievances.length, pending: pendingGrievances, resolved: resolvedGrievances.length, avgResolutionHours },
    scholarships: scholarshipStats,
    activities,
    facultyWorkload,
    iqac: iqacProgress,
  };
}

router.get(
  '/overview',
  requirePermission('analytics.read'),
  asyncHandler(async (req, res) => {
    const academicYearId = req.query.academicYearId ? String(req.query.academicYearId) : null;
    let departmentId = req.query.departmentId ? String(req.query.departmentId) : null;
    if (req.user.role === 'hod' && !departmentId) departmentId = req.user.departmentId || null;
    if (req.user.role === 'faculty' && !departmentId && req.user.departmentId) departmentId = req.user.departmentId;
    const data = await buildOverview({ academicYearId, departmentId });
    res.json({ success: true, data });
  })
);

module.exports = router;
module.exports.buildOverview = buildOverview;
module.exports.computeStudentAnalytics = computeStudentAnalytics;
module.exports.marksSummary = marksSummary;
