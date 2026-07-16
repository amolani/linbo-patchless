/**
 * LINBO Plugin - Simple Drivers Service
 * Folder-based driver matching using match.conf (INI-style).
 *
 * Each hardware model gets a folder in /drivers/ with a match.conf file
 * containing [match] section with vendor + product keys.
 */

const nodeFs = require('fs');
const fs = nodeFs.promises;
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const yauzl = require('yauzl');
const {
  DRIVERS_BASE,
  sanitizeName,
  sanitizeRelativePath,
  resolveAndValidate,
  MAX_ZIP_ENTRIES,
  MAX_ARCHIVE_EXTRACTED_BYTES,
} = require('../lib/driver-path');
const { IMAGES_DIR, IMAGE_EXTS } = require('../lib/image-path');
const { listDirRecursive, countFiles, getDirSize } = require('../lib/driver-fs');
const ws = require('../lib/websocket');
const logger = require('../lib/logger');
const { validateMatchValue } = require('../lib/driver-shell');
const { atomicWrite } = require('../lib/atomic-write');

const PROFILE_CONTROL_FILES = new Set([
  'match.conf',
  'image.conf',
  'driver-map.json',
  'driver-manifest.json',
  '.extracting',
]);

/**
 * Reject paths owned by the profile-management layer rather than the uploaded
 * driver payload. Comparison is case-insensitive because the payload eventually
 * lands on a Windows filesystem.
 */
function assertDriverPayloadPath(relPath) {
  const segments = relPath.split('/');
  const protectedSegment = segments.find(segment => {
    const lower = segment.toLowerCase();
    return PROFILE_CONTROL_FILES.has(lower) ||
      lower.startsWith('.extract-') ||
      lower.startsWith('.upload-') ||
      lower.startsWith('match.conf.tmp.') ||
      lower.startsWith('image.conf.tmp.');
  });

  if (protectedSegment) {
    const err = new Error(`Profile metadata and internal control files cannot be modified: ${relPath}`);
    err.statusCode = 400;
    throw err;
  }

  return relPath;
}

function canonicalWindowsPath(value) {
  return value.normalize('NFC').toLowerCase();
}

/**
 * Linux permits names that alias each other on Windows (for example Net and
 * net). Refuse direct uploads that would create such an alias at any path
 * level. Replacing an existing regular file with exactly the same spelling is
 * intentionally allowed.
 */
async function assertNoWindowsUploadCollision(profileDir, relPath) {
  const segments = relPath.split('/');
  let currentDir = profileDir;

  for (let index = 0; index < segments.length; index++) {
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }

    const segment = segments[index];
    const canonicalSegment = canonicalWindowsPath(segment);
    const aliases = entries.filter(entry => canonicalWindowsPath(entry.name) === canonicalSegment);
    const exact = aliases.find(entry => entry.name === segment);

    if (aliases.length > 1 || (aliases.length === 1 && !exact)) {
      const existing = aliases.map(entry => entry.name).join(', ');
      const error = new Error(`Windows path collision: ${segment} conflicts with ${existing}`);
      error.statusCode = 409;
      error.code = 'WINDOWS_PATH_COLLISION';
      throw error;
    }

    if (!exact) return;

    const isFinal = index === segments.length - 1;
    if (isFinal) {
      if (!exact.isFile()) {
        const error = new Error(`Windows file/directory conflict: ${relPath}`);
        error.statusCode = 409;
        error.code = 'WINDOWS_PATH_COLLISION';
        throw error;
      }
      return;
    }

    if (!exact.isDirectory()) {
      const error = new Error(`Windows file/directory conflict: ${relPath}`);
      error.statusCode = 409;
      error.code = 'WINDOWS_PATH_COLLISION';
      throw error;
    }
    currentDir = path.join(currentDir, exact.name);
  }
}

function isUnsafeWindowsPathSegment(segment) {
  if (/[<>:"|?*]/.test(segment) || /[ .]$/.test(segment)) return true;
  const baseName = segment.split('.')[0].toUpperCase();
  return /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(baseName);
}

function validateArchiveEntryName(entryName, archiveLabel) {
  const raw = String(entryName || '');
  if (!raw) return null;

  if (raw !== raw.trim() || /[\x00-\x1f\x7f]/.test(raw) || /^[a-zA-Z]:[\\/]/.test(raw)) {
    const err = new Error(`${archiveLabel} contains an invalid path: ${raw}`);
    err.statusCode = 400;
    throw err;
  }

  // ZIP normally uses '/', while executable archives often report Windows '\\'.
  const normalized = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return null;

  const segments = normalized.split('/');
  if (
    Buffer.byteLength(normalized, 'utf8') > 1024 ||
    segments.length > 64 ||
    segments.some(segment => (
      segment === '' || segment === '.' || segment === '..' ||
      Buffer.byteLength(segment, 'utf8') > 255 || isUnsafeWindowsPathSegment(segment)
    ))
  ) {
    const err = new Error(`${archiveLabel} contains an unsafe path: ${raw}`);
    err.statusCode = 400;
    throw err;
  }

  let safePath;
  try {
    safePath = sanitizeRelativePath(normalized);
  } catch {
    const err = new Error(`${archiveLabel} contains an unsafe path: ${raw}`);
    err.statusCode = 400;
    throw err;
  }
  assertDriverPayloadPath(safePath);
  return safePath;
}

async function writeFileAtomic(targetPath, content, mode) {
  return atomicWrite(targetPath, content, mode);
}

async function writeExecutableAtomic(targetPath, content) {
  return writeFileAtomic(targetPath, content, 0o755);
}

// Image assignments and profile deletion all affect generated hooks. Keep
// those state transitions ordered so two API requests cannot commit metadata
// from one transition and hooks from another.
let stateMutationTail = Promise.resolve();

function serializeStateMutation(operation) {
  const result = stateMutationTail.then(operation, operation);
  stateMutationTail = result.catch(() => {});
  return result;
}

function imageConfContent(imageName) {
  return [
    '# Image assignment for driver profile',
    `image = ${imageName}`,
    '',
  ].join('\n');
}

async function writeImageConf(profileName, content) {
  const imageConfPath = path.join(DRIVERS_BASE, profileName, 'image.conf');
  await writeFileAtomic(imageConfPath, content, 0o644);
}

async function readOptionalUtf8(targetPath) {
  try {
    return await fs.readFile(targetPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function restoreImageConf(profileName, previousContent) {
  const imageConfPath = path.join(DRIVERS_BASE, profileName, 'image.conf');
  if (previousContent === null) {
    try {
      await fs.unlink(imageConfPath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    return;
  }
  await writeImageConf(profileName, previousContent);
}

async function bestEffortRegenerate(images) {
  const failures = [];
  for (const image of [...new Set(images.filter(Boolean))]) {
    try {
      await regeneratePostsync(image);
    } catch (error) {
      if (isStaleImageReferenceError(error)) {
        logger.warn({ image, error: error.message }, 'Skipping stale image reference during hook reconciliation');
        continue;
      }
      failures.push({ image, error });
    }
  }
  return failures;
}

function isStaleImageReferenceError(error) {
  return error?.statusCode === 400 || error?.statusCode === 404;
}

async function regeneratePriorImage(image, operation) {
  if (!image) return { regenerated: false, skipped: false };
  try {
    await regeneratePostsync(image);
    return { regenerated: true, skipped: false };
  } catch (error) {
    // A legacy dotted name or an image removed outside this service must not
    // make its image.conf impossible to repair. Real filesystem/ACL failures
    // still propagate and trigger the surrounding transactional rollback.
    if (!isStaleImageReferenceError(error)) throw error;
    logger.warn({ image, operation, error: error.message }, 'Skipping stale previous image hook');
    return { regenerated: false, skipped: true };
  }
}

function validateImageName(imageName) {
  if (!imageName || typeof imageName !== 'string') {
    const err = new Error('Image name must not be empty');
    err.statusCode = 400;
    throw err;
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(imageName)) {
    const err = new Error('Image name must start with alphanumeric, contain only [a-zA-Z0-9_-], no dots, max 100 chars');
    err.statusCode = 400;
    throw err;
  }
  return imageName;
}

async function getExistingImageDir(imageName) {
  const safeImage = validateImageName(imageName);
  const imageDir = path.join(IMAGES_DIR, safeImage);
  let files;
  try {
    files = await fs.readdir(imageDir);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    const err = new Error(`Image not found: ${safeImage}`);
    err.statusCode = 404;
    throw err;
  }

  if (!IMAGE_EXTS.some(ext => files.includes(`${safeImage}${ext}`))) {
    const err = new Error(`Image directory contains no supported image file: ${safeImage}`);
    err.statusCode = 404;
    throw err;
  }

  return imageDir;
}

async function assertProfileExists(profileName) {
  try {
    await fs.access(path.join(DRIVERS_BASE, profileName, 'match.conf'));
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    const err = new Error(`Profile not found: ${profileName}`);
    err.statusCode = 404;
    throw err;
  }
}

// =============================================================================
// Match.conf Parsing
// =============================================================================

/**
 * Parse an INI-style match.conf content.
 * Looks for [match] section, extracts vendor and product lines.
 * @param {string} content - Raw match.conf content
 * @returns {{
 *   vendor: string,
 *   products: string[],
 *   hasMatchSection: boolean,
 *   hasVendor: boolean,
 *   duplicateVendor: boolean,
 *   unsupportedKeys: string[],
 *   malformedEntries: string[]
 * }}
 */
function parseMatchConf(content) {
  const lines = content.split('\n');
  let inMatch = false;
  let hasMatchSection = false;
  let hasVendor = false;
  let vendorCount = 0;
  let vendor = '';
  const products = [];
  const unsupportedKeys = [];
  const malformedEntries = [];

  for (const line of lines) {
    const trimmed = line.trim();

    // Skip comments and empty lines
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;

    // Section detection
    if (trimmed.startsWith('[')) {
      inMatch = trimmed.toLowerCase() === '[match]';
      if (inMatch) hasMatchSection = true;
      continue;
    }

    if (!inMatch) continue;

    // Parse key = value
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) {
      malformedEntries.push(trimmed);
      continue;
    }

    const key = trimmed.substring(0, eqIdx).trim().toLowerCase();
    const value = trimmed.substring(eqIdx + 1).trim();

    if (key === 'vendor') {
      hasVendor = true;
      vendorCount += 1;
      vendor = value;
    } else if (key === 'product') {
      products.push(value);
    } else {
      unsupportedKeys.push(key || '(empty key)');
    }
  }

  return {
    vendor,
    products,
    hasMatchSection,
    hasVendor,
    duplicateVendor: vendorCount > 1,
    unsupportedKeys,
    malformedEntries,
  };
}

function dmiProfileNames(vendor, product) {
  const legacyRawName = `${vendor}_${product}`
    .replace(/\s+/g, '_')
    .replace(/[^a-zA-Z0-9._-]/g, '')
    .substring(0, 80);

  let legacyName = null;
  try {
    legacyName = sanitizeName(legacyRawName);
  } catch {
    // Some valid DMI strings (for example punctuation-only placeholders) did
    // not produce a legal name under the old scheme. They go directly to the
    // hashed form instead of collapsing onto a generic unhashed directory.
  }

  const digest = crypto.createHash('sha256')
    .update(vendor, 'utf8')
    .update('\0')
    .update(product, 'utf8')
    .digest('hex');
  const hashStem = (legacyRawName.replace(/^[^a-zA-Z0-9]+/, '') || 'profile')
    .substring(0, 35)
    .replace(/[._-]+$/, '') || 'profile';
  const hashedName = sanitizeName(`${hashStem}-${digest}`);

  return { legacyName, hashedName };
}

async function inspectDmiProfile(folderName, vendor, product) {
  const folderPath = await resolveAndValidate(folderName);
  let stat;
  try {
    stat = await fs.lstat(folderPath);
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'available', folderPath };
    throw error;
  }

  if (!stat.isDirectory()) return { state: 'occupied', folderPath };

  let content;
  try {
    content = await fs.readFile(path.join(folderPath, 'match.conf'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { state: 'occupied', folderPath };
    }
    throw error;
  }

  const parsed = parseMatchConf(content);
  const matches = parsed.hasMatchSection && parsed.hasVendor &&
    parsed.vendor === vendor && parsed.products.includes(product);
  return { state: matches ? 'matching' : 'occupied', folderPath };
}

// =============================================================================
// Profile Operations
// =============================================================================

/**
 * Create a driver profile directly from trusted inventory DMI values.
 * @param {string} vendor - DMI system vendor
 * @param {string} product - DMI product name
 * @returns {Promise<{ created: boolean, folder: string, vendor: string, product: string }>}
 */
async function createProfileFromDmi(vendor, product) {
  const normalizedVendor = typeof vendor === 'string' ? vendor.trim() : '';
  const normalizedProduct = typeof product === 'string' ? product.trim() : '';

  if (!normalizedVendor || !normalizedProduct) {
    const err = new Error('DMI vendor and product must not be empty');
    err.statusCode = 400;
    throw err;
  }

  for (const [label, value] of [['vendor', normalizedVendor], ['product', normalizedProduct]]) {
    const valueErr = validateMatchValue(value);
    if (valueErr) {
      const err = new Error(`Invalid DMI ${label}: ${valueErr}`);
      err.statusCode = 400;
      throw err;
    }
  }

  return serializeStateMutation(async () => {
    const { legacyName, hashedName } = dmiProfileNames(normalizedVendor, normalizedProduct);
    let folderName;
    let folderPath;
    let legacy = null;

    if (legacyName) {
      legacy = await inspectDmiProfile(legacyName, normalizedVendor, normalizedProduct);
      if (legacy.state === 'matching') {
        return {
          created: false,
          folder: legacyName,
          vendor: normalizedVendor,
          product: normalizedProduct,
        };
      }
    }

    // Check the deterministic fallback even when the legacy name has since
    // become free. This keeps a profile on the stable folder assigned during
    // an earlier collision instead of creating a duplicate legacy directory.
    const hashed = await inspectDmiProfile(hashedName, normalizedVendor, normalizedProduct);
    if (hashed.state === 'matching') {
      return {
        created: false,
        folder: hashedName,
        vendor: normalizedVendor,
        product: normalizedProduct,
      };
    }

    if (legacy?.state === 'available') {
      folderName = legacyName;
      folderPath = legacy.folderPath;
    } else {
      if (hashed.state !== 'available') {
        const err = new Error(`DMI profile name collision: ${hashedName}`);
        err.statusCode = 409;
        throw err;
      }
      folderName = hashedName;
      folderPath = hashed.folderPath;
    }

    const matchConfPath = path.join(folderPath, 'match.conf');

    await fs.mkdir(folderPath, { recursive: true });

    const confContent = [
      '# Auto-generated by LINBO Plugin API',
      `# Hardware: ${normalizedVendor} / ${normalizedProduct}`,
      '[match]',
      `vendor = ${normalizedVendor}`,
      `product = ${normalizedProduct}`,
      '',
    ].join('\n');

    await writeFileAtomic(matchConfPath, confContent, 0o644);

    ws.broadcast('drivers.profile_created', {
      folder: folderName,
      vendor: normalizedVendor,
      product: normalizedProduct,
    });

    return {
      created: true,
      folder: folderName,
      vendor: normalizedVendor,
      product: normalizedProduct,
    };
  });
}

/**
 * List all simple driver profiles (folders with match.conf).
 * Skips legacy folders (those with driver-map.json but no match.conf).
 * @returns {Promise<Array<{ folder: string, vendor: string, product: string, hasDrivers: boolean, fileCount: number, totalSize: number }>>}
 */
async function listProfiles() {
  let entries;
  try {
    entries = await fs.readdir(DRIVERS_BASE, { withFileTypes: true });
  } catch {
    // Base dir does not exist yet
    return [];
  }

  const profiles = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    let profileName;
    try {
      profileName = sanitizeName(entry.name);
    } catch {
      // Internal workspaces and deletion quarantines must never reappear as
      // user-visible profiles merely because they still contain match.conf.
      continue;
    }

    const matchConfPath = path.join(DRIVERS_BASE, profileName, 'match.conf');
    try {
      const content = await fs.readFile(matchConfPath, 'utf-8');
      const parsed = parseMatchConf(content);

      // Profile metadata alone does not make a driver profile deployable.
      const dirPath = path.join(DRIVERS_BASE, profileName);
      const metadataFiles = new Set(['match.conf', 'image.conf', '.extracting']);
      const profileEntries = await listDirRecursive(dirPath, '');
      const hasDrivers = profileEntries.some(file => (
        !file.isDirectory && !metadataFiles.has(file.path)
      ));

      // Count files and total size for the profile
      const fileCount = await countFiles(dirPath);
      const totalSize = await getDirSize(dirPath);

      // Read image assignment
      const image = await readImageConf(profileName);

      profiles.push({
        folder: profileName,
        vendor: parsed.vendor,
        product: parsed.products[0] || '',
        hasDrivers,
        fileCount,
        totalSize,
        image,
      });
    } catch {
      // No match.conf -- not a simple driver profile, skip
      continue;
    }
  }

  return profiles;
}

/**
 * Get match.conf data for a specific profile folder.
 * @param {string} folderName - Name of the profile folder
 * @returns {Promise<{ folder: string, vendor: string, products: string[], raw: string }>}
 */
async function getMatchConf(folderName) {
  const safeName = sanitizeName(folderName);
  const matchConfPath = path.join(DRIVERS_BASE, safeName, 'match.conf');

  let content;
  try {
    content = await fs.readFile(matchConfPath, 'utf-8');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    const err = new Error(`match.conf not found in profile "${safeName}"`);
    err.statusCode = 404;
    throw err;
  }

  const parsed = parseMatchConf(content);
  return { folder: safeName, vendor: parsed.vendor, products: parsed.products, raw: content };
}

// =============================================================================
// Image Assignment
// =============================================================================

/**
 * Read image.conf from a profile folder.
 * Returns the image name string or null if file does not exist.
 * @param {string} folderName - Name of the profile folder
 * @returns {Promise<string|null>}
 */
async function readImageConf(folderName) {
  const imageConfPath = path.join(DRIVERS_BASE, folderName, 'image.conf');
  let content;
  try {
    content = await fs.readFile(imageConfPath, 'utf-8');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return null;
  }

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.substring(0, eqIdx).trim().toLowerCase();
    const value = trimmed.substring(eqIdx + 1).trim();
    if (key === 'image' && value) return value;
  }

  return null;
}

/**
 * List available images (subdirectories of IMAGES_DIR containing supported image files).
 * @returns {Promise<Array<{name: string, filename: string}>>}
 */
async function listAvailableImages() {
  let entries;
  try {
    entries = await fs.readdir(IMAGES_DIR, { withFileTypes: true });
  } catch {
    return [];
  }

  const images = [];
  const skipDirs = new Set(['tmp', 'backups']);

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (skipDirs.has(entry.name)) continue;
    try {
      validateImageName(entry.name);
    } catch {
      continue;
    }

    const dirPath = path.join(IMAGES_DIR, entry.name);
    let files;
    try {
      files = await fs.readdir(dirPath);
    } catch {
      continue;
    }

    const imageFile = IMAGE_EXTS
      .map(ext => `${entry.name}${ext}`)
      .find(expectedName => files.includes(expectedName));
    if (imageFile) {
      images.push({ name: entry.name, filename: imageFile });
    }
  }

  return images;
}

/**
 * Assign a profile to an image. Writes image.conf and regenerates driverpostsync.
 * @param {string} folderName - Profile folder name
 * @param {string} imageName - Image name (directory name in IMAGES_DIR)
 * @returns {Promise<{folder: string, image: string}>}
 */
async function setProfileImage(folderName, imageName) {
  const safeName = sanitizeName(folderName);
  const safeImage = validateImageName(imageName);

  return serializeStateMutation(async () => {
    await assertProfileExists(safeName);
    await getExistingImageDir(safeImage);

    const imageConfPath = path.join(DRIVERS_BASE, safeName, 'image.conf');
    const previousContent = await readOptionalUtf8(imageConfPath);
    const previousImage = await readImageConf(safeName);
    const affectedImages = previousImage && previousImage !== safeImage
      ? [safeImage, previousImage]
      : [safeImage];

    await writeImageConf(safeName, imageConfContent(safeImage));

    try {
      await regeneratePostsync(safeImage);
      if (previousImage && previousImage !== safeImage) {
        await regeneratePriorImage(previousImage, 'setProfileImage');
      }
    } catch (error) {
      // Put metadata back first, then best-effort reconcile all hooks to the
      // restored assignment. Atomic hook writes preserve the previous hook if
      // the original failure was the replacement itself.
      try {
        await restoreImageConf(safeName, previousContent);
      } catch (rollbackError) {
        error.rollbackError = rollbackError;
      }
      const hookRollbackFailures = await bestEffortRegenerate(affectedImages);
      if (hookRollbackFailures.length) error.hookRollbackFailures = hookRollbackFailures;
      throw error;
    }

    ws.broadcast('drivers.image_assigned', { folder: safeName, image: safeImage });
    return { folder: safeName, image: safeImage };
  });
}

/**
 * Remove the image assignment for a profile. Deletes image.conf and regenerates driverpostsync.
 * @param {string} folderName - Profile folder name
 * @returns {Promise<{folder: string, image: null}>}
 */
async function removeProfileImage(folderName) {
  const safeName = sanitizeName(folderName);

  return serializeStateMutation(async () => {
    const imageConfPath = path.join(DRIVERS_BASE, safeName, 'image.conf');
    await assertProfileExists(safeName);
    const previousContent = await readOptionalUtf8(imageConfPath);
    const currentImage = await readImageConf(safeName);

    if (previousContent === null) return { folder: safeName, image: null };

    try {
      await fs.unlink(imageConfPath);
    } catch (error) {
      // Only a genuinely absent assignment is idempotent. Permission and I/O
      // failures must not be reported as a successful removal.
      if (error.code === 'ENOENT') return { folder: safeName, image: null };
      throw error;
    }

    try {
      await regeneratePriorImage(currentImage, 'removeProfileImage');
    } catch (error) {
      try {
        await restoreImageConf(safeName, previousContent);
      } catch (rollbackError) {
        error.rollbackError = rollbackError;
      }
      const hookRollbackFailures = await bestEffortRegenerate([currentImage]);
      if (hookRollbackFailures.length) error.hookRollbackFailures = hookRollbackFailures;
      throw error;
    }

    ws.broadcast('drivers.image_removed', { folder: safeName });
    return { folder: safeName, image: null };
  });
}

/**
 * Regenerate the native driverpostsync script for a given image.
 * Scans ALL profile folders to find which ones reference this image.
 * If none reference it, writes a cleanup tombstone. Otherwise generates a self-contained script.
 * @param {string} imageName - Image directory name
 * @returns {Promise<void>}
 */
async function regeneratePostsync(imageName) {
  const safeImage = validateImageName(imageName);

  // Find all profiles that reference this image
  let entries;
  try {
    entries = await fs.readdir(DRIVERS_BASE, { withFileTypes: true });
  } catch {
    entries = [];
  }

  const referencingProfiles = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let safeProfile;
    try {
      safeProfile = sanitizeName(entry.name);
      await assertProfileExists(safeProfile);
    } catch {
      continue;
    }
    const img = await readImageConf(safeProfile);
    if (img === safeImage) {
      referencingProfiles.push(safeProfile);
    }
  }
  referencingProfiles.sort((a, b) => a.localeCompare(b));

  const imageDir = path.join(IMAGES_DIR, safeImage);
  const postsyncPath = path.join(imageDir, safeImage + '.driverpostsync');
  await getExistingImageDir(safeImage);

  if (referencingProfiles.length === 0) {
    // A missing companion is not guaranteed to be removed from LINBO's client
    // cache. Publish a tombstone hook that actively clears stale driver state.
    const tombstoneScript = `#!/bin/sh
# =============================================================================
# Auto-generated driverpostsync tombstone for image: ${safeImage}
# Generated by LINBO Patchless — DO NOT EDIT MANUALLY
# =============================================================================

DRIVERPOSTSYNC_IMAGE="${safeImage}"
DRIVERPOSTSYNC_RC=0
DRIVERPOSTSYNC_LOG="/tmp/linbo-driverpostsync.log"
DRIVERPOSTSYNC_CACHE="/cache/linbo-driverprofiles/$DRIVERPOSTSYNC_IMAGE"
DRIVERPOSTSYNC_WINDOWS_ROOT="/mnt"
DRIVERPOSTSYNC_TARGET="/mnt/Drivers/LINBO"
DRIVERPOSTSYNC_REGISTRY_FILE="/tmp/linbo-driver-install-remove.$$.reg"
DRIVERPOSTSYNC_REGISTRY_LOG="/tmp/linbo-driverpostsync-registry.$$"

echo "=== LINBO Driver Postsync tombstone for $DRIVERPOSTSYNC_IMAGE $(date) ===" > "$DRIVERPOSTSYNC_LOG"
if [ ! -d "$DRIVERPOSTSYNC_WINDOWS_ROOT/Windows/System32/config" ] &&
   [ ! -d "$DRIVERPOSTSYNC_WINDOWS_ROOT/WINDOWS/System32/config" ] &&
   [ ! -d "$DRIVERPOSTSYNC_WINDOWS_ROOT/windows/System32/config" ]; then
    echo "Non-Windows target detected; cleanup tombstone skipped." | tee -a "$DRIVERPOSTSYNC_LOG"
    cp "$DRIVERPOSTSYNC_LOG" "/cache/linbo-driverpostsync.log" 2>/dev/null
    return 0
fi

echo "No driver profiles assigned; clearing managed target and image cache." | tee -a "$DRIVERPOSTSYNC_LOG"
if ! rm -rf "$DRIVERPOSTSYNC_TARGET" "$DRIVERPOSTSYNC_CACHE"; then
    echo "Failed to clear managed target or image cache." | tee -a "$DRIVERPOSTSYNC_LOG"
    DRIVERPOSTSYNC_RC=1
fi

cat > "$DRIVERPOSTSYNC_REGISTRY_FILE" << 'REG'
Windows Registry Editor Version 5.00

[HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunOnce]
"LinboDriverInstall"=-
"!LinboDriverInstall"=-
REG
linbo_patch_registry "$DRIVERPOSTSYNC_REGISTRY_FILE" > "$DRIVERPOSTSYNC_REGISTRY_LOG" 2>&1
DRIVERPOSTSYNC_REGISTRY_RC=$?
tee -a "$DRIVERPOSTSYNC_LOG" < "$DRIVERPOSTSYNC_REGISTRY_LOG"
if [ "$DRIVERPOSTSYNC_REGISTRY_RC" = "0" ]; then
    echo "Removed stale LinboDriverInstall RunOnce values." | tee -a "$DRIVERPOSTSYNC_LOG"
else
    echo "Warning: linbo_patch_registry returned $DRIVERPOSTSYNC_REGISTRY_RC while removing RunOnce; LINBO 7.4.5 exit status is not reliable, inspect helper output." | tee -a "$DRIVERPOSTSYNC_LOG"
fi
rm -f "$DRIVERPOSTSYNC_REGISTRY_FILE" "$DRIVERPOSTSYNC_REGISTRY_LOG"

cp "$DRIVERPOSTSYNC_LOG" "/cache/linbo-driverpostsync.log" 2>/dev/null
return "$DRIVERPOSTSYNC_RC"
`;
    await writeExecutableAtomic(postsyncPath, tombstoneScript);
    ws.broadcast('drivers.driverpostsync_updated', { image: safeImage, profiles: 0 });
    return;
  }

  const profileList = referencingProfiles.join(' ');

  // Generate self-contained native LINBO driverpostsync script.
  // LINBO sources this file after the regular .postsync, so it must not call exit.
  const script = `#!/bin/sh
# =============================================================================
# Auto-generated driverpostsync script for image: ${safeImage}
# Generated by LINBO Patchless — DO NOT EDIT MANUALLY
# Profiles: ${referencingProfiles.join(', ')}
# =============================================================================

DRIVERPOSTSYNC_RC=0
DRIVERPOSTSYNC_IMAGE="${safeImage}"
DRIVERPOSTSYNC_PROFILES="${profileList}"
DRIVERPOSTSYNC_LOG="/tmp/linbo-driverpostsync.log"
DRIVERPOSTSYNC_RSYNC_LOG="/tmp/linbo-driverpostsync-rsync.$$"
DRIVERPOSTSYNC_CACHE="/cache/linbo-driverprofiles/$DRIVERPOSTSYNC_IMAGE"
DRIVERPOSTSYNC_MATCH_CACHE="$DRIVERPOSTSYNC_CACHE/.match"
DRIVERPOSTSYNC_WINDOWS_ROOT="/mnt"
DRIVERPOSTSYNC_TARGET="/mnt/Drivers/LINBO"
DRIVERPOSTSYNC_TASK_FILE="$DRIVERPOSTSYNC_WINDOWS_ROOT/Windows/System32/Tasks/LINBO-Patchless-Driver-Install"
DRIVERPOSTSYNC_TASK_MARKER="$DRIVERPOSTSYNC_WINDOWS_ROOT/ProgramData/LINBO-Patchless/startup-task-ready"
DRIVERPOSTSYNC_REGISTRY_FILE="/tmp/linbo-driver-install.$$.reg"
DRIVERPOSTSYNC_REGISTRY_LOG="/tmp/linbo-driverpostsync-registry.$$"

echo "=== LINBO Driver Postsync for $DRIVERPOSTSYNC_IMAGE $(date) ===" > "$DRIVERPOSTSYNC_LOG"

if [ ! -d "$DRIVERPOSTSYNC_WINDOWS_ROOT/Windows/System32/config" ] &&
   [ ! -d "$DRIVERPOSTSYNC_WINDOWS_ROOT/WINDOWS/System32/config" ] &&
   [ ! -d "$DRIVERPOSTSYNC_WINDOWS_ROOT/windows/System32/config" ]; then
    echo "Non-Windows target detected; driver integration skipped." | tee -a "$DRIVERPOSTSYNC_LOG"
    cp "$DRIVERPOSTSYNC_LOG" "/cache/linbo-driverpostsync.log" 2>/dev/null
    return 0
fi

if ! mkdir -p "$DRIVERPOSTSYNC_CACHE" "$DRIVERPOSTSYNC_MATCH_CACHE"; then
    echo "Failed to create the driver profile cache." | tee -a "$DRIVERPOSTSYNC_LOG"
    cp "$DRIVERPOSTSYNC_LOG" "/cache/linbo-driverpostsync.log" 2>/dev/null
    return 1
fi

# Read client DMI before downloading any large driver payload. Every assigned
# profile contributes only its tiny match.conf first; the full rsync runs later
# for matching hardware only.
SYS_VENDOR=$(cat /sys/class/dmi/id/sys_vendor 2>/dev/null | tr -d '\\n\\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
PRODUCT_NAME=$(cat /sys/class/dmi/id/product_name 2>/dev/null | tr -d '\\n\\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
echo "DMI: vendor='$SYS_VENDOR' product='$PRODUCT_NAME'" | tee -a "$DRIVERPOSTSYNC_LOG"

MATCHED_FOLDERS=""
rm -f "$DRIVERPOSTSYNC_MATCH_CACHE/.staging-"*.conf

echo "Syncing match metadata for image-assigned profiles..." | tee -a "$DRIVERPOSTSYNC_LOG"
for FOLDER in $DRIVERPOSTSYNC_PROFILES; do
    case "$FOLDER" in
        ""|*[!a-zA-Z0-9._-]*)
            echo "  Skipping invalid profile name: $FOLDER" | tee -a "$DRIVERPOSTSYNC_LOG"
            DRIVERPOSTSYNC_RC=1
            continue
            ;;
    esac

    ACTIVE_CONF="$DRIVERPOSTSYNC_MATCH_CACHE/$FOLDER.conf"
    STAGING_CONF="$DRIVERPOSTSYNC_MATCH_CACHE/.staging-$FOLDER-$$.conf"
    rm -f "$STAGING_CONF"

    if rsync -a --timeout=120 "$LINBOSERVER::linbo/drivers/$FOLDER/match.conf" "$STAGING_CONF" > "$DRIVERPOSTSYNC_RSYNC_LOG" 2>&1 &&
       [ -f "$STAGING_CONF" ] && [ -s "$STAGING_CONF" ]; then
        tee -a "$DRIVERPOSTSYNC_LOG" < "$DRIVERPOSTSYNC_RSYNC_LOG"
        if mv "$STAGING_CONF" "$ACTIVE_CONF"; then
            echo "  Synced match metadata: $FOLDER" | tee -a "$DRIVERPOSTSYNC_LOG"
        else
            rm -f "$STAGING_CONF"
            echo "  Failed to activate match metadata: $FOLDER; using cached metadata when available" | tee -a "$DRIVERPOSTSYNC_LOG"
            DRIVERPOSTSYNC_RC=1
        fi
    else
        tee -a "$DRIVERPOSTSYNC_LOG" < "$DRIVERPOSTSYNC_RSYNC_LOG"
        rm -f "$STAGING_CONF"
        echo "  Failed to sync match metadata: $FOLDER; using cached metadata when available" | tee -a "$DRIVERPOSTSYNC_LOG"
        DRIVERPOSTSYNC_RC=1
    fi

    CONF="$ACTIVE_CONF"
    [ -f "$CONF" ] || continue

    # Parse match.conf — extract vendor and product lines
    CONF_VENDOR=""
    CONF_PRODUCTS=""
    IN_MATCH=0
    FOUND_MATCH_SECTION=0
    FOUND_VENDOR=0
    INVALID_MATCH_ENTRY=0
    while IFS= read -r line || [ -n "$line" ]; do
        line=$(printf '%s\n' "$line" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
        case "$line" in
            \\#*|\\;*|"") continue ;;
            \\[[mM][aA][tT][cC][hH]\\]) IN_MATCH=1; FOUND_MATCH_SECTION=1; continue ;;
            \\[*) IN_MATCH=0; continue ;;
        esac
        [ "$IN_MATCH" = "0" ] && continue

        case "$line" in
            *=*) ;;
            *) INVALID_MATCH_ENTRY=1; continue ;;
        esac

        key=$(printf '%s\n' "$line" | sed 's/[[:space:]]*=.*//;s/[[:space:]]*$//' | tr '[:upper:]' '[:lower:]')
        value=$(printf '%s\n' "$line" | sed 's/^[^=]*=[[:space:]]*//;s/[[:space:]]*$//')

        # Keep the client-side parser as strict as the API. A whole-field
        # wildcard is allowed, otherwise values must use the same conservative
        # ASCII character set as validateMatchValue().
        case "$value" in
            ""|"*") ;;
            *[!a-zA-Z0-9\\ .,\\(\\)/_+#-]*) INVALID_MATCH_ENTRY=1; continue ;;
        esac

        case "$key" in
            vendor)
                if [ "$FOUND_VENDOR" = "1" ]; then
                    INVALID_MATCH_ENTRY=1
                    continue
                fi
                CONF_VENDOR="$value"
                FOUND_VENDOR=1
                ;;
            product) CONF_PRODUCTS="$CONF_PRODUCTS|$value" ;;
            *) INVALID_MATCH_ENTRY=1 ;;
        esac
    done < "$CONF"

    if [ "$FOUND_MATCH_SECTION" != "1" ] || [ "$FOUND_VENDOR" != "1" ] ||
       [ -z "$CONF_VENDOR" ] || [ "$INVALID_MATCH_ENTRY" != "0" ]; then
        echo "  $FOLDER: invalid match.conf (only vendor/product entries, explicit [match], and non-empty vendor are allowed), skipping" | tee -a "$DRIVERPOSTSYNC_LOG"
        DRIVERPOSTSYNC_RC=1
        continue
    fi

    # Vendor must either match exactly or be an explicit wildcard. A wildcard
    # vendor does not bypass an explicitly configured product filter.
    if [ "$CONF_VENDOR" != "*" ] && [ "$CONF_VENDOR" != "$SYS_VENDOR" ]; then
        continue
    fi

    # Product substring match
    if [ -z "$CONF_PRODUCTS" ]; then
        echo "  $FOLDER: vendor criteria matched, no product restriction" | tee -a "$DRIVERPOSTSYNC_LOG"
        MATCHED_FOLDERS="$MATCHED_FOLDERS $FOLDER"
        continue
    fi

    # Parse the internal delimiter explicitly. An unquoted "for pat in
    # $CONF_PRODUCTS" would also apply pathname expansion, so product = *
    # could accidentally expand to filenames in the current directory.
    PRODUCTS_LEFT=\${CONF_PRODUCTS#|}
    while [ -n "$PRODUCTS_LEFT" ]; do
        case "$PRODUCTS_LEFT" in
            *"|"*)
                pat=\${PRODUCTS_LEFT%%|*}
                PRODUCTS_LEFT=\${PRODUCTS_LEFT#*|}
                ;;
            *)
                pat=$PRODUCTS_LEFT
                PRODUCTS_LEFT=""
                ;;
        esac
        [ -z "$pat" ] && continue
        if [ "$pat" = "*" ]; then
            echo "  $FOLDER: vendor criteria matched, wildcard product" | tee -a "$DRIVERPOSTSYNC_LOG"
            MATCHED_FOLDERS="$MATCHED_FOLDERS $FOLDER"
            break
        fi
        case "$PRODUCT_NAME" in
            *"$pat"*)
                echo "  $FOLDER: matched (product contains '$pat')" | tee -a "$DRIVERPOSTSYNC_LOG"
                MATCHED_FOLDERS="$MATCHED_FOLDERS $FOLDER"
                break
                ;;
        esac
    done
done

# Drop cached match files for profiles that are no longer assigned to this
# image. The full payload cache is pruned against MATCHED_FOLDERS below.
for CACHED_CONF in "$DRIVERPOSTSYNC_MATCH_CACHE"/*.conf; do
    [ -f "$CACHED_CONF" ] || continue
    CACHED_FILE=$(basename "$CACHED_CONF")
    CACHED_NAME=$(printf '%s\n' "$CACHED_FILE" | sed 's/\\.conf$//')
    KEEP=0
    for FOLDER in $DRIVERPOSTSYNC_PROFILES; do
        [ "$CACHED_NAME" = "$FOLDER" ] && KEEP=1 && break
    done
    [ "$KEEP" = "1" ] || rm -f "$CACHED_CONF"
done
rm -f "$DRIVERPOSTSYNC_RSYNC_LOG"

echo "Matched folders: $MATCHED_FOLDERS" | tee -a "$DRIVERPOSTSYNC_LOG"

echo "Syncing full payload for matched profiles only..." | tee -a "$DRIVERPOSTSYNC_LOG"
for FOLDER in $MATCHED_FOLDERS; do
    ACTIVE_PROFILE="$DRIVERPOSTSYNC_CACHE/$FOLDER"
    STAGING_PROFILE="$DRIVERPOSTSYNC_CACHE/.staging-$FOLDER-$$"
    PREVIOUS_PROFILE="$DRIVERPOSTSYNC_CACHE/.previous-$FOLDER-$$"

    # Recover a last-known-good cache if a prior client run was interrupted
    # between the two atomic renames. Stale staging trees are never consumed.
    for CRASH_BACKUP in "$DRIVERPOSTSYNC_CACHE/.previous-$FOLDER-"*; do
        [ -d "$CRASH_BACKUP" ] || continue
        if [ ! -d "$ACTIVE_PROFILE" ]; then
            if mv "$CRASH_BACKUP" "$ACTIVE_PROFILE"; then
                echo "  Recovered last-known-good cache: $FOLDER" | tee -a "$DRIVERPOSTSYNC_LOG"
            else
                echo "  Failed to recover cached profile: $FOLDER" | tee -a "$DRIVERPOSTSYNC_LOG"
                DRIVERPOSTSYNC_RC=1
            fi
        else
            rm -rf "$CRASH_BACKUP"
        fi
    done
    rm -rf "$DRIVERPOSTSYNC_CACHE/.staging-$FOLDER-"* "$STAGING_PROFILE" "$PREVIOUS_PROFILE"

    if ! mkdir -p "$STAGING_PROFILE"; then
        echo "  Failed to create staging cache: $FOLDER" | tee -a "$DRIVERPOSTSYNC_LOG"
        DRIVERPOSTSYNC_RC=1
        continue
    fi

    if rsync -a --delete --timeout=120 "$LINBOSERVER::linbo/drivers/$FOLDER/" "$STAGING_PROFILE/" > "$DRIVERPOSTSYNC_RSYNC_LOG" 2>&1; then
        tee -a "$DRIVERPOSTSYNC_LOG" < "$DRIVERPOSTSYNC_RSYNC_LOG"
        SWAP_OK=1
        if [ -d "$ACTIVE_PROFILE" ] && ! mv "$ACTIVE_PROFILE" "$PREVIOUS_PROFILE"; then
            echo "  Failed to stage previous cache: $FOLDER" | tee -a "$DRIVERPOSTSYNC_LOG"
            SWAP_OK=0
        fi
        if [ "$SWAP_OK" = "1" ] && mv "$STAGING_PROFILE" "$ACTIVE_PROFILE"; then
            rm -rf "$PREVIOUS_PROFILE"
            echo "  Synced matched profile: $FOLDER" | tee -a "$DRIVERPOSTSYNC_LOG"
        else
            rm -rf "$STAGING_PROFILE"
            if [ -d "$PREVIOUS_PROFILE" ] && [ ! -d "$ACTIVE_PROFILE" ]; then
                if ! mv "$PREVIOUS_PROFILE" "$ACTIVE_PROFILE"; then
                    echo "  Failed to restore last-known-good cache: $FOLDER" | tee -a "$DRIVERPOSTSYNC_LOG"
                fi
            fi
            echo "  Failed to activate synced profile: $FOLDER; keeping last-known-good cache" | tee -a "$DRIVERPOSTSYNC_LOG"
            DRIVERPOSTSYNC_RC=1
        fi
    else
        tee -a "$DRIVERPOSTSYNC_LOG" < "$DRIVERPOSTSYNC_RSYNC_LOG"
        rm -rf "$STAGING_PROFILE"
        echo "  Failed to sync matched profile: $FOLDER; keeping last-known-good cache" | tee -a "$DRIVERPOSTSYNC_LOG"
        DRIVERPOSTSYNC_RC=1
    fi
done
rm -f "$DRIVERPOSTSYNC_RSYNC_LOG"

# Retain full payloads for this client's current hardware matches only.
for CACHED_DIR in "$DRIVERPOSTSYNC_CACHE"/*; do
    [ -d "$CACHED_DIR" ] || continue
    CACHED_NAME=$(basename "$CACHED_DIR")
    KEEP=0
    for FOLDER in $MATCHED_FOLDERS; do
        [ "$CACHED_NAME" = "$FOLDER" ] && KEEP=1 && break
    done
    [ "$KEEP" = "1" ] || rm -rf "$CACHED_DIR"
done

# Recreate the managed driver target to avoid stale driver files.
DRIVERPOSTSYNC_INSTALL_READY=1
if ! rm -rf "$DRIVERPOSTSYNC_TARGET"; then
    echo "Failed to clear managed Windows driver target; installation disabled." | tee -a "$DRIVERPOSTSYNC_LOG"
    DRIVERPOSTSYNC_INSTALL_READY=0
    DRIVERPOSTSYNC_RC=1
elif ! mkdir -p "$DRIVERPOSTSYNC_TARGET"; then
    echo "Failed to create managed Windows driver target; installation disabled." | tee -a "$DRIVERPOSTSYNC_LOG"
    DRIVERPOSTSYNC_INSTALL_READY=0
    DRIVERPOSTSYNC_RC=1
fi

# Copy matched driver folders to Windows target
if [ "$DRIVERPOSTSYNC_INSTALL_READY" = "1" ]; then
    for FOLDER in $MATCHED_FOLDERS; do
        SRC="$DRIVERPOSTSYNC_CACHE/$FOLDER"
        if [ -d "$SRC" ]; then
            FILE_COUNT=$(find "$SRC" -type f ! -name "match.conf" ! -name "image.conf" ! -name "driver-map.json" ! -name "driver-manifest.json" ! -name ".extracting" 2>/dev/null | wc -l)
            if [ "$FILE_COUNT" -gt 0 ]; then
                echo "  Copying drivers from: $FOLDER ($FILE_COUNT files)" | tee -a "$DRIVERPOSTSYNC_LOG"
                DEST="$DRIVERPOSTSYNC_TARGET/$FOLDER"
                if mkdir -p "$DEST" &&
                   cp -R "$SRC/." "$DEST/" &&
                   rm -f "$DEST/match.conf" "$DEST/image.conf" "$DEST/driver-map.json" "$DEST/driver-manifest.json" "$DEST/.extracting"; then
                    echo "  Copied driver payload: $FOLDER" | tee -a "$DRIVERPOSTSYNC_LOG"
                else
                    echo "  Failed to copy driver payload: $FOLDER; installation disabled" | tee -a "$DRIVERPOSTSYNC_LOG"
                    rm -rf "$DEST"
                    DRIVERPOSTSYNC_INSTALL_READY=0
                    DRIVERPOSTSYNC_RC=1
                    break
                fi
            else
                echo "  $FOLDER: no driver files, skipping copy" | tee -a "$DRIVERPOSTSYNC_LOG"
            fi
        fi
    done
fi

if [ "$DRIVERPOSTSYNC_INSTALL_READY" != "1" ]; then
    if ! rm -f "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd"; then
        echo "Warning: could not remove stale pnputil-install.cmd." | tee -a "$DRIVERPOSTSYNC_LOG"
    fi
fi

# Build a retryable installer only after the complete payload is ready.
INF_COUNT=0
if [ "$DRIVERPOSTSYNC_INSTALL_READY" = "1" ]; then
    INF_COUNT=$(find "$DRIVERPOSTSYNC_TARGET" -iname '*.inf' 2>/dev/null | wc -l)
fi

DRIVERPOSTSYNC_BATCH_READY=0
if [ "$INF_COUNT" -gt 0 ]; then
    if printf '@echo off\\r\\n' > "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf 'setlocal EnableExtensions\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf 'set "LINBO_LOG_DIR=%%ProgramData%%\\\\LINBO-Patchless"\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf 'if not exist "%%LINBO_LOG_DIR%%" mkdir "%%LINBO_LOG_DIR%%"\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf 'set "LINBO_LOG=%%LINBO_LOG_DIR%%\\\\driver-install.log"\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf '>>"%%LINBO_LOG%%" echo [%%DATE%% %%TIME%%] Starting LINBO Patchless driver installation.\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf '"%%SystemRoot%%\\\\System32\\\\pnputil.exe" /add-driver C:\\\\Drivers\\\\LINBO\\\\*.inf /subdirs /install >>"%%LINBO_LOG%%" 2>&1\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf 'set "LINBO_RC=%%ERRORLEVEL%%"\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf 'if "%%LINBO_RC%%"=="0" goto success\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf 'if "%%LINBO_RC%%"=="259" goto no_action\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf 'if "%%LINBO_RC%%"=="1641" goto success\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf 'if "%%LINBO_RC%%"=="3010" goto success\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf '>>"%%LINBO_LOG%%" echo [%%DATE%% %%TIME%%] pnputil failed with exit code %%LINBO_RC%%; installer retained for retry.\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf 'exit /b %%LINBO_RC%%\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf ':no_action\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf '>>"%%LINBO_LOG%%" echo [%%DATE%% %%TIME%%] pnputil completed with exit code 259: no matching device or a better/newer driver is already active.\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf 'goto cleanup\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf ':success\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf '>>"%%LINBO_LOG%%" echo [%%DATE%% %%TIME%%] Driver installation succeeded with exit code %%LINBO_RC%%.\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf ':cleanup\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf 'del "%%~f0" >>"%%LINBO_LOG%%" 2>&1\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf 'if exist "%%~f0" exit /b 1\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd" &&
       printf 'exit /b 0\\r\\n' >> "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd"; then
        DRIVERPOSTSYNC_BATCH_READY=1
    else
        echo "Failed to create pnputil-install.cmd; installation disabled." | tee -a "$DRIVERPOSTSYNC_LOG"
        rm -f "$DRIVERPOSTSYNC_TARGET/pnputil-install.cmd"
        DRIVERPOSTSYNC_INSTALL_READY=0
        DRIVERPOSTSYNC_RC=1
    fi
fi

DRIVERPOSTSYNC_TASK_READY=0
for TASK_CANDIDATE in \
    "$DRIVERPOSTSYNC_WINDOWS_ROOT/Windows/System32/Tasks/LINBO-Patchless-Driver-Install" \
    "$DRIVERPOSTSYNC_WINDOWS_ROOT/WINDOWS/System32/Tasks/LINBO-Patchless-Driver-Install" \
    "$DRIVERPOSTSYNC_WINDOWS_ROOT/windows/System32/Tasks/LINBO-Patchless-Driver-Install"; do
    if [ -f "$TASK_CANDIDATE" ]; then
        DRIVERPOSTSYNC_TASK_FILE="$TASK_CANDIDATE"
        break
    fi
done
for MARKER_CANDIDATE in \
    "$DRIVERPOSTSYNC_WINDOWS_ROOT/ProgramData/LINBO-Patchless/startup-task-ready" \
    "$DRIVERPOSTSYNC_WINDOWS_ROOT/PROGRAMDATA/LINBO-Patchless/startup-task-ready" \
    "$DRIVERPOSTSYNC_WINDOWS_ROOT/programdata/LINBO-Patchless/startup-task-ready"; do
    if [ -f "$MARKER_CANDIDATE" ]; then
        DRIVERPOSTSYNC_TASK_MARKER="$MARKER_CANDIDATE"
        break
    fi
done
if [ -f "$DRIVERPOSTSYNC_TASK_FILE" ] && [ -f "$DRIVERPOSTSYNC_TASK_MARKER" ] &&
   [ "$(cat "$DRIVERPOSTSYNC_TASK_MARKER" 2>/dev/null)" = "LINBO-Patchless SYSTEM startup task v1" ]; then
    DRIVERPOSTSYNC_TASK_READY=1
fi

if [ "$DRIVERPOSTSYNC_BATCH_READY" = "1" ] && [ "$DRIVERPOSTSYNC_TASK_READY" = "1" ]; then
    cat > "$DRIVERPOSTSYNC_REGISTRY_FILE" << 'REG'
Windows Registry Editor Version 5.00

[HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunOnce]
"LinboDriverInstall"=-
"!LinboDriverInstall"=-
REG
    DRIVERPOSTSYNC_REGISTRY_ACTION="task"
    echo "SYSTEM startup task detected; legacy RunOnce values will be removed." | tee -a "$DRIVERPOSTSYNC_LOG"
elif [ "$DRIVERPOSTSYNC_BATCH_READY" = "1" ]; then
    cat > "$DRIVERPOSTSYNC_REGISTRY_FILE" << 'REG'
Windows Registry Editor Version 5.00

[HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunOnce]
"LinboDriverInstall"=-
"!LinboDriverInstall"="cmd.exe /d /s /c C:\\\\Drivers\\\\LINBO\\\\pnputil-install.cmd"
REG
    DRIVERPOSTSYNC_REGISTRY_ACTION="fallback"
    echo "Warning: SYSTEM startup task missing; !LinboDriverInstall fallback requires an administrator logon." | tee -a "$DRIVERPOSTSYNC_LOG"
else
    cat > "$DRIVERPOSTSYNC_REGISTRY_FILE" << 'REG'
Windows Registry Editor Version 5.00

[HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunOnce]
"LinboDriverInstall"=-
"!LinboDriverInstall"=-
REG
    DRIVERPOSTSYNC_REGISTRY_ACTION="remove"
    if [ "$DRIVERPOSTSYNC_INSTALL_READY" != "1" ]; then
        echo "Driver payload unavailable — clearing RunOnce fallbacks." | tee -a "$DRIVERPOSTSYNC_LOG"
    else
        echo "No INF files found — clearing RunOnce fallbacks." | tee -a "$DRIVERPOSTSYNC_LOG"
    fi
fi

linbo_patch_registry "$DRIVERPOSTSYNC_REGISTRY_FILE" > "$DRIVERPOSTSYNC_REGISTRY_LOG" 2>&1
DRIVERPOSTSYNC_REGISTRY_RC=$?
tee -a "$DRIVERPOSTSYNC_LOG" < "$DRIVERPOSTSYNC_REGISTRY_LOG"
if [ "$DRIVERPOSTSYNC_REGISTRY_RC" = "0" ]; then
    case "$DRIVERPOSTSYNC_REGISTRY_ACTION" in
        task) echo "Driver auto-install: $INF_COUNT INF files, persistent SYSTEM startup task ready" | tee -a "$DRIVERPOSTSYNC_LOG" ;;
        fallback) echo "RunOnce fallback registered for $INF_COUNT INF files; administrator logon required" | tee -a "$DRIVERPOSTSYNC_LOG" ;;
        remove) echo "Removed stale LinboDriverInstall RunOnce values" | tee -a "$DRIVERPOSTSYNC_LOG" ;;
    esac
else
    echo "Warning: linbo_patch_registry returned $DRIVERPOSTSYNC_REGISTRY_RC while requesting RunOnce $DRIVERPOSTSYNC_REGISTRY_ACTION; LINBO 7.4.5 exit status is not reliable, inspect helper output." | tee -a "$DRIVERPOSTSYNC_LOG"
fi
rm -f "$DRIVERPOSTSYNC_REGISTRY_FILE" "$DRIVERPOSTSYNC_REGISTRY_LOG"

cp "$DRIVERPOSTSYNC_LOG" "/cache/linbo-driverpostsync.log" 2>/dev/null
return "$DRIVERPOSTSYNC_RC"
`;

  await writeExecutableAtomic(postsyncPath, script);

  ws.broadcast('drivers.driverpostsync_updated', { image: safeImage, profiles: referencingProfiles.length });
}

/**
 * Reconcile persisted assignments and already published companion hooks.
 * Existing hooks without profiles are deliberately regenerated as tombstones,
 * because deleting the server-side companion does not reliably evict it from a
 * LINBO client's cache.
 *
 * @returns {Promise<{regenerated: string[], failed: Array<{image?: string, profile?: string, message: string}>}>}
 */
async function reconcileAllPostsync() {
  return serializeStateMutation(async () => {
    const imageNames = new Set();
    const failed = [];

    let profileEntries = [];
    try {
      profileEntries = await fs.readdir(DRIVERS_BASE, { withFileTypes: true });
    } catch (error) {
      if (error.code !== 'ENOENT') failed.push({ message: `Cannot scan driver profiles: ${error.message}` });
    }

    for (const entry of profileEntries) {
      if (!entry.isDirectory()) continue;
      let profileName;
      try {
        profileName = sanitizeName(entry.name);
        await assertProfileExists(profileName);
      } catch {
        continue;
      }
      const assignedImage = await readImageConf(profileName);
      if (!assignedImage) continue;
      try {
        imageNames.add(validateImageName(assignedImage));
      } catch (error) {
        failed.push({ profile: profileName, image: assignedImage, message: error.message });
      }
    }

    let imageEntries = [];
    try {
      imageEntries = await fs.readdir(IMAGES_DIR, { withFileTypes: true });
    } catch (error) {
      if (error.code !== 'ENOENT') failed.push({ message: `Cannot scan LINBO images: ${error.message}` });
    }

    for (const entry of imageEntries) {
      if (!entry.isDirectory()) continue;
      let imageName;
      try {
        imageName = validateImageName(entry.name);
      } catch {
        continue;
      }
      try {
        const files = await fs.readdir(path.join(IMAGES_DIR, imageName));
        if (files.includes(`${imageName}.qcow2`)) imageNames.add(imageName);
      } catch {
        // A disappearing image directory is handled as a stale assignment if
        // any profile still references it.
      }
    }

    const regenerated = [];
    for (const imageName of [...imageNames].sort((a, b) => a.localeCompare(b))) {
      try {
        await regeneratePostsync(imageName);
        regenerated.push(imageName);
      } catch (error) {
        failed.push({ image: imageName, message: error.message });
      }
    }

    return { regenerated, failed };
  });
}

// =============================================================================
// File Management
// =============================================================================

/**
 * List all files in a driver profile folder.
 * Excludes match.conf from the listing (it's metadata, not a driver file).
 * @param {string} folderName - Name of the profile folder
 * @returns {Promise<Array<{name: string, path: string, size: number, isDirectory: boolean}>>}
 */
async function listFiles(folderName) {
  const safeName = sanitizeName(folderName);
  const folderPath = await resolveAndValidate(safeName);

  await assertProfileExists(safeName);

  let allFiles;
  try {
    allFiles = await listDirRecursive(folderPath, '');
  } catch (err) {
    if (err.code === 'ENOENT') {
      const error = new Error(`Profile not found: ${safeName}`);
      error.statusCode = 404;
      throw error;
    }
    throw err;
  }

  // Exclude match.conf from the listing
  return allFiles.filter(f => f.path !== 'match.conf');
}

/**
 * Upload a file into a driver profile folder.
 * @param {string} folderName - Name of the profile folder
 * @param {string} relPath - Relative path within the folder
 * @param {Buffer} buffer - File content
 * @returns {Promise<{path: string, size: number}>}
 */
async function uploadFile(folderName, relPath, buffer) {
  const safeName = sanitizeName(folderName);
  const safeRelPath = sanitizeRelativePath(relPath);
  assertDriverPayloadPath(safeRelPath);

  return serializeStateMutation(async () => {
    const filePath = await resolveAndValidate(safeName, safeRelPath);
    await assertProfileExists(safeName);
    const profileDir = await resolveAndValidate(safeName);
    await assertNoWindowsUploadCollision(profileDir, safeRelPath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });

    // Stage outside the rsync-exported profile directory. A client can never
    // observe a half-written upload or an internal temporary payload.
    const tempPath = path.join(
      DRIVERS_BASE,
      `.upload-${safeName}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    try {
      await fs.writeFile(tempPath, buffer, { mode: 0o600, flag: 'wx' });
      await fs.chmod(tempPath, 0o644);
      await fs.rename(tempPath, filePath);
    } catch (error) {
      await fs.unlink(tempPath).catch(() => {});
      throw error;
    }

    const stat = await fs.stat(filePath);
    ws.broadcast('drivers.file_uploaded', { folder: safeName, path: safeRelPath, size: stat.size });
    return { path: safeRelPath, size: stat.size };
  });
}

/**
 * Upload a temp file into a driver profile folder without loading it into memory.
 * @param {string} folderName - Name of the profile folder
 * @param {string} relPath - Relative path within the folder
 * @param {string} sourcePath - Temporary upload file path
 * @returns {Promise<{path: string, size: number}>}
 */
async function uploadFileFromPath(folderName, relPath, sourcePath) {
  const safeName = sanitizeName(folderName);
  const safeRelPath = sanitizeRelativePath(relPath);
  assertDriverPayloadPath(safeRelPath);

  return serializeStateMutation(async () => {
    const filePath = await resolveAndValidate(safeName, safeRelPath);
    await assertProfileExists(safeName);
    const profileDir = await resolveAndValidate(safeName);
    await assertNoWindowsUploadCollision(profileDir, safeRelPath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });

    const tempPath = path.join(
      DRIVERS_BASE,
      `.upload-${safeName}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    try {
      await fs.writeFile(tempPath, '', { mode: 0o600, flag: 'wx' });
      await fs.copyFile(sourcePath, tempPath);
      await fs.chmod(tempPath, 0o644);
      await fs.rename(tempPath, filePath);
    } catch (error) {
      await fs.unlink(tempPath).catch(() => {});
      throw error;
    }

    const stat = await fs.stat(filePath);
    ws.broadcast('drivers.file_uploaded', { folder: safeName, path: safeRelPath, size: stat.size });
    return { path: safeRelPath, size: stat.size };
  });
}

/**
 * Delete a file from a driver profile folder.
 * @param {string} folderName - Name of the profile folder
 * @param {string} relPath - Relative path of the file to delete
 * @returns {Promise<{deleted: string}>}
 */
async function deleteFile(folderName, relPath) {
  const safeName = sanitizeName(folderName);
  const safeRelPath = sanitizeRelativePath(relPath);
  assertDriverPayloadPath(safeRelPath);
  return serializeStateMutation(async () => {
    const filePath = await resolveAndValidate(safeName, safeRelPath);
    await assertProfileExists(safeName);

    try {
      await fs.unlink(filePath);
    } catch (unlinkErr) {
      if (unlinkErr.code === 'ENOENT') {
        const err = new Error(`File not found: ${safeRelPath}`);
        err.statusCode = 404;
        throw err;
      }
      throw unlinkErr;
    }

    ws.broadcast('drivers.file_deleted', { folder: safeName, path: safeRelPath });
    return { deleted: safeRelPath };
  });
}

/**
 * Delete an entire driver profile folder.
 * @param {string} folderName - Name of the profile folder
 * @returns {Promise<{deleted: string}>}
 */
async function deleteProfile(folderName) {
  const safeName = sanitizeName(folderName);

  return serializeStateMutation(async () => {
    const dirPath = await resolveAndValidate(safeName);
    await assertProfileExists(safeName);
    const currentImage = await readImageConf(safeName);
    const deletionNonce = crypto.randomBytes(12).toString('hex');
    const quarantineName = `.delete-${safeName}-${Date.now()}-${deletionNonce}`;
    const quarantinePath = path.join(DRIVERS_BASE, quarantineName);
    const journalPath = path.join(DRIVERS_BASE, `.delete-commit-${deletionNonce}.json`);

    // Rename first: regeneration sees the profile as absent, while all data is
    // still available for an atomic rollback if hook generation fails.
    await fs.rename(dirPath, quarantinePath);
    try {
      // A pending deletion must not remain readable through LINBO's anonymous
      // rsync module if cleanup is delayed.
      await fs.chmod(quarantinePath, 0o700);
      await regeneratePriorImage(currentImage, 'deleteProfile');
      await writeFileAtomic(
        journalPath,
        JSON.stringify({ version: 1, profile: safeName, quarantine: quarantineName }) + '\n',
        0o600
      );
    } catch (error) {
      await fs.unlink(journalPath).catch(() => {});
      try {
        await fs.rename(quarantinePath, dirPath);
        await fs.chmod(dirPath, 0o755);
      } catch (rollbackError) {
        error.rollbackError = rollbackError;
      }
      const hookRollbackFailures = await bestEffortRegenerate([currentImage]);
      if (hookRollbackFailures.length) error.hookRollbackFailures = hookRollbackFailures;
      throw error;
    }

    let cleanupPending = false;
    try {
      await fs.rm(quarantinePath, { recursive: true, force: true });
      await fs.unlink(journalPath);
    } catch (error) {
      cleanupPending = true;
      logger.warn(
        { err: error, profile: safeName, quarantine: quarantineName },
        'Profile deletion committed; private quarantine cleanup deferred to startup'
      );
    }
    ws.broadcast('drivers.profile_deleted', { folder: safeName });
    return cleanupPending ? { deleted: safeName, cleanupPending: true } : { deleted: safeName };
  });
}

/**
 * Update match.conf content for a driver profile.
 * @param {string} folderName - Name of the profile folder
 * @param {string} content - New match.conf content
 * @returns {Promise<{folder: string, vendor: string, products: string[]}>}
 */
async function updateMatchConf(folderName, content) {
  const safeName = sanitizeName(folderName);

  if (typeof content !== 'string') {
    const err = new Error('Content must be a string');
    err.statusCode = 400;
    throw err;
  }

  if (content.length > 10 * 1024) {
    const err = new Error('Content exceeds maximum size (10KB)');
    err.statusCode = 400;
    throw err;
  }

  // Parse and validate values before writing
  const parsed = parseMatchConf(content);

  if (!parsed.hasMatchSection) {
    const err = new Error('match.conf must contain an explicit [match] section');
    err.statusCode = 400;
    throw err;
  }
  if (parsed.unsupportedKeys.length > 0) {
    const keys = [...new Set(parsed.unsupportedKeys)].join(', ');
    const err = new Error(
      `Unsupported key(s) in match.conf [match]: ${keys}; only vendor and product are allowed`
    );
    err.statusCode = 400;
    throw err;
  }
  if (parsed.malformedEntries.length > 0) {
    const err = new Error(
      'Malformed match.conf entry in [match]; every non-comment entry must use key = value'
    );
    err.statusCode = 400;
    throw err;
  }
  if (parsed.duplicateVendor) {
    const err = new Error('match.conf must contain exactly one vendor entry');
    err.statusCode = 400;
    throw err;
  }
  if (!parsed.hasVendor || !parsed.vendor) {
    const err = new Error('match.conf must contain a non-empty vendor; use vendor = * for an explicit wildcard');
    err.statusCode = 400;
    throw err;
  }

  const vendorErr = validateMatchValue(parsed.vendor);
  if (vendorErr) {
    const err = new Error(`Invalid vendor in match.conf: ${vendorErr}`);
    err.statusCode = 400;
    throw err;
  }
  for (const product of parsed.products) {
    const productErr = validateMatchValue(product);
    if (productErr) {
      const err = new Error(`Invalid product in match.conf: ${productErr}`);
      err.statusCode = 400;
      throw err;
    }
  }

  return serializeStateMutation(async () => {
    const profileDir = await resolveAndValidate(safeName);
    await assertProfileExists(safeName);
    const matchConfPath = path.join(profileDir, 'match.conf');
    await writeFileAtomic(matchConfPath, content, 0o644);

    ws.broadcast('drivers.match_conf_updated', { folder: safeName, vendor: parsed.vendor, products: parsed.products });
    return { folder: safeName, vendor: parsed.vendor, products: parsed.products };
  });
}

const MAX_ARCHIVE_SIZE = 2 * 1024 * 1024 * 1024;
const ARCHIVE_LIST_TIMEOUT_MS = 120000;
const ARCHIVE_EXTRACT_TIMEOUT_MS = 600000;
const ARCHIVE_TOOL_MAX_BUFFER = 64 * 1024 * 1024;
const ARCHIVE_TOOL_ENV = Object.freeze({
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  LANG: 'C',
  LC_ALL: 'C',
});

function invalidArchive(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function extractedArchiveTooLarge(archiveLabel, actualBytes) {
  const actualMiB = Math.ceil(actualBytes / 1024 / 1024);
  const maximumMiB = Math.round(MAX_ARCHIVE_EXTRACTED_BYTES / 1024 / 1024);
  return Object.assign(
    invalidArchive(
      `${archiveLabel} uncompressed size too large: ${actualMiB} MiB (max ${maximumMiB} MiB)`,
      413
    ),
    {
      code: 'ARCHIVE_EXTRACTED_TOO_LARGE',
      details: {
        actualBytes,
        maxBytes: MAX_ARCHIVE_EXTRACTED_BYTES,
      },
    }
  );
}

function wrapArchiveError(prefix, error, statusCode = 400) {
  if (error?.statusCode) return error;
  const rawDetail = String(error?.stderr || error?.message || 'unknown error').trim();
  const detail = rawDetail.length > 4096 ? `${rawDetail.slice(0, 4096)}… [truncated]` : rawDetail;
  return invalidArchive(`${prefix}: ${detail}`, statusCode);
}

function canonicalArchivePath(relPath) {
  return relPath.normalize('NFC').toLowerCase();
}

/**
 * Archives are eventually copied to a case-insensitive Windows filesystem.
 * Reject case aliases, duplicate records, and file/directory hierarchy
 * conflicts before an extraction tool gets a chance to resolve them.
 */
class ArchivePathRegistry {
  constructor(archiveLabel) {
    this.archiveLabel = archiveLabel;
    this.paths = new Map();
  }

  add(relPath, type) {
    const segments = relPath.split('/');
    for (let index = 1; index < segments.length; index++) {
      const parent = segments.slice(0, index).join('/');
      const key = canonicalArchivePath(parent);
      const known = this.paths.get(key);
      if (known?.type === 'file') {
        throw invalidArchive(`${this.archiveLabel} contains a file/directory conflict: ${relPath}`);
      }
      if (!known) this.paths.set(key, { path: parent, type: 'directory', implicit: true });
    }

    const key = canonicalArchivePath(relPath);
    const known = this.paths.get(key);
    if (known) {
      if (known.implicit && known.type === 'directory' && type === 'directory') {
        this.paths.set(key, { path: relPath, type, implicit: false });
        return;
      }
      const kind = known.type === type ? 'duplicate/case-colliding path' : 'file/directory conflict';
      throw invalidArchive(`${this.archiveLabel} contains a ${kind}: ${known.path} / ${relPath}`);
    }
    this.paths.set(key, { path: relPath, type, implicit: false });
  }
}

function checkArchiveLimits(entryCount, totalUncompressed, archiveLabel) {
  if (!Number.isSafeInteger(entryCount) || entryCount > MAX_ZIP_ENTRIES) {
    throw invalidArchive(`${archiveLabel} contains too many entries: ${entryCount} (max ${MAX_ZIP_ENTRIES})`);
  }
  if (!Number.isSafeInteger(totalUncompressed) || totalUncompressed < 0) {
    throw invalidArchive(`${archiveLabel} contains an invalid uncompressed size`);
  }
  if (totalUncompressed > MAX_ARCHIVE_EXTRACTED_BYTES) {
    throw extractedArchiveTooLarge(archiveLabel, totalUncompressed);
  }
}

async function copyBetweenFileHandles(sourceHandle, destinationHandle) {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let readPosition = 0;
  let writePosition = 0;
  while (true) {
    const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, readPosition);
    if (bytesRead === 0) break;
    readPosition += bytesRead;
    let written = 0;
    while (written < bytesRead) {
      const result = await destinationHandle.write(
        buffer,
        written,
        bytesRead - written,
        writePosition
      );
      if (result.bytesWritten === 0) throw new Error('Short write while staging archive data');
      written += result.bytesWritten;
      writePosition += result.bytesWritten;
    }
  }
}

async function stageArchiveInput(archivePath, destinationPath) {
  let sourceHandle;
  let destinationHandle;
  try {
    sourceHandle = await fs.open(
      archivePath,
      nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW || 0)
    );
    const stat = await sourceHandle.stat();
    if (!stat.isFile() || stat.nlink !== 1) {
      throw invalidArchive('Archive input must be a regular, non-hard-linked file');
    }
    if (stat.size > MAX_ARCHIVE_SIZE) {
      throw invalidArchive(
        `Archive file is too large: ${Math.round(stat.size / 1024 / 1024)}MB ` +
        `(max ${Math.round(MAX_ARCHIVE_SIZE / 1024 / 1024)}MB)`,
        413
      );
    }
    if (typeof fs.statfs !== 'function') {
      throw invalidArchive('Cannot verify free space while staging the archive', 503);
    }
    const fileSystem = await fs.statfs(path.dirname(destinationPath), { bigint: true });
    const stagingReserve = 128n * 1024n * 1024n;
    if (fileSystem.bavail * fileSystem.bsize < BigInt(stat.size) + stagingReserve) {
      throw invalidArchive('Insufficient free space to stage the archive safely', 507);
    }

    destinationHandle = await fs.open(
      destinationPath,
      nodeFs.constants.O_WRONLY | nodeFs.constants.O_CREAT | nodeFs.constants.O_EXCL,
      0o600
    );
    await copyBetweenFileHandles(sourceHandle, destinationHandle);
    await destinationHandle.sync();
    return stat.size;
  } catch (error) {
    if (error?.code === 'ELOOP') {
      throw invalidArchive('Archive input must not be a symbolic link');
    }
    throw error;
  } finally {
    await destinationHandle?.close().catch(() => {});
    await sourceHandle?.close().catch(() => {});
  }
}

function getZipEntryType(entry, archiveLabel) {
  if (entry.isEncrypted()) {
    throw invalidArchive(`${archiveLabel} contains an encrypted entry: ${entry.fileName}`);
  }
  if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
    throw invalidArchive(`${archiveLabel} uses an unsupported compression method: ${entry.fileName}`);
  }

  const hostSystem = (entry.versionMadeBy >>> 8) & 0xff;
  const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
  const unixType = unixMode & 0o170000;
  const unixHost = hostSystem === 3 || hostSystem === 19;
  const nameIsDirectory = entry.fileName.endsWith('/');
  const dosIsDirectory = (entry.externalFileAttributes & 0x10) !== 0;

  if (unixHost) {
    if (unixType === 0o120000) {
      throw invalidArchive(`${archiveLabel} contains a symbolic link: ${entry.fileName}`);
    }
    if (unixType !== 0o100000 && unixType !== 0o040000) {
      throw invalidArchive(`${archiveLabel} contains an unknown or special file type: ${entry.fileName}`);
    }
    if (nameIsDirectory !== (unixType === 0o040000)) {
      throw invalidArchive(`${archiveLabel} contains inconsistent file attributes: ${entry.fileName}`);
    }
    return unixType === 0o040000 ? 'directory' : 'file';
  }

  return nameIsDirectory || dosIsDirectory ? 'directory' : 'file';
}

async function inspectZipArchive(archivePath) {
  let zipfile;
  try {
    zipfile = await yauzl.openPromise(archivePath, {
      autoClose: true,
      strictFileNames: true,
      validateEntrySizes: true,
    });
    checkArchiveLimits(zipfile.entryCount, 0, 'ZIP');

    const registry = new ArchivePathRegistry('ZIP');
    const deadline = Date.now() + ARCHIVE_EXTRACT_TIMEOUT_MS;
    let entryCount = 0;
    let totalUncompressed = 0;
    let actualUncompressed = 0;
    let fileCount = 0;

    for await (const entry of zipfile.eachEntry()) {
      const safePath = validateArchiveEntryName(entry.fileName, 'ZIP');
      if (!safePath) throw invalidArchive('ZIP contains an empty path');
      const type = getZipEntryType(entry, 'ZIP');
      registry.add(safePath, type);

      if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0) {
        throw invalidArchive(`ZIP contains an invalid entry size: ${entry.fileName}`);
      }
      entryCount++;
      totalUncompressed += entry.uncompressedSize;
      checkArchiveLimits(entryCount, totalUncompressed, 'ZIP');

      if (type === 'directory') {
        if (entry.uncompressedSize !== 0) {
          throw invalidArchive(`ZIP directory has a non-zero size: ${entry.fileName}`);
        }
        continue;
      }

      fileCount++;
      const stream = await zipfile.openReadStreamPromise(entry);
      let entryBytes = 0;
      for await (const chunk of stream) {
        entryBytes += chunk.length;
        actualUncompressed += chunk.length;
        if (actualUncompressed > MAX_ARCHIVE_EXTRACTED_BYTES) {
          throw extractedArchiveTooLarge('ZIP', actualUncompressed);
        }
        if (Date.now() > deadline) {
          throw invalidArchive('ZIP validation timed out');
        }
      }
      if (entryBytes !== entry.uncompressedSize) {
        throw invalidArchive(`ZIP entry size does not match the central directory: ${entry.fileName}`);
      }
    }

    if (entryCount !== zipfile.entryCount || fileCount === 0) {
      throw invalidArchive('ZIP central directory is incomplete or contains no files');
    }
    return { entryCount, totalUncompressed };
  } catch (error) {
    zipfile?.close();
    throw wrapArchiveError('Invalid ZIP file', error);
  }
}

async function extractZipArchive(archivePath, payloadDir) {
  let zipfile;
  try {
    zipfile = await yauzl.openPromise(archivePath, {
      autoClose: true,
      strictFileNames: true,
      validateEntrySizes: true,
    });
    const registry = new ArchivePathRegistry('ZIP');
    let entryCount = 0;
    let totalUncompressed = 0;

    for await (const entry of zipfile.eachEntry()) {
      const safePath = validateArchiveEntryName(entry.fileName, 'ZIP');
      if (!safePath) throw invalidArchive('ZIP contains an empty path');
      const type = getZipEntryType(entry, 'ZIP');
      registry.add(safePath, type);
      entryCount++;
      totalUncompressed += entry.uncompressedSize;
      checkArchiveLimits(entryCount, totalUncompressed, 'ZIP');

      const destinationPath = path.join(payloadDir, ...safePath.split('/'));
      if (type === 'directory') {
        await fs.mkdir(destinationPath, { recursive: true, mode: 0o755 });
        continue;
      }

      await fs.mkdir(path.dirname(destinationPath), { recursive: true, mode: 0o755 });
      const temporaryPath = `${destinationPath}.extract-${process.pid}-${Math.random().toString(36).slice(2)}`;
      try {
        const stream = await zipfile.openReadStreamPromise(entry);
        await pipeline(stream, nodeFs.createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 }));
        await fs.chmod(temporaryPath, 0o644);
        await fs.rename(temporaryPath, destinationPath);
      } catch (error) {
        await fs.unlink(temporaryPath).catch(() => {});
        throw error;
      }
    }
  } catch (error) {
    zipfile?.close();
    throw wrapArchiveError('ZIP extraction failed', error);
  }
}

function parse7zTechnicalListing(listOutput) {
  const normalized = String(listOutput || '').replace(/\r\n/g, '\n');
  if (normalized.includes('\r')) throw invalidArchive('Archive listing contains invalid line endings');
  const blocks = normalized.replace(/\n+$/, '').split(/\n{2,}/).filter(block => block !== '');
  const registry = new ArchivePathRegistry('Archive');
  let entryCount = 0;
  let totalUncompressed = 0;

  for (const block of blocks) {
    const record = new Map();
    for (const line of block.split('\n')) {
      const field = line.match(/^([^=]+?) =(?: (.*))?$/);
      if (!field) throw invalidArchive(`Archive listing contains an unparseable line: ${line}`);
      const key = field[1];
      const value = field[2] || '';
      if (record.has(key)) throw invalidArchive(`Archive listing contains a duplicate field: ${key}`);
      record.set(key, value);
    }

    const rawPath = record.get('Path');
    const folder = record.get('Folder');
    const rawSize = record.get('Size');
    if (
      rawPath === undefined ||
      (folder !== undefined && folder !== '+' && folder !== '-') ||
      !/^(0|[1-9]\d*)$/.test(rawSize || '')
    ) {
      throw invalidArchive('Archive listing is missing required path, type, or size information');
    }
    if (record.has('Symbolic Link') || record.has('Hard Link')) {
      throw invalidArchive(`Archive contains a symbolic or hard link: ${rawPath}`);
    }
    if (record.get('Encrypted') === '+' || record.get('Anti') === '+') {
      throw invalidArchive(`Archive contains an encrypted or anti-file entry: ${rawPath}`);
    }

    const typeSignals = [];
    if (folder !== undefined) typeSignals.push(folder === '+' ? 'directory' : 'file');

    const mode = record.get('Mode') || '';
    if (mode) {
      if (!/^[-d]/.test(mode)) {
        throw invalidArchive(`Archive contains a special file type: ${rawPath}`);
      }
      typeSignals.push(mode.startsWith('d') ? 'directory' : 'file');
    }

    const attributes = record.get('Attributes') || '';
    if (attributes) {
      const attributeParts = attributes.trim().split(/\s+/).filter(Boolean);
      const posixMode = attributeParts.find(part => /^[bcdlps-][rwxStTs-]{9}$/.test(part));
      if (posixMode && !/^[-d]/.test(posixMode)) {
        throw invalidArchive(`Archive contains a special file type: ${rawPath}`);
      }

      const flagToken = attributeParts[0] || '';
      const flagType = flagToken.includes('D') ? 'directory' : 'file';
      if (posixMode) {
        const posixType = posixMode.startsWith('d') ? 'directory' : 'file';
        if (posixType !== flagType) {
          throw invalidArchive(`Archive contains inconsistent file attributes: ${rawPath}`);
        }
        typeSignals.push(posixType);
      } else if (flagToken) {
        typeSignals.push(flagType);
      }
    }

    if (typeSignals.length === 0) {
      throw invalidArchive('Archive listing is missing required path, type, or size information');
    }
    const type = typeSignals[0];
    if (typeSignals.some(candidate => candidate !== type)) {
      throw invalidArchive(`Archive contains inconsistent file attributes: ${rawPath}`);
    }

    const safePath = validateArchiveEntryName(rawPath, 'Archive');
    if (!safePath) throw invalidArchive('Archive contains an empty path');
    registry.add(safePath, type);

    const size = Number(rawSize);
    if (!Number.isSafeInteger(size) || (type === 'directory' && size !== 0)) {
      throw invalidArchive(`Archive contains an invalid entry size: ${rawPath}`);
    }
    entryCount++;
    totalUncompressed += size;
    checkArchiveLimits(entryCount, totalUncompressed, 'Archive');
  }

  if (entryCount === 0) throw invalidArchive('Archive listing contains no entries');
  return { entryCount, totalUncompressed };
}

function parseSevenZipVersion(output) {
  const match = String(output || '').match(/7-Zip[^\n]*?\b(\d{2,})\.(\d{1,2})\b/i);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    text: `${match[1]}.${match[2].padStart(2, '0')}`,
  };
}

function isSupportedSevenZipVersion(version) {
  return version && (version.major > 25 || (version.major === 25 && version.minor >= 1));
}

function parseInnoListing(listOutput) {
  const normalized = String(listOutput || '').replace(/\r\n/g, '\n');
  if (normalized.includes('\r')) throw invalidArchive('Inno Setup listing contains invalid line endings');
  const lines = normalized.split('\n').filter(line => line !== '');
  const registry = new ArchivePathRegistry('Inno Setup archive');
  let entryCount = 0;
  let totalUncompressed = 0;

  for (const line of lines) {
    const match = line.match(/^(0|[1-9]\d*) (.+)$/);
    if (!match) throw invalidArchive(`Inno Setup listing contains an unparseable line: ${line}`);
    const safePath = validateArchiveEntryName(match[2], 'Inno Setup archive');
    if (!safePath) throw invalidArchive('Inno Setup archive contains an empty path');
    registry.add(safePath, 'file');
    const size = Number(match[1]);
    if (!Number.isSafeInteger(size)) {
      throw invalidArchive(`Inno Setup archive contains an invalid entry size: ${match[2]}`);
    }
    entryCount++;
    totalUncompressed += size;
    checkArchiveLimits(entryCount, totalUncompressed, 'Inno Setup archive');
  }

  if (entryCount === 0) throw invalidArchive('Inno Setup listing contains no entries');
  return { entryCount, totalUncompressed };
}

async function flattenSingleTopLevelDirectory(payloadDir) {
  const topEntries = await fs.readdir(payloadDir);
  if (topEntries.length !== 1) return;
  const singleDir = path.join(payloadDir, topEntries[0]);
  const stat = await fs.lstat(singleDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return;
  for (const name of await fs.readdir(singleDir)) {
    await fs.rename(path.join(singleDir, name), path.join(payloadDir, name));
  }
  await fs.rmdir(singleDir);
}

function archiveToolOptions(cwd, timeout, maxBuffer = ARCHIVE_TOOL_MAX_BUFFER) {
  return {
    cwd,
    env: ARCHIVE_TOOL_ENV,
    timeout,
    maxBuffer,
    windowsHide: true,
  };
}

async function ensureExtractionCapacity(workspaceDir, profileDir, entryCount, totalUncompressed) {
  if (typeof fs.statfs !== 'function') {
    throw invalidArchive('Cannot verify free space for archive extraction on this platform', 503);
  }

  const [fileSystem, profileSize, profileFileCount] = await Promise.all([
    fs.statfs(workspaceDir, { bigint: true }),
    getDirSize(profileDir),
    countFiles(profileDir),
  ]);
  const freeBytes = fileSystem.bavail * fileSystem.bsize;
  const requiredBytes = BigInt(totalUncompressed) * 2n + BigInt(profileSize);
  const safetyReserve = 512n * 1024n * 1024n;
  if (freeBytes < requiredBytes + safetyReserve) {
    throw invalidArchive(
      `Insufficient free space for safe extraction: need about ${Math.ceil(Number(requiredBytes) / 1024 / 1024)}MB ` +
      'plus a 512MB safety reserve',
      507
    );
  }

  if (fileSystem.ffree !== 0n) {
    const requiredInodes = BigInt(entryCount) * 2n + BigInt(profileFileCount) + 1024n;
    if (fileSystem.ffree < requiredInodes) {
      throw invalidArchive('Insufficient free inodes for safe archive extraction', 507);
    }
  }
}

async function validateExtractedPayload(rootDir) {
  const realRoot = await fs.realpath(rootDir);
  const registry = new ArchivePathRegistry('Extracted archive');
  let entryCount = 0;
  let totalUncompressed = 0;

  async function walk(currentDir, prefix) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const safePath = validateArchiveEntryName(relPath, 'Extracted archive');
      if (!safePath) throw invalidArchive('Extracted archive contains an empty path');

      const fullPath = path.join(currentDir, entry.name);
      const stat = await fs.lstat(fullPath);
      const realPath = await fs.realpath(fullPath);
      if (realPath !== realRoot && !realPath.startsWith(realRoot + path.sep)) {
        throw invalidArchive(`Extracted archive escapes the staging directory: ${relPath}`);
      }
      entryCount++;

      if (stat.isSymbolicLink()) {
        throw invalidArchive(`Archive contains a symbolic link: ${relPath}`);
      }
      if (stat.isDirectory()) {
        registry.add(safePath, 'directory');
        await walk(fullPath, relPath);
      } else if (stat.isFile()) {
        if (stat.nlink !== 1) {
          throw invalidArchive(`Archive contains a hard-linked file: ${relPath}`);
        }
        registry.add(safePath, 'file');
        totalUncompressed += stat.size;
      } else {
        throw invalidArchive(`Archive contains an unsupported file type: ${relPath}`);
      }
      checkArchiveLimits(entryCount, totalUncompressed, 'Extracted archive');
    }
  }

  await walk(rootDir, '');
  return { entryCount, totalUncompressed };
}

async function copyRegularFileAtomic(sourcePath, destinationPath) {
  const temporaryPath = `${destinationPath}.merge-${process.pid}-${Math.random().toString(36).slice(2)}`;
  let sourceHandle;
  let destinationHandle;
  try {
    sourceHandle = await fs.open(
      sourcePath,
      nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW || 0)
    );
    const stat = await sourceHandle.stat();
    if (!stat.isFile() || stat.nlink !== 1) {
      throw invalidArchive(`Driver payload changed during merge: ${sourcePath}`);
    }
    destinationHandle = await fs.open(temporaryPath, 'wx', 0o600);
    await copyBetweenFileHandles(sourceHandle, destinationHandle);
    await destinationHandle.sync();
    await destinationHandle.close();
    destinationHandle = null;
    await fs.chmod(temporaryPath, 0o644);
    await fs.rename(temporaryPath, destinationPath);
  } finally {
    await destinationHandle?.close().catch(() => {});
    await sourceHandle?.close().catch(() => {});
    await fs.unlink(temporaryPath).catch(() => {});
  }
}

async function mergeDriverPayload(sourceDir, destinationDir, context = null) {
  const mergeContext = context || { sourceRoot: await fs.realpath(sourceDir), prefix: '' };
  await fs.mkdir(destinationDir, { recursive: true, mode: 0o755 });
  const entries = await fs.readdir(sourceDir);

  for (const entryName of entries) {
    const relPath = mergeContext.prefix ? `${mergeContext.prefix}/${entryName}` : entryName;
    validateArchiveEntryName(relPath, 'Driver payload');
    const sourcePath = path.join(sourceDir, entryName);
    const destinationPath = path.join(destinationDir, entryName);
    const sourceStat = await fs.lstat(sourcePath);
    const realSource = await fs.realpath(sourcePath);
    if (realSource !== mergeContext.sourceRoot && !realSource.startsWith(mergeContext.sourceRoot + path.sep)) {
      throw invalidArchive(`Driver payload escapes the staging directory: ${relPath}`);
    }
    if (sourceStat.isSymbolicLink() || (!sourceStat.isDirectory() && !sourceStat.isFile())) {
      throw invalidArchive(`Driver payload changed to an unsupported file type: ${relPath}`);
    }
    if (sourceStat.isFile() && sourceStat.nlink !== 1) {
      throw invalidArchive(`Driver payload changed to a hard-linked file: ${relPath}`);
    }

    let destinationStat = null;
    try {
      destinationStat = await fs.lstat(destinationPath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }

    if (sourceStat.isDirectory()) {
      if (destinationStat && (!destinationStat.isDirectory() || destinationStat.isSymbolicLink())) {
        await fs.rm(destinationPath, { recursive: true, force: true });
      }
      await mergeDriverPayload(sourcePath, destinationPath, {
        sourceRoot: mergeContext.sourceRoot,
        prefix: relPath,
      });
      continue;
    }

    if (destinationStat?.isDirectory()) {
      await fs.rm(destinationPath, { recursive: true, force: true });
    }
    await copyRegularFileAtomic(sourcePath, destinationPath);
  }
}

const activeExtractionProfiles = new Set();
const extractionStatuses = new Map();
const EXTRACTION_LOCK_STALE_MS = ARCHIVE_EXTRACT_TIMEOUT_MS * 3;

function setExtractionStatus(safeName, token, stage, details = {}) {
  const current = extractionStatuses.get(safeName);
  if (current && current.token !== token) return;
  const now = new Date().toISOString();
  const safeDetails = {};
  const entryCount = Number(details.entryCount);
  const totalUncompressed = Number(details.totalUncompressed);
  if (Number.isSafeInteger(entryCount) && entryCount >= 0) safeDetails.entryCount = entryCount;
  if (Number.isSafeInteger(totalUncompressed) && totalUncompressed >= 0) {
    safeDetails.totalUncompressed = totalUncompressed;
  }
  extractionStatuses.set(safeName, {
    token,
    stage,
    startedAt: current?.startedAt || now,
    updatedAt: now,
    details: safeDetails,
  });
}

function clearExtractionStatus(safeName, token) {
  if (extractionStatuses.get(safeName)?.token === token) {
    extractionStatuses.delete(safeName);
  }
}

function getExtractionStatus(folderName) {
  const safeName = sanitizeName(folderName);
  const status = extractionStatuses.get(safeName);
  if (!status) return { active: false, stage: 'idle' };
  return {
    active: true,
    stage: status.stage,
    startedAt: status.startedAt,
    updatedAt: status.updatedAt,
    details: { ...status.details },
  };
}

async function processExists(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function readExtractionLock(lockFile) {
  let handle;
  try {
    handle = await fs.open(lockFile, nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW || 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) return null;
    const content = await handle.readFile('utf8');
    const owner = JSON.parse(content);
    return { owner, stat };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function quarantineStaleExtractionLock(lockFile, expectedStat) {
  const quarantine = `${lockFile}.stale-${crypto.randomUUID()}`;
  try {
    await fs.rename(lockFile, quarantine);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }

  const quarantinedStat = await fs.lstat(quarantine);
  if (quarantinedStat.dev !== expectedStat.dev || quarantinedStat.ino !== expectedStat.ino) {
    try {
      await fs.rename(quarantine, lockFile);
    } catch {
      // Another process owns the canonical lock path; retain the quarantine for
      // startup recovery instead of deleting an unverified lock.
    }
    return false;
  }
  await fs.unlink(quarantine);
  return true;
}

async function acquireExtractionLock(safeName) {
  if (activeExtractionProfiles.has(safeName)) {
    throw invalidArchive(`Extraction already in progress for profile: ${safeName}`, 409);
  }
  activeExtractionProfiles.add(safeName);

  const lockFile = path.join(DRIVERS_BASE, `.extract-${safeName}.lock`);
  const owner = {
    pid: process.pid,
    nonce: crypto.randomUUID(),
    profile: safeName,
    createdAt: new Date().toISOString(),
  };

  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await fs.writeFile(lockFile, JSON.stringify(owner) + '\n', { flag: 'wx', mode: 0o600 });
        await fs.chmod(lockFile, 0o600);
        return { lockFile, owner };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const existing = await readExtractionLock(lockFile);
        const age = existing ? Date.now() - existing.stat.mtimeMs : 0;
        const stale = existing && age > EXTRACTION_LOCK_STALE_MS &&
          !(await processExists(Number(existing.owner?.pid)));
        if (!stale || !(await quarantineStaleExtractionLock(lockFile, existing.stat))) {
          throw invalidArchive(`Extraction already in progress for profile: ${safeName}`, 409);
        }
      }
    }
    throw invalidArchive(`Extraction already in progress for profile: ${safeName}`, 409);
  } catch (error) {
    activeExtractionProfiles.delete(safeName);
    throw error;
  }
}

async function releaseExtractionLock(lock) {
  try {
    const existing = await readExtractionLock(lock.lockFile);
    if (existing?.owner?.nonce !== lock.owner.nonce) return;
    const currentStat = await fs.lstat(lock.lockFile);
    if (currentStat.dev === existing.stat.dev && currentStat.ino === existing.stat.ino) {
      await fs.unlink(lock.lockFile);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    activeExtractionProfiles.delete(lock.owner.profile);
  }
}

/**
 * Extract an archive (ZIP, EXE, 7z) into a driver profile folder.
 * @param {string} folderName - Name of the profile folder
 * @param {string} archivePath - Path to the uploaded archive on disk
 * @param {string} originalName - Original filename (for format detection)
 * @returns {Promise<{entryCount: number, totalUncompressed: number}>}
 */
async function extractArchive(folderName, archivePath, originalName) {
  const safeName = sanitizeName(folderName);
  const lock = await acquireExtractionLock(safeName);
  const statusToken = lock.owner.nonce;
  setExtractionStatus(safeName, statusToken, 'queued');
  const reportProgress = (stage, details) => {
    setExtractionStatus(safeName, statusToken, stage, details);
  };

  try {
    return await serializeStateMutation(async () => {
      // Resolve again inside the shared mutation queue: a delete or profile
      // update that was already queued must complete before extraction begins.
      const profileDir = await resolveAndValidate(safeName);
      await assertProfileExists(safeName);
      return _doExtract(safeName, profileDir, archivePath, originalName, reportProgress);
    });
  } finally {
    clearExtractionStatus(safeName, statusToken);
    await releaseExtractionLock(lock);
  }
}

async function _doExtract(safeName, profileDir, archivePath, originalName, reportProgress = () => {}) {
  const { execFile } = require('child_process');

  function execFileAsync(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
      execFile(cmd, args, opts, (err, stdout, stderr) => {
        if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); }
        else resolve({ stdout, stderr });
      });
    });
  }

  // Detect archive format from original filename
  const ext = path.extname(originalName || '').toLowerCase();
  if (!['.zip', '.7z', '.exe'].includes(ext)) {
    throw invalidArchive('Unsupported archive format; expected ZIP, 7z, or EXE');
  }
  const use7z = ext === '.exe' || ext === '.7z';
  const workspaceDir = await fs.mkdtemp(path.join(DRIVERS_BASE, `.extract-${safeName}-`));
  const payloadDir = path.join(workspaceDir, 'payload');
  const candidateDir = path.join(workspaceDir, 'candidate');
  const backupDir = path.join(workspaceDir, 'original');
  const stagedArchivePath = path.join(workspaceDir, `input${ext}`);
  let preserveWorkspace = false;

  let entryCount = 0;
  let totalUncompressed = 0;

  try {
    await writeFileAtomic(
      path.join(workspaceDir, '.owner.json'),
      JSON.stringify({ profile: safeName, pid: process.pid, createdAt: new Date().toISOString() }) + '\n',
      0o600
    );
    await fs.mkdir(payloadDir, { mode: 0o700 });
    reportProgress('staging');
    await stageArchiveInput(archivePath, stagedArchivePath);

    let extractedWithInno = false;
    if (ext === '.exe') {
      reportProgress('inspecting');
      let innoListOutput = null;
      try {
        const result = await execFileAsync(
          'innoextract',
          ['--list', '--list-sizes', '--silent', '--no-extract-unknown', '--', stagedArchivePath],
          archiveToolOptions(workspaceDir, ARCHIVE_LIST_TIMEOUT_MS)
        );
        innoListOutput = result.stdout;
      } catch (error) {
        // A normal non-Inno executable returns a non-zero status. Only missing
        // innoextract or a clean format rejection falls through to 7-Zip; a
        // timeout/forced termination remains a hard validation failure.
        if (error.killed || error.signal || error.code === 'ETIMEDOUT') {
          throw wrapArchiveError('Inno Setup validation failed', error);
        }
      }

      if (innoListOutput !== null) {
        ({ entryCount, totalUncompressed } = parseInnoListing(innoListOutput));
        reportProgress('checking_space', { entryCount, totalUncompressed });
        await ensureExtractionCapacity(workspaceDir, profileDir, entryCount, totalUncompressed);
        reportProgress('extracting', { entryCount, totalUncompressed });
        try {
          await execFileAsync(
            'innoextract',
            [
              '--extract', '--test', '--silent', '--no-extract-unknown',
              '--collisions=error', '--timestamps', 'none', '--output-dir', payloadDir,
              '--', stagedArchivePath,
            ],
            archiveToolOptions(workspaceDir, ARCHIVE_EXTRACT_TIMEOUT_MS)
          );
        } catch (error) {
          let statusCode = 400;
          if (error.code === 'ENOENT') statusCode = 503;
          else if (error.code === 'ENOSPC') statusCode = 507;
          else if (error.killed || error.signal || error.code === 'ETIMEDOUT') statusCode = 504;
          else if (!Number.isInteger(error.code)) statusCode = 500;
          throw wrapArchiveError(
            'Inno Setup extraction/integrity validation failed',
            error,
            statusCode
          );
        }
        await flattenSingleTopLevelDirectory(payloadDir);
        extractedWithInno = true;
      }
    }

    if (use7z && !extractedWithInno) {
      reportProgress('inspecting');
      // Prefer the configured private extractor; distribution packages may
      // expose modern 7-Zip as `7zz`, while older environments use `7z`.
      // An explicit path/name can be supplied for custom installations.
      const sevenZipCandidates = process.env.SEVEN_ZIP_BIN
        ? [process.env.SEVEN_ZIP_BIN]
        : ['7zz', '7z'];
      let sevenZipBin = null;
      let listOutput = '';
      const unavailableReasons = [];

      for (const candidate of sevenZipCandidates) {
        try {
          const versionResult = await execFileAsync(
            candidate,
            ['i'],
            archiveToolOptions(workspaceDir, ARCHIVE_LIST_TIMEOUT_MS)
          );
          const version = parseSevenZipVersion(`${versionResult.stdout}\n${versionResult.stderr}`);
          if (!isSupportedSevenZipVersion(version)) {
            unavailableReasons.push(
              version
                ? `${candidate} ${version.text} is older than required 25.01`
                : `${candidate} version could not be verified (required: 25.01 or newer)`
            );
            continue;
          }

          const listArgs = ['l', '-slt', '-ba', '-bd', '-y'];
          if (ext === '.7z') listArgs.push('-t7z');
          listArgs.push('--', stagedArchivePath);
          const result = await execFileAsync(
            candidate,
            listArgs,
            archiveToolOptions(workspaceDir, ARCHIVE_LIST_TIMEOUT_MS)
          );
          sevenZipBin = candidate;
          listOutput = result.stdout;
          break;
        } catch (err) {
          if (err.code === 'ENOENT') continue;
          throw wrapArchiveError('Invalid archive', err);
        }
      }

      if (!sevenZipBin) {
        throw Object.assign(
          new Error(
            `Compatible 7-Zip extractor not available (required: 25.01 or newer; tried: ` +
            `${sevenZipCandidates.join(', ')})` +
            (unavailableReasons.length ? `: ${unavailableReasons.join('; ')}` : '')
          ),
          { statusCode: 503 }
        );
      }

      ({ entryCount, totalUncompressed } = parse7zTechnicalListing(listOutput));
      reportProgress('testing', { entryCount, totalUncompressed });
      try {
        const testArgs = ['t', '-bd', '-y'];
        if (ext === '.7z') testArgs.push('-t7z');
        testArgs.push('--', stagedArchivePath);
        await execFileAsync(
          sevenZipBin,
          testArgs,
          archiveToolOptions(workspaceDir, ARCHIVE_EXTRACT_TIMEOUT_MS)
        );
      } catch (error) {
        throw wrapArchiveError('Archive integrity validation failed', error);
      }
      reportProgress('checking_space', { entryCount, totalUncompressed });
      await ensureExtractionCapacity(workspaceDir, profileDir, entryCount, totalUncompressed);

      reportProgress('extracting', { entryCount, totalUncompressed });
      try {
        const extractArgs = ['x', '-bd', '-y', '-aoa', '-snld0', '-sns-', `-o${payloadDir}`];
        if (ext === '.7z') extractArgs.push('-t7z');
        extractArgs.push('--', stagedArchivePath);
        await execFileAsync(
          sevenZipBin,
          extractArgs,
          archiveToolOptions(workspaceDir, ARCHIVE_EXTRACT_TIMEOUT_MS)
        );
      } catch (err) {
        throw wrapArchiveError('Archive extraction failed', err, 500);
      }

      // A generic executable listing that only exposes PE sections is not a
      // driver payload. Inno Setup was already attempted before the 7-Zip
      // fallback, so committing these sections would only add executable noise.
      if (ext === '.exe') {
        const extracted = await fs.readdir(payloadDir);
        const peSections = new Set([
          '.text', '.rdata', '.rsrc', '.data', '.idata', '.edata', '.bss',
          '.tls', '.itext', '.didata', 'CERTIFICATE', '[0]',
        ]);
        const allPE = extracted.length > 0 && extracted.every(name => peSections.has(name));
        if (allPE) {
          throw invalidArchive('Executable does not expose a usable driver payload');
        }
      }
    } else if (ext === '.zip') {
      reportProgress('inspecting');
      ({ entryCount, totalUncompressed } = await inspectZipArchive(stagedArchivePath));
      reportProgress('checking_space', { entryCount, totalUncompressed });
      await ensureExtractionCapacity(workspaceDir, profileDir, entryCount, totalUncompressed);
      reportProgress('extracting', { entryCount, totalUncompressed });
      await extractZipArchive(stagedArchivePath, payloadDir);
    }

    // The post-extraction walk is authoritative even if a tool's listing format
    // changes or an archive reports misleading sizes.
    reportProgress('verifying', { entryCount, totalUncompressed });
    ({ entryCount, totalUncompressed } = await validateExtractedPayload(payloadDir));

    // Build a complete replacement beside the active profile. Metadata is copied
    // from the current profile and cannot be supplied by the archive.
    reportProgress('installing', { entryCount, totalUncompressed });
    await fs.cp(profileDir, candidateDir, {
      recursive: true,
      force: true,
      errorOnExist: false,
      verbatimSymlinks: true,
    });
    await mergeDriverPayload(payloadDir, candidateDir);

    // Directory renames on the same filesystem minimize the commit window. If
    // installing the candidate fails, restore the original before returning.
    reportProgress('committing', { entryCount, totalUncompressed });
    await fs.rename(profileDir, backupDir);
    try {
      await fs.rename(candidateDir, profileDir);
    } catch (installErr) {
      try {
        await fs.rename(backupDir, profileDir);
      } catch (rollbackErr) {
        preserveWorkspace = true;
        installErr.rollbackError = rollbackErr;
        installErr.message += `; rollback failed, original retained at ${backupDir}: ${rollbackErr.message}`;
      }
      throw installErr;
    }

    ws.broadcast('drivers.archive_extracted', { folder: safeName, entryCount, totalUncompressed });
    return { entryCount, totalUncompressed };
  } finally {
    reportProgress('cleanup', { entryCount, totalUncompressed });
    if (!preserveWorkspace) {
      await fs.rm(workspaceDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

function parseDeletionQuarantineName(name) {
  const match = String(name || '').match(/^\.delete-(.+)-([0-9]{10,})-([A-Za-z0-9]+)$/);
  if (!match) return null;
  try {
    return { profile: sanitizeName(match[1]), timestamp: Number(match[2]), nonce: match[3] };
  } catch {
    return null;
  }
}

/**
 * Complete committed profile deletions and roll back deletions interrupted
 * before their durable commit journal. Hook reconciliation runs immediately
 * afterwards during startup, so restored profiles regain their assignment.
 */
async function recoverInterruptedProfileDeletions() {
  return serializeStateMutation(async () => {
    const restored = [];
    const cleaned = [];
    const failed = [];
    const committedQuarantines = new Set();
    let entries;
    try {
      entries = await fs.readdir(DRIVERS_BASE, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return { restored, cleaned, failed };
      throw error;
    }

    // A durable journal means hook generation already committed without the
    // profile. Cleanup is therefore idempotently completed, never rolled back.
    for (const entry of entries) {
      if (!/^\.delete-commit-[a-f0-9]{24}\.json$/.test(entry.name)) continue;
      const journalPath = path.join(DRIVERS_BASE, entry.name);
      try {
        const stat = await fs.lstat(journalPath);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Deletion journal is not a regular file');
        const journal = JSON.parse(await fs.readFile(journalPath, 'utf8'));
        const parsed = parseDeletionQuarantineName(journal.quarantine);
        if (parsed && path.basename(journal.quarantine) === journal.quarantine) {
          committedQuarantines.add(journal.quarantine);
        }
        const profile = sanitizeName(journal.profile);
        if (journal.version !== 1 || !parsed || parsed.profile !== profile || path.basename(journal.quarantine) !== journal.quarantine) {
          throw new Error('Deletion journal is invalid');
        }

        const quarantinePath = path.join(DRIVERS_BASE, journal.quarantine);
        try {
          const quarantineStat = await fs.lstat(quarantinePath);
          if (!quarantineStat.isDirectory() || quarantineStat.isSymbolicLink()) {
            throw new Error('Deletion quarantine is not a regular directory');
          }
          await fs.rm(quarantinePath, { recursive: true, force: true });
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        await fs.unlink(journalPath);
        cleaned.push(profile);
      } catch (error) {
        failed.push({ entry: entry.name, message: error.message });
      }
    }

    // No commit journal means the delete transaction had not committed. Put
    // the complete profile back rather than silently losing administrator data.
    entries = await fs.readdir(DRIVERS_BASE, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const parsed = parseDeletionQuarantineName(entry.name);
      if (!parsed) continue;
      if (committedQuarantines.has(entry.name)) continue;

      const quarantinePath = path.join(DRIVERS_BASE, entry.name);
      const profilePath = path.join(DRIVERS_BASE, parsed.profile);
      try {
        const quarantineStat = await fs.lstat(quarantinePath);
        if (!quarantineStat.isDirectory() || quarantineStat.isSymbolicLink()) {
          throw new Error('Deletion quarantine is not a regular directory');
        }
        const matchStat = await fs.lstat(path.join(quarantinePath, 'match.conf'));
        if (!matchStat.isFile() || matchStat.isSymbolicLink()) {
          throw new Error('Deletion quarantine has no safe match.conf');
        }
        try {
          await fs.lstat(profilePath);
          throw new Error(`Cannot restore deletion quarantine; profile already exists: ${parsed.profile}`);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        await fs.rename(quarantinePath, profilePath);
        await fs.chmod(profilePath, 0o755);
        restored.push(parsed.profile);
      } catch (error) {
        failed.push({ entry: entry.name, message: error.message });
      }
    }

    return { restored, cleaned, failed };
  });
}

async function recoverInterruptedExtractions() {
  return serializeStateMutation(async () => {
    const restored = [];
    const cleaned = [];
    const retained = [];
    let entries;
    try {
      entries = await fs.readdir(DRIVERS_BASE, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return { recovered: restored, restored, cleaned, retained };
      throw error;
    }

    for (const entry of entries) {
      if (!entry.name.startsWith('.extract-') || !entry.isDirectory()) continue;
      const workspaceDir = path.join(DRIVERS_BASE, entry.name);
      const stat = await fs.lstat(workspaceDir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        retained.push(entry.name);
        continue;
      }

      let owner;
      try {
        owner = JSON.parse(await fs.readFile(path.join(workspaceDir, '.owner.json'), 'utf8'));
        owner.profile = sanitizeName(owner.profile);
      } catch {
        retained.push(entry.name);
        continue;
      }
      if (activeExtractionProfiles.has(owner.profile)) {
        retained.push(entry.name);
        continue;
      }
      if (await processExists(Number(owner.pid))) {
        retained.push(entry.name);
        continue;
      }

      const profileDir = path.join(DRIVERS_BASE, owner.profile);
      const originalDir = path.join(workspaceDir, 'original');
      const activeExists = await fs.lstat(profileDir).then(item => item.isDirectory()).catch(() => false);
      const recoverableOriginal = await fs.lstat(path.join(originalDir, 'match.conf'))
        .then(item => item.isFile() && !item.isSymbolicLink())
        .catch(() => false);

      if (!activeExists && recoverableOriginal) {
        await fs.rename(originalDir, profileDir);
        restored.push(owner.profile);
      } else if (!activeExists) {
        retained.push(entry.name);
        continue;
      } else if (Date.now() - stat.mtimeMs < EXTRACTION_LOCK_STALE_MS) {
        // With an active profile there is no data-loss window. Keep a recent
        // workspace in case another service instance is still finalizing it.
        retained.push(entry.name);
        continue;
      }

      await fs.rm(workspaceDir, { recursive: true, force: true });
      cleaned.push(entry.name);
    }

    return { recovered: restored, restored, cleaned, retained };
  });
}

module.exports = {
  createProfileFromDmi,
  listProfiles,
  getMatchConf,
  parseMatchConf,
  updateMatchConf,
  listFiles,
  uploadFile,
  uploadFileFromPath,
  deleteFile,
  deleteProfile,
  extractArchive,
  getExtractionStatus,
  readImageConf,
  listAvailableImages,
  setProfileImage,
  removeProfileImage,
  regeneratePostsync,
  reconcileAllPostsync,
  recoverInterruptedProfileDeletions,
  recoverInterruptedExtractions,
  _testingArchive: {
    stageArchiveInput,
    inspectZipArchive,
    extractZipArchive,
    parse7zTechnicalListing,
    parseSevenZipVersion,
    isSupportedSevenZipVersion,
    parseInnoListing,
    validateExtractedPayload,
  },
};
