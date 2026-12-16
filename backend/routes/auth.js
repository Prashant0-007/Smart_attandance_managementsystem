const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const env = require('../config/env');
const ApiError = require('../utils/apiError');
const { asyncHandler, isValidEmail, addDays } = require('../utils/helpers');
const { validatePayload, str, enumOf } = require('../utils/validate');
const { signToken, authenticate } = require('../middleware/auth');
const { permissionsFor, ROLE_LABELS, ROLES } = require('../config/permissions');
const { getSettings } = require('../services/settings');
const { logAudit } = require('../services/audit');
const { notify } = require('../services/notifications');
const { nextStudentId } = require('../services/ids');

const router = express.Router();

const publicUser = (user) => {
  const settings = permissionsFor(user.role);
  return {
    id: user._id || user.id,
    _id: user._id || user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    roleLabel: ROLE_LABELS[user.role] || user.role,
    phone: user.phone || '',
    designation: user.designation || '',
    departmentId: user.departmentId || null,
    isActive: user.isActive !== false,
    lastLoginAt: user.lastLoginAt || null,
    permissions: settings,
  };
};

router.post(
  '/login',
  asyncHandler(async (req, res) => {
    const { email, password } = validatePayload(
      { email: { type: 'email', required: true, label: 'Email' }, password: { type: 'string', required: true, label: 'Password', maxLength: 200 } },
      req.body
    );
    const user = await db.findOne('users', { email });
    const ok = user && user.password ? await bcrypt.compare(password, user.password) : false;
    if (!ok) {
      await logAudit(req, { action: 'login_failed', resource: 'auth', description: `Failed login attempt for ${email}`, status: 401 });
      throw ApiError.unauthorized('Invalid email or password');
    }
    if (user.isActive === false) throw ApiError.forbidden('Your account has been deactivated. Contact the administrator.');

    await db.updateById('users', user._id, { lastLoginAt: new Date() });
    const token = signToken(user);
    await logAudit({ ...req, user }, { action: 'login', resource: 'auth', resourceId: user._id, description: `${user.name} signed in` });
    res.json({ success: true, token, user: publicUser(user) });
  })
);

router.post(
  '/register',
  asyncHandler(async (req, res) => {
    const settings = await getSettings();
    if (!settings.allowSelfRegistration) throw ApiError.forbidden('Self registration is disabled. Contact the administration office.');

    const data = validatePayload(
      {
        name: str({ required: true, maxLength: 100, label: 'Full name' }),
        email: { type: 'email', required: true, label: 'Email' },
        password: { type: 'password', required: true, label: 'Password' },
        phone: { type: 'phone', required: false, label: 'Phone' },
        departmentId: { type: 'id', required: true, label: 'Department' },
        courseId: { type: 'id', required: true, label: 'Course' },
        semester: { type: 'number', required: true, min: 1, max: 12, label: 'Semester' },
        gender: enumOf(['male', 'female', 'other', ''], { required: false }),
      },
      req.body
    );

    const existing = await db.findOne('users', { email: data.email });
    if (existing) throw ApiError.conflict('An account with this email already exists');

    const [dept, course] = await Promise.all([db.findById('departments', data.departmentId), db.findById('courses', data.courseId)]);
    if (!dept) throw ApiError.badRequest('Selected department does not exist');
    if (!course) throw ApiError.badRequest('Selected course does not exist');
    if (String(course.departmentId) !== String(dept._id)) throw ApiError.badRequest('Selected course does not belong to the chosen department');

    const hash = await bcrypt.hash(data.password, 10);
    const user = await db.insert('users', {
      name: data.name,
      email: data.email,
      password: hash,
      role: 'student',
      phone: data.phone || '',
      departmentId: dept._id,
      isActive: true,
    });

    const studentId = await nextStudentId(dept._id, new Date().getFullYear());
    const currentYear = await db.findOne('academicYears', { isCurrent: true });
    const student = await db.insert('students', {
      userId: user._id,
      studentId,
      rollNo: studentId,
      departmentId: dept._id,
      courseId: course._id,
      semester: data.semester,
      section: 'A',
      academicYearId: currentYear?._id || null,
      admissionYear: new Date().getFullYear(),
      gender: data.gender || '',
      status: 'active',
    });

    await notify(user._id, {
      title: 'Welcome to Smart Management System',
      message: `Your student account has been created. Student ID: ${studentId}.`,
      type: 'success',
      link: '/dashboard',
      sendEmail: true,
      email: data.email,
    });

    const token = signToken(user);
    await logAudit({ ...req, user }, { action: 'register', resource: 'auth', resourceId: user._id, description: `Student self-registration (${student.studentId})` });
    res.status(201).json({ success: true, token, user: publicUser(user), profile: { studentId: student.studentId } });
  })
);

router.get(
  '/me',
  authenticate,
  asyncHandler(async (req, res) => {
    const user = req.user;
    const settings = await getSettings();
    const base = publicUser(user);
    const payload = { success: true, user: base, institution: { name: settings.name, code: settings.code, tagline: settings.tagline } };

    if (user.role === 'student') {
      const student = await db.findOne('students', { userId: user._id });
      if (student) {
        await db.populate(student, { departmentId: { collection: 'departments', select: 'name code' }, courseId: { collection: 'courses', select: 'name code' } });
      }
      payload.profile = { type: 'student', data: student };
    } else if (user.role === 'faculty' || user.role === 'hod') {
      const faculty = await db.findOne('faculty', { userId: user._id });
      if (faculty) await db.populate(faculty, { departmentId: { collection: 'departments', select: 'name code' } });
      if (user.departmentId && !faculty?.departmentId) {
        const dept = await db.findById('departments', user.departmentId);
        payload.user.department = dept ? { _id: dept._id, name: dept.name, code: dept.code } : null;
      }
      payload.profile = { type: 'faculty', data: faculty };
    } else {
      if (user.departmentId) {
        const dept = await db.findById('departments', user.departmentId);
        payload.user.department = dept ? { _id: dept._id, name: dept.name, code: dept.code } : null;
      }
    }
    res.json(payload);
  })
);

router.patch(
  '/me',
  authenticate,
  asyncHandler(async (req, res) => {
    const data = validatePayload(
      {
        name: str({ required: false, maxLength: 100, label: 'Full name' }),
        phone: { type: 'phone', required: false, label: 'Phone' },
        designation: str({ required: false, maxLength: 80, label: 'Designation' }),
      },
      req.body
    );
    const updated = await db.updateById('users', req.user._id, data);
    res.json({ success: true, user: publicUser(updated), message: 'Profile updated' });
  })
);

router.post(
  '/change-password',
  authenticate,
  asyncHandler(async (req, res) => {
    const data = validatePayload(
      {
        currentPassword: { type: 'string', required: true, label: 'Current password' },
        newPassword: { type: 'password', required: true, label: 'New password' },
      },
      req.body
    );
    const fresh = await db.findById('users', req.user._id);
    const ok = await bcrypt.compare(data.currentPassword, fresh.password);
    if (!ok) throw ApiError.badRequest('Current password is incorrect');
    if (await bcrypt.compare(data.newPassword, fresh.password)) throw ApiError.badRequest('New password must be different from the current password');
    const hash = await bcrypt.hash(data.newPassword, 10);
    await db.updateById('users', fresh._id, { password: hash });
    await logAudit(req, { action: 'change_password', resource: 'auth', resourceId: fresh._id, description: 'Password changed' });
    res.json({ success: true, message: 'Password updated successfully' });
  })
);

router.get('/roles', (req, res) => {
  res.json({
    success: true,
    roles: ROLES.map((r) => ({ key: r, label: ROLE_LABELS[r], permissions: permissionsFor(r) })),
    aiConfigured: env.aiConfigured,
  });
});

module.exports = router;
module.exports.publicUser = publicUser;
