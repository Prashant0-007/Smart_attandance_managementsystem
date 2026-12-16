// Smart Management System (SMS) — Express + Socket.IO API server that also serves the built React SPA.
const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const env = require('./config/env');
const db = require('./db');
const { errorHandler, notFound } = require('./middleware/error');
const { userFromToken, verifyToken } = require('./middleware/auth');
const socket = require('./socket');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

const buildCsp = () =>
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'", ...(env.CORS_ORIGIN ? env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean) : []), 'ws:', 'wss:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'self'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    crossOriginResourcePolicy: { policy: 'same-site' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  });

app.use(buildCsp());
if (env.CORS_ORIGIN) {
  const allowed = env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean);
  app.use(cors({ origin: allowed, credentials: true }));
} else {
  app.use(cors({ origin: true, credentials: true }));
}

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Basic hardening: strip no-op query operators from user input is handled per-route.
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 600,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please slow down.' },
});
const authLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 40,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, message: 'Too many authentication attempts. Try again later.' },
});
app.use('/api', apiLimiter);

fs.mkdirSync(env.UPLOAD_DIR, { recursive: true });
app.use('/uploads', express.static(env.UPLOAD_DIR, { maxAge: '1d', index: false, dotfiles: 'deny' }));

/* ---------------------------------- API routes ---------------------------------- */
const structure = require('./routes/structure');
const authRoutes = require('./routes/auth');

app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);
app.use('/api/auth', authRoutes);

app.use('/api', structure.router);
app.use('/api', require('./routes/people'));
app.use('/api', require('./routes/attendance'));
app.use('/api', require('./routes/assignments'));
app.use('/api/timetable', require('./routes/timetable'));
app.use('/api/exams', require('./routes/exams'));
app.use('/api/analytics', require('./routes/analytics'));
app.use('/api/ai', require('./routes/ai'));
app.use('/api/grievances', require('./routes/grievances'));
app.use('/api/scholarships', require('./routes/scholarships'));
app.use('/api/events', require('./routes/events'));
app.use('/api/library', require('./routes/library'));
app.use('/api/fees', require('./routes/fees'));
app.use('/api/placement', require('./routes/placement'));
app.use('/api/iqac', require('./routes/iqac'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/reports', require('./routes/reports'));

app.get('/api/health', async (req, res) => {
  const info = db.storeInfo();
  let ping = false;
  try {
    ping = await db.ping();
  } catch (_) {
    ping = false;
  }
  res.json({
    success: true,
    status: 'ok',
    time: new Date().toISOString(),
    store: { mode: info.mode, ping, mongodbConfigured: info.mongodbConfigured },
    integrations: {
      ai: env.aiConfigured,
      email: env.emailConfigured,
      cloudinary: env.cloudinaryConfigured,
      paymentGateway: env.paymentGatewayConfigured,
    },
    version: '1.0.0',
  });
});

app.use('/api', (req, res, next) => next(notFound('API endpoint not found')));

/* ---------------------------------- SPA hosting ---------------------------------- */
const publicDir = env.PUBLIC_DIR;
const indexFile = path.join(publicDir, 'index.html');
if (fs.existsSync(indexFile)) {
  app.use(express.static(publicDir, { maxAge: '1h', index: false }));
  app.get(/^(?!\/api\/|\/uploads\/|\/socket\.io\/).*/, (req, res) => {
    res.sendFile(indexFile);
  });
} else {
  app.get('/', (req, res) => {
    res.status(200).send('<h1>Smart Management System API</h1><p>The frontend build has not been generated yet. Run <code>npm run build</code>.</p>');
  });
}

app.use(errorHandler);

/* ---------------------------------- boot ---------------------------------- */
async function start() {
  await db.initStore();
  if (!fs.existsSync(env.UPLOAD_DIR)) fs.mkdirSync(env.UPLOAD_DIR, { recursive: true });
  if (!fs.existsSync(path.join(env.DATA_DIR, 'store.json')) && !env.MONGO_URI) {
    const userCount = await db.count('users', {});
    if (userCount === 0 && process.env.SMS_AUTO_SEED !== 'false') {
      try {
        console.log('[sms] Empty store detected — running initial demo seed.');
        await require('./scripts/seed').seed({ quiet: true });
      } catch (err) {
        console.error('[sms] Auto seed failed:', err.message);
      }
    }
  }

  const server = http.createServer(app);
  let io = null;
  try {
    const { Server } = require('socket.io');
    io = new Server(server, {
      cors: { origin: env.CORS_ORIGIN ? env.CORS_ORIGIN.split(',').map((s) => s.trim()) : true, credentials: true },
    });
    socket.setIO(io);
    io.use((sock, next) => {
      try {
        const token = sock.handshake.auth?.token || (sock.handshake.headers.authorization || '').replace(/^Bearer\s+/i, '');
        if (!token) return next();
        const payload = verifyToken(token);
        sock.userId = payload.sub || payload.id || payload._id;
        sock.role = payload.role;
        return next();
      } catch (_) {
        return next();
      }
    });
    io.on('connection', (s) => {
      if (s.userId) {
        s.join(`user:${s.userId}`);
        if (s.role) s.join(`role:${s.role}`);
      }
      s.emit('connected', { ok: true, at: new Date().toISOString() });
    });
  } catch (err) {
    console.warn('[sms] Socket.IO unavailable:', err.message);
  }

  const port = env.PORT;
  server.listen(port, '0.0.0.0', () => {
    console.log(`[sms] Smart Management System server listening on http://0.0.0.0:${port}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) {
  start().catch((err) => {
    console.error('[sms] Fatal startup error:', err);
    process.exit(1);
  });
}

module.exports = { app, start };
