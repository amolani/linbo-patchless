/**
 * API-Key authentication middleware.
 *
 * Key sources (checked in order):
 *   1. File: /etc/linbo-patchless/api-key
 *   2. Environment variable: PATCHLESS_API_KEY
 *
 * Clients send the key via the X-API-Key header.
 */

const fs = require('fs');
const crypto = require('crypto');
const logger = require('../lib/logger');

const DEFAULT_KEY_FILE = '/etc/linbo-patchless/api-key';

// undefined = not loaded yet, null = checked but not configured.
let _cachedKey;

/**
 * Load API key once at first request.
 * @returns {string|null}
 */
function loadApiKey() {
  if (_cachedKey !== undefined) return _cachedKey;

  // Try file first
  const keyFile = process.env.PATCHLESS_API_KEY_FILE || DEFAULT_KEY_FILE;
  try {
    const raw = fs.readFileSync(keyFile, 'utf8').trim();
    if (raw.length > 0) {
      _cachedKey = raw;
      logger.info({ path: keyFile }, 'API key loaded from file');
      return _cachedKey;
    }
  } catch {
    // File not available, try env
  }

  // Fallback to environment variable
  if (process.env.PATCHLESS_API_KEY) {
    _cachedKey = process.env.PATCHLESS_API_KEY.trim();
    logger.info('API key loaded from PATCHLESS_API_KEY env');
    return _cachedKey;
  }

  logger.warn('No API key configured — all API requests will be rejected');
  _cachedKey = null;
  return null;
}

/**
 * Express middleware: validates X-API-Key header.
 */
function authMiddleware(req, res, next) {
  const apiKey = loadApiKey();

  if (!apiKey) {
    return res.status(503).json({
      error: { code: 'NO_API_KEY', message: 'Server has no API key configured' },
    });
  }

  const provided = req.headers['x-api-key'];
  const providedBuffer = Buffer.from(typeof provided === 'string' ? provided : '');
  const expectedBuffer = Buffer.from(apiKey);
  const valid = providedBuffer.length === expectedBuffer.length
    && crypto.timingSafeEqual(providedBuffer, expectedBuffer);
  if (!valid) {
    return res.status(401).json({
      error: { code: 'UNAUTHORIZED', message: 'Invalid or missing API key' },
    });
  }

  next();
}

// Exposed for testing
authMiddleware._resetCache = () => { _cachedKey = undefined; };

module.exports = authMiddleware;
