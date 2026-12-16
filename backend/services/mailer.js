// Email delivery via Nodemailer. When SMTP is not configured, delivery is skipped
// and reported honestly (no fake success).
const env = require('../config/env');

let transporter = null;
let initialised = false;

function getTransporter() {
  if (!env.emailConfigured) return null;
  if (initialised) return transporter;
  initialised = true;
  try {
    const nodemailer = require('nodemailer');
    transporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    });
  } catch (err) {
    console.error('[sms] Failed to initialise mail transport:', err.message);
    transporter = null;
  }
  return transporter;
}

async function sendMail({ to, subject, text, html }) {
  if (!env.emailConfigured) return { sent: false, reason: 'SMTP is not configured' };
  const tx = getTransporter();
  if (!tx) return { sent: false, reason: 'Mail transport unavailable' };
  try {
    await tx.sendMail({ from: env.MAIL_FROM, to, subject, text, html });
    return { sent: true };
  } catch (err) {
    console.error('[sms] Email delivery failed:', err.message);
    return { sent: false, reason: err.message };
  }
}

module.exports = { sendMail, isConfigured: () => env.emailConfigured };
