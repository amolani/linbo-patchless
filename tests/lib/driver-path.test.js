const fs = require('fs');
const path = require('path');
const { createTestEnv } = require('../helpers/setup');

let env;

beforeEach(() => {
  env = createTestEnv();
  jest.resetModules();
});
afterEach(() => { env.cleanup(); });

// Re-require after env + jest.resetModules so DRIVERS_BASE picks up the temp dir
function getModule() {
  return require('../../src/lib/driver-path');
}

describe('archiveMaxExtractedBytes', () => {
  test('defaults to 8 GiB and accepts lower whole-GiB limits', () => {
    const { archiveMaxExtractedBytes, MAX_ARCHIVE_EXTRACTED_BYTES } = getModule();
    expect(MAX_ARCHIVE_EXTRACTED_BYTES).toBe(8 * 1024 * 1024 * 1024);
    expect(archiveMaxExtractedBytes('4')).toBe(4 * 1024 * 1024 * 1024);
  });

  test.each(['0', '9', '1.5', 'unlimited'])('rejects unsafe limit value %p', value => {
    const { archiveMaxExtractedBytes } = getModule();
    expect(() => archiveMaxExtractedBytes(value))
      .toThrow(/PATCHLESS_ARCHIVE_MAX_EXTRACTED_GIB/);
  });
});

describe('sanitizeName', () => {
  test('accepts valid names', () => {
    const { sanitizeName } = getModule();
    expect(sanitizeName('Dell-Latitude-5520')).toBe('Dell-Latitude-5520');
    expect(sanitizeName('HP_ProBook_450')).toBe('HP_ProBook_450');
    expect(sanitizeName('a')).toBe('a');
    expect(sanitizeName('a'.repeat(100))).toBe('a'.repeat(100));
  });

  test('trims whitespace', () => {
    const { sanitizeName } = getModule();
    expect(sanitizeName('  MyProfile  ')).toBe('MyProfile');
  });

  test('rejects empty/null', () => {
    const { sanitizeName } = getModule();
    expect(() => sanitizeName('')).toThrow(/must not be empty/);
    expect(() => sanitizeName(null)).toThrow(/must not be empty/);
    expect(() => sanitizeName(undefined)).toThrow(/must not be empty/);
  });

  test('rejects names starting with non-alphanumeric', () => {
    const { sanitizeName } = getModule();
    expect(() => sanitizeName('.hidden')).toThrow();
    expect(() => sanitizeName('-dash')).toThrow();
    expect(() => sanitizeName('_under')).toThrow();
  });

  test('rejects traversal attempts', () => {
    const { sanitizeName } = getModule();
    expect(() => sanitizeName('..')).toThrow();
    expect(() => sanitizeName('../etc')).toThrow();
    expect(() => sanitizeName('foo/bar')).toThrow();
  });

  test('rejects names over 100 chars', () => {
    const { sanitizeName } = getModule();
    expect(() => sanitizeName('a'.repeat(101))).toThrow();
  });

  test('rejects special characters', () => {
    const { sanitizeName } = getModule();
    expect(() => sanitizeName('foo bar')).toThrow();
    expect(() => sanitizeName('foo;bar')).toThrow();
    expect(() => sanitizeName('foo&bar')).toThrow();
  });

  test('error has statusCode 400', () => {
    const { sanitizeName } = getModule();
    try { sanitizeName(''); } catch (e) {
      expect(e.statusCode).toBe(400);
    }
  });
});

describe('sanitizeRelativePath', () => {
  test('accepts valid relative paths', () => {
    const { sanitizeRelativePath } = getModule();
    expect(sanitizeRelativePath('drivers/net/e1000.inf')).toBe('drivers/net/e1000.inf');
    expect(sanitizeRelativePath('file.txt')).toBe('file.txt');
  });

  test('normalizes multiple slashes', () => {
    const { sanitizeRelativePath } = getModule();
    expect(sanitizeRelativePath('a//b///c')).toBe('a/b/c');
  });

  test('strips trailing slash', () => {
    const { sanitizeRelativePath } = getModule();
    expect(sanitizeRelativePath('a/b/')).toBe('a/b');
  });

  test('rejects empty/null', () => {
    const { sanitizeRelativePath } = getModule();
    expect(() => sanitizeRelativePath('')).toThrow(/must not be empty/);
    expect(() => sanitizeRelativePath('   ')).toThrow(/must not be empty/);
    expect(() => sanitizeRelativePath(null)).toThrow();
  });

  test('rejects absolute paths', () => {
    const { sanitizeRelativePath } = getModule();
    expect(() => sanitizeRelativePath('/etc/passwd')).toThrow(/Absolute/);
  });

  test('rejects backslashes', () => {
    const { sanitizeRelativePath } = getModule();
    expect(() => sanitizeRelativePath('foo\\bar')).toThrow(/Backslash/);
  });

  test('rejects NUL bytes', () => {
    const { sanitizeRelativePath } = getModule();
    expect(() => sanitizeRelativePath('foo\0bar')).toThrow(/NUL/);
  });

  test.each(['foo\nbar.inf', 'foo\rbar.inf', 'foo\tbar.inf', 'foo\u007fbar.inf'])(
    'rejects control characters in paths: %p',
    value => {
      const { sanitizeRelativePath } = getModule();
      expect(() => sanitizeRelativePath(value)).toThrow(/Control characters/);
    }
  );

  test('rejects .. traversal', () => {
    const { sanitizeRelativePath } = getModule();
    expect(() => sanitizeRelativePath('..')).toThrow(/traversal/);
    expect(() => sanitizeRelativePath('foo/../bar')).toThrow(/traversal/);
    expect(() => sanitizeRelativePath('../../../etc/passwd')).toThrow(/traversal/);
  });

  test.each([
    'driver<old>.inf',
    'driver>new.inf',
    'driver:name.inf',
    'driver"name.inf',
    'driver|name.inf',
    'driver?.inf',
    'driver*.inf',
  ])('rejects Windows-invalid characters: %s', value => {
    const { sanitizeRelativePath } = getModule();
    expect(() => sanitizeRelativePath(value)).toThrow(/Windows-invalid/);
  });

  test.each(['folder./driver.inf', 'folder /driver.inf', 'driver.inf '])(
    'rejects Windows path segments ending in dot or space: %p',
    value => {
      const { sanitizeRelativePath } = getModule();
      expect(() => sanitizeRelativePath(value)).toThrow(/dot or space|whitespace/);
    }
  );

  test.each(['CON', 'con.txt', 'PRN.inf', 'AUX', 'nul.sys', 'COM1', 'com9.dll', 'LPT1.cat', 'lpt9'])(
    'rejects reserved Windows device names: %s',
    value => {
      const { sanitizeRelativePath } = getModule();
      expect(() => sanitizeRelativePath(`drivers/${value}`)).toThrow(/Reserved Windows device/);
    }
  );

  test('rejects dot segments and excessive segment length, path length, and depth', () => {
    const { sanitizeRelativePath } = getModule();
    expect(() => sanitizeRelativePath('drivers/./driver.inf')).toThrow(/traversal/);
    expect(() => sanitizeRelativePath(`${'a'.repeat(256)}.inf`)).toThrow(/segment exceeds/);
    expect(() => sanitizeRelativePath(Array(5).fill('a'.repeat(250)).join('/'))).toThrow(/Path exceeds 1024 bytes/);
    expect(() => sanitizeRelativePath(Array(65).fill('a').join('/'))).toThrow(/exceeds 64 segments/);
  });

  test('error has statusCode 400', () => {
    const { sanitizeRelativePath } = getModule();
    try { sanitizeRelativePath('..'); } catch (e) {
      expect(e.statusCode).toBe(400);
    }
  });
});

describe('resolveAndValidate', () => {
  test('resolves valid path within base', async () => {
    const mod = getModule();
    const result = await mod.resolveAndValidate('myprofile', 'file.txt');
    expect(result).toContain('myprofile');
    expect(result).toContain('file.txt');
    // Module's DRIVERS_BASE matches env
    expect(result.startsWith(path.resolve(mod.DRIVERS_BASE))).toBe(true);
  });

  test('rejects traversal via ..', async () => {
    const mod = getModule();
    await expect(mod.resolveAndValidate('..', 'etc', 'passwd'))
      .rejects.toThrow(/traversal/i);
  });

  test('rejects symlink escape when realpath resolves outside base', async () => {
    const mod = getModule();
    // Create a profile dir with a symlink pointing outside the drivers base
    const profileDir = path.join(mod.DRIVERS_BASE, 'evil');
    fs.mkdirSync(profileDir, { recursive: true });

    // Create a target outside drivers base
    const outsideDir = path.join(env.tmpRoot, 'outside-target');
    fs.mkdirSync(outsideDir);

    fs.symlinkSync(outsideDir, path.join(profileDir, 'escape'));

    await expect(mod.resolveAndValidate('evil', 'escape'))
      .rejects.toThrow(/outside|traversal/i);
  });

  test('rejects an outside symlink parent when the upload target does not exist yet', async () => {
    const mod = getModule();
    const profileDir = path.join(mod.DRIVERS_BASE, 'evil-new-file');
    const outsideDir = path.join(env.tmpRoot, 'outside-new-file');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(outsideDir);
    fs.symlinkSync(outsideDir, path.join(profileDir, 'redirect'));

    // The final file is deliberately absent. A direct realpath(finalFile) call
    // returns ENOENT and used to miss the existing symlink in its parent.
    await expect(mod.resolveAndValidate('evil-new-file', 'redirect', 'new-driver.inf'))
      .rejects.toThrow(/outside|symlink/i);
    expect(fs.existsSync(path.join(outsideDir, 'new-driver.inf'))).toBe(false);
  });

  test('rejects a broken symlink parent for a new target', async () => {
    const mod = getModule();
    const profileDir = path.join(mod.DRIVERS_BASE, 'broken-link');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.symlinkSync(path.join(env.tmpRoot, 'missing-outside'), path.join(profileDir, 'redirect'));

    await expect(mod.resolveAndValidate('broken-link', 'redirect', 'new-driver.inf'))
      .rejects.toThrow(/broken symlink/i);
  });

  test('works for non-existent paths (new uploads)', async () => {
    const mod = getModule();
    const result = await mod.resolveAndValidate('newprofile', 'subdir', 'driver.inf');
    expect(result).toContain('newprofile');
  });
});
