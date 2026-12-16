const db = require('../db');

const SENSITIVE_KEYS = ['password', 'token', 'authorization', 'secret', 'apiKey'];

const scrub = (value, depth = 0) => {
  if (depth > 3) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 10).map((v) => scrub(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEYS.some((s) => k.toLowerCase().includes(s.toLowerCase()))) out[k] = '[redacted]';
      else out[k] = scrub(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 300) return `${value.slice(0, 300)}…`;
  return value;
};

async function logAudit(req, { action, resource, resourceId = null, description = '', meta = {}, status = 200 }) {
  try {
    await db.insert('auditLogs', {
      userId: req.user?._id || req.user?.id || null,
      userName: req.user?.name || 'System',
      role: req.user?.role || 'system',
      action,
      resource,
      resourceId: resourceId ? String(resourceId) : null,
      description,
      meta: scrub(meta),
      ip: req.ip || req.headers['x-forwarded-for'] || '',
      userAgent: String(req.headers['user-agent'] || '').slice(0, 200),
      status,
    });
  } catch (err) {
    console.error('[sms] Audit log write failed:', err.message);
  }
}

const logAuditFor = (userId, user, entry) => logAudit({ user: { _id: userId, ...user }, headers: {}, ip: '' }, entry);

module.exports = { logAudit, logAuditFor, scrub };
