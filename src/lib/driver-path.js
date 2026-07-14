/**
 * LINBO Plugin - Driver Path Utilities
 * Single source of truth for all driver profile paths, constants, and security checks
 */

const fs = require('fs').promises;
const path = require('path');

// =============================================================================
// Constants — Single Source of Truth
// =============================================================================

const LINBO_DIR = process.env.LINBO_DIR || process.env.SRV_LINBO_DIR || '/srv/linbo';
// Native linuxmuster-linbo7 exposes /srv/linbo through the "linbo" rsync module.
const DRIVERS_BASE = process.env.DRIVERS_BASE || process.env.PATCHCLASS_BASE || path.join(LINBO_DIR, 'drivers');
const IMAGE_DIR = process.env.IMAGE_DIR || path.join(LINBO_DIR, 'images');
const MAX_ZIP_ENTRIES = 50000;
const DEFAULT_ARCHIVE_MAX_EXTRACTED_GIB = 8;
const MAX_CONFIGURABLE_ARCHIVE_EXTRACTED_GIB = 8;

function archiveMaxExtractedBytes(value = process.env.PATCHLESS_ARCHIVE_MAX_EXTRACTED_GIB) {
  if (value === undefined || String(value).trim() === '') {
    return DEFAULT_ARCHIVE_MAX_EXTRACTED_GIB * 1024 * 1024 * 1024;
  }
  const raw = String(value).trim();
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error('PATCHLESS_ARCHIVE_MAX_EXTRACTED_GIB must be a positive integer');
  }
  const gibibytes = Number(raw);
  if (!Number.isSafeInteger(gibibytes) || gibibytes > MAX_CONFIGURABLE_ARCHIVE_EXTRACTED_GIB) {
    throw new Error(
      `PATCHLESS_ARCHIVE_MAX_EXTRACTED_GIB must be between 1 and ` +
      `${MAX_CONFIGURABLE_ARCHIVE_EXTRACTED_GIB}`
    );
  }
  return gibibytes * 1024 * 1024 * 1024;
}

const MAX_ARCHIVE_EXTRACTED_BYTES = archiveMaxExtractedBytes();
// Backward-compatible export name for existing callers.
const MAX_ZIP_SIZE = MAX_ARCHIVE_EXTRACTED_BYTES;
const MAX_RELATIVE_PATH_BYTES = 1024;
const MAX_RELATIVE_PATH_DEPTH = 64;
const MAX_PATH_SEGMENT_BYTES = 255;
const WINDOWS_RESERVED_DEVICE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

// =============================================================================
// Path Security
// =============================================================================

/**
 * Validate a driver profile name
 * @param {string} name - Name to validate
 * @returns {string} Validated name
 * @throws {Error} with statusCode 400
 */
function sanitizeName(name) {
  if (!name || typeof name !== 'string') {
    throw Object.assign(new Error('Name must not be empty'), { statusCode: 400 });
  }
  const trimmed = name.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(trimmed)) {
    throw Object.assign(
      new Error('Name must start with alphanumeric, contain only [a-zA-Z0-9._-], max 100 chars'),
      { statusCode: 400 }
    );
  }
  return trimmed;
}

/**
 * Validate a relative file path (for uploads/deletions within a driver set)
 * @param {string} relPath - Relative path to validate
 * @returns {string} Validated relative path
 * @throws {Error} with statusCode 400
 */
function sanitizeRelativePath(relPath) {
  if (!relPath || typeof relPath !== 'string') {
    throw Object.assign(new Error('Path must not be empty'), { statusCode: 400 });
  }
  if (relPath.includes('\0')) {
    throw Object.assign(new Error('NUL bytes not allowed'), { statusCode: 400 });
  }
  // Newlines would turn the generated POSIX-sh file loop into multiple paths;
  // other control characters are equally unsuitable for rsync/Windows paths.
  if (/[\x01-\x1f\x7f]/.test(relPath)) {
    throw Object.assign(new Error('Control characters not allowed'), { statusCode: 400 });
  }

  if (!relPath.trim()) {
    throw Object.assign(new Error('Path must not be empty'), { statusCode: 400 });
  }
  // Silently trimming a target is unsafe on Windows: `driver.inf ` aliases
  // `driver.inf` there, even though both are distinct names on Linux.
  if (relPath !== relPath.trim()) {
    throw Object.assign(new Error('Leading or trailing whitespace not allowed'), { statusCode: 400 });
  }

  if (relPath.startsWith('/')) {
    throw Object.assign(new Error('Absolute paths not allowed'), { statusCode: 400 });
  }
  if (relPath.includes('\\')) {
    throw Object.assign(new Error('Backslashes not allowed'), { statusCode: 400 });
  }

  const normalized = relPath.replace(/\/+/g, '/').replace(/\/$/, '');
  if (!normalized) {
    throw Object.assign(new Error('Path must not be empty'), { statusCode: 400 });
  }
  if (Buffer.byteLength(normalized, 'utf8') > MAX_RELATIVE_PATH_BYTES) {
    throw Object.assign(new Error(`Path exceeds ${MAX_RELATIVE_PATH_BYTES} bytes`), { statusCode: 400 });
  }

  // Validate for the case-insensitive Windows filesystem on which the payload
  // is ultimately installed. These aliases are distinct on Linux and could
  // otherwise overwrite a different file on the client.
  const segments = normalized.split('/');
  if (segments.length > MAX_RELATIVE_PATH_DEPTH) {
    throw Object.assign(new Error(`Path exceeds ${MAX_RELATIVE_PATH_DEPTH} segments`), { statusCode: 400 });
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw Object.assign(new Error('Path traversal not allowed'), { statusCode: 400 });
    }
    if (Buffer.byteLength(seg, 'utf8') > MAX_PATH_SEGMENT_BYTES) {
      throw Object.assign(new Error(`Path segment exceeds ${MAX_PATH_SEGMENT_BYTES} bytes`), { statusCode: 400 });
    }
    if (/[<>:"|?*]/.test(seg)) {
      throw Object.assign(new Error('Windows-invalid path characters not allowed'), { statusCode: 400 });
    }
    if (/[ .]$/.test(seg)) {
      throw Object.assign(new Error('Path segments must not end with a dot or space'), { statusCode: 400 });
    }
    if (WINDOWS_RESERVED_DEVICE.test(seg)) {
      throw Object.assign(new Error(`Reserved Windows device name not allowed: ${seg}`), { statusCode: 400 });
    }
  }

  return normalized;
}

/**
 * Resolve a path within DRIVERS_BASE and verify it stays inside
 * @param {string} profileName - Driver profile name
 * @param {...string} segments - Additional path segments
 * @returns {Promise<string>} Resolved absolute path
 * @throws {Error} with statusCode 400 on traversal
 */
async function resolveAndValidate(profileName, ...segments) {
  const target = path.join(DRIVERS_BASE, profileName, ...segments);

  // Always reject lexical escapes first. This also keeps the component walk below
  // relative to DRIVERS_BASE.
  const normalizedTarget = path.resolve(target);
  const normalizedBase = path.resolve(DRIVERS_BASE);
  if (normalizedTarget !== normalizedBase && !normalizedTarget.startsWith(normalizedBase + path.sep)) {
    throw Object.assign(new Error('Path traversal detected'), { statusCode: 400 });
  }

  let realBase;
  try {
    realBase = await fs.realpath(normalizedBase);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    // DRIVERS_BASE is normally created during startup. Retain support for callers
    // that resolve a path immediately before creating a completely new base.
    realBase = normalizedBase;
  }

  const isWithinRealBase = candidate => (
    candidate === realBase || candidate.startsWith(realBase + path.sep)
  );

  // realpath(target) alone is insufficient for a new upload: it returns ENOENT
  // when the final file does not exist and can therefore hide an already existing
  // symlink in one of its parents. Walk every existing path component instead.
  const relative = path.relative(normalizedBase, normalizedTarget);
  const components = relative === '' ? [] : relative.split(path.sep);
  let lexicalPath = normalizedBase;
  let resolvedPath = realBase;

  for (let index = 0; index < components.length; index++) {
    const component = components[index];
    lexicalPath = path.join(lexicalPath, component);

    try {
      const stat = await fs.lstat(lexicalPath);
      let realComponent;

      if (stat.isSymbolicLink()) {
        try {
          realComponent = await fs.realpath(lexicalPath);
        } catch (err) {
          if (err.code === 'ENOENT') {
            throw Object.assign(new Error('Broken symlink in drivers path'), { statusCode: 400 });
          }
          throw err;
        }
      } else {
        // realpath also accounts for a symlink in an earlier component.
        realComponent = await fs.realpath(lexicalPath);
      }

      if (!isWithinRealBase(realComponent)) {
        throw Object.assign(new Error('Symlink points outside drivers base'), { statusCode: 400 });
      }
      resolvedPath = realComponent;
    } catch (err) {
      if (err.statusCode) throw err;
      if (err.code !== 'ENOENT') throw err;

      // Once a component is absent, none of its descendants can already be a
      // symlink. Resolve the remaining suffix beneath the last verified parent.
      const unresolved = components.slice(index);
      const newTarget = path.resolve(resolvedPath, ...unresolved);
      if (!isWithinRealBase(newTarget)) {
        throw Object.assign(new Error('Path traversal detected'), { statusCode: 400 });
      }
      return newTarget;
    }
  }

  return resolvedPath;
}

/**
 * Convenience: resolve a path under DRIVERS_BASE/<profileName>/...segments
 * Does NOT validate profileName — caller should sanitizeName() first
 * @param {string} profileName - Driver profile name (already sanitized)
 * @param {...string} segments - Additional path segments
 * @returns {string} Joined path (not validated, use resolveAndValidate for security)
 */
function resolveDriverPath(profileName, ...segments) {
  return path.join(DRIVERS_BASE, profileName, ...segments);
}

module.exports = {
  LINBO_DIR,
  DRIVERS_BASE,
  PATCHCLASS_BASE: DRIVERS_BASE, // Backward-compat alias
  IMAGE_DIR,
  MAX_ZIP_ENTRIES,
  DEFAULT_ARCHIVE_MAX_EXTRACTED_GIB,
  MAX_CONFIGURABLE_ARCHIVE_EXTRACTED_GIB,
  MAX_ARCHIVE_EXTRACTED_BYTES,
  MAX_ZIP_SIZE,
  archiveMaxExtractedBytes,
  sanitizeName,
  sanitizeRelativePath,
  resolveAndValidate,
  resolveDriverPath,
};
