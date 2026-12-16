const path = require('path');

try {
  require('dotenv').config();
} catch (_) {
  /* dotenv is optional at runtime */
}

const backendRoot = path.resolve(__dirname, '..');

const env = {
  NODE_ENV: process.env.NODE_ENV || 'development',
  PORT: parseInt(process.env.PORT || '5000', 10),
  MONGO_URI: process.env.MONGODB_URI || process.env.MONGO_URI || '',
  JWT_SECRET: process.env.JWT_SECRET || '',
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '12h',
  CORS_ORIGIN: process.env.CORS_ORIGIN || '',
  DATA_DIR: process.env.DATA_DIR || path.join(backendRoot, 'data'),
  UPLOAD_DIR: process.env.UPLOAD_DIR || path.join(backendRoot, 'uploads'),
  PUBLIC_DIR: path.join(backendRoot, 'public'),

  // AI assistant (any OpenAI-compatible chat completions endpoint)
  LLM_API_KEY: process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '',
  LLM_API_URL: process.env.LLM_API_URL || 'https://api.openai.com/v1/chat/completions',
  LLM_MODEL: process.env.LLM_MODEL || 'gpt-4o-mini',

  // Email (SMTP / Nodemailer)
  SMTP_HOST: process.env.SMTP_HOST || '',
  SMTP_PORT: parseInt(process.env.SMTP_PORT || '587', 10),
  SMTP_SECURE: String(process.env.SMTP_SECURE || 'false') === 'true',
  SMTP_USER: process.env.SMTP_USER || '',
  SMTP_PASS: process.env.SMTP_PASS || '',
  MAIL_FROM: process.env.MAIL_FROM || 'Smart Management System <no-reply@sms.local>',

  // Cloudinary (optional external file storage)
  CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME || '',
  CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY || '',
  CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET || '',

  // Payment gateway (optional; no raw card data is ever stored by SMS)
  PAYMENT_GATEWAY_KEY: process.env.PAYMENT_GATEWAY_KEY || '',
  PAYMENT_GATEWAY_SECRET: process.env.PAYMENT_GATEWAY_SECRET || '',
};

if (!env.JWT_SECRET) {
  // Ephemeral dev secret; production deployments should provide JWT_SECRET.
  env.JWT_SECRET = require('crypto').randomBytes(32).toString('hex');
  env.JWT_SECRET_EPHEMERAL = true;
}

env.emailConfigured = Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
env.aiConfigured = Boolean(env.LLM_API_KEY);
env.paymentGatewayConfigured = Boolean(env.PAYMENT_GATEWAY_KEY && env.PAYMENT_GATEWAY_SECRET);
env.cloudinaryConfigured = Boolean(env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET);

module.exports = env;
