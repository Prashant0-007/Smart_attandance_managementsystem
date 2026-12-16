// Lightweight server-side payload validator/coercer used by every route.
const ApiError = require('./apiError');
const { isValidEmail, isValidPhone } = require('./helpers');
const { ROLES } = require('../config/permissions');

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);

/**
 * rules: { field: { type, required, enum, min, max, minLength, maxLength, items } }
 * types: string | number | boolean | date | id | enum | email | phone | array | object | arrayOfObjects | arrayOfIds
 */
function validatePayload(rules, body, { partial = false } = {}) {
  const input = isPlainObject(body) ? body : {};
  const value = {};
  const errors = [];

  for (const [field, rule] of Object.entries(rules)) {
    const raw = input[field];
    const missing = raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');

    if (rule.required && !partial && missing) {
      errors.push({ field, message: `${rule.label || field} is required` });
      continue;
    }
    if (missing) {
      if (raw !== undefined && partial && rule.type !== 'string') value[field] = null;
      if (raw === '' && partial && rule.nullable) value[field] = null;
      continue;
    }

    let coerced = raw;
    switch (rule.type) {
      case 'string': {
        if (typeof raw !== 'string') coerced = String(raw);
        coerced = coerced.trim();
        if (rule.maxLength && coerced.length > rule.maxLength) {
          errors.push({ field, message: `${rule.label || field} must be at most ${rule.maxLength} characters` });
          continue;
        }
        if (rule.minLength && coerced.length < rule.minLength) {
          errors.push({ field, message: `${rule.label || field} must be at least ${rule.minLength} characters` });
          continue;
        }
        break;
      }
      case 'email': {
        coerced = String(raw).trim().toLowerCase();
        if (!isValidEmail(coerced)) {
          errors.push({ field, message: `${rule.label || field} must be a valid email address` });
          continue;
        }
        break;
      }
      case 'password': {
        coerced = String(raw);
        if (coerced.length < 8) {
          errors.push({ field, message: 'Password must be at least 8 characters long' });
          continue;
        }
        break;
      }
      case 'phone': {
        coerced = String(raw).trim();
        if (!isValidPhone(coerced)) {
          errors.push({ field, message: `${rule.label || field} must be a valid phone number` });
          continue;
        }
        break;
      }
      case 'number': {
        coerced = typeof raw === 'number' ? raw : Number(String(raw).trim());
        if (!Number.isFinite(coerced)) {
          errors.push({ field, message: `${rule.label || field} must be a number` });
          continue;
        }
        if (rule.min !== undefined && coerced < rule.min) {
          errors.push({ field, message: `${rule.label || field} must be at least ${rule.min}` });
          continue;
        }
        if (rule.max !== undefined && coerced > rule.max) {
          errors.push({ field, message: `${rule.label || field} must be at most ${rule.max}` });
          continue;
        }
        break;
      }
      case 'boolean': {
        if (typeof raw === 'boolean') coerced = raw;
        else if (raw === 'true' || raw === 1 || raw === '1') coerced = true;
        else if (raw === 'false' || raw === 0 || raw === '0') coerced = false;
        else {
          errors.push({ field, message: `${rule.label || field} must be true or false` });
          continue;
        }
        break;
      }
      case 'date': {
        const d = new Date(raw);
        if (Number.isNaN(d.getTime())) {
          errors.push({ field, message: `${rule.label || field} must be a valid date` });
          continue;
        }
        coerced = d;
        break;
      }
      case 'id': {
        coerced = String(raw);
        if (!/^[a-zA-Z0-9_-]{3,64}$/.test(coerced)) {
          errors.push({ field, message: `${rule.label || field} is not a valid identifier` });
          continue;
        }
        break;
      }
      case 'array': {
        if (!Array.isArray(raw)) {
          errors.push({ field, message: `${rule.label || field} must be an array` });
          continue;
        }
        if (rule.items === 'string') {
          coerced = raw.map((v) => String(v).trim()).filter(Boolean);
        } else if (rule.items === 'id') {
          coerced = raw.map((v) => String(v)).filter(Boolean);
        } else if (rule.items === 'number') {
          coerced = raw.map((v) => Number(v)).filter((n) => Number.isFinite(n));
        } else if (rule.items === 'object') {
          coerced = raw.filter(isPlainObject);
        }
        if (rule.maxItems && coerced.length > rule.maxItems) {
          errors.push({ field, message: `${rule.label || field} may contain at most ${rule.maxItems} items` });
          continue;
        }
        break;
      }
      case 'object': {
        if (!isPlainObject(raw)) {
          errors.push({ field, message: `${rule.label || field} must be an object` });
          continue;
        }
        if (rule.allowedKeys) {
          const filtered = {};
          for (const [k, v] of Object.entries(raw)) if (rule.allowedKeys.includes(k)) filtered[k] = v;
          coerced = filtered;
        }
        break;
      }
      case 'enum': {
        coerced = String(raw);
        if (!rule.values.includes(coerced)) {
          errors.push({ field, message: `${rule.label || field} must be one of: ${rule.values.join(', ')}` });
          continue;
        }
        break;
      }
      default:
        break;
    }

    value[field] = coerced;
  }

  if (errors.length) throw ApiError.unprocessable(errors);
  return value;
}

const enumOf = (values, extra = {}) => ({ type: 'enum', values, ...extra });
const id = (extra = {}) => ({ type: 'id', ...extra });
const str = (extra = {}) => ({ type: 'string', ...extra });
const num = (extra = {}) => ({ type: 'number', ...extra });
const date = (extra = {}) => ({ type: 'date', ...extra });
const bool = (extra = {}) => ({ type: 'boolean', ...extra });
const roleEnum = (extra = {}) => ({ type: 'enum', values: ROLES, ...extra });

module.exports = { validatePayload, enumOf, id, str, num, date, bool, roleEnum };
