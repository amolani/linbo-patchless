/**
 * Rate limiting middleware.
 *
 * - Global: 100 requests/min per IP
 * - Upload: 10 requests/min per IP (for file upload/extract routes)
 */

const rateLimit = require('express-rate-limit');

const global = rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: { code: 'RATE_LIMITED', message: 'Too many requests — try again later' },
  },
});

const upload = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: { code: 'RATE_LIMITED', message: 'Too many upload requests — try again later' },
  },
});

module.exports = { global, upload };
