const crypto = require('crypto');

const genId = () => crypto.randomBytes(12).toString('hex');

const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const toNumber = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

const toBool = (value, fallback = false) => {
  if (value === true || value === 'true' || value === 1 || value === '1') return true;
  if (value === false || value === 'false' || value === 0 || value === '0') return false;
  return fallback;
};

const parsePagination = (query = {}) => {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const rawLimit = parseInt(query.limit, 10) || 10;
  const limit = Math.min(200, Math.max(1, rawLimit));
  return { page, limit, skip: (page - 1) * limit };
};

// Converts `-createdAt` / `name:1` style sort params into a Mongo/Eloquent sort object.
const parseSort = (sort, fallback = { createdAt: -1 }) => {
  if (!sort) return fallback;
  if (typeof sort === 'object') return sort;
  const result = {};
  for (const part of String(sort).split(/[,\s]+/).filter(Boolean)) {
    if (part.startsWith('-')) result[part.slice(1)] = -1;
    else if (part.includes(':')) {
      const [field, dir] = part.split(':');
      result[field] = dir === '-1' || dir === 'desc' ? -1 : 1;
    } else result[part] = 1;
  }
  return Object.keys(result).length ? result : fallback;
};

const pick = (obj, keys) => {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const key of keys) {
    if (obj[key] !== undefined) out[key] = obj[key];
  }
  return out;
};

const omit = (obj, keys) => {
  const out = { ...(obj || {}) };
  for (const key of keys) delete out[key];
  return out;
};

// Removes keys starting with `$` or containing `.` to block NoSQL operator injection.
const stripOperators = (value) => {
  if (Array.isArray(value)) return value.map(stripOperators);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k.startsWith('$') || k.includes('.')) continue;
      out[k] = stripOperators(v);
    }
    return out;
  }
  return value;
};

const trimStrings = (value) => {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map(trimStrings);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = trimStrings(v);
    return out;
  }
  return value;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const isValidEmail = (email) => EMAIL_RE.test(String(email || '').trim());

const isValidPhone = (phone) => /^[0-9+\-\s()]{7,18}$/.test(String(phone || '').trim());

const isValidDate = (value) => !Number.isNaN(new Date(value).getTime());

const startOfDay = (date = new Date()) => {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
};

const endOfDay = (date = new Date()) => {
  const d = new Date(date);
  d.setHours(23, 59, 59, 999);
  return d;
};

const addDays = (date, days) => {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
};

const toISODate = (date) => new Date(date).toISOString().slice(0, 10);

const round = (value, digits = 2) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

const percentage = (part, total) => (total > 0 ? round((part / total) * 100, 2) : 0);

// Deterministic pseudo-random generator (used by the demo seed so data is stable).
const seededRandom = (seed) => {
  let state = seed % 2147483647;
  if (state <= 0) state += 2147483646;
  return () => {
    state = (state * 16807) % 2147483647;
    return (state - 1) / 2147483646;
  };
};

const TIME_SLOTS = [
  { slot: 1, start: '09:00', end: '10:00' },
  { slot: 2, start: '10:00', end: '11:00' },
  { slot: 3, start: '11:15', end: '12:15' },
  { slot: 4, start: '12:15', end: '13:15' },
  { slot: 5, start: '14:00', end: '15:00' },
  { slot: 6, start: '15:00', end: '16:00' },
  { slot: 7, start: '16:15', end: '17:15' },
];

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const uid = (prefix) => `${prefix}-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

module.exports = {
  genId,
  asyncHandler,
  escapeRegex,
  toNumber,
  toBool,
  parsePagination,
  parseSort,
  pick,
  omit,
  stripOperators,
  trimStrings,
  isValidEmail,
  isValidPhone,
  isValidDate,
  startOfDay,
  endOfDay,
  addDays,
  toISODate,
  round,
  percentage,
  seededRandom,
  TIME_SLOTS,
  DAYS,
  uid,
};
