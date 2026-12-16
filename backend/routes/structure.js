// Academic structure + configuration collections exposed through the resource router.
const express = require('express');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { createResourceRouter } = require('../utils/resourceRouter');
const { validatePayload, str, num, id, date, bool, enumOf } = require('../utils/validate');
const { ROLES } = require('../config/permissions');
const { notifyMany } = require('../services/notifications');
const { asyncHandler } = require('../utils/helpers');

const router = express.Router();

/* ---------------------------------- Departments ---------------------------------- */
router.use(
  '/departments',
  createResourceRouter({
    collection: 'departments',
    resource: 'Department',
    readPerms: ['academics.read'],
    writePerms: ['academics.write'],
    rules: {
      name: str({ required: true, maxLength: 120 }),
      code: str({ required: true, maxLength: 10 }),
      hodId: {
        type: 'id',
        required: false,
        custom: async (v) => {
          const f = await db.findById('faculty', v);
          return f ? null : 'Selected HOD does not exist';
        },
      },
      hodName: str({ maxLength: 100 }),
      description: str({ maxLength: 500 }),
      building: str({ maxLength: 100 }),
      establishedYear: num({ min: 1800, max: 2100 }),
      isActive: bool(),
    },
    searchFields: ['name', 'code'],
    booleanFilters: ['isActive'],
    unique: [{ fields: ['code'], message: 'Department code already exists' }],
    populate: { hodId: { collection: 'faculty', select: ['employeeId', 'designation', 'userId'] } },
    beforeCreate: (req, data) => ({ ...data, code: (data.code || '').toUpperCase() }),
    beforeUpdate: (req, existing, data) => (data.code ? { ...data, code: data.code.toUpperCase() } : data),
  })
);

/* ---------------------------------- Courses ---------------------------------- */
router.use(
  '/courses',
  createResourceRouter({
    collection: 'courses',
    resource: 'Course',
    readPerms: ['academics.read'],
    writePerms: ['academics.write'],
    rules: {
      name: str({ required: true, maxLength: 120 }),
      code: str({ required: true, maxLength: 20 }),
      departmentId: id({ required: true }),
      degreeType: enumOf(['UG', 'PG', 'Diploma', 'PhD', 'Certificate']),
      durationYears: num({ min: 1, max: 8 }),
      totalSemesters: num({ min: 1, max: 16 }),
      description: str({ maxLength: 500 }),
      isActive: bool(),
    },
    searchFields: ['name', 'code'],
    allowedFilters: ['departmentId', 'degreeType'],
    booleanFilters: ['isActive'],
    populate: { departmentId: { collection: 'departments', select: ['name', 'code'] } },
    unique: [{ fields: ['code'], message: 'Course code already exists' }],
    beforeCreate: (req, data) => ({
      ...data,
      code: (data.code || '').toUpperCase(),
      totalSemesters: data.totalSemesters || (data.durationYears || 3) * 2,
    }),
  })
);

/* ---------------------------------- Semesters ---------------------------------- */
router.use(
  '/semesters',
  createResourceRouter({
    collection: 'semesters',
    resource: 'Semester',
    readPerms: ['academics.read'],
    writePerms: ['academics.write'],
    rules: {
      name: str({ required: true, maxLength: 60 }),
      number: num({ required: true, min: 1, max: 16 }),
      courseId: id({ required: true }),
      isActive: bool(),
    },
    numericFilters: ['number'],
    allowedFilters: ['courseId'],
    booleanFilters: ['isActive'],
    populate: { courseId: { collection: 'courses', select: ['name', 'code'] } },
    unique: [{ fields: ['courseId', 'number'], message: 'Semester number already defined for this course' }],
  })
);

/* ---------------------------------- Subjects ---------------------------------- */
router.use(
  '/subjects',
  createResourceRouter({
    collection: 'subjects',
    resource: 'Subject',
    readPerms: ['academics.read'],
    writePerms: ['academics.write'],
    rules: {
      name: str({ required: true, maxLength: 120 }),
      code: str({ required: true, maxLength: 20 }),
      departmentId: id({ required: true }),
      courseId: id({ required: true }),
      semester: num({ required: true, min: 1, max: 16 }),
      credits: num({ min: 1, max: 12 }),
      type: enumOf(['Core', 'Elective', 'Lab', 'Project', 'Internship']),
      facultyId: { type: 'id', required: false },
      maxMarks: num({ min: 0, max: 500 }),
      passMarks: num({ min: 0, max: 500 }),
      isActive: bool(),
    },
    searchFields: ['name', 'code'],
    allowedFilters: ['departmentId', 'courseId', 'facultyId', 'type', 'semester'],
    numericFilters: ['semester'],
    booleanFilters: ['isActive'],
    populate: {
      departmentId: { collection: 'departments', select: ['name', 'code'] },
      courseId: { collection: 'courses', select: ['name', 'code'] },
      facultyId: { collection: 'faculty', select: ['employeeId', 'designation', 'userId'] },
    },
    unique: [{ fields: ['code'], message: 'Subject code already exists' }],
    beforeCreate: (req, data) => {
      if (req.user.role === 'hod' && req.user.departmentId) return { ...data, departmentId: req.user.departmentId };
      return data;
    },
    afterUpdate: async (req, before, after) => {
      if (before.facultyId !== after.facultyId && after.facultyId) {
        const fac = await db.findById('faculty', after.facultyId);
        if (fac?.userId) {
          await notifyMany([fac.userId], {
            title: 'Subject allocation updated',
            message: `You have been allocated ${after.name} (${after.code}).`,
            type: 'info',
            link: '/subjects',
          });
        }
      }
      return after;
    },
  })
);

/* ---------------------------------- Academic years ---------------------------------- */
const ensureYearOrder = async (data, existing) => {
  const start = new Date(data.startDate ?? existing?.startDate);
  const end = new Date(data.endDate ?? existing?.endDate);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw ApiError.badRequest('Valid start and end dates are required');
  if (!(end > start)) throw ApiError.badRequest('End date must be after the start date');
  if (data.isCurrent === true) {
    await db.updateMany('academicYears', { isCurrent: true, _id: { $ne: existing?._id || 'x' } }, { isCurrent: false });
  }
  return data;
};

router.use(
  '/academic-years',
  createResourceRouter({
    collection: 'academicYears',
    resource: 'Academic Year',
    readPerms: ['academics.read'],
    writePerms: ['academics.write'],
    rules: {
      name: str({ required: true, maxLength: 40 }),
      startDate: date({ required: true }),
      endDate: date({ required: true }),
      isCurrent: bool(),
      status: enumOf(['upcoming', 'active', 'completed']),
    },
    searchFields: ['name'],
    booleanFilters: ['isCurrent'],
    unique: [{ fields: ['name'], message: 'Academic year already exists' }],
    beforeCreate: (req, data) => ensureYearOrder(data, null),
    beforeUpdate: (req, existing, data) => ensureYearOrder(data, existing),
  })
);

/* ---------------------------------- Notices ---------------------------------- */
const AUDIENCE_ROLES = {
  all: ROLES,
  students: ['student'],
  faculty: ['faculty', 'hod'],
  staff: ['admin_staff', 'accountant', 'librarian', 'placement_officer', 'iqac_coordinator'],
};

async function audienceRoles(audience = []) {
  const roles = new Set();
  for (const a of audience.length ? audience : ['all']) {
    if (AUDIENCE_ROLES[a]) AUDIENCE_ROLES[a].forEach((r) => roles.add(r));
    else if (ROLES.includes(a)) roles.add(a);
  }
  return [...roles];
}

async function notifyNotice(notice) {
  const roles = await audienceRoles(notice.audience);
  const users = await db.find('users', { role: { $in: roles }, isActive: { $ne: false } }, { limit: 2000 });
  const userIds = users.filter((u) => u._id !== notice.publishedBy).map((u) => u._id);
  await notifyMany(userIds, {
    title: `Notice: ${notice.title}`,
    message: String(notice.body || '').slice(0, 220),
    type: notice.category === 'urgent' ? 'warning' : 'info',
    link: '/notices',
  });
  return userIds.length;
}

router.use(
  '/notices',
  createResourceRouter({
    collection: 'notices',
    resource: 'Notice',
    readPerms: ['notices.read'],
    writePerms: ['notices.write'],
    deletePerms: ['notices.write'],
    rules: {
      title: str({ required: true, maxLength: 200 }),
      body: str({ required: true, maxLength: 8000 }),
      audience: { type: 'array', of: 'string', maxItems: 12 },
      category: enumOf(['general', 'academic', 'examination', 'events', 'placement', 'urgent', 'holiday']),
      priority: enumOf(['normal', 'high', 'urgent']),
      pinned: bool(),
      published: bool(),
      expiresAt: date({ required: false }),
      attachments: { type: 'array', of: 'object' },
    },
    searchFields: ['title', 'body'],
    allowedFilters: ['category', 'priority'],
    booleanFilters: ['pinned', 'published'],
    dateField: 'createdAt',
    populate: { publishedBy: { collection: 'users', select: ['name', 'role'] } },
    beforeCreate: (req, data) => ({
      ...data,
      audience: data.audience?.length ? data.audience : ['all'],
      publishedBy: req.user._id,
      publishedByName: req.user.name,
      published: data.published !== false,
    }),
    afterCreate: async (req, doc) => {
      if (doc.published !== false) await notifyNotice(doc);
      return doc;
    },
    afterUpdate: async (req, before, after) => {
      if (after.published !== false && before.title !== after.title) await notifyNotice(after);
      return after;
    },
  })
);

router.post(
  '/notices/:id/notify',
  express.json(),
  asyncHandler(async (req, res, next) => {
    // re-use auth enforced by resource router middleware chain is not available here; guarded in server-level auth
    return next(ApiError.badRequest());
  })
);

module.exports = { router, audienceRoles, notifyNotice };

// Express 5 does not support '*' wildcards; this middleware is unused but kept harmless.
router.post('/notices/:id/k', (req, res, next) => next(ApiError.notFound()));
