const jwt = require('jsonwebtoken');
const env = require('../config/env');
const db = require('../db');
const ApiError = require('../utils/apiError');
const { hasPermission, permissionsFor } = require('../config/permissions');

const signToken = (user) =>
  jwt.sign({ sub: user._id, role: user.role }, env.JWT_SECRET, { expiresIn: env.JWT_EXPIRES_IN });

function extractToken(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  // Socket.IO and file download links may pass the token as a query param.
  if (typeof req.query?.token === 'string' && req.query.token) return req.query.token;
  return null;
}

async function verifyToken(token) {
  try {
    const payload = jwt.verify(token, env.JWT_SECRET);
    return payload;
  } catch (_) {
    return null;
  }
}

async function userFromToken(token) {
  const payload = await verifyToken(token);
  if (!payload || !payload.sub) return null;
  const user = await db.findById('users', payload.sub);
  if (!user || user.isActive === false) return null;
  return user;
}

const authenticate = async (req, res, next) => {
  try {
    const token = extractToken(req);
    const user = token ? await userFromToken(token) : null;
    if (!user) throw ApiError.unauthorized('Your session is invalid or has expired. Please sign in again.');
    req.user = { ...user, id: user._id };
    req.permissions = permissionsFor(user.role);
    req.can = (perm) => hasPermission(user.role, perm);
    next();
  } catch (err) {
    next(err);
  }
};

// Accepts the request when the user holds ANY of the listed permissions.
const requirePermission = (...perms) => (req, res, next) => {
  if (!req.user) return next(ApiError.unauthorized());
  const allowed = perms.some((p) => hasPermission(req.user.role, p));
  if (!allowed) return next(ApiError.forbidden());
  return next();
};

const requireRole = (...roles) => (req, res, next) => {
  if (!req.user) return next(ApiError.unauthorized());
  if (req.user.role !== 'super_admin' && !roles.includes(req.user.role)) {
    return next(ApiError.forbidden());
  }
  return next();
};

// Resolves (and caches on the request) the student/faculty profile linked to the user.
async function getProfile(req) {
  if (req.profile) return req.profile;
  const profile = { student: null, faculty: null };
  if (req.user.role === 'student') {
    profile.student = await db.findOne('students', { userId: req.user._id });
  } else if (req.user.role === 'faculty' || req.user.role === 'hod') {
    profile.faculty = await db.findOne('faculty', { userId: req.user._id });
  }
  req.profile = profile;
  return profile;
}

// Department scope for HODs (faculty records of other staff still visible where allowed).
function departmentScope(req) {
  if (req.user.role === 'hod' && req.user.departmentId) return req.user.departmentId;
  return null;
}

module.exports = { signToken, authenticate, requirePermission, requireRole, getProfile, departmentScope, userFromToken, verifyToken };
