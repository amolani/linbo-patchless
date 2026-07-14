const fs = require('fs');
const path = require('path');
const { createTestEnv } = require('../helpers/setup');
const { atomicWrite, atomicWriteWithMd5, safeUnlink, forceSymlink } = require('../../src/lib/atomic-write');

let env;
beforeEach(() => { env = createTestEnv(); });
afterEach(() => { env.cleanup(); });

describe('atomicWrite', () => {
  test('writes file with correct content', async () => {
    const file = path.join(env.tmpRoot, 'test.txt');
    await atomicWrite(file, 'hello world');
    expect(fs.readFileSync(file, 'utf8')).toBe('hello world');
  });

  test('creates parent directories', async () => {
    const file = path.join(env.tmpRoot, 'deep', 'nested', 'file.txt');
    await atomicWrite(file, 'deep');
    expect(fs.readFileSync(file, 'utf8')).toBe('deep');
  });

  test('leaves no tmp files behind', async () => {
    const file = path.join(env.tmpRoot, 'clean.txt');
    await atomicWrite(file, 'data');
    const siblings = fs.readdirSync(env.tmpRoot);
    const tmpFiles = siblings.filter(f => f.includes('.tmp.'));
    expect(tmpFiles).toHaveLength(0);
  });

  test('overwrites existing file', async () => {
    const file = path.join(env.tmpRoot, 'overwrite.txt');
    await atomicWrite(file, 'v1');
    await atomicWrite(file, 'v2');
    expect(fs.readFileSync(file, 'utf8')).toBe('v2');
  });

  test('applies an explicit final mode', async () => {
    const file = path.join(env.tmpRoot, 'private.txt');
    await atomicWrite(file, 'secret', 0o640);
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
  });
});

describe('atomicWriteWithMd5', () => {
  test('writes file and md5 sidecar', async () => {
    const file = path.join(env.tmpRoot, 'hashed.txt');
    const hash = await atomicWriteWithMd5(file, 'test content');
    expect(fs.readFileSync(file, 'utf8')).toBe('test content');
    expect(fs.readFileSync(file + '.md5', 'utf8')).toBe(hash);
    expect(hash).toMatch(/^[a-f0-9]{32}$/);
  });
});

describe('safeUnlink', () => {
  test('deletes existing file', async () => {
    const file = path.join(env.tmpRoot, 'deleteme.txt');
    fs.writeFileSync(file, 'bye');
    await safeUnlink(file);
    expect(fs.existsSync(file)).toBe(false);
  });

  test('ignores non-existent file', async () => {
    await expect(safeUnlink(path.join(env.tmpRoot, 'ghost.txt'))).resolves.toBeUndefined();
  });
});

describe('forceSymlink', () => {
  test('creates symlink', async () => {
    const target = path.join(env.tmpRoot, 'target.txt');
    const link = path.join(env.tmpRoot, 'link.txt');
    fs.writeFileSync(target, 'data');
    await forceSymlink(target, link);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(link, 'utf8')).toBe('data');
  });

  test('replaces existing file with symlink', async () => {
    const target = path.join(env.tmpRoot, 'target2.txt');
    const link = path.join(env.tmpRoot, 'link2.txt');
    fs.writeFileSync(target, 'new');
    fs.writeFileSync(link, 'old');
    await forceSymlink(target, link);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });
});
