const env = require('../config/env');
const ApiError = require('../utils/apiError');

const notFound = (req, res, next) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ success: false, message: `API endpoint not found: ${req.method} ${req.originalUrl}` });
  }
  return next();
};

// eslint-disable-next-line no-unused-vars
const errorHandler = (err, req, res, next) => {
  let status = err.status || err.statusCode || 500;
  let message = err.message || 'Internal server error';
  let details = err.details;

  if (err.name === 'ValidationError') {
    status = 422;
    details = Object.values(err.errors || {}).map((e) => ({ field: e.path, message: e.message }));
    message = 'Validation failed';
  } else if (err.name === 'CastError') {
    status = 400;
    message = 'Invalid identifier format';
  } else if (err.code === 11000) {
    status = 409;
    const field = Object.keys(err.keyValue || { key: 1 })[0];
    message = `Duplicate value for ${field}`;
  } else if (err.type === 'entity.too.large') {
    status = 413;
    message = 'Request payload is too large';
  } else if (err.name === 'SyntaxError' && err.status === 400) {
    status = 400;
    message = 'Malformed request body';
  }

  if (status >= 500) {
    console.error('[sms] Unhandled error:', err);
    if (env.NODE_ENV === 'production') message = 'Internal server error';
  }

  res.status(status).json({
    success: false,
    message,
    ...(details ? { details } : {}),
    ...(env.NODE_ENV !== 'production' && status >= 500 ? { stack: err.stack } : {}),
  });
};

module.exports = { ApiError, notFound, errorHandler };
