const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createTestEnv, TEST_PRIVATE_KEY } = require('../helpers/setup');

let env;

beforeEach(() => {
  env = createTestEnv();
  jest.resetModules();
});
afterEach(() => { env.cleanup(); });

function getModule() {
  return require('../../src/services/ssh.service');
}

describe('getPrivateKey', () => {
  test('loads key from primary path', () => {
    const keyPath = path.join(env.tmpRoot, 'test-key');
    fs.writeFileSync(keyPath, TEST_PRIVATE_KEY);
    process.env.LINBO_CLIENT_SSH_KEY = keyPath;

    const mod = getModule();
    mod._testing._resetCache();
    const key = mod._testing.getPrivateKey();
    expect(key.toString()).toBe(TEST_PRIVATE_KEY);
  });

  test('supports SSH_PRIVATE_KEY as an explicit legacy alias', () => {
    delete process.env.LINBO_CLIENT_SSH_KEY;
    const fallbackPath = path.join(env.tmpRoot, 'fallback-key');
    fs.writeFileSync(fallbackPath, TEST_PRIVATE_KEY);
    process.env.SSH_PRIVATE_KEY = fallbackPath;

    const mod = getModule();
    mod._testing._resetCache();
    const key = mod._testing.getPrivateKey();
    expect(key.toString()).toBe(TEST_PRIVATE_KEY);
  });

  test('does not silently fall back when LINBO_CLIENT_SSH_KEY is wrong', () => {
    process.env.LINBO_CLIENT_SSH_KEY = '/nonexistent/path';
    const fallbackPath = path.join(env.tmpRoot, 'fallback-key-not-used');
    fs.writeFileSync(fallbackPath, TEST_PRIVATE_KEY);
    process.env.SSH_PRIVATE_KEY = fallbackPath;

    const mod = getModule();
    mod._testing._resetCache();
    expect(() => mod._testing.getPrivateKey()).toThrow(/SSH private key not available/);
  });

  test('throws when no key available', () => {
    process.env.LINBO_CLIENT_SSH_KEY = '/nonexistent/key';
    delete process.env.SSH_PRIVATE_KEY;

    const mod = getModule();
    mod._testing._resetCache();
    expect(() => mod._testing.getPrivateKey()).toThrow(/SSH private key not available/);
  });

  test('rejects a readable file that is not a private SSH key', () => {
    const keyPath = path.join(env.tmpRoot, 'malformed-key');
    fs.writeFileSync(keyPath, 'not-a-private-key');
    process.env.LINBO_CLIENT_SSH_KEY = keyPath;

    const mod = getModule();
    mod._testing._resetCache();
    expect(() => mod._testing.getPrivateKey()).toThrow(/SSH private key not available/);
    expect(mod.getSshReadiness().keyLoaded).toBe(false);
  });

  test('caches key after first load', () => {
    const keyPath = path.join(env.tmpRoot, 'cached-key');
    fs.writeFileSync(keyPath, TEST_PRIVATE_KEY);
    process.env.LINBO_CLIENT_SSH_KEY = keyPath;

    const mod = getModule();
    mod._testing._resetCache();

    const key1 = mod._testing.getPrivateKey();
    // Delete the file — should still return cached
    fs.unlinkSync(keyPath);
    const key2 = mod._testing.getPrivateKey();
    expect(key1).toBe(key2);
  });

  test('_resetCache clears the cache', () => {
    const keyPath = path.join(env.tmpRoot, 'reset-key');
    fs.writeFileSync(keyPath, TEST_PRIVATE_KEY);
    process.env.LINBO_CLIENT_SSH_KEY = keyPath;

    const mod = getModule();
    mod._testing._resetCache();
    const key1 = mod._testing.getPrivateKey();

    // Write new key and reset
    fs.writeFileSync(keyPath, `${TEST_PRIVATE_KEY}\n`);
    mod._testing._resetCache();
    const key2 = mod._testing.getPrivateKey();

    expect(key1.toString()).toBe(TEST_PRIVATE_KEY);
    expect(key2.toString()).toBe(`${TEST_PRIVATE_KEY}\n`);
  });
});

describe('getConfig', () => {
  test('returns default config', () => {
    const keyPath = path.join(env.tmpRoot, 'config-key');
    fs.writeFileSync(keyPath, TEST_PRIVATE_KEY);
    process.env.LINBO_CLIENT_SSH_KEY = keyPath;
    delete process.env.LINBO_CLIENT_SSH_PORT;
    delete process.env.SSH_TIMEOUT;

    const mod = getModule();
    mod._testing._resetCache();
    const config = mod._testing.getConfig('10.0.0.100');

    expect(config.host).toBe('10.0.0.100');
    expect(config.port).toBe(2222);
    expect(config.username).toBe('root');
    expect(config.readyTimeout).toBe(10000);
    expect(config.privateKey).toBeDefined();
    expect(config.hostVerifier).toBeInstanceOf(Function);
  });

  test('respects env overrides', () => {
    const keyPath = path.join(env.tmpRoot, 'config-key2');
    fs.writeFileSync(keyPath, TEST_PRIVATE_KEY);
    process.env.LINBO_CLIENT_SSH_KEY = keyPath;
    process.env.LINBO_CLIENT_SSH_PORT = '3333';
    process.env.SSH_TIMEOUT = '5000';

    const mod = getModule();
    mod._testing._resetCache();
    const config = mod._testing.getConfig('10.0.0.200');

    expect(config.port).toBe(3333);
    expect(config.readyTimeout).toBe(5000);
  });

  test('merges custom options', () => {
    const keyPath = path.join(env.tmpRoot, 'config-key3');
    fs.writeFileSync(keyPath, TEST_PRIVATE_KEY);
    process.env.LINBO_CLIENT_SSH_KEY = keyPath;

    const mod = getModule();
    mod._testing._resetCache();
    const config = mod._testing.getConfig('10.0.0.50', { readyTimeout: 1000 });

    expect(config.readyTimeout).toBe(1000); // overridden
    expect(config.host).toBe('10.0.0.50');
  });

  test('hostVerifier can be explicitly disabled for isolated development', () => {
    const keyPath = path.join(env.tmpRoot, 'config-key4');
    fs.writeFileSync(keyPath, TEST_PRIVATE_KEY);
    process.env.LINBO_CLIENT_SSH_KEY = keyPath;
    process.env.SSH_STRICT_HOST_KEY = 'false';

    const mod = getModule();
    mod._testing._resetCache();
    const config = mod._testing.getConfig('10.0.0.1');

    expect(config.hostVerifier('fake-host-key')).toBe(true);
  });

  test('host verification is strict by default', () => {
    const keyPath = path.join(env.tmpRoot, 'config-key-default-strict');
    fs.writeFileSync(keyPath, TEST_PRIVATE_KEY);
    process.env.LINBO_CLIENT_SSH_KEY = keyPath;
    delete process.env.SSH_STRICT_HOST_KEY;

    const mod = getModule();
    mod._testing._resetCache();
    const config = mod._testing.getConfig('10.0.0.4');

    expect(mod._testing.isStrictHostKeyVerificationEnabled()).toBe(true);
    expect(config.hostVerifier(Buffer.from('unconfigured-host-key'))).toBe(false);
  });

  test('strict hostVerifier rejects when no fingerprint is configured', () => {
    const keyPath = path.join(env.tmpRoot, 'config-key5');
    fs.writeFileSync(keyPath, TEST_PRIVATE_KEY);
    process.env.LINBO_CLIENT_SSH_KEY = keyPath;
    process.env.SSH_STRICT_HOST_KEY = 'true';

    const mod = getModule();
    mod._testing._resetCache();
    const config = mod._testing.getConfig('10.0.0.2');

    expect(config.hostVerifier(Buffer.from('host-key'))).toBe(false);
  });

  test('strict hostVerifier accepts matching SHA256 fingerprint', () => {
    const keyPath = path.join(env.tmpRoot, 'config-key6');
    fs.writeFileSync(keyPath, TEST_PRIVATE_KEY);
    process.env.LINBO_CLIENT_SSH_KEY = keyPath;
    process.env.SSH_STRICT_HOST_KEY = 'true';

    const hostKey = Buffer.from('known-host-key');
    const fingerprint = 'SHA256:' + crypto.createHash('sha256').update(hostKey).digest('base64').replace(/=+$/, '');
    process.env.SSH_HOST_FINGERPRINTS = `10.0.0.3=${fingerprint}`;

    const mod = getModule();
    mod._testing._resetCache();
    const config = mod._testing.getConfig('10.0.0.3');

    expect(config.hostVerifier(hostKey)).toBe(true);
    expect(config.hostVerifier(Buffer.from('different-host-key'))).toBe(false);
  });

  test('pins configured host-key algorithm and cannot override privileged fields', () => {
    const keyPath = path.join(env.tmpRoot, 'config-key7');
    fs.writeFileSync(keyPath, TEST_PRIVATE_KEY);
    process.env.LINBO_CLIENT_SSH_KEY = keyPath;
    process.env.SSH_STRICT_HOST_KEY = 'true';
    process.env.SSH_HOST_FINGERPRINT = 'SHA256:test';
    process.env.SSH_HOST_KEY_ALGORITHM = 'ssh-ed25519';

    const mod = getModule();
    mod._testing._resetCache();
    const config = mod._testing.getConfig('10.0.0.7', {
      host: '203.0.113.1',
      username: 'someone',
      privateKey: Buffer.from('wrong'),
      hostVerifier: () => true,
      algorithms: { cipher: ['aes128-gcm'], serverHostKey: ['ssh-rsa'] },
    });

    expect(config.host).toBe('10.0.0.7');
    expect(config.username).toBe('root');
    expect(config.privateKey.toString()).toBe(TEST_PRIVATE_KEY);
    expect(config.algorithms.serverHostKey).toEqual(['ssh-ed25519']);
    expect(config.algorithms.cipher).toEqual(['aes128-gcm']);
  });

  test('rejects targets outside the configured client networks', () => {
    process.env.SSH_ALLOWED_CIDRS = '10.0.0.0/24';
    const mod = getModule();
    mod._testing._resetCache();
    expect(() => mod._testing.getConfig('192.168.1.10')).toThrow(/outside SSH_ALLOWED_CIDRS/);
  });
});

describe('getSshReadiness', () => {
  test('requires a fingerprint when strict host verification is enabled', () => {
    process.env.SSH_STRICT_HOST_KEY = 'true';
    delete process.env.SSH_HOST_FINGERPRINT;
    delete process.env.SSH_HOST_FINGERPRINTS;
    const mod = getModule();
    mod._testing._resetCache();
    expect(mod.getSshReadiness()).toEqual(expect.objectContaining({
      ready: false,
      keyLoaded: true,
      strictHostKey: true,
      fingerprintConfigured: false,
      fingerprintValid: false,
      algorithmValid: false,
    }));
  });

  test('accepts only a valid SHA256 fingerprint and supported pinned algorithm', () => {
    process.env.SSH_STRICT_HOST_KEY = 'true';
    process.env.SSH_HOST_FINGERPRINT = `SHA256:${'A'.repeat(43)}`;
    process.env.SSH_HOST_KEY_ALGORITHM = 'ssh-ed25519';
    const mod = getModule();
    mod._testing._resetCache();

    expect(mod.getSshReadiness()).toEqual(expect.objectContaining({
      ready: true,
      fingerprintConfigured: true,
      fingerprintValid: true,
      algorithmPinned: true,
      algorithmValid: true,
    }));
  });

  test.each([
    ['SHA256:not-a-digest', 'ssh-ed25519', false, true],
    [`SHA256:${'A'.repeat(43)}`, 'ssh-unknown', true, false],
  ])('rejects malformed strict SSH readiness configuration', (fingerprint, algorithm, fingerprintValid, algorithmValid) => {
    process.env.SSH_STRICT_HOST_KEY = 'true';
    process.env.SSH_HOST_FINGERPRINT = fingerprint;
    process.env.SSH_HOST_KEY_ALGORITHM = algorithm;
    const mod = getModule();
    mod._testing._resetCache();

    expect(mod.getSshReadiness()).toEqual(expect.objectContaining({
      ready: false,
      fingerprintValid,
      algorithmValid,
    }));
  });
});
