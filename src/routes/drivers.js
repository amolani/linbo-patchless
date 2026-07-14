/**
 * LINBO Plugin - Driver Profile Routes
 * Full CRUD endpoints for match.conf-based driver profiles and files.
 */

const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs').promises;
const os = require('os');
const { z } = require('zod');


const driversService = require('../services/drivers.service');
const hwinfoScanner = require('../services/hwinfo-scanner.service');
const serverHwinfo = require('../services/server-hwinfo.service');
const logger = require('../lib/logger');
const { upload: uploadLimiter } = require('../middleware/rate-limit');
const { assertAllowedClientIp } = require('../lib/network');

const ARCHIVE_REQUEST_TIMEOUT_MS = 30 * 60 * 1000;

function allowLongArchiveRequest(req, res, next) {
  req.setTimeout(ARCHIVE_REQUEST_TIMEOUT_MS);
  res.setTimeout(ARCHIVE_REQUEST_TIMEOUT_MS);
  next();
}

// =============================================================================
// Multer Configuration
// =============================================================================

const upload = multer({
  dest: path.join(os.tmpdir(), 'linbo-uploads'),
  limits: {
    fileSize: 2 * 1024 * 1024 * 1024, // 2GB — driver archives can be large
    files: 1,
  },
});

/**
 * Clean up temp file after use
 */
async function cleanupTemp(filePath) {
  if (filePath) {
    await fs.unlink(filePath).catch(err => logger.debug({ err }, 'Temp file cleanup failed'));
  }
}

function publicHwinfo(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const {
    serial: _serial,
    productSerial: _productSerial,
    mac: _mac,
    uuid: _uuid,
    ...safe
  } = entry;
  return safe;
}

// =============================================================================
// Zod Schemas
// =============================================================================

const createProfileSchema = z.object({
  hostIp: z.string().ip({ version: 'v4' }),
});

const inventoryProfileSchema = z.object({
  hostname: z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
});

const fileDeleteSchema = z.object({
  path: z.string().min(1).max(1024),
});

const matchConfUpdateSchema = z.object({
  content: z.string().min(1).max(10240),
});

const imageAssignSchema = z.object({
  image: z.string().min(1).max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
});

// =============================================================================
// Routes (static paths first, then parameterized)
// =============================================================================

/**
 * @openapi
 * /drivers/create-profile:
 *   post:
 *     tags: [Drivers]
 *     summary: Create a driver profile from a LINBO client's DMI data via SSH
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [hostIp]
 *             properties:
 *               hostIp:
 *                 type: string
 *                 description: IPv4 address of the LINBO client
 *                 example: "10.0.0.100"
 *     responses:
 *       201: { description: Profile created successfully }
 *       200: { description: Profile already existed }
 *       400: { description: Invalid IP address or profile name }
 *       502: { description: SSH connection failed }
 *       504: { description: SSH timeout }
 */
router.post(
  '/create-profile',
  async (req, res, next) => {
    try {
      const parsed = createProfileSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: { code: 'INVALID_IP', message: 'Invalid host IP address', details: parsed.error.issues },
        });
      }

      const { hostIp } = parsed.data;
      const result = await driversService.createProfile(hostIp);
      const status = result.created ? 201 : 200;
      res.status(status).json({ data: result });
    } catch (error) {
      if (error.statusCode === 403) {
        return res.status(403).json({
          error: { code: error.code || 'SSH_TARGET_NOT_ALLOWED', message: error.message },
        });
      }
      if (error.statusCode === 504 || error.code === 'SSH_TIMEOUT' || error.message === 'Command timeout') {
        return res.status(504).json({
          error: { code: 'SSH_TIMEOUT', message: `SSH timeout connecting to ${req.body.hostIp}` },
        });
      }
      if (error.statusCode === 502) {
        return res.status(502).json({
          error: { code: error.code || 'SSH_FAILED', message: error.message },
        });
      }
      if (error.message && (error.message.includes('SSH') || error.message.includes('Connection') || error.message.includes('ECONNREFUSED'))) {
        return res.status(502).json({
          error: { code: 'SSH_FAILED', message: `SSH connection to ${req.body.hostIp} failed` },
        });
      }
      if (error.statusCode === 400) {
        return res.status(400).json({
          error: { code: 'INVALID_NAME', message: error.message },
        });
      }
      next(error);
    }
  }
);

/**
 * Create a profile without live client access, using LINBO's server-side
 * <hostname>_hwinfo.gz inventory as the authoritative DMI source.
 */
router.post('/create-profile-from-inventory', async (req, res, next) => {
  try {
    const parsed = inventoryProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: { code: 'INVALID_HOSTNAME', message: 'Invalid inventory hostname', details: parsed.error.issues },
      });
    }

    const inventories = await serverHwinfo.listServerHardware({ includeDevices: false });
    const inventory = inventories.find(entry => (
      entry.hostname.toLowerCase() === parsed.data.hostname.toLowerCase()
    ));
    if (!inventory) {
      return res.status(404).json({
        error: { code: 'INVENTORY_NOT_FOUND', message: `No server hardware inventory for ${parsed.data.hostname}` },
      });
    }
    if (!inventory.dmi?.vendor || !inventory.dmi?.product) {
      return res.status(422).json({
        error: { code: 'DMI_NOT_AVAILABLE', message: `Inventory for ${inventory.hostname} has no usable DMI data` },
      });
    }

    const result = await driversService.createProfileFromDmi(
      inventory.dmi.vendor,
      inventory.dmi.product,
    );
    res.status(result.created ? 201 : 200).json({
      data: {
        ...result,
        inventory: {
          hostname: inventory.hostname,
          capturedAt: inventory.capturedAt,
          stale: inventory.stale,
        },
      },
    });
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({ error: { code: 'INVALID_DMI', message: error.message } });
    }
    next(error);
  }
});

/**
 * @openapi
 * /drivers/available-images:
 *   get:
 *     tags: [Drivers]
 *     summary: List available images (subdirectories containing native LINBO image files)
 *     responses:
 *       200: { description: Array of available image names }
 */
router.get(
  '/available-images',
  async (req, res, next) => {
    try {
      const images = await driversService.listAvailableImages();
      res.json({ data: images });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * @openapi
 * /drivers/profiles:
 *   get:
 *     tags: [Drivers]
 *     summary: List all driver profiles (folders containing a match.conf)
 *     responses:
 *       200: { description: Array of driver profile objects }
 */
router.get(
  '/profiles',
  async (req, res, next) => {
    try {
      const profiles = await driversService.listProfiles();
      res.json({ data: profiles });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * @openapi
 * /drivers/profiles/{name}:
 *   get:
 *     tags: [Drivers]
 *     summary: Get match.conf data for a specific driver profile
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema: { type: string }
 *         description: Driver profile name
 *     responses:
 *       200: { description: Parsed match.conf data }
 *       400: { description: Invalid profile name }
 *       404: { description: Profile not found }
 */
router.get(
  '/profiles/:name',
  async (req, res, next) => {
    try {
      const data = await driversService.getMatchConf(req.params.name);
      res.json({ data });
    } catch (error) {
      if (error.statusCode === 404) {
        return res.status(404).json({
          error: { code: 'NOT_FOUND', message: error.message },
        });
      }
      if (error.statusCode === 400) {
        return res.status(400).json({
          error: { code: 'INVALID_NAME', message: error.message },
        });
      }
      next(error);
    }
  }
);

/**
 * @openapi
 * /drivers/profiles/{name}:
 *   delete:
 *     tags: [Drivers]
 *     summary: Delete an entire driver profile folder
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema: { type: string }
 *         description: Driver profile name
 *     responses:
 *       200: { description: Profile deleted successfully }
 *       400: { description: Invalid profile name }
 *       404: { description: Profile not found }
 */
router.delete(
  '/profiles/:name',
  async (req, res, next) => {
    try {
      const result = await driversService.deleteProfile(req.params.name);
      res.json({ data: result });
    } catch (error) {
      if (error.statusCode === 404) {
        return res.status(404).json({
          error: { code: 'NOT_FOUND', message: error.message },
        });
      }
      if (error.statusCode === 400) {
        return res.status(400).json({
          error: { code: 'INVALID_NAME', message: error.message },
        });
      }
      next(error);
    }
  }
);

/**
 * @openapi
 * /drivers/profiles/{name}/files:
 *   get:
 *     tags: [Drivers]
 *     summary: List all files in a driver profile (excludes match.conf)
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema: { type: string }
 *         description: Driver profile name
 *     responses:
 *       200: { description: Array of file objects in the profile }
 *       400: { description: Invalid profile name }
 *       404: { description: Profile not found }
 */
router.get(
  '/profiles/:name/files',
  async (req, res, next) => {
    try {
      const files = await driversService.listFiles(req.params.name);
      res.json({ data: files });
    } catch (error) {
      if (error.statusCode === 404) {
        return res.status(404).json({
          error: { code: 'NOT_FOUND', message: error.message },
        });
      }
      if (error.statusCode === 400) {
        return res.status(400).json({
          error: { code: 'INVALID_NAME', message: error.message },
        });
      }
      next(error);
    }
  }
);

/**
 * @openapi
 * /drivers/profiles/{name}/upload:
 *   post:
 *     tags: [Drivers]
 *     summary: Upload a file to a driver profile
 *     description: Accepts multipart/form-data with a "file" field and an optional "path" field for the relative destination path.
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema: { type: string }
 *         description: Driver profile name
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file]
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *               path:
 *                 type: string
 *                 description: Optional relative destination path within the profile
 *     responses:
 *       201: { description: File uploaded successfully }
 *       400: { description: No file uploaded or invalid path }
 *       404: { description: Profile not found }
 */
router.post(
  '/profiles/:name/upload',
  uploadLimiter,
  upload.single('file'),
  async (req, res, next) => {
    const tempPath = req.file?.path;
    try {
      if (!req.file) {
        return res.status(400).json({
          error: { code: 'NO_FILE', message: 'No file uploaded' },
        });
      }

      const relPath = req.body.path || req.file.originalname;
      const result = await driversService.uploadFileFromPath(req.params.name, relPath, tempPath);

      res.status(201).json({ data: result });
    } catch (error) {
      if (error.statusCode === 400) {
        return res.status(400).json({ error: { code: 'INVALID_PATH', message: error.message } });
      }
      if (error.statusCode === 404) {
        return res.status(404).json({ error: { code: 'NOT_FOUND', message: error.message } });
      }
      next(error);
    } finally {
      await cleanupTemp(tempPath);
    }
  }
);

/**
 * @openapi
 * /drivers/profiles/{name}/extract:
 *   post:
 *     tags: [Drivers]
 *     summary: Extract an uploaded archive into a driver profile
 *     description: Accepts a ZIP, EXE, or 7z archive via multipart/form-data and extracts its contents into the profile folder.
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema: { type: string }
 *         description: Driver profile name
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file]
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *                 description: Archive file (ZIP, EXE, or 7z)
 *     responses:
 *       200: { description: Archive extracted successfully }
 *       400: { description: No file uploaded or invalid archive format }
 *       404: { description: Profile not found }
 *       413: { description: Uploaded or expanded archive exceeds its configured limit }
 *       504: { description: Archive processing exceeded its time limit }
 *       507: { description: Insufficient storage for safe extraction and rollback }
 */
router.post(
  '/profiles/:name/extract',
  allowLongArchiveRequest,
  uploadLimiter,
  upload.single('file'),
  async (req, res, next) => {
    const tempPath = req.file?.path;
    try {
      if (!req.file) {
        return res.status(400).json({
          error: { code: 'NO_FILE', message: 'No archive file uploaded' },
        });
      }

      const result = await driversService.extractArchive(
        req.params.name, tempPath, req.file.originalname
      );
      res.json({ data: result });
    } catch (error) {
      if (error.statusCode === 400) {
        return res.status(400).json({ error: { code: 'INVALID_ARCHIVE', message: error.message } });
      }
      if (error.statusCode === 404) {
        return res.status(404).json({ error: { code: 'NOT_FOUND', message: error.message } });
      }
      if (error.statusCode === 409) {
        return res.status(409).json({ error: { code: 'EXTRACTION_IN_PROGRESS', message: error.message } });
      }
      if (error.statusCode === 413) {
        return res.status(413).json({
          error: {
            code: error.code || 'ARCHIVE_TOO_LARGE',
            message: error.message,
            ...(error.details ? { details: error.details } : {}),
          },
        });
      }
      if (error.statusCode === 503) {
        return res.status(503).json({ error: { code: 'EXTRACTOR_UNAVAILABLE', message: error.message } });
      }
      if (error.statusCode === 504) {
        return res.status(504).json({ error: { code: 'ARCHIVE_TIMEOUT', message: error.message } });
      }
      if (error.statusCode === 507) {
        return res.status(507).json({ error: { code: 'INSUFFICIENT_STORAGE', message: error.message } });
      }
      next(error);
    } finally {
      await cleanupTemp(tempPath);
    }
  }
);

/**
 * @openapi
 * /drivers/profiles/{name}/extraction-status:
 *   get:
 *     tags: [Drivers]
 *     summary: Return the current server-side archive processing stage
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Active stage or idle state }
 *       400: { description: Invalid profile name }
 */
router.get('/profiles/:name/extraction-status', (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ data: driversService.getExtractionStatus(req.params.name) });
  } catch (error) {
    next(error);
  }
});

/**
 * @openapi
 * /drivers/profiles/{name}/files:
 *   delete:
 *     tags: [Drivers]
 *     summary: Delete a file from a driver profile
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema: { type: string }
 *         description: Driver profile name
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [path]
 *             properties:
 *               path:
 *                 type: string
 *                 description: Relative path of the file to delete within the profile
 *     responses:
 *       200: { description: File deleted successfully }
 *       400: { description: Invalid file path }
 *       404: { description: Profile or file not found }
 */
router.delete(
  '/profiles/:name/files',
  async (req, res, next) => {
    try {
      const parsed = fileDeleteSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: { code: 'INVALID_PATH', message: 'Invalid file path', details: parsed.error.issues },
        });
      }

      const result = await driversService.deleteFile(req.params.name, parsed.data.path);
      res.json({ data: result });
    } catch (error) {
      if (error.statusCode === 404) {
        return res.status(404).json({
          error: { code: 'NOT_FOUND', message: error.message },
        });
      }
      if (error.statusCode === 400) {
        return res.status(400).json({
          error: { code: 'INVALID_PATH', message: error.message },
        });
      }
      next(error);
    }
  }
);

/**
 * @openapi
 * /drivers/profiles/{name}/match-conf:
 *   get:
 *     tags: [Drivers]
 *     summary: Get match.conf data and raw content for a profile
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema: { type: string }
 *         description: Driver profile name
 *     responses:
 *       200: { description: Parsed match.conf data with raw content }
 *       400: { description: Invalid profile name }
 *       404: { description: Profile not found }
 */
router.get(
  '/profiles/:name/match-conf',
  async (req, res, next) => {
    try {
      const data = await driversService.getMatchConf(req.params.name);
      res.json({ data });
    } catch (error) {
      if (error.statusCode === 404) {
        return res.status(404).json({
          error: { code: 'NOT_FOUND', message: error.message },
        });
      }
      if (error.statusCode === 400) {
        return res.status(400).json({
          error: { code: 'INVALID_NAME', message: error.message },
        });
      }
      next(error);
    }
  }
);

/**
 * @openapi
 * /drivers/profiles/{name}/match-conf:
 *   put:
 *     tags: [Drivers]
 *     summary: Update match.conf content for a profile
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema: { type: string }
 *         description: Driver profile name
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [content]
 *             properties:
 *               content:
 *                 type: string
 *                 description: Raw match.conf file content (max 10240 characters)
 *     responses:
 *       200: { description: match.conf updated successfully }
 *       400: { description: Invalid content }
 *       404: { description: Profile not found }
 */
router.put(
  '/profiles/:name/match-conf',
  async (req, res, next) => {
    try {
      const parsed = matchConfUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: { code: 'INVALID_CONTENT', message: 'Invalid match.conf content', details: parsed.error.issues },
        });
      }

      const result = await driversService.updateMatchConf(req.params.name, parsed.data.content);
      res.json({ data: result });
    } catch (error) {
      if (error.statusCode === 404) {
        return res.status(404).json({
          error: { code: 'NOT_FOUND', message: error.message },
        });
      }
      if (error.statusCode === 400) {
        return res.status(400).json({
          error: { code: 'INVALID_CONTENT', message: error.message },
        });
      }
      next(error);
    }
  }
);

/**
 * @openapi
 * /drivers/profiles/{name}/image:
 *   put:
 *     tags: [Drivers]
 *     summary: Assign an image to a driver profile
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema: { type: string }
 *         description: Driver profile name
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [image]
 *             properties:
 *               image:
 *                 type: string
 *                 description: Image basename to assign (alphanumeric, hyphens, underscores; no dots)
 *                 example: "win10-PC-Raum123"
 *     responses:
 *       200: { description: Image assigned to profile }
 *       400: { description: Invalid image name }
 *       404: { description: Profile not found }
 */
router.put(
  '/profiles/:name/image',
  async (req, res, next) => {
    try {
      const parsed = imageAssignSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: { code: 'INVALID_IMAGE', message: 'Invalid image name', details: parsed.error.issues },
        });
      }

      const result = await driversService.setProfileImage(req.params.name, parsed.data.image);
      res.json({ data: result });
    } catch (error) {
      if (error.statusCode === 404) {
        return res.status(404).json({
          error: { code: 'NOT_FOUND', message: error.message },
        });
      }
      if (error.statusCode === 400) {
        return res.status(400).json({
          error: { code: 'INVALID_IMAGE', message: error.message },
        });
      }
      next(error);
    }
  }
);

/**
 * @openapi
 * /drivers/profiles/{name}/image:
 *   delete:
 *     tags: [Drivers]
 *     summary: Remove image assignment from a driver profile
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema: { type: string }
 *         description: Driver profile name
 *     responses:
 *       200: { description: Image assignment removed }
 *       400: { description: Invalid profile name }
 *       404: { description: Profile not found }
 */
router.delete(
  '/profiles/:name/image',
  async (req, res, next) => {
    try {
      const result = await driversService.removeProfileImage(req.params.name);
      res.json({ data: result });
    } catch (error) {
      if (error.statusCode === 404) {
        return res.status(404).json({
          error: { code: 'NOT_FOUND', message: error.message },
        });
      }
      if (error.statusCode === 400) {
        return res.status(400).json({
          error: { code: 'INVALID_NAME', message: error.message },
        });
      }
      next(error);
    }
  }
);

// =============================================================================
// Hardware Info (file-based cache + live SSH)
// =============================================================================

/**
 * Read inventories already uploaded by LINBO to the server. Hardware details
 * are opt-in to keep the normal response compact; MAC addresses are never
 * returned by this API.
 */
router.get('/hwinfo/server', async (req, res, next) => {
  try {
    if (req.query.details !== undefined && !['true', 'false'].includes(req.query.details)) {
      return res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'details must be true or false' },
      });
    }
    const includeDevices = req.query.details === 'true';
    const inventories = await serverHwinfo.listServerHardware({ includeDevices });
    const data = inventories.map(({ mac: _mac, devices = [], ...inventory }) => ({
      ...inventory,
      ...(includeDevices ? { devices } : {}),
    }));
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

/**
 * @openapi
 * /drivers/hwinfo/all:
 *   get:
 *     tags: [Drivers]
 *     summary: Return all cached hardware info entries from file cache
 *     responses:
 *       200: { description: Array of cached hwinfo objects }
 */
router.get('/hwinfo/all', async (req, res, next) => {
  try {
    const entries = await hwinfoScanner.getAllCachedHwinfo();
    res.json({ data: entries.map(publicHwinfo) });
  } catch (error) {
    next(error);
  }
});

/**
 * @openapi
 * /drivers/hwinfo/{ip}:
 *   get:
 *     tags: [Drivers]
 *     summary: Get hardware info from a LINBO client (cache-first, live SSH fallback)
 *     description: Returns cached hwinfo if available. Use ?refresh=true to force a live SSH scan.
 *     parameters:
 *       - in: path
 *         name: ip
 *         required: true
 *         schema: { type: string }
 *         description: IPv4 address of the LINBO client
 *         example: "10.0.0.100"
 *       - in: query
 *         name: refresh
 *         schema: { type: string, enum: ["true", "false"] }
 *         description: Set to "true" to bypass cache and perform a live SSH scan
 *     responses:
 *       200: { description: Hardware info object with cached flag }
 *       400: { description: Invalid IPv4 address }
 *       502: { description: SSH connection to client failed }
 */
router.get('/hwinfo/:ip', async (req, res, next) => {
  try {
    const { ip } = req.params;
    if (!z.string().ip({ version: 'v4' }).safeParse(ip).success) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid IPv4 address' } });
    }
    assertAllowedClientIp(ip);

    const refresh = req.query.refresh === 'true';

    // Try file cache first
    if (!refresh) {
      const cached = await hwinfoScanner.getCachedHwinfo(ip);
      if (cached) {
        return res.json({ data: { ...publicHwinfo(cached), cached: true } });
      }
    }

    // Live SSH scan — read DMI data from client
    const sshService = require('../services/ssh.service');
    const dmiCmd = [
      'cat /sys/class/dmi/id/sys_vendor 2>/dev/null',
      'cat /sys/class/dmi/id/product_name 2>/dev/null',
      'cat /sys/class/dmi/id/board_vendor 2>/dev/null',
      'cat /sys/class/dmi/id/board_name 2>/dev/null',
    ].join(' && echo "---" && ');

    const result = await sshService.executeWithTimeout(ip, dmiCmd, 15000);
    const parts = (result.stdout || '').split('---').map(s => s.trim());
    const parsed = {
      ip,
      vendor: parts[0] || '',
      product: parts[1] || '',
      boardVendor: parts[2] || '',
      boardName: parts[3] || '',
      scannedAt: new Date().toISOString(),
    };

    // Save to file cache
    await hwinfoScanner.saveHwinfo(ip, parsed);

    res.json({ data: { ...parsed, cached: false } });
  } catch (error) {
    if (error.statusCode === 403) {
      return res.status(403).json({
        error: { code: error.code || 'SSH_TARGET_NOT_ALLOWED', message: error.message },
      });
    }
    if (error.message?.includes('ECONNREFUSED') || error.message?.includes('ETIMEDOUT') || error.message?.includes('authentication') || error.message === 'Command timeout') {
      return res.status(502).json({
        error: { code: 'SSH_ERROR', message: `Cannot reach client ${req.params.ip}` },
      });
    }
    next(error);
  }
});

module.exports = router;
