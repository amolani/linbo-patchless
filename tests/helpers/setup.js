/**
 * Test helper — sets up isolated temp directories and env for each test.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const TEST_PRIVATE_KEY_SYMBOL = Symbol.for('linbo-patchless.test-private-key');
if (!globalThis[TEST_PRIVATE_KEY_SYMBOL]) {
  globalThis[TEST_PRIVATE_KEY_SYMBOL] = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ format: 'pem', type: 'pkcs1' })
    .toString();
}
const TEST_PRIVATE_KEY = globalThis[TEST_PRIVATE_KEY_SYMBOL];

/**
 * Create an isolated test environment with temp dirs.
 * Returns { driversBase, linboDir, imagesDir, cleanup }.
 */
function createTestEnv() {
  const managedEnv = [
    'DRIVERS_BASE',
    'LINBO_DIR',
    'HWINFO_DIR',
    'LINBO_HWINFO_DIR',
    'LINBO_DEVICES_CSV',
    'HWINFO_STALE_HOURS',
    'LOG_LEVEL',
    'LOG_PRETTY',
    'NODE_ENV',
    'LINBO_CLIENT_SSH_KEY',
    'SSH_PRIVATE_KEY',
    'SSH_STRICT_HOST_KEY',
    'SSH_HOST_FINGERPRINT',
    'SSH_HOST_FINGERPRINTS',
    'SSH_HOST_KEY_ALGORITHM',
    'SSH_ALLOWED_CIDRS',
    'HEALTH_REQUIRE_SSH',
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
  const hwinfoDir = path.join(tmpRoot, 'hwinfo');
  const serverHwinfoDir = path.join(tmpRoot, 'server-hwinfo');
  const devicesCsv = path.join(tmpRoot, 'devices.csv');
  const sshKey = path.join(tmpRoot, 'client-key');

  fs.mkdirSync(driversBase, { recursive: true });
  fs.mkdirSync(imagesDir, { recursive: true });
  fs.mkdirSync(hwinfoDir, { recursive: true });
  fs.mkdirSync(serverHwinfoDir, { recursive: true });
  fs.writeFileSync(devicesCsv, '');
  fs.writeFileSync(sshKey, TEST_PRIVATE_KEY, { mode: 0o600 });

  // Set env vars
  process.env.DRIVERS_BASE = driversBase;
  process.env.LINBO_DIR = linboDir;
  process.env.HWINFO_DIR = hwinfoDir;
  process.env.LINBO_HWINFO_DIR = serverHwinfoDir;
  process.env.LINBO_DEVICES_CSV = devicesCsv;
  process.env.HWINFO_STALE_HOURS = '168';
  process.env.LOG_LEVEL = 'silent';
  process.env.LOG_PRETTY = 'false';
  process.env.NODE_ENV = 'test';
  process.env.LINBO_CLIENT_SSH_KEY = sshKey;
  delete process.env.SSH_PRIVATE_KEY;
  // Most tests do not negotiate SSH. Explicitly opt out so readiness remains
  // healthy; ssh.service tests cover the production fail-closed default.
  process.env.SSH_STRICT_HOST_KEY = 'false';
  delete process.env.SSH_HOST_FINGERPRINT;
  delete process.env.SSH_HOST_FINGERPRINTS;
  delete process.env.SSH_HOST_KEY_ALGORITHM;
  delete process.env.SSH_ALLOWED_CIDRS;
  delete process.env.HEALTH_REQUIRE_SSH;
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
    sshKey,
    cleanup: () => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      for (const key of managedEnv) {
        if (previousEnv[key] === undefined) delete process.env[key];
        else process.env[key] = previousEnv[key];
      }
    },
  };
}

module.exports = { createTestEnv, TEST_PRIVATE_KEY };
