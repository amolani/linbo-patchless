/**
 * Structured JSON logger using Pino.
 *
 * - Production: JSON to stdout (captured by journalctl)
 * - Development: pretty-printed to stdout
 * - Level configurable via LOG_LEVEL env (default: info)
 */

const pino = require('pino');

const pretty = process.env.LOG_PRETTY === 'true'
  || (process.env.NODE_ENV === 'development' && process.env.LOG_PRETTY !== 'false');

// Jest deliberately reloads application modules for isolated path/env tests.
// Pino registers process-exit cleanup per destination, so reuse one logger
// across module-cache resets instead of accumulating listeners.
const LOGGER_KEY = Symbol.for('linbo-patchless.logger');
if (!globalThis[LOGGER_KEY]) {
  globalThis[LOGGER_KEY] = pino({
    level: process.env.LOG_LEVEL || 'info',
    redact: {
      paths: [
        'req.headers["x-api-key"]',
        'req.headers.authorization',
        'headers["x-api-key"]',
        'headers.authorization',
      ],
      censor: '[REDACTED]',
    },
    ...(pretty && {
      transport: {
        target: 'pino-pretty',
        options: { colorize: true, translateTime: 'HH:MM:ss' },
      },
    }),
  });
}

const logger = globalThis[LOGGER_KEY];

module.exports = logger;
