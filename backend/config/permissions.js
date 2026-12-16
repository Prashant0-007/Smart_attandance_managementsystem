const ROLES = [
  'super_admin',
  'principal',
  'hod',
  'faculty',
  'student',
  'accountant',
  'librarian',
  'placement_officer',
  'iqac_coordinator',
  'admin_staff',
];

const ROLE_LABELS = {
  super_admin: 'Super Admin',
  principal: 'Principal',
  hod: 'Head of Department',
  faculty: 'Faculty',
  student: 'Student',
  accountant: 'Accountant',
  librarian: 'Librarian',
  placement_officer: 'Placement Officer',
  iqac_coordinator: 'IQAC Coordinator',
  admin_staff: 'Administrative Staff',
};

// Fine-grained permission matrix used by both the API middleware and the UI.
const ROLE_PERMISSIONS = {
  super_admin: ['*'],
  principal: [
    'academics.read', 'academics.write',
    'students.read', 'faculty.read', 'faculty.leave.approve',
    'attendance.read', 'attendance.manage', 'attendance.correct',
    'assignments.read', 'exams.read', 'exams.manage', 'exams.verify', 'results.publish',
    'timetable.read', 'timetable.write', 'analytics.read', 'risk.read',
    'grievances.read', 'grievances.manage', 'placements.read', 'placements.manage', 'iqac.read', 'iqac.write',
    'scholarships.read', 'scholarships.manage', 'events.read', 'events.manage', 'library.read', 'library.manage',
    'fees.read', 'fees.manage',
    'notices.read', 'notices.write', 'notifications.read', 'settings.read', 'settings.write',
    'audit.read', 'reports.export', 'ai.use',
  ],
  hod: [
    'academics.read', 'academics.write', 'students.read', 'students.write', 'faculty.read', 'faculty.write',
    'faculty.leave.approve', 'attendance.read', 'attendance.manage', 'attendance.correct',
    'assignments.read', 'assignments.evaluate', 'exams.read', 'exams.manage', 'exams.marks',
    'exams.verify', 'timetable.read', 'timetable.write', 'analytics.read', 'risk.read',
    'grievances.read', 'grievances.manage', 'placements.read', 'iqac.read', 'iqac.write',
    'scholarships.read', 'scholarships.manage', 'events.read', 'events.manage',
    'library.read', 'fees.read', 'notices.read', 'notices.write', 'notifications.read',
    'settings.read', 'reports.export', 'ai.use',
  ],
  faculty: [
    'academics.read', 'students.read', 'faculty.read', 'faculty.leave',
    'attendance.read', 'attendance.write', 'attendance.correct',
    'assignments.read', 'assignments.write', 'assignments.evaluate',
    'exams.read', 'exams.marks', 'timetable.read', 'analytics.read', 'risk.read',
    'grievances.read', 'grievances.write', 'placements.read', 'iqac.read', 'iqac.write',
    'scholarships.read', 'events.read', 'library.read', 'notices.read', 'notices.write',
    'notifications.read', 'reports.export', 'ai.use',
  ],
  student: [
    'academics.read', 'students.read', 'attendance.read', 'attendance.correct.request',
    'assignments.read', 'assignments.submit', 'exams.read', 'timetable.read', 'ai.use',
    'analytics.read', 'grievances.read', 'grievances.write', 'placements.read',
    'placements.apply', 'scholarships.read', 'scholarships.apply', 'events.read',
    'events.register', 'library.read', 'fees.read', 'notices.read', 'notifications.read',
    'reports.export',
  ],
  accountant: [
    'academics.read', 'students.read', 'fees.read', 'fees.manage', 'library.read',
    'notices.read', 'notifications.read', 'analytics.read', 'reports.export',
  ],
  librarian: [
    'academics.read', 'students.read', 'library.read', 'library.manage', 'library.borrow',
    'notices.read', 'notifications.read', 'reports.export',
  ],
  placement_officer: [
    'academics.read', 'students.read', 'analytics.read', 'placements.read', 'placements.manage',
    'events.read', 'events.manage', 'notices.read', 'notices.write', 'notifications.read',
    'reports.export', 'ai.use',
  ],
  iqac_coordinator: [
    'academics.read', 'students.read', 'faculty.read', 'attendance.read', 'analytics.read',
    'iqac.read', 'iqac.write', 'exams.read', 'placements.read', 'scholarships.read',
    'events.read', 'notices.read', 'notices.write', 'notifications.read', 'settings.read',
    'audit.read', 'reports.export', 'ai.use',
  ],
  admin_staff: [
    'academics.read', 'students.read', 'grievances.read', 'grievances.manage', 'notices.read',
    'notices.write', 'events.read', 'events.manage', 'library.read', 'fees.read',
    'scholarships.read', 'notifications.read', 'reports.export',
  ],
};

function permissionsFor(role) {
  return ROLE_PERMISSIONS[role] || [];
}

function hasPermission(role, permission) {
  const perms = permissionsFor(role);
  return perms.includes('*') || perms.includes(permission);
}

function hasAny(role, permissionList) {
  return permissionList.some((p) => hasPermission(role, p));
}

module.exports = { ROLES, ROLE_LABELS, ROLE_PERMISSIONS, permissionsFor, hasPermission, hasAny };
