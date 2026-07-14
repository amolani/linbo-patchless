/**
 * LINBO Patchless — Standalone Driver Management for linuxmuster.net
 *
 * Lightweight Express API for managing patchless driver profiles.
 * Works on any linuxmuster server with linuxmuster-linbo7 installed.
 *
 * Features:
 * - HWInfo detection via SSH from LINBO clients
 * - Driver profile management (match.conf)
 * - Automatic native .driverpostsync generation
 * - Mini Web-UI for profile management
 */

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const net = require('net');
const helmet = require('helmet');
const cors = require('cors');
const pinoHttp = require('pino-http');
const logger = require('./lib/logger');
const rateLimiter = require('./middleware/rate-limit');

// Startup reconciliation runs only for the real server process. Imported test
// apps remain ready by default and can exercise the routine explicitly.
const startupStatus = {
  attempted: false,
  ready: true,
  failureCount: 0,
  recoveredCount: 0,
  cleanedCount: 0,
  regeneratedCount: 0,
};

async function reconcileStartupState() {
  const driversService = require('./services/drivers.service');
  const failures = [];
  let recoveredCount = 0;
  let cleanedCount = 0;
  let regeneratedCount = 0;

  try {
    if (typeof driversService.recoverInterruptedProfileDeletions === 'function') {
      const deletionRecovery = await driversService.recoverInterruptedProfileDeletions();
      recoveredCount += Array.isArray(deletionRecovery?.restored)
        ? deletionRecovery.restored.length
        : 0;
      cleanedCount += Array.isArray(deletionRecovery?.cleaned)
        ? deletionRecovery.cleaned.length
        : 0;
      if (Array.isArray(deletionRecovery?.failed)) failures.push(...deletionRecovery.failed);
    }

    if (typeof driversService.recoverInterruptedExtractions === 'function') {
      const recovery = await driversService.recoverInterruptedExtractions();
      const recovered = recovery?.recovered ?? recovery?.restored;
      recoveredCount += Array.isArray(recovered) ? recovered.length : 0;
      cleanedCount += Array.isArray(recovery?.cleaned) ? recovery.cleaned.length : 0;
      if (Array.isArray(recovery?.failed)) failures.push(...recovery.failed);
    }

    const reconciliation = await driversService.reconcileAllPostsync();
    regeneratedCount = Array.isArray(reconciliation?.regenerated)
      ? reconciliation.regenerated.length
      : 0;
    if (Array.isArray(reconciliation?.failed)) failures.push(...reconciliation.failed);
  } catch (error) {
    failures.push({ message: error.message });
  }

  Object.assign(startupStatus, {
    attempted: true,
    ready: failures.length === 0,
    failureCount: failures.length,
    recoveredCount,
    cleanedCount,
    regeneratedCount,
  });

  if (failures.length > 0) {
    logger.error({ failures }, 'Startup driver-state reconciliation was incomplete');
  } else {
    logger.info(
      { recoveredCount, cleanedCount, regeneratedCount },
      'Startup driver-state reconciliation completed'
    );
  }

  return { ...startupStatus, failures };
}

function canAccess(target, mode) {
  try {
    fs.accessSync(target, mode);
    return true;
  } catch {
    return false;
  }
}

const VALID_IMAGE_BASENAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function normalizeIpAddress(address) {
  if (net.isIP(address) !== 6) return address;
  try {
    return new URL(`http://[${address}]/`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return address.toLowerCase();
  }
}

function normalizeBindHost(host) {
  if (typeof host !== 'string') return null;
  let normalized = host.trim();
  if (!normalized) return null;
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1);
  }
  if (/\s|[/\\?#@]/.test(normalized)) return null;
  if (net.isIP(normalized)) return normalizeIpAddress(normalized);
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(normalized)) return null;
  return normalized.replace(/\.$/, '').toLowerCase();
}

function isLoopbackHost(host) {
  const normalized = normalizeBindHost(host);
  if (!normalized) return false;
  if (normalized === 'localhost' || normalized === '::1') return true;
  return net.isIP(normalized) === 4 && normalized.startsWith('127.');
}

function validateBindHost(host, allowPlaintextRemote = process.env.PATCHLESS_ALLOW_PLAINTEXT_REMOTE) {
  const normalized = normalizeBindHost(host);
  if (!normalized) throw new Error(`Invalid PATCHLESS_HOST value: ${String(host)}`);
  if (!isLoopbackHost(normalized)
      && String(allowPlaintextRemote || '').trim().toLowerCase() !== 'true') {
    throw new Error(
      `Refusing non-loopback PATCHLESS_HOST=${normalized} without PATCHLESS_ALLOW_PLAINTEXT_REMOTE=true`
    );
  }
  return normalized;
}

function parseAuthority(authority) {
  if (typeof authority !== 'string') return null;
  const value = authority.trim();
  if (!value || /\s|[/\\?#@]/.test(value)) return null;

  let hostname;
  let port = '';
  if (value.startsWith('[')) {
    const match = value.match(/^\[([^\]]+)\](?::([0-9]{1,5}))?$/);
    if (!match || net.isIP(match[1]) !== 6) return null;
    hostname = normalizeIpAddress(match[1]);
    port = match[2] || '';
  } else {
    const parts = value.split(':');
    if (parts.length > 2) return null;
    hostname = normalizeBindHost(parts[0]);
    port = parts[1] || '';
    if (parts.length === 2 && !/^[0-9]{1,5}$/.test(parts[1])) return null;
  }

  if (!hostname || (port && (Number(port) < 1 || Number(port) > 65535))) return null;
  return { hostname, port };
}

function parseOrigin(origin) {
  if (typeof origin !== 'string' || !origin.trim() || origin.includes(',')) return null;
  try {
    const parsed = new URL(origin.trim());
    if (!['http:', 'https:'].includes(parsed.protocol)
        || parsed.username || parsed.password
        || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return null;
    }
    const authority = parseAuthority(parsed.host);
    if (!authority) return null;
    return { origin: parsed.origin, ...authority };
  } catch {
    return null;
  }
}

function splitConfigList(value) {
  return typeof value === 'string'
    ? value.split(',').map(entry => entry.trim()).filter(Boolean)
    : [];
}

function getApiBoundaryConfig(env = process.env) {
  const origins = new Map();
  const allowedHostnames = new Set();

  for (const entry of splitConfigList(env.CORS_ORIGIN)) {
    const parsed = parseOrigin(entry);
    if (!parsed) continue;
    origins.set(parsed.origin, parsed);
    allowedHostnames.add(parsed.hostname);
  }

  for (const entry of splitConfigList(env.PATCHLESS_ALLOWED_HOSTS)) {
    const parsedOrigin = parseOrigin(entry);
    const parsedAuthority = parsedOrigin || parseAuthority(entry);
    if (parsedAuthority) allowedHostnames.add(parsedAuthority.hostname);
  }

  return { origins, allowedHostnames };
}

function sameAuthority(left, right) {
  if (!left || !right || left.hostname !== right.hostname) return false;
  if (left.port && right.port) return left.port === right.port;
  return !left.port && !right.port;
}

function createApiBoundary(config = getApiBoundaryConfig()) {
  return function apiBoundary(req, res, next) {
    const requestAuthority = parseAuthority(req.headers.host);
    if (!requestAuthority
        || (!isLoopbackHost(requestAuthority.hostname)
          && !config.allowedHostnames.has(requestAuthority.hostname))) {
      return res.status(421).json({
        error: { code: 'HOST_NOT_ALLOWED', message: 'Request host is not allowed' },
      });
    }

    const rawOrigin = req.headers.origin;
    const origin = rawOrigin === undefined ? null : parseOrigin(rawOrigin);
    const explicitlyAllowed = Boolean(origin && config.origins.has(origin.origin));
    const sameOrigin = Boolean(origin && sameAuthority(origin, requestAuthority));

    if (rawOrigin !== undefined && (!origin || (!sameOrigin && !explicitlyAllowed))) {
      return res.status(403).json({
        error: { code: 'CROSS_ORIGIN_REQUEST', message: 'Cross-origin API request rejected' },
      });
    }

    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (['cross-site', 'same-site'].includes(fetchSite) && !sameOrigin && !explicitlyAllowed) {
      return res.status(403).json({
        error: { code: 'CROSS_SITE_REQUEST', message: 'Cross-site API request rejected' },
      });
    }

    return next();
  };
}

/**
 * Inspect only native, independently usable qcow2 image directories.
 * Symlinked directories/files and unrelated folders are deliberately ignored.
 * The injectable access function keeps permission-failure behavior testable
 * even when the test runner itself is root.
 */
function inspectImageDirectoryAccess(imagesDir, access = canAccess) {
  const result = {
    scanOk: false,
    checked: 0,
    writable: 0,
    allWritable: false,
    unwritable: [],
    inspectionErrors: [],
  };

  let entries;
  try {
    entries = fs.readdirSync(imagesDir, { withFileTypes: true });
    result.scanOk = true;
  } catch {
    return result;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !VALID_IMAGE_BASENAME.test(entry.name)) continue;
    const imageDir = path.join(imagesDir, entry.name);
    const imageFile = path.join(imageDir, `${entry.name}.qcow2`);

    try {
      if (!fs.lstatSync(imageFile).isFile()) continue;
    } catch (err) {
      // ENOENT is an ordinary non-image directory. Other errors mean the
      // service cannot reliably determine whether a hook can be managed.
      if (err.code !== 'ENOENT') result.inspectionErrors.push(entry.name);
      continue;
    }

    result.checked += 1;
    if (access(imageDir, fs.constants.W_OK | fs.constants.X_OK)) {
      result.writable += 1;
    } else {
      result.unwritable.push(entry.name);
    }
  }

  result.allWritable = result.scanOk
    && result.inspectionErrors.length === 0
    && result.unwritable.length === 0;
  return result;
}

function getInlineCspHashes(htmlFile, tagName) {
  try {
    const html = fs.readFileSync(htmlFile, 'utf8');
    const pattern = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'gi');
    return [...html.matchAll(pattern)].map(match => (
      `'sha256-${crypto.createHash('sha256').update(match[1]).digest('base64')}'`
    ));
  } catch (err) {
    logger.error({ err, htmlFile, tagName }, 'Unable to calculate UI CSP hash');
    return [];
  }
}

function serializeRequestForLog(req) {
  return {
    id: req.id,
    method: req.method,
    url: req.url,
    remoteAddress: req.remoteAddress || req.socket?.remoteAddress,
    remotePort: req.remotePort || req.socket?.remotePort,
  };
}

function serializeResponseForLog(res) {
  return { statusCode: res.statusCode };
}

/**
 * Create and configure the Express app.
 * Extracted for testability (supertest can use the app without listen).
 */
function createApp() {
  const app = express();
  const uiFile = path.join(__dirname, '..', 'ui', 'index.html');
  const scriptHashes = getInlineCspHashes(uiFile, 'script');
  const styleHashes = getInlineCspHashes(uiFile, 'style');
  const apiBoundaryConfig = getApiBoundaryConfig();

  if (process.env.TRUST_PROXY) {
    const trustProxy = Number(process.env.TRUST_PROXY);
    if (Number.isInteger(trustProxy) && trustProxy >= 1 && trustProxy <= 10) {
      app.set('trust proxy', trustProxy);
    } else {
      logger.warn('Ignoring invalid TRUST_PROXY; configure an explicit proxy hop count from 1 to 10');
    }
  }

  // Startup validation — warn about missing directories
  const driversBase = process.env.DRIVERS_BASE || '/srv/linbo/drivers';
  const linboDir = process.env.LINBO_DIR || '/srv/linbo';
  const inventoryDir = process.env.LINBO_HWINFO_DIR || '/var/log/linuxmuster/linbo';
  if (!fs.existsSync(driversBase)) {
    logger.warn({ path: driversBase }, 'DRIVERS_BASE does not exist — API calls will fail');
  }
  if (!fs.existsSync(linboDir)) {
    logger.warn({ path: linboDir }, 'LINBO_DIR does not exist — image operations will fail');
  }
  if (!fs.existsSync(inventoryDir)) {
    logger.warn({ path: inventoryDir }, 'LINBO hardware inventory directory does not exist');
  }

  // Clean up stale temp files from previous crashes
  const os = require('os');
  const uploadTmpDir = path.join(os.tmpdir(), 'linbo-uploads');
  if (fs.existsSync(uploadTmpDir)) {
    try {
      const now = Date.now();
      const staleMs = 60 * 60 * 1000; // 1 hour
      for (const f of fs.readdirSync(uploadTmpDir)) {
        const fp = path.join(uploadTmpDir, f);
        try {
          const stat = fs.statSync(fp);
          if (now - stat.mtimeMs > staleMs) {
            fs.unlinkSync(fp);
            logger.info({ file: f }, 'Cleaned up stale temp file');
          }
        } catch { /* ignore individual cleanup errors */ }
      }
    } catch { /* tmpdir doesn't exist or not readable */ }
  }

  // The UI is intentionally a single static file and currently uses inline
  // handlers/styles. Keep those explicit while denying every unrelated source.
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", ...scriptHashes],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", ...styleHashes],
        styleSrcAttr: ["'none'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        // The packaged service can deliberately serve one trusted internal
        // interface over HTTP. Helmet's default directive would rewrite the
        // UI's relative fetches to HTTPS even though this service terminates
        // no TLS, causing every browser API call to fail before reaching us.
        upgradeInsecureRequests: null,
      },
    },
  }));

  // CORS — default: same-origin only
  app.use(cors({
    origin(origin, callback) {
      const parsed = parseOrigin(origin);
      callback(null, Boolean(parsed && apiBoundaryConfig.origins.has(parsed.origin)) && origin);
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type'],
  }));

  // Request logging
  app.use(pinoHttp({
    logger,
    serializers: {
      req: serializeRequestForLog,
      res: serializeResponseForLog,
    },
    autoLogging: { ignore: (req) => req.url === '/health' || req.url === '/health/live' },
    genReqId: (req, res) => {
      const incoming = req.headers['x-request-id'];
      const id = typeof incoming === 'string'
        && incoming.length >= 1
        && incoming.length <= 128
        && /^[A-Za-z0-9._:-]+$/.test(incoming)
        ? incoming
        : crypto.randomUUID();
      res.setHeader('X-Request-ID', id);
      return id;
    },
  }));

  // Reject DNS-rebinding and cross-site browser requests before parsing API
  // bodies. The boundary deliberately does not trust proxy-derived client data;
  // public reverse-proxy hosts/origins must be configured explicitly.
  app.use('/api', createApiBoundary(apiBoundaryConfig));

  // JSON is the only non-multipart API body format. Avoid accepting HTML form
  // submissions implicitly; Multer parses the two upload routes locally.
  app.use(express.json({ limit: '1mb' }));

  // Liveness only answers whether the Node process can serve requests.
  app.get('/health/live', (_req, res) => {
    res.json({ status: 'alive', service: 'linbo-patchless' });
  });

  // Readiness verifies every dependency needed for the core workflow.
  app.get('/health', (_req, res) => {
    const driversBase = process.env.DRIVERS_BASE || '/srv/linbo/drivers';
    const linboDir = process.env.LINBO_DIR || '/srv/linbo';
    const imagesDir = path.join(linboDir, 'images');
    const inventoryDir = process.env.LINBO_HWINFO_DIR || '/var/log/linuxmuster/linbo';
    const pkg = require('../package.json');
    const requireSsh = process.env.HEALTH_REQUIRE_SSH !== 'false';
    const requireInventory = process.env.HEALTH_REQUIRE_INVENTORY !== 'false';

    const sshStatus = require('./services/ssh.service').getSshReadiness();
    const imageDirectoryAccess = inspectImageDirectoryAccess(imagesDir);

    const checks = {
      driversExists: canAccess(driversBase, fs.constants.R_OK | fs.constants.X_OK),
      driversWritable: canAccess(driversBase, fs.constants.W_OK | fs.constants.X_OK),
      imagesExists: canAccess(imagesDir, fs.constants.R_OK | fs.constants.X_OK),
      imageDirectoriesWritable: imageDirectoryAccess.allWritable,
      inventoryReadable: canAccess(inventoryDir, fs.constants.R_OK | fs.constants.X_OK),
      sshReady: sshStatus.ready,
      startupReconciled: startupStatus.ready,
    };
    const ready = checks.driversExists
      && checks.driversWritable
      && checks.imagesExists
      && checks.imageDirectoriesWritable
      && checks.startupReconciled
      && (!requireInventory || checks.inventoryReadable)
      && (!requireSsh || checks.sshReady);

    res.status(ready ? 200 : 503).json({
      status: ready ? 'healthy' : 'degraded',
      ready,
      service: 'linbo-patchless',
      version: pkg.version,
      uptime: Math.floor(process.uptime()),
      memory: Math.round(process.memoryUsage().rss / 1024 / 1024),
      timestamp: new Date().toISOString(),
      drivers: { base: driversBase, exists: checks.driversExists, writable: checks.driversWritable },
      linbo: {
        dir: linboDir,
        images: imagesDir,
        exists: checks.imagesExists,
        writable: checks.imageDirectoriesWritable,
        imageDirectories: imageDirectoryAccess,
      },
      inventory: { dir: inventoryDir, required: requireInventory, readable: checks.inventoryReadable },
      ssh: { required: requireSsh, ...sshStatus },
      startup: { ...startupStatus },
      checks,
    });
  });

  // Global rate limiter (health endpoints intentionally excluded above).
  app.use(rateLimiter.global);

  // Public, immutable setup helper; it contains no host-specific data or
  // credentials. The script verifies the privileged task after registration.
  app.get('/downloads/Install-LinboPatchlessTask.ps1', (_req, res, next) => {
    const helper = path.join(__dirname, '..', 'windows', 'Install-LinboPatchlessTask.ps1');
    res.download(helper, 'Install-LinboPatchlessTask.ps1', (error) => {
      if (error) next(error);
    });
  });

  // Serve Mini Web-UI.
  app.use(express.static(path.join(__dirname, '..', 'ui')));

  // API routes. Network exposure is controlled by PATCHLESS_HOST and the
  // linuxmuster server's firewall/reverse-proxy configuration.
  app.use('/api/v1/drivers', require('./routes/drivers'));
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'API endpoint not found' } });
  });

  // Error handler
  app.use((err, req, res, _next) => {
    logger.error({ err }, 'Request error');
    let status = err.status || err.statusCode || 500;
    if (err.code === 'LIMIT_FILE_SIZE') status = 413;
    if (err.code === 'LIMIT_UNEXPECTED_FILE') status = 400;
    const exposeMessage = status < 500 || process.env.NODE_ENV !== 'production';
    res.status(status).json({
      error: {
        code: err.code || (status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INTERNAL_ERROR'),
        message: exposeMessage ? err.message : 'Internal server error',
      },
    });
  });

  return app;
}

// Start server only when run directly (not when imported for tests)
if (require.main === module) {
  const PORT = process.env.PATCHLESS_PORT || 3001;

  // Process-level error handlers
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'Uncaught exception — shutting down');
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    logger.fatal({ err: reason }, 'Unhandled rejection — shutting down');
    process.exit(1);
  });

  async function startServer() {
    const host = validateBindHost(
      process.env.PATCHLESS_HOST || '127.0.0.1',
      process.env.PATCHLESS_ALLOW_PLAINTEXT_REMOTE
    );

    // Repair interrupted commits and regenerate persisted companion hooks
    // before accepting another mutation. Failures keep the API available for
    // diagnosis, while readiness remains degraded until the next clean restart.
    await reconcileStartupState();

    const app = createApp();
    const server = app.listen(PORT, host, () => {
      logger.info({ host, port: PORT }, 'LINBO Patchless Driver Manager started');
      logger.info('  UI:     http://localhost:%d/', PORT);
      logger.info('  API:    http://localhost:%d/api/v1/drivers', PORT);
      logger.info('  Health: http://localhost:%d/health', PORT);
    });

    // A large driver archive is uploaded, integrity-tested and extracted in
    // one request. Keep the normal header timeout, but allow that bounded
    // operation enough time to complete on a school LAN.
    server.requestTimeout = 30 * 60 * 1000;
    server.timeout = 5 * 60 * 1000;

    // Graceful shutdown
    function gracefulShutdown(signal) {
      logger.info({ signal }, 'Shutdown signal received');
      server.close(() => {
        logger.info('HTTP server closed');
        process.exit(0);
      });
      setTimeout(() => {
        logger.error('Forced shutdown after timeout');
        process.exit(1);
      }, 10000).unref();
    }

    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  }

  startServer().catch((err) => {
    logger.fatal({ err }, 'Unable to start LINBO Patchless');
    process.exit(1);
  });
}

module.exports = {
  createApp,
  _testing: {
    serializeRequestForLog,
    serializeResponseForLog,
    inspectImageDirectoryAccess,
    reconcileStartupState,
    startupStatus,
    validateBindHost,
    isLoopbackHost,
    parseAuthority,
    parseOrigin,
    getApiBoundaryConfig,
    createApiBoundary,
  },
};
