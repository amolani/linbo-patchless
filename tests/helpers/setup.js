/**
 * Test helper — sets up isolated temp directories and env for each test.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

/**
 * Create an isolated test environment with temp dirs.
 * Returns { driversBase, linboDir, imagesDir, cleanup }.
 */
function createTestEnv() {
  const managedEnv = [
    'DRIVERS_BASE',
    'LINBO_DIR',
    'LINBO_HWINFO_DIR',
    'LINBO_DEVICES_CSV',
    'HWINFO_STALE_HOURS',
    'LOG_LEVEL',
    'LOG_PRETTY',
    'NODE_ENV',
    'HEALTH_REQUIRE_INVENTORY',
    'SEVEN_ZIP_BIN',
    'CORS_ORIGIN',
    'PATCHLESS_ALLOWED_HOSTS',
    'PATCHLESS_ALLOW_PLAINTEXT_REMOTE',
    'PATCHLESS_HOST',
    'PATCHLESS_ARCHIVE_MAX_EXTRACTED_GIB',
    'TRUST_PROXY',
  ];
  const previousEnv = Object.fromEntries(managedEnv.map(key => [key, process.env[key]]));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'linbo-test-'));
  const driversBase = path.join(tmpRoot, 'drivers');
  const linboDir = path.join(tmpRoot, 'linbo');
  const imagesDir = path.join(linboDir, 'images');
  const serverHwinfoDir = path.join(tmpRoot, 'server-hwinfo');
  const devicesCsv = path.join(tmpRoot, 'devices.csv');

  fs.mkdirSync(driversBase, { recursive: true });
  fs.mkdirSync(imagesDir, { recursive: true });
  fs.mkdirSync(serverHwinfoDir, { recursive: true });
  fs.writeFileSync(devicesCsv, '');

  // Set env vars
  process.env.DRIVERS_BASE = driversBase;
  process.env.LINBO_DIR = linboDir;
  process.env.LINBO_HWINFO_DIR = serverHwinfoDir;
  process.env.LINBO_DEVICES_CSV = devicesCsv;
  process.env.HWINFO_STALE_HOURS = '168';
  process.env.LOG_LEVEL = 'silent';
  process.env.LOG_PRETTY = 'false';
  process.env.NODE_ENV = 'test';
  delete process.env.HEALTH_REQUIRE_INVENTORY;
  delete process.env.SEVEN_ZIP_BIN;
  delete process.env.CORS_ORIGIN;
  delete process.env.PATCHLESS_ALLOWED_HOSTS;
  delete process.env.PATCHLESS_ALLOW_PLAINTEXT_REMOTE;
  delete process.env.PATCHLESS_HOST;
  delete process.env.PATCHLESS_ARCHIVE_MAX_EXTRACTED_GIB;
  delete process.env.TRUST_PROXY;

  return {
    tmpRoot,
    driversBase,
    linboDir,
    imagesDir,
    serverHwinfoDir,
    devicesCsv,
    cleanup: () => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      for (const key of managedEnv) {
        if (previousEnv[key] === undefined) delete process.env[key];
        else process.env[key] = previousEnv[key];
      }
    },
  };
}

module.exports = { createTestEnv };
