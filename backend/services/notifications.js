const db = require('../db');
const socket = require('../socket');
const mailer = require('./mailer');
const { sendMail } = mailer;

/**
 * Persists an in-app notification, pushes it in real time over Socket.IO and
 * optionally emails the recipient (when SMTP is configured).
 */
async function notify(userId, { title, message, type = 'info', link = '', sendEmail = false, email = null } = {}) {
  if (!userId) return null;
  const doc = await db.insert('notifications', { userId, title, message, type, link, read: false });
  socket.emitToUser(userId, 'notification', doc);
  if (sendEmail) {
    let target = email;
    if (!target) {
      const user = await db.findById('users', userId);
      target = user?.email;
    }
    if (target) await sendMail({ to: target, subject: title, text: message });
  }
  return doc;
}

async function notifyMany(userIds, payload) {
  const unique = Array.from(new Set((userIds || []).filter(Boolean)));
  const created = [];
  for (const userId of unique) {
    // sequential to keep ordering deterministic; volumes are small for campus use
    // eslint-disable-next-line no-await-in-loop
    const doc = await notify(userId, payload);
    if (doc) created.push(doc);
  }
  return created;
}

async function notifyRole(role, payload, { departmentId = null, sendEmail = false } = {}) {
  const filter = { role, isActive: true };
  if (departmentId) filter.departmentId = departmentId;
  const users = await db.find('users', filter);
  return notifyMany(users.map((u) => u._id), { ...payload, sendEmail });
}

module.exports = { notify, notifyMany, notifyRole, sendMail };
