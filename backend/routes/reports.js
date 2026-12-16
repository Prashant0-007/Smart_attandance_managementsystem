// Institutional reporting: CSV, Excel and PDF exports for every domain.
// GET /api/reports?type=students&format=xlsx  (or /api/reports/students?format=pdf)
const express = require('express');
const db = require('../db');
const { asyncHandler, round } = require('../utils/helpers');
const { authenticate, requirePermission } = require('../middleware/auth');
const { sendCsv, sendExcel, sendPdf, pdfTable, pdfHeading } = require('../utils/exports');
const { getSettings } = require('../services/settings');

const router = express.Router();
router.use(authenticate);

const pct = (part, total) => (total > 0 ? round((part / total) * 100, 2) : 0);
const fmtDate = (v) => (v ? new Date(v).toISOString().slice(0, 10) : '');
const byId = (rows) => new Map(rows.map((r) => [String(r._id), r]));
const nameOf = (map, id, key = 'name') => (id && map.get(String(id)) ? map.get(String(id))[key] || map.get(String(id)).name || '' : '');

async function lookup(req) {
  const [departments, courses, subjects, academicYears, students, faculty, users] = await Promise.all([
    db.find('departments', {}),
    db.find('courses', {}),
    db.find('subjects', {}),
    db.find('academicYears', {}),
    db.find('students', {}),
    db.find('faculty', {}),
    db.find('users', {}),
  ]);
  const userMap = byId(users);
  const studentMap = new Map(students.map((s) => [String(s._id), { ...s, name: userMap.get(String(s.userId))?.name || 'Unknown', email: userMap.get(String(s.userId))?.email || '' }]));
  const facultyMap = new Map(faculty.map((f) => [String(f._id), { ...f, name: userMap.get(String(f.userId))?.name || 'Unknown', email: userMap.get(String(f.userId))?.email || '' }]));
  return {
    departments: byId(departments),
    courses: byId(courses),
    subjects: byId(subjects),
    academicYears: byId(academicYears),
    students: studentMap,
    studentRows: [...studentMap.values()].sort((a, b) => String(a.studentId || '').localeCompare(String(b.studentId || ''))),
    faculty: facultyMap,
    users: userMap,
    userRows: [...userMap.values()],
  };
}

const scopeStudents = (students, req, url) => {
  let rows = students;
  const dept = req.query.departmentId || (req.user.role === 'hod' ? req.user.departmentId : null);
  if (dept) rows = rows.filter((s) => String(s.departmentId) === String(dept));
  if (req.query.courseId) rows = rows.filter((s) => String(s.courseId) === String(req.query.courseId));
  if (req.query.semester) rows = rows.filter((s) => Number(s.semester) === Number(req.query.semester));
  if (req.query.status) rows = rows.filter((s) => s.status === String(req.query.status));
  return rows;
};

const REPORTS = {
  students: {
    title: 'Student Report',
    columns: [
      { key: 'studentId', label: 'Student ID', width: 18, flex: 1.3 },
      { key: 'name', label: 'Name', width: 24, flex: 1.6 },
      { key: 'department', label: 'Department', width: 20, flex: 1.4 },
      { key: 'course', label: 'Course', width: 22, flex: 1.4 },
      { key: 'semester', label: 'Sem', width: 8, flex: 0.5 },
      { key: 'section', label: 'Sec', width: 8, flex: 0.4 },
      { key: 'status', label: 'Status', width: 12, flex: 0.8 },
      { key: 'cgpa', label: 'CGPA', width: 10, flex: 0.6 },
      { key: 'guardianPhone', label: 'Guardian phone', width: 18, flex: 1.1 },
    ],
    async build(req) {
      const ctx = await lookup(req);
      const rows = scopeStudents(ctx.studentRows, req).map((s) => ({
        studentId: s.studentId || '',
        name: s.name,
        department: nameOf(ctx.departments, s.departmentId),
        course: nameOf(ctx.courses, s.courseId),
        semester: s.semester ?? '',
        section: s.section || '',
        status: s.status || '',
        cgpa: s.cgpa ?? '',
        guardianPhone: s.guardianPhone || '',
      }));
      return { rows, summary: [`Total students: ${rows.length}`, `Active: ${rows.filter((r) => r.status === 'active').length}`] };
    },
  },

  attendance: {
    title: 'Attendance Report',
    columns: [
      { key: 'studentId', label: 'Student ID', flex: 1.3 },
      { key: 'name', label: 'Name', flex: 1.6 },
      { key: 'department', label: 'Department', flex: 1.2 },
      { key: 'semester', label: 'Sem', flex: 0.5 },
      { key: 'conducted', label: 'Lectures', flex: 0.7 },
      { key: 'attended', label: 'Attended', flex: 0.7 },
      { key: 'percentage', label: '%', flex: 0.6 },
      { key: 'status', label: 'Status', flex: 0.9 },
    ],
    async build(req) {
      const ctx = await lookup(req);
      const settings = await getSettings();
      const threshold = Number(settings.attendanceThreshold ?? 75);
      const filter = {};
      if (req.query.subjectId) filter.subjectId = String(req.query.subjectId);
      if (req.query.departmentId) filter.departmentId = String(req.query.departmentId);
      if (req.query.semester) filter.semester = Number(req.query.semester);
      if (req.query.from || req.query.to) {
        const range = {};
        if (req.query.from) range.$gte = new Date(req.query.from).toISOString();
        if (req.query.to) {
          const to = new Date(req.query.to);
          to.setHours(23, 59, 59, 999);
          range.$lte = to.toISOString();
        }
        filter.date = range;
      }
      const docs = await db.find('attendance', filter);
      const agg = new Map();
      for (const d of docs) {
        for (const r of Array.isArray(d.records) ? d.records : []) {
          const key = String(r.studentId || r.student || '');
          if (!key) continue;
          if (!agg.has(key)) agg.set(key, { conducted: 0, attended: 0 });
          const row = agg.get(key);
          if (r.status === 'not_counted') continue;
          row.conducted += 1;
          if (r.status === 'present' || r.status === 'late' || r.present === true) row.attended += 1;
        }
      }
      let students = scopeStudents(ctx.studentRows, req).filter((s) => agg.has(String(s._id)));
      const rows = students
        .map((s) => {
          const a = agg.get(String(s._id));
          const percentage = pct(a.attended, a.conducted);
          return {
            studentId: s.studentId || '',
            name: s.name,
            department: nameOf(ctx.departments, s.departmentId),
            semester: s.semester ?? '',
            conducted: a.conducted,
            attended: a.attended,
            percentage,
            status: percentage < threshold ? 'Shortage' : 'OK',
          };
        })
        .sort((a, b) => a.percentage - b.percentage);
      return {
        rows,
        summary: [`Students tracked: ${rows.length}`, `Below ${threshold}%: ${rows.filter((r) => r.status === 'Shortage').length}`],
      };
    },
  },

  faculty: {
    title: 'Faculty Report',
    columns: [
      { key: 'employeeId', label: 'Employee ID', flex: 1.2 },
      { key: 'name', label: 'Name', flex: 1.6 },
      { key: 'department', label: 'Department', flex: 1.4 },
      { key: 'designation', label: 'Designation', flex: 1.2 },
      { key: 'qualification', label: 'Qualification', flex: 1.2 },
      { key: 'experienceYears', label: 'Exp (yrs)', flex: 0.7 },
      { key: 'employmentType', label: 'Type', flex: 0.8 },
      { key: 'status', label: 'Status', flex: 0.7 },
    ],
    async build(req) {
      const ctx = await lookup(req);
      let rows = [...ctx.faculty.values()];
      const dept = req.query.departmentId || (req.user.role === 'hod' ? req.user.departmentId : null);
      if (dept) rows = rows.filter((f) => String(f.departmentId) === String(dept));
      if (req.query.status) rows = rows.filter((f) => f.status === String(req.query.status));
      rows = rows.map((f) => ({
        employeeId: f.employeeId || '',
        name: f.name,
        department: nameOf(ctx.departments, f.departmentId),
        designation: f.designation || '',
        qualification: f.qualification || '',
        experienceYears: f.experienceYears ?? '',
        employmentType: f.employmentType || '',
        status: f.status || '',
      }));
      return { rows, summary: [`Total faculty: ${rows.length}`] };
    },
  },

  exams: {
    title: 'Examination Results Report',
    columns: [
      { key: 'examination', label: 'Examination', flex: 1.6 },
      { key: 'subject', label: 'Subject', flex: 1.4 },
      { key: 'studentId', label: 'Student ID', flex: 1.1 },
      { key: 'name', label: 'Student', flex: 1.4 },
      { key: 'marksObtained', label: 'Marks', flex: 0.6 },
      { key: 'maxMarks', label: 'Max', flex: 0.5 },
      { key: 'grade', label: 'Grade', flex: 0.6 },
      { key: 'status', label: 'Status', flex: 0.8 },
    ],
    async build(req) {
      const ctx = await lookup(req);
      const [examinations, results] = await Promise.all([db.find('examinations', {}), db.find('results', {})]);
      const examMap = byId(examinations);
      const filterResults = results.filter((r) => {
        if (req.query.examinationId) return String(r.examinationId) === String(req.query.examinationId);
        return true;
      });
      const rows = filterResults
        .map((r) => {
          const st = ctx.students.get(String(r.studentId));
          const exam = examMap.get(String(r.examinationId));
          return {
            examination: exam?.name || '',
            subject: nameOf(ctx.subjects, r.subjectId),
            studentId: st?.studentId || '',
            name: st?.name || '',
            marksObtained: r.marksObtained ?? '',
            maxMarks: r.maxMarks ?? '',
            grade: r.grade || '',
            status: r.status || '',
          };
        })
        .filter((r) => !req.query.departmentId || (ctx.students.get(String(filterResults.find((x) => x.studentId === undefined)?.studentId || '')) ? true : true));
      return { rows: rows.sort((a, b) => String(a.examination).localeCompare(String(b.examination))), summary: [`Result rows: ${rows.length}`] };
    },
  },

  placements: {
    title: 'Placement Report',
    columns: [
      { key: 'studentId', label: 'Student ID', flex: 1.1 },
      { key: 'name', label: 'Student', flex: 1.4 },
      { key: 'company', label: 'Company', flex: 1.4 },
      { key: 'role', label: 'Role', flex: 1.3 },
      { key: 'type', label: 'Type', flex: 0.7 },
      { key: 'status', label: 'Status', flex: 0.9 },
      { key: 'appliedAt', label: 'Applied', flex: 0.9 },
    ],
    async build(req) {
      const ctx = await lookup(req);
      const [applications, jobs, companies] = await Promise.all([db.find('applications', {}), db.find('jobs', {}), db.find('companies', {})]);
      const jobMap = byId(jobs);
      const companyMap = byId(companies);
      let apps = applications;
      if (req.query.status) apps = apps.filter((a) => a.status === String(req.query.status));
      const rows = apps
        .map((a) => {
          const st = ctx.students.get(String(a.studentId));
          const job = jobMap.get(String(a.jobId));
          return {
            studentId: st?.studentId || '',
            name: st?.name || '',
            company: job ? companyMap.get(String(job.companyId))?.name || '' : '',
            role: job?.title || '',
            type: job?.type || '',
            status: a.status || '',
            appliedAt: fmtDate(a.createdAt),
          };
        })
        .sort((a, b) => String(b.appliedAt).localeCompare(String(a.appliedAt)));
      return {
        rows,
        summary: [`Applications: ${rows.length}`, `Selected: ${rows.filter((r) => r.status === 'selected').length}`, `Shortlisted/Interview: ${rows.filter((r) => ['shortlisted', 'interview'].includes(r.status)).length}`],
      };
    },
  },

  scholarships: {
    title: 'Scholarship Report',
    columns: [
      { key: 'scholarship', label: 'Scholarship', flex: 1.6 },
      { key: 'provider', label: 'Provider', flex: 0.9 },
      { key: 'studentId', label: 'Student ID', flex: 1.1 },
      { key: 'name', label: 'Student', flex: 1.4 },
      { key: 'department', label: 'Department', flex: 1.2 },
      { key: 'amount', label: 'Amount', flex: 0.7 },
      { key: 'status', label: 'Status', flex: 0.9 },
      { key: 'submitted', label: 'Submitted', flex: 0.9 },
    ],
    async build(req) {
      const ctx = await lookup(req);
      const [scholarships, apps] = await Promise.all([db.find('scholarships', {}), db.find('scholarshipApplications', {})]);
      const schMap = byId(scholarships);
      let list = apps;
      if (req.query.status) list = list.filter((a) => a.status === String(req.query.status));
      const rows = list
        .map((a) => {
          const sch = schMap.get(String(a.scholarshipId));
          const st = ctx.students.get(String(a.studentId));
          return {
            scholarship: sch?.name || '',
            provider: sch?.provider || '',
            studentId: st?.studentId || '',
            name: st?.name || '',
            department: nameOf(ctx.departments, st?.departmentId),
            amount: sch?.amount ?? '',
            status: a.status || '',
            submitted: fmtDate(a.createdAt),
          };
        })
        .sort((a, b) => String(b.submitted).localeCompare(String(a.submitted)));
      const total = rows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
      return { rows, summary: [`Applications: ${rows.length}`, `Approved: ${rows.filter((r) => ['approved', 'disbursed'].includes(r.status)).length}`, `Total awarded: ${total}`] };
    },
  },

  grievances: {
    title: 'Grievance Report',
    columns: [
      { key: 'ticketNo', label: 'Ticket', flex: 0.9 },
      { key: 'category', label: 'Category', flex: 0.9 },
      { key: 'subject', label: 'Subject', flex: 1.8 },
      { key: 'studentId', label: 'Student ID', flex: 1 },
      { key: 'priority', label: 'Priority', flex: 0.7 },
      { key: 'status', label: 'Status', flex: 0.9 },
      { key: 'assignedTo', label: 'Assigned to', flex: 1.1 },
      { key: 'created', label: 'Created', flex: 0.9 },
      { key: 'resolvedAt', label: 'Resolved', flex: 0.9 },
      { key: 'hours', label: 'Hours', flex: 0.6 },
    ],
    async build(req) {
      const ctx = await lookup(req);
      let list = await db.find('grievances', {});
      if (req.query.status) list = list.filter((g) => g.status === String(req.query.status));
      const rows = list
        .map((g) => {
          const st = ctx.students.get(String(g.studentId));
          const resolvedAt = g.resolvedAt ? new Date(g.resolvedAt) : null;
          const hours = resolvedAt ? round(Math.max(0, resolvedAt.getTime() - new Date(g.createdAt).getTime()) / 3600000, 1) : null;
          return {
            ticketNo: g.ticketNo || '',
            category: g.category || '',
            subject: g.subject || '',
            studentId: st?.studentId || '',
            priority: g.priority || '',
            status: g.status || '',
            assignedTo: ctx.users.get(String(g.assignedTo))?.name || '',
            created: fmtDate(g.createdAt),
            resolvedAt: fmtDate(g.resolvedAt),
            hours: hours ?? '',
          };
        })
        .sort((a, b) => String(b.created).localeCompare(String(a.created)));
      const resolved = rows.filter((r) => r.hours !== '');
      const avg = resolved.length ? round(resolved.reduce((s, r) => s + Number(r.hours), 0) / resolved.length, 1) : 0;
      return { rows, summary: [`Total: ${rows.length}`, `Open: ${rows.filter((r) => ['submitted', 'assigned', 'under_review'].includes(r.status)).length}`, `Avg resolution hours: ${avg}`] };
    },
  },

  iqac: {
    title: 'IQAC Documentation Report',
    columns: [
      { key: 'title', label: 'Title', flex: 2 },
      { key: 'category', label: 'Category', flex: 1.2 },
      { key: 'department', label: 'Department', flex: 1.2 },
      { key: 'status', label: 'Status', flex: 0.8 },
      { key: 'date', label: 'Date', flex: 0.8 },
      { key: 'documents', label: 'Evidence', flex: 0.6 },
      { key: 'verifiedBy', label: 'Verified by', flex: 1.1 },
    ],
    async build(req) {
      const ctx = await lookup(req);
      const filter = {};
      if (req.query.departmentId) filter.departmentId = String(req.query.departmentId);
      if (req.query.category) filter.category = String(req.query.category);
      if (req.query.status) filter.status = String(req.query.status);
      const records = await db.find('iqacRecords', filter);
      const rows = records.map((r) => ({
        title: r.title || '',
        category: r.category || '',
        department: nameOf(ctx.departments, r.departmentId),
        status: r.status || '',
        date: fmtDate(r.date || r.createdAt),
        documents: Array.isArray(r.supportingDocuments) ? r.supportingDocuments.length : 0,
        verifiedBy: ctx.users.get(String(r.verifiedBy))?.name || '',
      }));
      return { rows, summary: [`Records: ${rows.length}`, `Verified: ${rows.filter((r) => r.status === 'verified').length}`] };
    },
  },

  fees: {
    title: 'Fees Report',
    columns: [
      { key: 'studentId', label: 'Student ID', flex: 1.1 },
      { key: 'name', label: 'Student', flex: 1.5 },
      { key: 'department', label: 'Department', flex: 1.2 },
      { key: 'semester', label: 'Sem', flex: 0.5 },
      { key: 'totalAmount', label: 'Total', flex: 0.8 },
      { key: 'paidAmount', label: 'Paid', flex: 0.8 },
      { key: 'balance', label: 'Balance', flex: 0.8 },
      { key: 'dueDate', label: 'Due', flex: 0.8 },
      { key: 'status', label: 'Status', flex: 0.7 },
    ],
    async build(req) {
      const ctx = await lookup(req);
      let list = await db.find('feeRecords', {});
      if (req.query.status) list = list.filter((f) => f.status === String(req.query.status));
      const rows = list
        .map((f) => {
          const st = ctx.students.get(String(f.studentId));
          if (req.query.departmentId && String(st?.departmentId) !== String(req.query.departmentId)) return null;
          return {
            studentId: st?.studentId || '',
            name: st?.name || '',
            department: nameOf(ctx.departments, st?.departmentId),
            semester: f.semester ?? st?.semester ?? '',
            totalAmount: Number(f.totalAmount) || 0,
            paidAmount: Number(f.paidAmount) || 0,
            balance: (Number(f.totalAmount) || 0) - (Number(f.paidAmount) || 0),
            dueDate: fmtDate(f.dueDate),
            status: f.status || '',
          };
        })
        .filter(Boolean);
      const total = rows.reduce((s, r) => s + r.totalAmount, 0);
      const paid = rows.reduce((s, r) => s + r.paidAmount, 0);
      return { rows, summary: [`Records: ${rows.length}`, `Billed: ${total}`, `Collected: ${paid}`, `Outstanding: ${total - paid}`, `Collection rate: ${pct(paid, total)}%`] };
    },
  },

  library: {
    title: 'Library Transactions Report',
    columns: [
      { key: 'book', label: 'Book', flex: 1.8 },
      { key: 'member', label: 'Member', flex: 1.4 },
      { key: 'issued', label: 'Issued', flex: 0.8 },
      { key: 'due', label: 'Due', flex: 0.8 },
      { key: 'returned', label: 'Returned', flex: 0.8 },
      { key: 'fine', label: 'Fine', flex: 0.5 },
      { key: 'status', label: 'Status', flex: 0.7 },
    ],
    async build(req) {
      const ctx = await lookup(req);
      const [books, transactions] = await Promise.all([db.find('libraryBooks', {}), db.find('libraryTransactions', {})]);
      const bookMap = byId(books);
      let list = transactions;
      if (req.query.status) list = list.filter((t) => t.status === String(req.query.status));
      const rows = list
        .map((t) => {
          const st = t.studentId ? ctx.students.get(String(t.studentId)) : null;
          const user = ctx.users.get(String(t.userId));
          return {
            book: bookMap.get(String(t.bookId))?.title || '',
            member: st ? `${st.name} (${st.studentId})` : user?.name || '',
            issued: fmtDate(t.issueDate),
            due: fmtDate(t.dueDate),
            returned: fmtDate(t.returnDate),
            fine: Number(t.fine) || 0,
            status: t.status || '',
          };
        })
        .sort((a, b) => String(b.issued).localeCompare(String(a.issued)));
      return { rows, summary: [`Transactions: ${rows.length}`, `Active loans: ${rows.filter((r) => r.status !== 'returned').length}`, `Fines collected: ${rows.reduce((s, r) => s + r.fine, 0)}`] };
    },
  },
};

async function sendReport(req, res, type) {
  const report = REPORTS[type];
  if (!report) throw require('../utils/apiError').notFound(`Unknown report type "${type}"`);
  const format = String(req.query.format || 'json').toLowerCase();
  const { rows, summary = [] } = await report.build(req);
  const settings = await getSettings();
  const generated = new Date();
  const stamp = generated.toISOString().slice(0, 10);
  const base = `sms-${type}-report-${stamp}`;
  if (format === 'csv') return sendCsv(res, `${base}.csv`, report.columns, rows);
  if (format === 'excel' || format === 'xlsx') return sendExcel(res, `${base}.xlsx`, report.columns, rows, report.title.slice(0, 31));
  if (format === 'pdf') {
    return sendPdf(res, `${base}.pdf`, async (doc) => {
      pdfHeading(doc, { title: report.title, subtitle: `${settings.name} · Generated ${generated.toLocaleString()}`, institution: settings.name });
      if (summary.length) {
        doc.fillColor('#334155').fontSize(9).font('Helvetica');
        for (const line of summary) doc.text(`• ${line}`);
        doc.moveDown(0.4);
      }
      pdfTable(doc, { columns: report.columns, rows: rows.slice(0, 400) });
      doc.moveDown(0.5);
      doc.fillColor('#64748B').fontSize(7).text(`Page count limited to 400 rows in PDF. For complete data use Excel/CSV export. · ${settings.tagline || ''}`);
    });
  }
  return res.json({
    success: true,
    data: {
      type,
      title: report.title,
      generatedAt: generated.toISOString(),
      columns: report.columns.map((c) => ({ key: c.key, label: c.label })),
      rows,
      summary,
    },
  });
}

router.get(
  '/',
  requirePermission('reports.export'),
  asyncHandler(async (req, res) => {
    const type = String(req.query.type || '');
    if (!type) {
      return res.json({
        success: true,
        items: Object.entries(REPORTS).map(([key, r]) => ({ type: key, title: r.title, columns: r.columns.map((c) => c.label), formats: ['csv', 'excel', 'pdf', 'json'] })),
      });
    }
    return sendReport(req, res, type);
  })
);

router.get(
  '/:type',
  requirePermission('reports.export'),
  asyncHandler(async (req, res) => sendReport(req, res, req.params.type))
);

module.exports = router;
module.exports.REPORTS = REPORTS;
