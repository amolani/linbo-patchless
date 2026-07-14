const fs = require('fs');
const path = require('path');
const { createTestEnv } = require('../helpers/setup');
const { listDirRecursive, countFiles, getDirSize, removeSymlinks, computeSetHash, generateManifest } = require('../../src/lib/driver-fs');

let env;
beforeEach(() => { env = createTestEnv(); });
afterEach(() => { env.cleanup(); });

describe('listDirRecursive', () => {
  test('returns empty array for empty directory', async () => {
    const dir = path.join(env.tmpRoot, 'empty');
    fs.mkdirSync(dir);
    const result = await listDirRecursive(dir);
    expect(result).toEqual([]);
  });

  test('lists files and directories', async () => {
    const dir = path.join(env.tmpRoot, 'mixed');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
    fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'world');

    const result = await listDirRecursive(dir);
    const names = result.map(r => r.path);
    expect(names).toContain('a.txt');
    expect(names).toContain('sub');
    expect(names).toContain('sub/b.txt');
  });

  test('includes correct sizes for files', async () => {
    const dir = path.join(env.tmpRoot, 'sized');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'data.bin'), Buffer.alloc(1024));

    const result = await listDirRecursive(dir);
    const file = result.find(r => r.name === 'data.bin');
    expect(file.size).toBe(1024);
    expect(file.isDirectory).toBe(false);
  });
});

describe('countFiles', () => {
  test('counts only files, not directories', async () => {
    const dir = path.join(env.tmpRoot, 'counttest');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.txt'), '');
    fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), '');
    fs.writeFileSync(path.join(dir, 'sub', 'c.txt'), '');

    expect(await countFiles(dir)).toBe(3);
  });

  test('returns 0 for empty directory', async () => {
    const dir = path.join(env.tmpRoot, 'emptycount');
    fs.mkdirSync(dir);
    expect(await countFiles(dir)).toBe(0);
  });

  test('returns 0 for non-existent directory', async () => {
    expect(await countFiles('/nonexistent/path')).toBe(0);
  });
});

describe('getDirSize', () => {
  test('sums file sizes', async () => {
    const dir = path.join(env.tmpRoot, 'sizetest');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(100));
    fs.writeFileSync(path.join(dir, 'b.bin'), Buffer.alloc(200));

    expect(await getDirSize(dir)).toBe(300);
  });

  test('includes nested files', async () => {
    const dir = path.join(env.tmpRoot, 'nestedsize');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(50));
    fs.writeFileSync(path.join(dir, 'sub', 'b.bin'), Buffer.alloc(50));

    expect(await getDirSize(dir)).toBe(100);
  });
});

describe('removeSymlinks', () => {
  test('removes symlinks but keeps regular files', async () => {
    const dir = path.join(env.tmpRoot, 'symlinktest');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'real.txt'), 'data');
    fs.writeFileSync(path.join(dir, 'target.txt'), 'target');
    fs.symlinkSync(path.join(dir, 'target.txt'), path.join(dir, 'link.txt'));

    await removeSymlinks(dir);

    expect(fs.existsSync(path.join(dir, 'real.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'target.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'link.txt'))).toBe(false);
  });

  test('removes symlinks in subdirectories', async () => {
    const dir = path.join(env.tmpRoot, 'deepsymlink');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sub', 'real.txt'), 'data');
    fs.symlinkSync('/tmp', path.join(dir, 'sub', 'evil'));

    await removeSymlinks(dir);

    expect(fs.existsSync(path.join(dir, 'sub', 'real.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'sub', 'evil'))).toBe(false);
  });
});

describe('computeSetHash', () => {
  test('returns consistent hash for same content', async () => {
    const dir = path.join(env.tmpRoot, 'hashtest');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'world');

    const hash1 = await computeSetHash(dir);
    const hash2 = await computeSetHash(dir);
    expect(hash1).toBe(hash2);
    expect(hash1).toMatch(/^[a-f0-9]{32}$/);
  });

  test('returns different hash for different content', async () => {
    const dir1 = path.join(env.tmpRoot, 'hash1');
    const dir2 = path.join(env.tmpRoot, 'hash2');
    fs.mkdirSync(dir1);
    fs.mkdirSync(dir2);
    fs.writeFileSync(path.join(dir1, 'a.txt'), 'hello');
    fs.writeFileSync(path.join(dir2, 'a.txt'), 'different');

    const hash1 = await computeSetHash(dir1);
    const hash2 = await computeSetHash(dir2);
    expect(hash1).not.toBe(hash2);
  });

  test('handles empty directory', async () => {
    const dir = path.join(env.tmpRoot, 'emptyhash');
    fs.mkdirSync(dir);
    const hash = await computeSetHash(dir);
    expect(hash).toMatch(/^[a-f0-9]{32}$/);
  });
});

describe('generateManifest', () => {
  test('generates manifest with driver sets', async () => {
    const profileDir = path.join(env.tmpRoot, 'manifest-profile');
    const driversDir = path.join(profileDir, 'drivers');
    fs.mkdirSync(path.join(driversDir, 'net'), { recursive: true });
    fs.mkdirSync(path.join(driversDir, 'audio'), { recursive: true });
    fs.writeFileSync(path.join(driversDir, 'net', 'e1000.inf'), 'net driver');
    fs.writeFileSync(path.join(driversDir, 'audio', 'hda.inf'), 'audio driver');

    const manifest = await generateManifest(profileDir, 'fakemaphash');
    expect(manifest.repoHash).toMatch(/^[a-f0-9]{32}$/);
    expect(manifest.mapHash).toBe('fakemaphash');
    expect(manifest.sets.net).toBeDefined();
    expect(manifest.sets.audio).toBeDefined();
    expect(manifest.sets.net.fileCount).toBe(1);
    expect(manifest.generatedAt).toBeDefined();

    // Check manifest file was written
    const manifestPath = path.join(profileDir, 'driver-manifest.json');
    expect(fs.existsSync(manifestPath)).toBe(true);
  });

  test('handles profile with no drivers dir', async () => {
    const profileDir = path.join(env.tmpRoot, 'no-drivers');
    fs.mkdirSync(profileDir, { recursive: true });

    const manifest = await generateManifest(profileDir, 'hash');
    expect(manifest.sets).toEqual({});
  });
});
