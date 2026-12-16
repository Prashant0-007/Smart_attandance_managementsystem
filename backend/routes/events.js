// Events, registrations, volunteering, feedback and the digital achievement portfolio.
const express = require('express');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { asyncHandler, parsePagination, escapeRegex } = require('../utils/helpers');
const { validatePayload, str, num, id, date, bool, enumOf } = require('../utils/validate');
const { authenticate, requirePermission, getProfile } = require('../middleware/auth');
const { notify, notifyRole } = require('../services/notifications');
const { logAudit } = require('../services/audit');

const router = express.Router();
router.use(authenticate);

const EVENT_TYPES = ['workshop', 'seminar', 'cultural', 'sports', 'nss', 'ncc', 'conference', 'other'];
const EVENT_STATUSES = ['upcoming', 'ongoing', 'completed', 'cancelled'];
const CERT_TYPES = ['academic', 'competition', 'internship', 'volunteering', 'certificate', 'sports', 'cultural'];

const REG_POPULATE = {
  eventId: { collection: 'events', select: ['title', 'type', 'startDate', 'venue', 'status'] },
  studentId: { collection: 'students', select: ['name', 'studentId', 'rollNo', 'departmentId', 'semester', 'userId'] },
};

const EVENT_RULES = {
  title: str({ required: true, maxLength: 180, label: 'Event title' }),
  type: enumOf(EVENT_TYPES, { required: true, label: 'Event type' }),
  description: str({ maxLength: 3000, label: 'Description' }),
  startDate: date({ required: true, label: 'Start date' }),
  endDate: date({ label: 'End date' }),
  venue: str({ maxLength: 160, label: 'Venue' }),
  capacity: num({ min: 0, max: 100000, label: 'Capacity' }),
  registrationDeadline: date({ label: 'Registration deadline' }),
  volunteersNeeded: num({ min: 0, max: 10000, label: 'Volunteers needed' }),
  organizer: str({ maxLength: 160, label: 'Organizer' }),
  status: enumOf(EVENT_STATUSES, { label: 'Status' }),
};

const canManageEvents = (user) => ['super_admin', 'principal', 'admin_staff', 'placement_officer', 'hod', 'iqac_coordinator'].includes(user.role);

/* ---------------------------------- list/get ---------------------------------- */

router.get(
  '/',
  requirePermission('events.read', 'events.manage', 'events.register'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query);
    const filter = {};
    if (req.query.type) filter.type = String(req.query.type);
    if (req.query.status) filter.status = String(req.query.status);
    const q = String(req.query.q || '').trim();
    if (q) {
      const rx = escapeRegex(q);
      filter.$or = [{ title: { $regex: rx, $options: 'i' } }, { venue: { $regex: rx, $options: 'i' } }, { organizer: { $regex: rx, $options: 'i' } }];
    }
    if (req.query.upcoming === '1') {
      filter.status = { $in: ['upcoming', 'ongoing'] };
    }
    const result = await db.paginate('events', filter, { page, limit, sort: { startDate: 1 } });
    const ids = result.items.map((e) => e._id);
    const regs = ids.length ? await db.find('eventRegistrations', { eventId: { $in: ids } }) : [];
    const counts = new Map();
    for (const r of regs) {
      const key = String(r.eventId);
      if (!counts.has(key)) counts.set(key, { participants: 0, volunteers: 0 });
      const c = counts.get(key);
      if (r.role === 'volunteer') c.volunteers += 1;
      else c.participants += 1;
    }
    let myRegs = new Map();
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (student) {
        const mine = await db.find('eventRegistrations', { studentId: student._id });
        myRegs = new Map(mine.map((r) => [String(r.eventId), r]));
      }
    }
    result.items = result.items.map((e) => ({
      ...e,
      counts: counts.get(String(e._id)) || { participants: 0, volunteers: 0 },
      myRegistration: myRegs.get(String(e._id)) ? { _id: myRegs.get(String(e._id))._id, role: myRegs.get(String(e._id)).role } : null,
    }));
    res.json({ success: true, ...result, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

router.get(
  '/registrations',
  requirePermission('events.read', 'events.manage', 'events.register'),
  asyncHandler(async (req, res) => {
    const { page, limit } = parsePagination(req.query);
    const filter = {};
    if (req.query.eventId) filter.eventId = String(req.query.eventId);
    if (req.query.role) filter.role = String(req.query.role);
    if (req.query.attended !== undefined && req.query.attended !== '') filter.attended = req.query.attended === 'true' || req.query.attended === '1';
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student) return res.json({ success: true, items: [], total: 0, page, limit, pages: 1 });
      filter.studentId = student._id;
    }
    const result = await db.paginate('eventRegistrations', filter, { page, limit, sort: { createdAt: -1 } });
    await db.populate(result.items, REG_POPULATE);
    res.json({ success: true, ...result, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

// Digital Student Achievement Portfolio
router.get(
  '/portfolio',
  requirePermission('events.read', 'events.register', 'events.manage'),
  asyncHandler(async (req, res) => {
    let student = null;
    if (req.user.role === 'student') {
      ({ student } = await getProfile(req));
    } else if (req.query.studentId) {
      student = await db.findById('students', String(req.query.studentId));
    }
    if (!student) throw ApiError.notFound('Student profile not found');
    const user = await db.findById('users', student.userId);
    const [certs, regs] = await Promise.all([
      db.find('certifications', { studentId: student._id }, { sort: { date: -1 } }),
      db.find('eventRegistrations', { studentId: student._id }),
    ]);
    await db.populate(regs, { eventId: { collection: 'events', select: ['title', 'type', 'startDate', 'venue', 'organizer'] } });
    const regsOut = regs.map((r) => ({ ...r, event: r.eventId, eventId: r.eventId ? String(r.eventId._id || r.eventId) : null }));
    // Re-populate safely: populate replaces eventId; read original ids
    const regsFixed = await Promise.all(
      (await db.find('eventRegistrations', { studentId: student._id })).map(async (r) => {
        const ev = await db.findById('events', r.eventId);
        return { ...r, event: ev ? { _id: ev._id, title: ev.title, type: ev.type, startDate: ev.startDate, venue: ev.venue, organizer: ev.organizer } : null };
      })
    );
    const stats = {
      totalAchievements: certs.length,
      certificates: certs.filter((c) => c.type === 'certificate').length,
      internships: certs.filter((c) => c.type === 'internship').length,
      competitions: certs.filter((c) => c.type === 'competition').length,
      volunteering: regsFixed.filter((r) => r.role === 'volunteer').length + certs.filter((c) => c.type === 'volunteering').length,
      eventsAttended: regsFixed.filter((r) => r.attended).length,
      eventsRegistered: regsFixed.length,
      issuedCertificates: regsFixed.filter((r) => r.certificateIssued).length,
    };
    res.json({
      success: true,
      data: {
        student: { _id: student._id, name: user?.name || student.rollNo || '', studentId: student.studentId, rollNo: student.rollNo, departmentId: student.departmentId, semester: student.semester, cgpa: student.cgpa, skills: student.skills || [] },
        achievements: certs,
        registrations: regsFixed,
        stats,
      },
    });
  })
);

router.get(
  '/achievements',
  requirePermission('events.read', 'events.manage', 'events.register'),
  asyncHandler(async (req, res) => {
    const filter = {};
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student) return res.json({ success: true, items: [], total: 0, page: 1, limit: 10, pages: 1 });
      filter.studentId = student._id;
    } else if (req.query.studentId) filter.studentId = String(req.query.studentId);
    if (req.query.type) filter.type = String(req.query.type);
    const { page, limit } = parsePagination(req.query);
    const result = await db.paginate('certifications', filter, { page, limit, sort: { date: -1 } });
    await db.populate(result.items, { studentId: { collection: 'students', select: ['name', 'studentId', 'rollNo', 'departmentId'] } });
    res.json({ success: true, ...result, pagination: { page, limit, total: result.total, pages: result.pages } });
  })
);

router.post(
  '/achievements',
  requirePermission('events.read', 'events.manage', 'events.register'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(
      {
        title: str({ required: true, maxLength: 180, label: 'Title' }),
        type: enumOf(CERT_TYPES, { required: true, label: 'Type' }),
        issuer: str({ maxLength: 160, label: 'Issuer' }),
        date: date({ label: 'Date' }),
        description: str({ maxLength: 2000, label: 'Description' }),
        fileUrl: str({ maxLength: 400, label: 'File URL' }),
        eventId: id({ ref: 'events', label: 'Event' }),
        studentId: id({ ref: 'students', label: 'Student' }),
      },
      req.body
    );
    let studentId = payload.studentId;
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student) throw ApiError.badRequest('Student profile not found');
      studentId = student._id;
    }
    if (!studentId) throw ApiError.badRequest('Student is required');
    const doc = await db.insert('certifications', { ...payload, studentId, verified: canManageEvents(req.user), date: payload.date || new Date() });
    await logAudit(req, { action: 'create', resource: 'certification', resourceId: doc._id, description: `Achievement added: ${doc.title}` });
    res.status(201).json({ success: true, data: doc });
  })
);

router.patch(
  '/achievements/:id',
  requirePermission('events.manage', 'events.register'),
  asyncHandler(async (req, res) => {
    const doc = await db.findById('certifications', req.params.id);
    if (!doc) throw ApiError.notFound('Achievement not found');
    const payload = validatePayload(
      { verified: bool({ label: 'Verified' }), title: str({ maxLength: 180, label: 'Title' }), description: str({ maxLength: 2000, label: 'Description' }), issuer: str({ maxLength: 160, label: 'Issuer' }) },
      req.body,
      { partial: true }
    );
    if (!Object.keys(payload).length) throw ApiError.badRequest('No fields provided');
    const updated = await db.updateById('certifications', doc._id, payload);
    res.json({ success: true, data: updated });
  })
);

router.delete(
  '/achievements/:id',
  requirePermission('events.manage', 'events.register'),
  asyncHandler(async (req, res) => {
    const doc = await db.findById('certifications', req.params.id);
    if (!doc) throw ApiError.notFound('Achievement not found');
    await db.deleteById('certifications', doc._id);
    res.json({ success: true, message: 'Achievement removed' });
  })
);

router.get(
  '/stats/overview',
  requirePermission('events.manage', 'events.read'),
  asyncHandler(async (req, res) => {
    const events = await db.find('events', {});
    const regs = await db.find('eventRegistrations', {});
    const byType = {};
    const byStatus = {};
    for (const e of events) {
      byType[e.type] = (byType[e.type] || 0) + 1;
      byStatus[e.status] = (byStatus[e.status] || 0) + 1;
    }
    res.json({
      success: true,
      data: {
        totalEvents: events.length,
        byType,
        byStatus,
        registrations: regs.length,
        volunteers: regs.filter((r) => r.role === 'volunteer').length,
        attended: regs.filter((r) => r.attended).length,
        certificatesIssued: regs.filter((r) => r.certificateIssued).length,
        feedbackCount: regs.filter((r) => r.feedback && Object.keys(r.feedback).length).length,
        upcoming: events.filter((e) => e.status === 'upcoming').length,
      },
    });
  })
);

/* ---------------------------------- CRUD events ------------------------------- */

router.post(
  '/',
  requirePermission('events.manage'),
  asyncHandler(async (req, res) => {
    const payload = validatePayload(EVENT_RULES, req.body);
    if (payload.endDate && payload.endDate < payload.startDate) throw ApiError.badRequest('End date must be after start date');
    const doc = await db.insert('events', { ...payload, status: payload.status || 'upcoming', createdBy: req.user._id });
    await logAudit(req, { action: 'create', resource: 'event', resourceId: doc._id, description: `Event created: ${doc.title}` });
    await notifyRole('student', { title: `New ${doc.type}: ${doc.title}`, message: `${String(doc.startDate).slice(0, 10)} at ${doc.venue || 'campus'}`, type: 'event', link: '/events' });
    res.status(201).json({ success: true, data: doc });
  })
);

router.get(
  '/:id',
  requirePermission('events.read', 'events.manage', 'events.register'),
  asyncHandler(async (req, res) => {
    const doc = await db.findById('events', req.params.id);
    if (!doc) throw ApiError.notFound('Event not found');
    const regs = await db.find('eventRegistrations', { eventId: doc._id });
    await db.populate(regs, { studentId: { collection: 'students', select: ['name', 'studentId', 'rollNo', 'semester', 'departmentId'] } });
    res.json({
      success: true,
      data: { ...doc, counts: { participants: regs.filter((r) => r.role !== 'volunteer').length, volunteers: regs.filter((r) => r.role === 'volunteer').length }, registrations: req.user.role === 'student' ? undefined : regs },
    });
  })
);

router.patch(
  '/:id',
  requirePermission('events.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('events', req.params.id);
    if (!existing) throw ApiError.notFound('Event not found');
    const payload = validatePayload(EVENT_RULES, req.body, { partial: true });
    if (!Object.keys(payload).length) throw ApiError.badRequest('No fields provided to update');
    const start = payload.startDate || existing.startDate;
    const end = payload.endDate || existing.endDate;
    if (end && new Date(end) < new Date(start)) throw ApiError.badRequest('End date must be after start date');
    const updated = await db.updateById('events', existing._id, payload);
    const regs = await db.find('eventRegistrations', { eventId: existing._id });
    const students = await db.find('students', { _id: { $in: regs.map((r) => r.studentId) } });
    await Promise.all(
      students.filter((s) => s.userId).map((s) =>
        notify(s.userId, { title: `Event updated: ${updated.title}`, message: `${String(updated.startDate).slice(0, 10)} at ${updated.venue || 'campus'}`, type: 'event', link: `/events/${updated._id}` })
      )
    );
    await logAudit(req, { action: 'update', resource: 'event', resourceId: existing._id, description: `Event updated: ${updated.title}`, meta: payload });
    res.json({ success: true, data: updated });
  })
);

router.delete(
  '/:id',
  requirePermission('events.manage'),
  asyncHandler(async (req, res) => {
    const existing = await db.findById('events', req.params.id);
    if (!existing) throw ApiError.notFound('Event not found');
    await db.deleteMany('eventRegistrations', { eventId: existing._id });
    await db.deleteById('events', existing._id);
    await logAudit(req, { action: 'delete', resource: 'event', resourceId: existing._id, description: `Event deleted: ${existing.title}` });
    res.json({ success: true, message: 'Event deleted' });
  })
);

/* -------------------------------- registrations ------------------------------- */

router.post(
  '/:id/register',
  requirePermission('events.register'),
  asyncHandler(async (req, res) => {
    const event = await db.findById('events', req.params.id);
    if (!event) throw ApiError.notFound('Event not found');
    if (['completed', 'cancelled'].includes(event.status)) throw ApiError.badRequest(`Event is ${event.status}`);
    if (event.registrationDeadline && new Date(event.registrationDeadline) < new Date()) throw ApiError.badRequest('Registration deadline has passed');
    const { student } = await getProfile(req);
    if (!student) throw ApiError.badRequest('Only students can register for events');
    const existing = await db.findOne('eventRegistrations', { eventId: event._id, studentId: student._id });
    if (existing) throw ApiError.conflict('You are already registered for this event');
    const payload = validatePayload({ role: enumOf(['participant', 'volunteer'], { label: 'Role' }) }, req.body);
    const role = payload.role || 'participant';
    const regs = await db.find('eventRegistrations', { eventId: event._id });
    const total = regs.filter((r) => r.role === 'participant').length;
    const volunteers = regs.filter((r) => r.role === 'volunteer').length;
    if (role === 'participant' && event.capacity && total >= event.capacity) throw ApiError.badRequest('Event capacity is full');
    if (role === 'volunteer' && event.volunteersNeeded && volunteers >= event.volunteersNeeded) throw ApiError.badRequest('Volunteer slots are full');
    const doc = await db.insert('eventRegistrations', { eventId: event._id, studentId: student._id, role, attended: false, certificateIssued: false, feedback: {} });
    await notify(student.userId, { title: `Registered: ${event.title}`, message: `You are registered as ${role} for ${event.title}.`, type: 'event', link: `/events/${event._id}` });
    await logAudit(req, { action: 'create', resource: 'eventRegistration', resourceId: doc._id, description: `Registered for ${event.title}` });
    res.status(201).json({ success: true, data: doc });
  })
);

router.delete(
  '/:id/register',
  requirePermission('events.register'),
  asyncHandler(async (req, res) => {
    const { student } = await getProfile(req);
    if (!student) throw ApiError.badRequest('Student profile not found');
    const reg = await db.findOne('eventRegistrations', { eventId: req.params.id, studentId: student._id });
    if (!reg) throw ApiError.notFound('Registration not found');
    if (reg.attended) throw ApiError.badRequest('Cannot cancel after attendance has been recorded');
    await db.deleteById('eventRegistrations', reg._id);
    res.json({ success: true, message: 'Registration cancelled' });
  })
);

router.patch(
  '/registrations/:id',
  requirePermission('events.manage'),
  asyncHandler(async (req, res) => {
    const reg = await db.findById('eventRegistrations', req.params.id);
    if (!reg) throw ApiError.notFound('Registration not found');
    const payload = validatePayload({ attended: bool({ label: 'Attended' }), certificateIssued: bool({ label: 'Certificate issued' }) }, req.body, { partial: true });
    if (!Object.keys(payload).length) throw ApiError.badRequest('No fields provided');
    const updated = await db.updateById('eventRegistrations', reg._id, payload);
    if (payload.certificateIssued) {
      const student = await db.findById('students', reg.studentId);
      const event = await db.findById('events', reg.eventId);
      if (student) {
        const existingCert = await db.findOne('certifications', { studentId: reg.studentId, eventId: reg.eventId });
        if (!existingCert) {
          await db.insert('certifications', {
            studentId: reg.studentId,
            title: `Certificate — ${event?.title || 'Event'}`,
            type: 'certificate',
            issuer: event?.organizer || 'Smart Management System',
            date: new Date(),
            description: `Participation certificate for ${event?.title || 'college event'} (${reg.role}).`,
            fileUrl: '',
            eventId: reg.eventId,
            verified: true,
          });
        }
        if (student.userId) await notify(student.userId, { title: 'Certificate issued', message: `Your certificate for ${event?.title || 'the event'} is ready in your achievement portfolio.`, type: 'event', link: '/events/portfolio' });
      }
    }
    res.json({ success: true, data: updated });
  })
);

router.post(
  '/registrations/:id/feedback',
  requirePermission('events.register', 'events.manage'),
  asyncHandler(async (req, res) => {
    const reg = await db.findById('eventRegistrations', req.params.id);
    if (!reg) throw ApiError.notFound('Registration not found');
    if (req.user.role === 'student') {
      const { student } = await getProfile(req);
      if (!student || String(student._id) !== String(reg.studentId)) throw ApiError.notFound('Registration not found');
    }
    const payload = validatePayload(
      { rating: num({ required: true, min: 1, max: 5, label: 'Rating' }), comments: str({ maxLength: 1000, label: 'Comments' }) },
      req.body
    );
    const updated = await db.updateById('eventRegistrations', reg._id, { feedback: { rating: payload.rating, comments: payload.comments || '', at: new Date().toISOString() } });
    res.json({ success: true, data: updated });
  })
);

module.exports = router;
