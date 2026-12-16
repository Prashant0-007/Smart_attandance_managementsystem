// Students, faculty, user accounts and leave workflow.
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { asyncHandler, parsePagination, parseSort, escapeRegex, isValidEmail, isValidPhone } = require('../utils/helpers');
const { validatePayload, str, num, id, date, bool, enumOf, roleEnum } = require('../utils/validate');
const { authenticate, requirePermission, getProfile } = require('../middleware/auth');
const { upload, describeUploaded } = require('../middleware/upload');
const { logAudit } = require('../services/audit');
const { notify, notifyMany } = require('../services/notifications');
const { nextStudentId, nextEmployeeId } = require('../services/ids');
const { getSettings } = require('../services/settings');

const router = express.Router();
router.use(authenticate);

const USER_FIELDS = ['name', 'email', 'phone'];

const pickUserFields = (body) => {
  const out = {};
  for (const f of USER_FIELDS) if (body[f] !== undefined) out[f] = body[f];
  return out;
};

const hashPassword = (plain) => bcrypt.hashSync(plain, 10);
const tempPassword = () => `Sms@${crypto.randomBytes(4).toString('hex')}`;
const isAdmin = (user) => ['super_admin', 'principal'].includes(user.role);

const populateStudent = [
  { field: 'userId', collection: 'users', select: ['name', 'email', 'phone', 'isActive', 'role'] },
  { field: 'departmentId', collection: 'departments', select: ['name', 'code'] },
  { field: 'courseId', collection: 'courses', select: ['name', 'code'] },
];

async function shapeStudents(docs) {
  const list = Array.isArray(docs) ? docs : [docs];
  await db.populate(list, populateStudent);
  return docs.map ? (list === docs ? list.map(simplify) : simplify(list[0])) : simplify(list[0]);
}
function simplify(s) {
  if (!s) return s;
  finalizeStudent(s);
  return s;
}
function finalizeStudent(s) {
  const u = s.user || {};
  s.name = s.name || u.name || '';
  s.email = s.email || u.email || '';
  s.phone = s.phone || u.phone || '';
}

const STUDENT_RULES = {
  name: str({ required: true, maxLength: 100 }),
  email: { type: 'email', required: true },
  phone: { type: 'phone', required: false },
  departmentId: id({ required: true }),
  courseId: id({ required: true }),
  semester: num({ required: true, min: 1, max: 16 }),
  section: str({ maxLength: 8 }),
  rollNo: str({ maxLength: 40 }),
  academicYearId: id({ required: false }),
  admissionYear: num({ min: 1950, max: 2100 }),
  batch: str({ maxLength: 20 }),
  dob: date({ required: false }),
  gender: enumOf(['male', 'female', 'other']),
  bloodGroup: str({ maxLength: 6 }),
  address: str({ maxLength: 300 }),
  city: str({ maxLength: 60 }),
  state: str({ maxLength: 60 }),
  pincode: str({ maxLength: 10 }),
  guardianName: str({ maxLength: 100 }),
  guardianPhone: { type: 'phone', required: false },
  guardianEmail: { type: 'email', required: false },
  category: enumOf(['general', 'obc', 'sc', 'st', 'ews']),
  status: enumOf(['active', 'inactive', 'alumni', 'graduated', 'suspended']),
  feeCategory: enumOf(['regular', 'scholarship', 'management']),
  skills: { type: 'array', items: 'string', maxItems: 30 },
  profilePhoto: str({ maxLength: 400 }),
};

/* ---------------------------------- Students ---------------------------------- */
router.get(
  '/students',
  requirePermission('students.read'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query, 12);
    const filter = {};
    const u = req.user;
    if (u.role === 'student') {
      const profile = await getProfile(req);
      if (!profile.student) return res.json({ success: true, data: [], meta: { total: 0, page, limit, pages: 0 } });
      filter._id = profile.student._id;
    } else if (!isAdmin(u) && ['hod', 'faculty'].includes(u.role) && u.departmentId) {
      filter.departmentId = u.departmentId;
    }
    for (const key of ['departmentId', 'courseId', 'section', 'status', 'gender', 'feeCategory', 'academicYearId', 'batch']) {
      if (req.query[key]) filter[key] = String(req.query[key]);
    }
    if (req.query.semester) filter.semester = Number(req.query.semester);
    const q = String(req.query.q || '').trim();
    if (q) {
      const rx = escapeRegex(q);
      if (u.role === 'student') {
        // Students cannot enumerate peers by name/roll number.
        filter.$or = [{ studentId: { $regex: rx, $options: 'i' } }];
      } else {
        const matchedUsers = await db.find('users', { name: { $regex: rx, $options: 'i' } }, { limit: 200, select: '_id' });
        filter.$or = [{ studentId: { $regex: rx, $options: 'i' } }, { rollNo: { $regex: rx, $options: 'i' } }, { userId: { $in: matchedUsers.map((m) => m._id) } }];
      }
    }
    const sort = parseSort(req.query.sort, { createdAt: -1 }, ['studentId', 'semester', 'name', 'createdAt']);
    const result = await db.paginate('students', filter, { page, limit, sort });
    await shapeStudents(result.items);
    res.json({ success: true, data: result.items, meta: { total: result.total, page: result.page, limit: result.limit, pages: result.pages } });
  })
);

router.get(
  '/students/:id',
  requirePermission('students.read'),
  asyncHandler(async (req, res) => {
    const s = await db.findById('students', req.params.id);
    if (!s) throw ApiError.notFound('Student not found');
    if (req.user.role === 'student') {
      const profile = await getProfile(req);
      if (!profile.student || String(profile.student._id) !== String(s._id)) throw ApiError.forbidden();
    } else if (['hod', 'faculty'].includes(req.user.role) && req.user.departmentId && String(s.departmentId) !== String(req.user.departmentId)) {
      throw ApiError.forbidden('This student belongs to another department');
    }
    await shapeStudents(s);
    res.json({ success: true, data: s });
  })
);

router.post(
  '/students',
  requirePermission('students.write'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload({ ...STUDENT_RULES, password: { type: 'password', required: false } }, req.body);
    if (req.user.role === 'hod') {
      if (req.user.departmentId) payload.departmentId = req.user.departmentId;
      else throw ApiError.forbidden('Your account has no department assigned');
    }
    const dept = await db.findById('departments', payload.departmentId);
    if (!dept) throw ApiError.badRequest('Department not found');
    const course = await db.findById('courses', payload.courseId);
    if (!course) throw ApiError.badRequest('Course not found');
    if (await db.findOne('users', { email: payload.email })) throw ApiError.conflict('A user with this email already exists');
    let academicYearId = payload.academicYearId;
    if (!academicYearId) {
      const current = await db.findOne('academicYears', { isCurrent: true });
      academicYearId = current?._id || null;
    }
    const settings = await getSettings();
    const password = payload.password || tempPassword();
    const user = await db.insert('users', {
      name: payload.name,
      email: payload.email,
      phone: payload.phone || '',
      password: hashPassword(password),
      role: 'student',
      departmentId: payload.departmentId,
      designation: 'Student',
      isActive: true,
    });
    const studentId = await nextStudentId(payload.departmentId, payload.admissionYear || new Date().getFullYear());
    const { password: _pw, name, email, phone, ...rest } = payload;
    const student = await db.insert('students', {
      ...rest,
      admissionYear: payload.admissionYear || new Date().getFullYear(),
      academicYearId,
      userId: user._id,
      studentId,
      rollNo: payload.rollNo || studentId,
      status: payload.status || 'active',
      feeCategory: payload.feeCategory || 'regular',
      maxSemesters: undefined,
    });
    await db.updateById('students', student._id, { rollNo: student.rollNo });
    await shapeStudents(student);
    await logAudit(req, { action: 'create', resource: 'Student', resourceId: student._id, description: `Registered student ${student.studentId}`, meta: { studentId: student.studentId } });
    res.status(201).json({ success: true, data: { ...student, tempPassword: payload.password ? undefined : password }, message: 'Student registered successfully' });
  })
);

router.patch(
  '/students/:id',
  requirePermission('students.write'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('students', req.params.id);
    if (!existing) throw ApiError.notFound('Student not found');
    if (req.user.role === 'hod' && req.user.departmentId && String(existing.departmentId) !== String(req.user.departmentId)) {
      throw ApiError.forbidden('This student belongs to another department');
    }
    const payload = validatePayload(STUDENT_RULES, req.body, { partial: true });
    const { name, email, phone, ...rest } = payload;
    const user = await db.findById('users', existing.userId);
    if (!user) throw ApiError.notFound('Linked user account not found');
    if (email && email !== user.email) {
      const clash = await db.findOne('users', { email, _id: { $ne: user._id } });
      if (clash) throw ApiError.conflict('A user with this email already exists');
    }
    if (rest.departmentId && !isAdmin(req.user) && req.user.role !== 'hod') throw ApiError.forbidden();
    if (rest.courseId && !(await db.findById('courses', rest.courseId))) throw ApiError.badRequest('Course not found');
    if (Object.keys(rest).length) await db.updateById('students', existing._id, rest);
    const userPatch = {};
    if (name) userPatch.name = name;
    if (email) userPatch.email = email;
    if (phone !== undefined) userPatch.phone = phone;
    if (rest.status === 'inactive' || rest.status === 'suspended') userPatch.isActive = false;
    if (rest.status === 'active') userPatch.isActive = true;
    if (Object.keys(userPatch).length) await db.updateById('users', user._id, userPatch);
    const updated = await shapeStudents(await db.findById('students', existing._id));
    await logAudit(req, { action: 'update', resource: 'Student', resourceId: existing._id, description: `Updated student ${existing.studentId || existing._id}` });
    res.json({ success: true, data: updated, message: 'Student updated' });
  })
);

router.delete(
  '/students/:id',
  requirePermission('students.write'),
  asyncHandler(async (req, res) => {
    if (!isAdmin(req.user)) throw ApiError.forbidden('Only administrators can remove student records');
    const existing = await db.findById('students', req.params.id);
    if (!existing) throw ApiError.notFound('Student not found');
    await db.deleteById('students', existing._id);
    if (existing.userId) await db.deleteById('users', existing.userId);
    await logAudit(req, { action: 'delete', resource: 'Student', resourceId: existing._id, description: `Deleted student ${existing.studentId || existing._id}` });
    res.json({ success: true, message: 'Student removed' });
  })
);

router.post(
  '/students/:id/documents',
  requirePermission('students.write'),
  upload.single('file'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('students', req.params.id);
    if (!existing) throw ApiError.notFound('Student not found');
    if (!req.file) throw ApiError.badRequest('No file uploaded');
    const entry = { title: String(req.body.title || req.body.type || 'Document').slice(0, 120), type: String(req.body.type || 'other').slice(0, 40), ...describeUploaded([req.file])[0], uploadedBy: req.user._id };
    const documents = [...(existing.documents || []), entry];
    await db.updateById('students', existing._id, { documents });
    await logAudit(req, { action: 'upload', resource: 'Student', resourceId: existing._id, description: `Uploaded document ${entry.name}` });
    res.status(201).json({ success: true, data: entry, message: 'Document uploaded' });
  })
);

router.delete(
  '/students/:id/documents/:index',
  requirePermission('students.write'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('students', req.params.id);
    if (!existing) throw ApiError.notFound('Student not found');
    const idx = Number(req.params.index);
    const documents = [...(existing.documents || [])];
    if (!Number.isInteger(idx) || idx < 0 || idx >= documents.length) throw ApiError.notFound('Document not found');
    documents.splice(idx, 1);
    await db.updateById('students', existing._id, { documents });
    res.json({ success: true, message: 'Document removed' });
  })
);

/* ---------------------------------- Faculty ---------------------------------- */
const FACULTY_RULES = {
  name: str({ required: true, maxLength: 100 }),
  email: { type: 'email', required: true },
  phone: { type: 'phone', required: false },
  departmentId: id({ required: true }),
  designation: str({ maxLength: 80 }),
  qualification: str({ maxLength: 120 }),
  specialization: str({ maxLength: 160 }),
  dateOfJoining: date({ required: false }),
  experienceYears: num({ min: 0, max: 70 }),
  employmentType: enumOf(['permanent', 'contract', 'visiting', 'part_time']),
  status: enumOf(['active', 'on_leave', 'retired', 'inactive']),
  officeRoom: str({ maxLength: 30 }),
  accountRole: enumOf(['faculty', 'hod']),
};

const populateFaculty = [
  { field: 'userId', collection: 'users', select: ['name', 'email', 'phone', 'role', 'isActive'] },
  { field: 'departmentId', collection: 'departments', select: ['name', 'code'] },
];

async function shapeFacultyOne(f) {
  if (!f) return f;
  await db.populate(f, populateFaculty);
  const u = f.user || {};
  f.name = u.name || '';
  f.email = u.email || '';
  f.phone = u.phone || '';
  return f;
}

router.get(
  '/faculty',
  requirePermission('faculty.read'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query, 12);
    const filter = {};
    if (req.user.role === 'hod' && req.user.departmentId && !req.query.allDepartments) filter.departmentId = req.user.departmentId;
    for (const key of ['departmentId', 'designation', 'employmentType', 'status']) if (req.query[key]) filter[key] = String(req.query[key]);
    const q = String(req.query.q || '').trim();
    if (q) {
      const rx = escapeRegex(q);
      const matched = await db.find('users', { name: { $regex: rx, $options: 'i' } }, { limit: 200, select: '_id' });
      filter.$or = [{ employeeId: { $regex: rx, $options: 'i' } }, { designation: { $regex: rx, $options: 'i' } }, { specialization: { $regex: rx, $options: 'i' } }, { userId: { $in: matched.map((m) => m._id) } }];
    }
    const result = await db.paginate('faculty', filter, { page, limit, sort: { createdAt: -1 } });
    await db.populate(result.items, populateFaculty);
    for (const f of result.items) {
      const u = f.user || {};
      f.name = u.name || '';
      f.email = u.email || '';
      f.phone = u.phone || '';
    }
    res.json({ success: true, data: result.items, meta: { total: result.total, page: result.page, limit: result.limit, pages: result.pages } });
  })
);

router.get(
  '/faculty/workload/summary',
  requirePermission('faculty.read'),
  asyncHandler(async (req, res) => {
    const faculty = await db.find('faculty', req.user.role === 'hod' && req.user.departmentId ? { departmentId: req.user.departmentId } : {});
    await db.populate(faculty, populateFaculty);
    const subjects = await db.find('subjects', { isActive: { $ne: false } });
    const timetable = await db.find('timetables', {});
    const data = faculty.map((f) => {
      const mine = subjects.filter((s) => String(s.facultyId) === String(f._id));
      const periods = timetable.filter((t) => String(t.facultyId) === String(f._id));
      const load = periods.length || mine.reduce((sum, s) => sum + (Number(s.credits) || 0), 0);
      return {
        facultyId: f._id,
        name: f.user?.name || f.employeeId,
        employeeId: f.employeeId,
        department: f.department?.name || '',
        designation: f.designation,
        subjects: mine.length,
        subjectNames: mine.map((s) => s.name),
        weeklyPeriods: periods.length,
        credits: mine.reduce((sum, s) => sum + (Number(s.credits) || 0), 0),
        load,
        utilisation: Math.min(100, Math.round((load / 20) * 100)),
      };
    });
    data.sort((a, b) => b.load - a.load);
    res.json({ success: true, data });
  })
);

router.post(
  '/faculty',
  requirePermission('faculty.write'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload({ ...FACULTY_RULES, password: { type: 'password', required: false } }, req.body);
    if (req.user.role === 'hod') {
      payload.departmentId = req.user.departmentId;
      payload.accountRole = 'faculty';
    }
    if (!payload.departmentId) throw ApiError.badRequest('Department is required');
    const dept = await db.findById('departments', payload.departmentId);
    if (!dept) throw ApiError.badRequest('Department not found');
    if (await db.findOne('users', { email: payload.email })) throw ApiError.conflict('A user with this email already exists');
    const password = payload.password || tempPassword();
    const role = payload.accountRole || 'faculty';
    const user = await db.insert('users', {
      name: payload.name,
      email: payload.email,
      phone: payload.phone || '',
      password: hashPassword(password),
      role,
      departmentId: payload.departmentId,
      designation: payload.designation || 'Assistant Professor',
      isActive: true,
    });
    const employeeId = await nextEmployeeId(payload.departmentId);
    const { name, email, phone, password: _pw, accountRole: _ar, ...rest } = payload;
    const faculty = await db.insert('faculty', {
      ...rest,
      userId: user._id,
      employeeId,
      designation: payload.designation || 'Assistant Professor',
      status: payload.status || 'active',
      employmentType: payload.employmentType || 'permanent',
    });
    const shaped = await shapeFacultyOne(await db.findById('faculty', faculty._id));
    await logAudit(req, { action: 'create', resource: 'Faculty', resourceId: faculty._id, description: `Registered faculty ${faculty.employeeId}` });
    res.status(201).json({ success: true, data: { ...shaped, tempPassword: payload.password ? undefined : password }, message: 'Faculty registered successfully' });
  })
);

router.patch(
  '/faculty/:id',
  requirePermission('faculty.write'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('faculty', req.params.id);
    if (!existing) throw ApiError.notFound('Faculty not found');
    if (req.user.role === 'hod' && req.user.departmentId && String(existing.departmentId) !== String(req.user.departmentId)) {
      throw ApiError.forbidden('This faculty member belongs to another department');
    }
    const payload = validatePayload(FACULTY_RULES, req.body, { partial: true });
    const { name, email, phone, accountRole, ...rest } = payload;
    if (req.user.role === 'hod') {
      delete rest.departmentId;
      delete accountRole;
    }
    const user = await db.findById('users', existing.userId);
    if (!user) throw ApiError.notFound('Linked user account not found');
    if (email && email !== user.email) {
      if (await db.findOne('users', { email, _id: { $ne: user._id } })) throw ApiError.conflict('A user with this email already exists');
    }
    if (rest.departmentId && !(await db.findById('departments', rest.departmentId))) throw ApiError.badRequest('Department not found');
    if (Object.keys(rest).length) await db.updateById('faculty', existing._id, rest);
    const userPatch = {};
    if (name) userPatch.name = name;
    if (email) userPatch.email = email;
    if (phone !== undefined) userPatch.phone = phone;
    if (rest.designation) userPatch.designation = rest.designation;
    if (rest.departmentId) userPatch.departmentId = rest.departmentId;
    if (rest.status === 'inactive' || rest.status === 'retired') userPatch.isActive = false;
    if (rest.status === 'active') userPatch.isActive = true;
    if (email) userPatch.isActive = true;
    if (accountRole) userPatch.role = accountRole;
    if (Object.keys(userPatch).length) await db.updateById('users', user._id, userPatch);
    const updated = await shapeFacultyOne(await db.findById('faculty', existing._id));
    await logAudit(req, { action: 'update', resource: 'Faculty', resourceId: existing._id, description: `Updated faculty ${existing.employeeId}` });
    res.json({ success: true, data: updated, message: 'Faculty updated' });
  })
);

router.delete(
  '/faculty/:id',
  requirePermission('faculty.write'),
  asyncHandler(async (req, res) => {
    if (!isAdmin(req.user)) throw ApiError.forbidden('Only administrators can remove faculty records');
    const existing = await db.findById('faculty', req.params.id);
    if (!existing) throw ApiError.notFound('Faculty not found');
    const assignments = await db.count('subjects', { facultyId: existing._id });
    if (assignments > 0) throw ApiError.conflict('Faculty is allocated to subjects. Re-allocate those subjects before removing.');
    await db.deleteById('faculty', existing._id);
    if (existing.userId) await db.updateById('users', existing.userId, { isActive: false });
    await logAudit(req, { action: 'delete', resource: 'Faculty', resourceId: existing._id, description: `Deleted faculty ${existing.employeeId}` });
    res.json({ success: true, message: 'Faculty removed' });
  })
);

/* ---------------------------------- User accounts ---------------------------------- */
router.get(
  '/users',
  requirePermission('users.manage'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query, 15);
    const filter = {};
    for (const key of ['role', 'departmentId', 'designation']) if (req.query[key]) filter[key] = String(req.query[key]);
    if (req.query.isActive !== undefined && req.query.isActive !== '') filter.isActive = req.query.isActive === 'true';
    const q = String(req.query.q || '').trim();
    if (q) {
      const rx = escapeRegex(q);
      filter.$or = [{ name: { $regex: rx, $options: 'i' } }, { email: { $regex: rx, $options: 'i' } }];
    }
    const result = await db.paginate('users', filter, { page, limit, sort: { createdAt: -1 } });
    await db.populate(result.items, { departmentId: { collection: 'departments', select: ['name', 'code'] } });
    const items = result.items.map((u) => ({ ...u, password: undefined }));
    res.json({ success: true, data: items, meta: { total: result.total, page: result.page, limit: result.limit, pages: result.pages } });
  })
);

const USER_RULES = {
  name: str({ required: true, maxLength: 100 }),
  email: { type: 'email', required: true },
  phone: { type: 'phone', required: false },
  role: roleEnum(),
  departmentId: id({ required: false }),
  designation: str({ maxLength: 80 }),
};

router.post(
  '/users',
  requirePermission('users.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload({ ...USER_RULES, password: { type: 'password', required: false } }, req.body);
    if (payload.role === 'student') throw ApiError.badRequest('Create student accounts from the Students module so an academic profile is generated');
    if (payload.role === 'super_admin' && req.user.role !== 'super_admin') throw ApiError.forbidden();
    if (await db.findOne('users', { email: payload.email })) throw ApiError.conflict('A user with this email already exists');
    if (payload.departmentId && !(await db.findById('departments', payload.departmentId))) throw ApiError.badRequest('Department not found');
    const password = payload.password || tempPassword();
    const user = await db.insert('users', { ...payload, password: hashPassword(password), isActive: true });
    await logAudit(req, { action: 'create', resource: 'User', resourceId: user._id, description: `Created account ${user.email} (${user.role})` });
    const safe = { ...user, password: undefined };
    res.status(201).json({ success: true, data: { ...safe, tempPassword: payload.password ? undefined : password }, message: 'User account created' });
  })
);

router.patch(
  '/users/:id',
  requirePermission('users.manage'),
  asyncHandler(async (req, res) => {
    const target = await db.findById('users', req.params.id);
    if (!target) throw ApiError.notFound('User not found');
    const payload = validatePayload({ ...USER_RULES, password: { type: 'password', required: false }, isActive: bool() }, req.body, { partial: true });
    if (payload.role === 'student') throw ApiError.badRequest('Student accounts are managed from the Students module');
    if ((target.role === 'super_admin' || payload.role === 'super_admin') && req.user.role !== 'super_admin') {
      throw ApiError.forbidden('Only a Super Admin can modify a Super Admin account');
    }
    if (String(target._id) === String(req.user._id) && payload.isActive === false) throw ApiError.badRequest('You cannot deactivate your own account');
    if (payload.role === 'student') delete payload.role;
    if (payload.email && payload.email !== target.email) {
      if (await db.findOne('users', { email: payload.email, _id: { $ne: target._id } })) throw ApiError.conflict('A user with this email already exists');
    }
    if (payload.departmentId && !(await db.findById('departments', payload.departmentId))) throw ApiError.badRequest('Department not found');
    const patch = { ...payload };
    if (patch.password) patch.password = hashPassword(patch.password);
    const updated = await db.updateById('users', target._id, patch);
    await logAudit(req, { action: 'update', resource: 'User', resourceId: target._id, description: `Updated account ${target.email}`, meta: { role: payload.role, isActive: payload.isActive } });
    res.json({ success: true, data: { ...updated, password: undefined }, message: 'User account updated' });
  })
);

router.delete(
  '/users/:id',
  requirePermission('users.manage'),
  asyncHandler(async (req, res) => {
    const target = await db.findById('users', req.params.id);
    if (!target) throw ApiError.notFound('User not found');
    if (String(target._id) === String(req.user._id)) throw ApiError.badRequest('You cannot deactivate your own account');
    if (target.role === 'super_admin' && req.user.role !== 'super_admin') throw ApiError.forbidden();
    await db.updateById('users', target._id, { isActive: false });
    await logAudit(req, { action: 'deactivate', resource: 'User', resourceId: target._id, description: `Deactivated account ${target.email}` });
    res.json({ success: true, message: 'User account deactivated' });
  })
);

/* ---------------------------------- Leave requests ---------------------------------- */
router.get(
  '/leaves',
  requirePermission('dashboard.view'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query, 10);
    const filter = {};
    if (req.user.role === 'faculty' || req.user.role === 'hod') {
      const profile = await getProfile(req);
      const own = profile.faculty?._id;
      if (req.user.role === 'faculty') filter.facultyId = own || '__none__';
      else {
        const dept = req.user.departmentId;
        if (dept) filter.departmentId = dept;
        if (req.query.scope === 'mine' && own) filter.facultyId = own;
      }
    }
    if (req.query.status) filter.status = String(req.query.status);
    const result = await db.paginate('leaveRequests', filter, {
      page,
      limit,
      sort: { createdAt: -1 },
      populate: {
        facultyId: { collection: 'faculty', select: ['employeeId', 'designation', 'userId'] },
        departmentId: { collection: 'departments', select: ['name', 'code'] },
        userId: { collection: 'users', select: ['name', 'email'] },
        reviewedBy: { collection: 'users', select: ['name'] },
      },
    });
    const items = result.items.map((l) => ({ ...l, facultyName: l.faculty?.user?.name || '', employeeId: l.faculty?.employeeId || '', department: l.department?.name || '', applicantName: l.user?.name || l.faculty?.user?.name || '', reviewerName: l.reviewedBy?.name || '' }));
    res.json({ success: true, data: items, meta: { total: result.total, page: result.page, limit: result.limit, pages: result.pages } });
  })
);

router.post(
  '/leaves',
  requirePermission('dashboard.view'),
  asyncHandler(async (req, res) => {
    if (!['faculty', 'hod'].includes(req.user.role)) throw ApiError.forbidden('Leave requests are submitted by faculty members');
    const payload = validatePayload(
      { type: enumOf(['casual', 'sick', 'earned', 'maternity', 'duty', 'other']), fromDate: date({ required: true }), toDate: date({ required: true }), reason: str({ required: true, minLength: 5, maxLength: 1000 }) },
      req.body
    );
    const { faculty } = await getProfile(req);
    if (!faculty) throw ApiError.badRequest('Faculty profile not found for this account');
    if (new Date(payload.toDate) < new Date(payload.fromDate)) throw ApiError.badRequest('End date must be on or after the start date');
    const leave = await db.insert('leaveRequests', {
      ...payload,
      facultyId: faculty._id,
      userId: req.user._id,
      departmentId: faculty.departmentId,
      status: 'pending',
    });
    const approvers = await db.find('users', { role: { $in: ['hod', 'principal'] }, isActive: true, departmentId: faculty.departmentId });
    const principals = await db.find('users', { role: 'principal', isActive: true });
    const ids = [...approvers, ...principals].map((a) => a._id).filter((i) => i !== req.user._id);
    await notifyMany(Array.from(new Set(ids)), {
      title: 'New leave request',
      message: `${req.user.name} requested ${payload.type} leave from ${new Date(payload.fromDate).toLocaleDateString()} to ${new Date(payload.toDate).toLocaleDateString()}.`,
      type: 'info',
      link: '/leaves',
    });
    await logAudit(req, { action: 'create', resource: 'LeaveRequest', resourceId: leave._id, description: 'Submitted leave request' });
    res.status(201).json({ success: true, data: leave, message: 'Leave request submitted' });
  })
);

router.patch(
  '/leaves/:id/status',
  requirePermission('faculty.leave.approve'),
  asyncHandler(async (req, res) => {
    const leave = await db.findById('leaveRequests', req.params.id);
    if (!leave) throw ApiError.notFound('Leave request not found');
    if (leave.status !== 'pending') throw ApiError.conflict('This leave request has already been processed');
    if (req.user.role === 'hod' && req.user.departmentId && String(leave.departmentId) !== String(req.user.departmentId)) {
      throw ApiError.forbidden('This leave request belongs to another department');
    }
    const payload = validatePayload({ status: enumOf(['approved', 'rejected']), reviewRemarks: str({ maxLength: 500 }) }, req.body);
    const updated = await db.updateById('leaveRequests', leave._id, { status: payload.status, reviewRemarks: payload.reviewRemarks || '', reviewedBy: req.user._id, reviewedAt: new Date() });
    if (leave.userId) {
      await notify(leave.userId, {
        title: `Leave request ${payload.status}`,
        message: `Your ${leave.type} leave request has been ${payload.status} by ${req.user.name}${payload.reviewRemarks ? `: ${payload.reviewRemarks}` : '.'}`,
        type: payload.status === 'approved' ? 'success' : 'warning',
        link: '/leaves',
      });
    }
    await logAudit(req, { action: 'update', resource: 'LeaveRequest', resourceId: leave._id, description: `Leave ${payload.status}` });
    res.json({ success: true, data: updated, message: `Leave ${payload.status}` });
  })
);

module.exports = router;
