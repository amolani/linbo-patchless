const fs = require('fs');
const path = require('path');
const { createTestEnv } = require('../helpers/setup');

let env;

beforeEach(() => {
  env = createTestEnv();
  delete process.env.SEVEN_ZIP_BIN;
  jest.resetModules();
});
afterEach(() => {
  delete process.env.SEVEN_ZIP_BIN;
  env.cleanup();
});

function getModule() {
  return require('../../src/services/drivers.service');
}

function createZip(filename, entries) {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  for (const [entryName, content] of Object.entries(entries)) {
    zip.addFile(entryName, Buffer.from(content));
  }
  const archivePath = path.join(env.tmpRoot, filename);
  zip.writeZip(archivePath);
  return archivePath;
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    require('child_process').execFile(command, args, options, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function profileRsyncScript(profileDir) {
  return `#!/bin/sh
SOURCE=""
for ARG in "$@"; do
  case "$ARG" in
    *::linbo/drivers/*) SOURCE="$ARG" ;;
  esac
done
for TARGET do :; done
case "$SOURCE" in
  */match.conf)
    mkdir -p "$(dirname "$TARGET")"
    /bin/cp "${profileDir}/match.conf" "$TARGET"
    ;;
  *)
    mkdir -p "$TARGET"
    /bin/cp -a "${profileDir}/." "$TARGET/"
    ;;
esac
`;
}

// =============================================================================
// parseMatchConf — pure function
// =============================================================================

describe('parseMatchConf', () => {
  test('parses basic vendor and product', () => {
    const { parseMatchConf } = getModule();
    const result = parseMatchConf('[match]\nvendor = Dell Inc.\nproduct = Latitude 5520\n');
    expect(result.vendor).toBe('Dell Inc.');
    expect(result.products).toEqual(['Latitude 5520']);
  });

  test('parses multiple products', () => {
    const { parseMatchConf } = getModule();
    const result = parseMatchConf('[match]\nvendor = HP\nproduct = ProBook 450\nproduct = ProBook 455\n');
    expect(result.vendor).toBe('HP');
    expect(result.products).toEqual(['ProBook 450', 'ProBook 455']);
  });

  test('ignores comments and empty lines', () => {
    const { parseMatchConf } = getModule();
    const result = parseMatchConf('# Comment\n\n[match]\n# vendor comment\nvendor = Lenovo\nproduct = ThinkPad\n');
    expect(result.vendor).toBe('Lenovo');
    expect(result.products).toEqual(['ThinkPad']);
  });

  test('ignores keys outside [match] section', () => {
    const { parseMatchConf } = getModule();
    const result = parseMatchConf('[other]\nvendor = Outside\n[match]\nvendor = Inside\n');
    expect(result.vendor).toBe('Inside');
  });

  test('returns empty for no [match] section', () => {
    const { parseMatchConf } = getModule();
    const result = parseMatchConf('vendor = NoSection\nproduct = NoSection\n');
    expect(result.vendor).toBe('');
    expect(result.products).toEqual([]);
  });

  test('returns empty for empty input', () => {
    const { parseMatchConf } = getModule();
    const result = parseMatchConf('');
    expect(result.vendor).toBe('');
    expect(result.products).toEqual([]);
  });

  test('reports lines without = as malformed match entries', () => {
    const { parseMatchConf } = getModule();
    const result = parseMatchConf('[match]\njust a line\nvendor = Works\n');
    expect(result.vendor).toBe('Works');
    expect(result.malformedEntries).toEqual(['just a line']);
  });

  test('reports unsupported keys inside [match]', () => {
    const { parseMatchConf } = getModule();
    const result = parseMatchConf('[match]\nvendor = Dell\nprodcut = Latitude\n');
    expect(result.vendor).toBe('Dell');
    expect(result.unsupportedKeys).toEqual(['prodcut']);
  });

  test('reports duplicate vendor entries while retaining the last parsed value', () => {
    const { parseMatchConf } = getModule();
    const result = parseMatchConf('[match]\nvendor = Dell\nvendor = LENOVO\n');
    expect(result.vendor).toBe('LENOVO');
    expect(result.duplicateVendor).toBe(true);
  });

  test('accepts hash and semicolon comment lines', () => {
    const { parseMatchConf } = getModule();
    const result = parseMatchConf(
      '[match]\n# generated profile\n; administrator note\nvendor = Dell\nproduct = Latitude\n'
    );
    expect(result).toMatchObject({
      vendor: 'Dell',
      products: ['Latitude'],
      unsupportedKeys: [],
      malformedEntries: [],
    });
  });

  test('handles case-insensitive section name', () => {
    const { parseMatchConf } = getModule();
    const result = parseMatchConf('[Match]\nvendor = CaseTest\n');
    expect(result.vendor).toBe('CaseTest');
  });

  test('stops reading when new section starts', () => {
    const { parseMatchConf } = getModule();
    const result = parseMatchConf('[match]\nvendor = First\n[other]\nvendor = Second\n');
    expect(result.vendor).toBe('First');
  });
});

describe('createProfileFromDmi', () => {
  test('creates match.conf atomically with normalized DMI values and mode 0644', async () => {
    const { createProfileFromDmi } = getModule();

    const result = await createProfileFromDmi('  Dell Inc.  ', ' Latitude 5520 ');
    const profileDir = path.join(env.driversBase, result.folder);
    const matchConfPath = path.join(profileDir, 'match.conf');

    expect(result).toEqual({
      created: true,
      folder: 'Dell_Inc._Latitude_5520',
      vendor: 'Dell Inc.',
      product: 'Latitude 5520',
    });
    expect(fs.readFileSync(matchConfPath, 'utf8')).toContain('vendor = Dell Inc.');
    expect(fs.readFileSync(matchConfPath, 'utf8')).toContain('product = Latitude 5520');
    expect(fs.statSync(matchConfPath).mode & 0o777).toBe(0o644);
    expect(fs.readdirSync(profileDir).filter(name => name.startsWith('match.conf.tmp.'))).toEqual([]);
  });

  test('is idempotent when the DMI-derived profile already exists', async () => {
    const { createProfileFromDmi } = getModule();
    const first = await createProfileFromDmi('Lenovo', 'ThinkPad T14');
    const matchConfPath = path.join(env.driversBase, first.folder, 'match.conf');
    const original = fs.readFileSync(matchConfPath, 'utf8');

    const second = await createProfileFromDmi('Lenovo', 'ThinkPad T14');

    expect(second).toEqual({ ...first, created: false });
    expect(fs.readFileSync(matchConfPath, 'utf8')).toBe(original);
  });

  test('uses a stable SHA-256 suffix when punctuation sanitizing collides', async () => {
    const { createProfileFromDmi } = getModule();
    const first = await createProfileFromDmi('Acme+', 'Model #1');
    const second = await createProfileFromDmi('Acme#', 'Model +1');

    expect(first.folder).toBe('Acme_Model_1');
    expect(second.folder).toMatch(/^Acme_Model_1-[a-f0-9]{64}$/);
    expect(second.folder.length).toBeLessThanOrEqual(100);
    expect(second.folder).not.toBe(first.folder);
    expect(fs.readFileSync(path.join(env.driversBase, second.folder, 'match.conf'), 'utf8'))
      .toContain('vendor = Acme#');

    await expect(createProfileFromDmi('Acme#', 'Model +1')).resolves.toEqual({
      ...second,
      created: false,
    });

    fs.rmSync(path.join(env.driversBase, first.folder), { recursive: true });
    await expect(createProfileFromDmi('Acme#', 'Model +1')).resolves.toEqual({
      ...second,
      created: false,
    });
    expect(fs.existsSync(path.join(env.driversBase, first.folder))).toBe(false);
  });

  test('uses distinct stable folders when the legacy 80-character truncation collides', async () => {
    const { createProfileFromDmi } = getModule();
    const vendor = 'V'.repeat(75);
    const first = await createProfileFromDmi(vendor, 'SamePrefix-One');
    const second = await createProfileFromDmi(vendor, 'SamePrefix-Two');

    expect(first.folder).toHaveLength(80);
    expect(second.folder).toMatch(new RegExp(`^${'V'.repeat(35)}-[a-f0-9]{64}$`));
    expect(second.folder).not.toBe(first.folder);
    expect(fs.readFileSync(path.join(env.driversBase, first.folder, 'match.conf'), 'utf8'))
      .toContain('product = SamePrefix-One');
    expect(fs.readFileSync(path.join(env.driversBase, second.folder, 'match.conf'), 'utf8'))
      .toContain('product = SamePrefix-Two');
  });

  test('never treats an occupied hashed folder with different match.conf content as idempotent', async () => {
    const { createProfileFromDmi } = getModule();
    await createProfileFromDmi('Collision+', 'Model');
    const hashed = await createProfileFromDmi('Collision#', 'Model');
    fs.writeFileSync(
      path.join(env.driversBase, hashed.folder, 'match.conf'),
      '[match]\nvendor = Different\nproduct = Hardware\n'
    );

    await expect(createProfileFromDmi('Collision#', 'Model'))
      .rejects.toMatchObject({ statusCode: 409 });
  });

  test('uses a hashed legal folder when DMI punctuation yields no legal legacy name', async () => {
    const { createProfileFromDmi } = getModule();
    const result = await createProfileFromDmi('+++', '###');

    expect(result.folder).toMatch(/^profile-[a-f0-9]{64}$/);
    expect(fs.existsSync(path.join(env.driversBase, result.folder, 'match.conf'))).toBe(true);
  });

  test.each([
    ['', 'Product'],
    ['Vendor', ''],
    ['Vendor`id`', 'Product'],
    ['Vendor', 'Product$(id)'],
  ])('rejects invalid direct DMI values (%s / %s)', async (vendor, product) => {
    const { createProfileFromDmi } = getModule();
    await expect(createProfileFromDmi(vendor, product)).rejects.toMatchObject({ statusCode: 400 });
  });

});

// =============================================================================
// readImageConf — file-based
// =============================================================================

describe('readImageConf', () => {
  test('reads image name from image.conf', async () => {
    const { readImageConf } = getModule();
    const profileDir = path.join(env.driversBase, 'TestProfile');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'image.conf'), '# comment\nimage = win10-PC\n');

    const result = await readImageConf('TestProfile');
    expect(result).toBe('win10-PC');
  });

  test('returns null for missing image.conf', async () => {
    const { readImageConf } = getModule();
    fs.mkdirSync(path.join(env.driversBase, 'NoImage'), { recursive: true });

    const result = await readImageConf('NoImage');
    expect(result).toBeNull();
  });

  test('returns null for empty image.conf', async () => {
    const { readImageConf } = getModule();
    const profileDir = path.join(env.driversBase, 'EmptyConf');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'image.conf'), '# only comments\n');

    const result = await readImageConf('EmptyConf');
    expect(result).toBeNull();
  });

  test('ignores comment lines', async () => {
    const { readImageConf } = getModule();
    const profileDir = path.join(env.driversBase, 'CommentsConf');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'image.conf'), '# image = wrong\nimage = right\n');

    const result = await readImageConf('CommentsConf');
    expect(result).toBe('right');
  });
});

// =============================================================================
// listProfiles — file-based
// =============================================================================

describe('listProfiles', () => {
  test('returns empty array for empty directory', async () => {
    const { listProfiles } = getModule();
    const result = await listProfiles();
    expect(result).toEqual([]);
  });

  test('lists profiles with match.conf', async () => {
    const { listProfiles } = getModule();
    const p1 = path.join(env.driversBase, 'Dell-5520');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, 'match.conf'), '[match]\nvendor=Dell\nproduct=5520\n');

    const result = await listProfiles();
    expect(result.length).toBe(1);
    expect(result[0].name || result[0].folder).toBe('Dell-5520');
    expect(result[0].vendor).toBe('Dell');
  });

  test('skips directories without match.conf', async () => {
    const { listProfiles } = getModule();
    fs.mkdirSync(path.join(env.driversBase, 'NoConf'), { recursive: true });
    fs.mkdirSync(path.join(env.driversBase, 'WithConf'), { recursive: true });
    fs.writeFileSync(path.join(env.driversBase, 'WithConf', 'match.conf'), '[match]\nvendor=Test\n');

    const result = await listProfiles();
    expect(result.length).toBe(1);
    expect(result[0].name || result[0].folder).toBe('WithConf');
  });
});

// =============================================================================
// listAvailableImages — file-based
// =============================================================================

describe('listAvailableImages', () => {
  test('returns empty for empty images dir', async () => {
    const { listAvailableImages } = getModule();
    const result = await listAvailableImages();
    expect(result).toEqual([]);
  });

  test('finds complete qcow2 base images and ignores qdiff-only directories', async () => {
    const { listAvailableImages } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'win10');
    const qdiffDir = path.join(env.linboDir, 'images', 'win11');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.mkdirSync(qdiffDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'win10.qcow2'), '');
    fs.writeFileSync(path.join(qdiffDir, 'win11.qdiff'), '');

    const result = await listAvailableImages();
    expect(result).toEqual([{ name: 'win10', filename: 'win10.qcow2' }]);
  });

  test('skips directories without supported LINBO image files', async () => {
    const { listAvailableImages } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'noimage');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'readme.txt'), '');

    const result = await listAvailableImages();
    expect(result).toEqual([]);
  });

  test('requires the image filename basename to match its directory', async () => {
    const { listAvailableImages } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'expected-name');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'different-name.qcow2'), '');

    const result = await listAvailableImages();
    expect(result).not.toContainEqual(expect.objectContaining({ name: 'expected-name' }));
  });

  test('skips dotted image basenames even when a matching qcow2 exists', async () => {
    const { listAvailableImages } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'win.11');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'win.11.qcow2'), '');

    await expect(listAvailableImages()).resolves.toEqual([]);
  });

  test('skips tmp and backups directories', async () => {
    const { listAvailableImages } = getModule();
    const tmpDir = path.join(env.linboDir, 'images', 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'temp.qcow2'), '');

    const result = await listAvailableImages();
    expect(result).toEqual([]);
  });
});

// =============================================================================
// CRUD operations — file-based
// =============================================================================

describe('getMatchConf', () => {
  test('reads and parses match.conf', async () => {
    const { getMatchConf } = getModule();
    const profileDir = path.join(env.driversBase, 'ReadTest');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor = ASUS\nproduct = X515\n');

    const result = await getMatchConf('ReadTest');
    expect(result.vendor).toBe('ASUS');
    expect(result.products).toEqual(['X515']);
    expect(result.raw).toContain('[match]');
  });

  test('throws 404 for non-existent profile', async () => {
    const { getMatchConf } = getModule();
    await expect(getMatchConf('NonExistent')).rejects.toMatchObject({ statusCode: 404 });
  });

  test('throws 400 for invalid name', async () => {
    const { getMatchConf } = getModule();
    await expect(getMatchConf('.invalid')).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('updateMatchConf', () => {
  test('writes new match.conf content', async () => {
    const { updateMatchConf } = getModule();
    const profileDir = path.join(env.driversBase, 'UpdateTest');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Old\n');

    const newContent = '[match]\nvendor = New Corp\nproduct = NewModel\n';
    await updateMatchConf('UpdateTest', newContent);

    const written = fs.readFileSync(path.join(profileDir, 'match.conf'), 'utf8');
    expect(written).toBe(newContent);
  });

  test('throws 404 for non-existent profile directory', async () => {
    const { updateMatchConf } = getModule();
    await expect(updateMatchConf('Ghost', '[match]\nvendor=Test\n'))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  test('throws 404 for directories without match.conf', async () => {
    const { updateMatchConf } = getModule();
    const profileDir = path.join(env.driversBase, 'NotAProfile');
    fs.mkdirSync(profileDir, { recursive: true });

    await expect(updateMatchConf('NotAProfile', '[match]\nvendor=Test\n'))
      .rejects.toMatchObject({ statusCode: 404 });
    expect(fs.existsSync(path.join(profileDir, 'match.conf'))).toBe(false);
  });

  test('rejects shell injection in vendor via backticks', async () => {
    const { updateMatchConf } = getModule();
    const profileDir = path.join(env.driversBase, 'InjectTest');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Safe\n');

    await expect(updateMatchConf('InjectTest', '[match]\nvendor=Dell`id`\n'))
      .rejects.toMatchObject({ statusCode: 400 });
  });

  test('rejects shell injection in product via $()', async () => {
    const { updateMatchConf } = getModule();
    const profileDir = path.join(env.driversBase, 'InjectTest2');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Dell\n');

    await expect(updateMatchConf('InjectTest2', '[match]\nvendor=Dell\nproduct=$(whoami)\n'))
      .rejects.toMatchObject({ statusCode: 400 });
  });

  test('rejects semicolons in vendor', async () => {
    const { updateMatchConf } = getModule();
    const profileDir = path.join(env.driversBase, 'SemicolonTest');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Safe\n');

    await expect(updateMatchConf('SemicolonTest', '[match]\nvendor=Dell; rm -rf /\n'))
      .rejects.toMatchObject({ statusCode: 400 });
  });

  test.each([
    ['missing match section', 'vendor=Dell\nproduct=Latitude\n'],
    ['misspelled match section', '[math]\nvendor=Dell\nproduct=Latitude\n'],
    ['missing vendor key', '[match]\nproduct=Latitude\n'],
    ['empty vendor', '[match]\nvendor=\nproduct=Latitude\n'],
  ])('rejects %s instead of turning it into a wildcard', async (_label, content) => {
    const { updateMatchConf } = getModule();
    const profileDir = path.join(env.driversBase, 'MalformedMatch');
    fs.mkdirSync(profileDir, { recursive: true });
    const original = '[match]\nvendor=Safe\n';
    fs.writeFileSync(path.join(profileDir, 'match.conf'), original);

    await expect(updateMatchConf('MalformedMatch', content))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(fs.readFileSync(path.join(profileDir, 'match.conf'), 'utf8')).toBe(original);
  });

  test.each([
    ['prodcut', '[match]\nvendor=Dell\nprodcut=Latitude 5520\n'],
    ['serial', '[match]\nvendor=Dell\nproduct=Latitude 5520\nserial=ABC123\n'],
    ['products', '[MATCH]\nVENDOR=Dell\nPRODUCTS=Latitude 5520\n'],
  ])('rejects unknown key %s inside [match] and preserves the active config', async (_key, content) => {
    const { updateMatchConf } = getModule();
    const profileDir = path.join(env.driversBase, 'UnknownMatchKey');
    fs.mkdirSync(profileDir, { recursive: true });
    const original = '[match]\nvendor=Safe Vendor\nproduct=Safe Model\n';
    fs.writeFileSync(path.join(profileDir, 'match.conf'), original);

    await expect(updateMatchConf('UnknownMatchKey', content))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(fs.readFileSync(path.join(profileDir, 'match.conf'), 'utf8')).toBe(original);
  });

  test('rejects duplicate vendor entries and preserves the active config', async () => {
    const { updateMatchConf } = getModule();
    const profileDir = path.join(env.driversBase, 'DuplicateVendor');
    fs.mkdirSync(profileDir, { recursive: true });
    const original = '[match]\nvendor=Safe Vendor\nproduct=Safe Model\n';
    fs.writeFileSync(path.join(profileDir, 'match.conf'), original);

    await expect(updateMatchConf(
      'DuplicateVendor',
      '[match]\nvendor=Bad|Value\nvendor=LENOVO\nproduct=21L4S00P00\n'
    )).rejects.toMatchObject({ statusCode: 400 });
    expect(fs.readFileSync(path.join(profileDir, 'match.conf'), 'utf8')).toBe(original);
  });

  test('accepts uppercase keys and an explicit wildcard', async () => {
    const { updateMatchConf } = getModule();
    const profileDir = path.join(env.driversBase, 'ExplicitWildcard');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Safe\n');

    const result = await updateMatchConf(
      'ExplicitWildcard',
      '[MATCH]\nVENDOR = *\nPRODUCT = *\n',
    );
    expect(result.vendor).toBe('*');
    expect(result.products).toEqual(['*']);
  });

  test('rejects malformed non-assignment lines inside [match] and preserves the active config', async () => {
    const { updateMatchConf } = getModule();
    const profileDir = path.join(env.driversBase, 'NewlineTest');
    fs.mkdirSync(profileDir, { recursive: true });
    const original = '[match]\nvendor=Safe\n';
    fs.writeFileSync(path.join(profileDir, 'match.conf'), original);

    await expect(updateMatchConf('NewlineTest', '[match]\nvendor=Dell\nproduct=Model\necho pwned\n'))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(fs.readFileSync(path.join(profileDir, 'match.conf'), 'utf8')).toBe(original);
  });

  test('accepts legitimate hardware names', async () => {
    const { updateMatchConf } = getModule();
    const profileDir = path.join(env.driversBase, 'LegitTest');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Old\n');

    // Real-world vendor/product names
    const content = '[match]\nvendor = Micro-Star International Co., Ltd.\nproduct = MS-7C91\n';
    const result = await updateMatchConf('LegitTest', content);
    expect(result.vendor).toBe('Micro-Star International Co., Ltd.');
  });
});

describe('uploadFile', () => {
  test('uploads file to profile', async () => {
    const { uploadFile } = getModule();
    const profileDir = path.join(env.driversBase, 'UploadSvc');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');

    await uploadFile('UploadSvc', 'driver.inf', Buffer.from('driver data'));
    expect(fs.readFileSync(path.join(profileDir, 'driver.inf'), 'utf8')).toBe('driver data');
  });

  test('creates subdirectories for nested paths', async () => {
    const { uploadFile } = getModule();
    const profileDir = path.join(env.driversBase, 'NestedUpload');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');

    await uploadFile('NestedUpload', 'sub/dir/file.sys', Buffer.from('sys'));
    expect(fs.existsSync(path.join(profileDir, 'sub', 'dir', 'file.sys'))).toBe(true);
  });

  test('rejects case-insensitive aliases of an existing file but allows exact replacement', async () => {
    const { uploadFile } = getModule();
    const profileDir = path.join(env.driversBase, 'CaseAliasUpload');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    fs.writeFileSync(path.join(profileDir, 'Driver.INF'), 'original');

    await expect(uploadFile('CaseAliasUpload', 'driver.inf', Buffer.from('alias')))
      .rejects.toMatchObject({ statusCode: 409, code: 'WINDOWS_PATH_COLLISION' });
    expect(fs.readFileSync(path.join(profileDir, 'Driver.INF'), 'utf8')).toBe('original');

    await uploadFile('CaseAliasUpload', 'Driver.INF', Buffer.from('replacement'));
    expect(fs.readFileSync(path.join(profileDir, 'Driver.INF'), 'utf8')).toBe('replacement');
  });

  test('rejects case-insensitive aliases in existing parent directories', async () => {
    const { uploadFile } = getModule();
    const profileDir = path.join(env.driversBase, 'CaseParentUpload');
    fs.mkdirSync(path.join(profileDir, 'Network'), { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');

    await expect(uploadFile('CaseParentUpload', 'network/driver.inf', Buffer.from('alias')))
      .rejects.toMatchObject({ statusCode: 409, code: 'WINDOWS_PATH_COLLISION' });
    expect(fs.existsSync(path.join(profileDir, 'network'))).toBe(false);
  });

  test('rejects upload into directories without match.conf', async () => {
    const { uploadFile } = getModule();
    const profileDir = path.join(env.driversBase, 'CacheDir');
    fs.mkdirSync(profileDir, { recursive: true });

    await expect(uploadFile('CacheDir', 'driver.inf', Buffer.from('driver')))
      .rejects.toMatchObject({ statusCode: 404 });
    expect(fs.existsSync(path.join(profileDir, 'driver.inf'))).toBe(false);
  });

  test.each([
    'match.conf',
    'IMAGE.CONF',
    '.extracting',
    'nested/driver-map.json',
    'nested/driver-manifest.json',
  ])('rejects upload to protected profile path %s', async protectedPath => {
    const { uploadFile } = getModule();
    const profileDir = path.join(env.driversBase, 'ProtectedUpload');
    fs.mkdirSync(profileDir, { recursive: true });
    const originalMatch = '[match]\nvendor=Original\n';
    fs.writeFileSync(path.join(profileDir, 'match.conf'), originalMatch);

    await expect(uploadFile('ProtectedUpload', protectedPath, Buffer.from('attacker data')))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(fs.readFileSync(path.join(profileDir, 'match.conf'), 'utf8')).toBe(originalMatch);
  });

  test('uploadFileFromPath cannot overwrite profile metadata', async () => {
    const { uploadFileFromPath } = getModule();
    const profileDir = path.join(env.driversBase, 'ProtectedPathUpload');
    const sourcePath = path.join(env.tmpRoot, 'incoming-upload');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');
    fs.writeFileSync(sourcePath, '[match]\nvendor=Attacker\n');

    await expect(uploadFileFromPath('ProtectedPathUpload', 'match.conf', sourcePath))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(fs.readFileSync(path.join(profileDir, 'match.conf'), 'utf8'))
      .toContain('vendor=Original');
  });

  test('uploadFileFromPath atomically installs a completed external upload', async () => {
    const { uploadFileFromPath } = getModule();
    const profileDir = path.join(env.driversBase, 'PathUpload');
    const sourcePath = path.join(env.tmpRoot, 'incoming-driver');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');
    fs.writeFileSync(sourcePath, 'complete driver payload');

    await uploadFileFromPath('PathUpload', 'driver.sys', sourcePath);

    expect(fs.readFileSync(path.join(profileDir, 'driver.sys'), 'utf8')).toBe('complete driver payload');
    expect(fs.statSync(path.join(profileDir, 'driver.sys')).mode & 0o777).toBe(0o644);
    expect(fs.readdirSync(env.driversBase).filter(name => name.startsWith('.upload-'))).toEqual([]);
  });

  test('uploadFileFromPath rejects case-insensitive aliases of existing paths', async () => {
    const { uploadFileFromPath } = getModule();
    const profileDir = path.join(env.driversBase, 'PathCaseAlias');
    const sourcePath = path.join(env.tmpRoot, 'incoming-case-alias');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');
    fs.writeFileSync(path.join(profileDir, 'Driver.SYS'), 'original');
    fs.writeFileSync(sourcePath, 'alias');

    await expect(uploadFileFromPath('PathCaseAlias', 'driver.sys', sourcePath))
      .rejects.toMatchObject({ statusCode: 409, code: 'WINDOWS_PATH_COLLISION' });
    expect(fs.readFileSync(path.join(profileDir, 'Driver.SYS'), 'utf8')).toBe('original');
  });
});

describe('deleteFile', () => {
  test('deletes existing file', async () => {
    const { deleteFile } = getModule();
    const profileDir = path.join(env.driversBase, 'DeleteFile');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    fs.writeFileSync(path.join(profileDir, 'removeme.txt'), 'bye');

    await deleteFile('DeleteFile', 'removeme.txt');
    expect(fs.existsSync(path.join(profileDir, 'removeme.txt'))).toBe(false);
  });

  test('throws 404 for non-existent file', async () => {
    const { deleteFile } = getModule();
    const profileDir = path.join(env.driversBase, 'DeleteMissing');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');

    await expect(deleteFile('DeleteMissing', 'ghost.txt')).rejects.toMatchObject({ statusCode: 404 });
  });

  test('rejects deletes in directories without match.conf', async () => {
    const { deleteFile } = getModule();
    const profileDir = path.join(env.driversBase, 'NotAProfileDelete');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'keep.txt'), 'data');

    await expect(deleteFile('NotAProfileDelete', 'keep.txt')).rejects.toMatchObject({ statusCode: 404 });
    expect(fs.existsSync(path.join(profileDir, 'keep.txt'))).toBe(true);
  });

  test('concurrent deletes of same file — second gets 404, no crash', async () => {
    const { deleteFile } = getModule();
    const profileDir = path.join(env.driversBase, 'ConcurrentDel');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    fs.writeFileSync(path.join(profileDir, 'shared.txt'), 'data');

    // Fire two deletes concurrently
    const results = await Promise.allSettled([
      deleteFile('ConcurrentDel', 'shared.txt'),
      deleteFile('ConcurrentDel', 'shared.txt'),
    ]);

    // One should succeed, one should get 404
    const statuses = results.map(r => r.status);
    expect(statuses).toContain('fulfilled');
    // The rejected one should be a proper 404, not a crash
    const rejected = results.find(r => r.status === 'rejected');
    if (rejected) {
      expect(rejected.reason.statusCode).toBe(404);
    }
  });
});

describe('deleteProfile', () => {
  test('deletes entire profile directory', async () => {
    const { deleteProfile } = getModule();
    const profileDir = path.join(env.driversBase, 'DeleteMe');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    fs.writeFileSync(path.join(profileDir, 'driver.inf'), 'data');

    await deleteProfile('DeleteMe');
    expect(fs.existsSync(profileDir)).toBe(false);
  });

  test('throws 404 for non-existent profile', async () => {
    const { deleteProfile } = getModule();
    await expect(deleteProfile('NonExistent')).rejects.toMatchObject({ statusCode: 404 });
  });

  test('does not delete directories without match.conf', async () => {
    const { deleteProfile } = getModule();
    const profileDir = path.join(env.driversBase, 'NotAProfileDir');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'cache.json'), '{}');

    await expect(deleteProfile('NotAProfileDir')).rejects.toMatchObject({ statusCode: 404 });
    expect(fs.existsSync(profileDir)).toBe(true);
  });

  test('reports deletion success and recovers a committed private quarantine after cleanup failure', async () => {
    const { deleteProfile, listProfiles, recoverInterruptedProfileDeletions } = getModule();
    const profileDir = path.join(env.driversBase, 'DeferredDelete');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    fs.writeFileSync(path.join(profileDir, 'driver.inf'), 'data');

    const nodeFs = require('fs');
    const originalRm = nodeFs.promises.rm.bind(nodeFs.promises);
    let failedOnce = false;
    const rmSpy = jest.spyOn(nodeFs.promises, 'rm').mockImplementation(async (target, options) => {
      if (!failedOnce && path.basename(target).startsWith('.delete-')) {
        failedOnce = true;
        throw Object.assign(new Error('simulated cleanup failure'), { code: 'EACCES' });
      }
      return originalRm(target, options);
    });

    let result;
    try {
      result = await deleteProfile('DeferredDelete');
    } finally {
      rmSpy.mockRestore();
    }

    expect(result).toEqual({ deleted: 'DeferredDelete', cleanupPending: true });
    expect(fs.existsSync(profileDir)).toBe(false);
    expect(await listProfiles()).toEqual([]);
    const quarantine = fs.readdirSync(env.driversBase).find(name => name.startsWith('.delete-DeferredDelete-'));
    expect(quarantine).toBeDefined();
    expect(fs.statSync(path.join(env.driversBase, quarantine)).mode & 0o777).toBe(0o700);

    const recovery = await recoverInterruptedProfileDeletions();
    expect(recovery).toEqual(expect.objectContaining({ restored: [], cleaned: ['DeferredDelete'], failed: [] }));
    expect(fs.readdirSync(env.driversBase).filter(name => name.startsWith('.delete-'))).toEqual([]);
  });

  test('restores a deletion interrupted before its commit journal', async () => {
    const { recoverInterruptedProfileDeletions } = getModule();
    const quarantine = path.join(
      env.driversBase,
      '.delete-InterruptedDelete-1700000000000-deadbeef'
    );
    fs.mkdirSync(quarantine, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(quarantine, 'match.conf'), '[match]\nvendor=Recovered\n');
    fs.writeFileSync(path.join(quarantine, 'driver.inf'), 'keep me');

    const recovery = await recoverInterruptedProfileDeletions();

    expect(recovery).toEqual({ restored: ['InterruptedDelete'], cleaned: [], failed: [] });
    const restored = path.join(env.driversBase, 'InterruptedDelete');
    expect(fs.readFileSync(path.join(restored, 'driver.inf'), 'utf8')).toBe('keep me');
    expect(fs.statSync(restored).mode & 0o777).toBe(0o755);
  });
});

describe('transactional profile and image mutations', () => {
  test('readImageConf propagates I/O failures instead of treating them as unassigned', async () => {
    const { readImageConf } = getModule();
    const imageConfPath = path.join(env.driversBase, 'ReadFailure', 'image.conf');
    const nodeFs = require('fs');
    const originalReadFile = nodeFs.promises.readFile.bind(nodeFs.promises);
    const readSpy = jest.spyOn(nodeFs.promises, 'readFile').mockImplementation(async (target, ...args) => {
      if (target === imageConfPath) {
        throw Object.assign(new Error('simulated read failure'), { code: 'EIO' });
      }
      return originalReadFile(target, ...args);
    });
    try {
      await expect(readImageConf('ReadFailure')).rejects.toMatchObject({ code: 'EIO' });
    } finally {
      readSpy.mockRestore();
    }
  });

  test('rolls back a new image assignment when hook replacement fails', async () => {
    const { setProfileImage } = getModule();
    const imageDir = path.join(env.linboDir, 'images', 'rollback-set');
    const hookPath = path.join(imageDir, 'rollback-set.driverpostsync');
    const profileDir = path.join(env.driversBase, 'RollbackSetProfile');
    fs.mkdirSync(imageDir, { recursive: true });
    fs.writeFileSync(path.join(imageDir, 'rollback-set.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');

    const nodeFs = require('fs');
    const originalRename = nodeFs.promises.rename.bind(nodeFs.promises);
    const renameSpy = jest.spyOn(nodeFs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (destination === hookPath && source.startsWith(hookPath + '.tmp.')) {
        throw Object.assign(new Error('simulated hook publish failure'), { code: 'EIO' });
      }
      return originalRename(source, destination);
    });

    try {
      await expect(setProfileImage('RollbackSetProfile', 'rollback-set'))
        .rejects.toThrow(/simulated hook publish failure/);
    } finally {
      renameSpy.mockRestore();
    }

    expect(fs.existsSync(path.join(profileDir, 'image.conf'))).toBe(false);
    expect(fs.existsSync(hookPath)).toBe(false);
  });

  test('repairs an assignment whose previous image has been deleted', async () => {
    const { setProfileImage } = getModule();
    const imageDir = path.join(env.linboDir, 'images', 'replacement-image');
    const profileDir = path.join(env.driversBase, 'MissingPreviousImage');
    fs.mkdirSync(imageDir, { recursive: true });
    fs.writeFileSync(path.join(imageDir, 'replacement-image.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    fs.writeFileSync(path.join(profileDir, 'image.conf'), 'image = deleted-image\n');

    await expect(setProfileImage('MissingPreviousImage', 'replacement-image'))
      .resolves.toEqual({ folder: 'MissingPreviousImage', image: 'replacement-image' });
    expect(fs.readFileSync(path.join(profileDir, 'image.conf'), 'utf8'))
      .toContain('image = replacement-image');
    expect(fs.readFileSync(
      path.join(imageDir, 'replacement-image.driverpostsync'),
      'utf8'
    )).toContain('DRIVERPOSTSYNC_PROFILES="MissingPreviousImage"');
  });

  test('removes a legacy dotted assignment without requiring its old hook', async () => {
    const { removeProfileImage } = getModule();
    const profileDir = path.join(env.driversBase, 'LegacyDottedAssignment');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    fs.writeFileSync(path.join(profileDir, 'image.conf'), 'image = legacy.win11\n');

    await expect(removeProfileImage('LegacyDottedAssignment'))
      .resolves.toEqual({ folder: 'LegacyDottedAssignment', image: null });
    expect(fs.existsSync(path.join(profileDir, 'image.conf'))).toBe(false);
  });

  test('deletes a profile whose assigned image no longer exists', async () => {
    const { deleteProfile } = getModule();
    const profileDir = path.join(env.driversBase, 'DeletedAssignedImage');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    fs.writeFileSync(path.join(profileDir, 'image.conf'), 'image = missing-image\n');

    await expect(deleteProfile('DeletedAssignedImage'))
      .resolves.toEqual({ deleted: 'DeletedAssignedImage' });
    expect(fs.existsSync(profileDir)).toBe(false);
  });

  test('restores image.conf and the old hook when assignment removal cannot publish', async () => {
    const { setProfileImage, removeProfileImage } = getModule();
    const imageDir = path.join(env.linboDir, 'images', 'rollback-remove');
    const hookPath = path.join(imageDir, 'rollback-remove.driverpostsync');
    const profileDir = path.join(env.driversBase, 'RollbackRemoveProfile');
    fs.mkdirSync(imageDir, { recursive: true });
    fs.writeFileSync(path.join(imageDir, 'rollback-remove.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    await setProfileImage('RollbackRemoveProfile', 'rollback-remove');
    const imageConfPath = path.join(profileDir, 'image.conf');
    const previousConf = fs.readFileSync(imageConfPath, 'utf8');
    const previousHook = fs.readFileSync(hookPath, 'utf8');

    const nodeFs = require('fs');
    const originalRename = nodeFs.promises.rename.bind(nodeFs.promises);
    const renameSpy = jest.spyOn(nodeFs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (destination === hookPath && source.startsWith(hookPath + '.tmp.')) {
        throw Object.assign(new Error('simulated tombstone publish failure'), { code: 'EIO' });
      }
      return originalRename(source, destination);
    });

    try {
      await expect(removeProfileImage('RollbackRemoveProfile'))
        .rejects.toThrow(/simulated tombstone publish failure/);
    } finally {
      renameSpy.mockRestore();
    }

    expect(fs.readFileSync(imageConfPath, 'utf8')).toBe(previousConf);
    expect(fs.readFileSync(hookPath, 'utf8')).toBe(previousHook);
  });

  test('does not report non-ENOENT image.conf unlink failures as success', async () => {
    const { setProfileImage, removeProfileImage } = getModule();
    const imageDir = path.join(env.linboDir, 'images', 'unlink-failure');
    const profileDir = path.join(env.driversBase, 'UnlinkFailureProfile');
    fs.mkdirSync(imageDir, { recursive: true });
    fs.writeFileSync(path.join(imageDir, 'unlink-failure.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    await setProfileImage('UnlinkFailureProfile', 'unlink-failure');
    const imageConfPath = path.join(profileDir, 'image.conf');

    const nodeFs = require('fs');
    const originalUnlink = nodeFs.promises.unlink.bind(nodeFs.promises);
    const unlinkSpy = jest.spyOn(nodeFs.promises, 'unlink').mockImplementation(async target => {
      if (target === imageConfPath) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return originalUnlink(target);
    });

    try {
      await expect(removeProfileImage('UnlinkFailureProfile'))
        .rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      unlinkSpy.mockRestore();
    }
    expect(fs.existsSync(imageConfPath)).toBe(true);
  });

  test('restores a quarantined profile when delete hook generation fails', async () => {
    const { setProfileImage, deleteProfile } = getModule();
    const imageDir = path.join(env.linboDir, 'images', 'rollback-delete');
    const hookPath = path.join(imageDir, 'rollback-delete.driverpostsync');
    const profileDir = path.join(env.driversBase, 'RollbackDeleteProfile');
    fs.mkdirSync(imageDir, { recursive: true });
    fs.writeFileSync(path.join(imageDir, 'rollback-delete.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    fs.writeFileSync(path.join(profileDir, 'driver.inf'), 'keep-me');
    await setProfileImage('RollbackDeleteProfile', 'rollback-delete');
    const previousHook = fs.readFileSync(hookPath, 'utf8');

    const nodeFs = require('fs');
    const originalRename = nodeFs.promises.rename.bind(nodeFs.promises);
    const renameSpy = jest.spyOn(nodeFs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (destination === hookPath && source.startsWith(hookPath + '.tmp.')) {
        throw Object.assign(new Error('simulated delete hook failure'), { code: 'EIO' });
      }
      return originalRename(source, destination);
    });

    try {
      await expect(deleteProfile('RollbackDeleteProfile'))
        .rejects.toThrow(/simulated delete hook failure/);
    } finally {
      renameSpy.mockRestore();
    }

    expect(fs.readFileSync(path.join(profileDir, 'driver.inf'), 'utf8')).toBe('keep-me');
    expect(fs.readFileSync(hookPath, 'utf8')).toBe(previousHook);
    expect(fs.readdirSync(env.driversBase).filter(name => name.startsWith('.delete-'))).toEqual([]);
  });

  test('serializes concurrent uploads and atomically commits the later request', async () => {
    const { uploadFile } = getModule();
    const profileDir = path.join(env.driversBase, 'SerializedUploads');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');

    const nodeFs = require('fs');
    const originalWriteFile = nodeFs.promises.writeFile.bind(nodeFs.promises);
    const writeSpy = jest.spyOn(nodeFs.promises, 'writeFile').mockImplementation(async (target, content, options) => {
      if (path.basename(target).startsWith('.upload-') && Buffer.isBuffer(content) && content.toString() === 'first') {
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      return originalWriteFile(target, content, options);
    });

    try {
      await Promise.all([
        uploadFile('SerializedUploads', 'driver.inf', Buffer.from('first')),
        uploadFile('SerializedUploads', 'driver.inf', Buffer.from('second')),
      ]);
    } finally {
      writeSpy.mockRestore();
    }

    expect(fs.readFileSync(path.join(profileDir, 'driver.inf'), 'utf8')).toBe('second');
    expect(fs.readdirSync(env.driversBase).filter(name => name.startsWith('.upload-'))).toEqual([]);
  });

  test('reconciles every qcow2 image and creates a missing zero-profile tombstone', async () => {
    const { reconcileAllPostsync } = getModule();
    for (const image of ['assigned-image', 'stale-image']) {
      const imageDir = path.join(env.linboDir, 'images', image);
      fs.mkdirSync(imageDir, { recursive: true });
      fs.writeFileSync(path.join(imageDir, `${image}.qcow2`), '');
    }
    const profileDir = path.join(env.driversBase, 'ReconcileProfile');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    fs.writeFileSync(path.join(profileDir, 'image.conf'), 'image = assigned-image\n');
    const result = await reconcileAllPostsync();

    expect(result).toEqual({ regenerated: ['assigned-image', 'stale-image'], failed: [] });
    expect(fs.readFileSync(
      path.join(env.linboDir, 'images', 'assigned-image', 'assigned-image.driverpostsync'),
      'utf8'
    )).toContain('DRIVERPOSTSYNC_PROFILES="ReconcileProfile"');
    expect(fs.readFileSync(
      path.join(env.linboDir, 'images', 'stale-image', 'stale-image.driverpostsync'),
      'utf8'
    )).toContain('driverpostsync tombstone');
  });
});

describe('listFiles', () => {
  test('lists files excluding match.conf', async () => {
    const { listFiles } = getModule();
    const profileDir = path.join(env.driversBase, 'ListFiles');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    fs.writeFileSync(path.join(profileDir, 'driver.inf'), 'driver');
    fs.writeFileSync(path.join(profileDir, 'driver.sys'), 'sys');

    const result = await listFiles('ListFiles');
    const names = result.map(f => f.name || f.path);
    expect(names).toContain('driver.inf');
    expect(names).toContain('driver.sys');
    // match.conf should be excluded
    expect(names).not.toContain('match.conf');
  });
});

describe('extractArchive', () => {
  test('stages a ZIP and merges it without changing profile metadata', async () => {
    const { extractArchive } = getModule();
    const profileDir = path.join(env.driversBase, 'ZipProfile');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');
    fs.writeFileSync(path.join(profileDir, 'image.conf'), 'image = win11\n');
    fs.writeFileSync(path.join(profileDir, 'existing.inf'), 'old');
    const archivePath = createZip('drivers.zip', {
      'existing.inf': 'replaced',
      'nested/new-driver.inf': 'new driver',
    });

    const result = await extractArchive('ZipProfile', archivePath, 'drivers.zip');

    expect(result.entryCount).toBeGreaterThanOrEqual(2);
    expect(fs.readFileSync(path.join(profileDir, 'match.conf'), 'utf8')).toContain('vendor=Original');
    expect(fs.readFileSync(path.join(profileDir, 'image.conf'), 'utf8')).toBe('image = win11\n');
    expect(fs.readFileSync(path.join(profileDir, 'existing.inf'), 'utf8')).toBe('replaced');
    expect(fs.readFileSync(path.join(profileDir, 'nested', 'new-driver.inf'), 'utf8')).toBe('new driver');
    expect(fs.readdirSync(env.driversBase).filter(name => name.startsWith('.extract-'))).toEqual([]);
  });

  test.each(['match.conf', 'nested/IMAGE.CONF', '.extracting']) (
    'rejects archive-owned metadata/control path %s and leaves the profile untouched',
    async protectedPath => {
      const { extractArchive } = getModule();
      const profileDir = path.join(env.driversBase, 'ProtectedArchive');
      fs.mkdirSync(profileDir, { recursive: true });
      const originalMatch = '[match]\nvendor=Original\n';
      fs.writeFileSync(path.join(profileDir, 'match.conf'), originalMatch);
      fs.writeFileSync(path.join(profileDir, 'keep.inf'), 'keep');
      const archivePath = createZip('protected.zip', {
        [protectedPath]: 'malicious',
        'new-driver.inf': 'must not be committed',
      });

      await expect(extractArchive('ProtectedArchive', archivePath, 'protected.zip'))
        .rejects.toMatchObject({ statusCode: 400 });
      expect(fs.readFileSync(path.join(profileDir, 'match.conf'), 'utf8')).toBe(originalMatch);
      expect(fs.readFileSync(path.join(profileDir, 'keep.inf'), 'utf8')).toBe('keep');
      expect(fs.existsSync(path.join(profileDir, 'new-driver.inf'))).toBe(false);
      expect(fs.readdirSync(env.driversBase).filter(name => name.startsWith('.extract-'))).toEqual([]);
    }
  );

  test('restores the original profile when the candidate directory cannot be installed', async () => {
    const nodeFs = require('fs');
    const originalRename = nodeFs.promises.rename.bind(nodeFs.promises);
    const renameSpy = jest.spyOn(nodeFs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (path.basename(source) === 'candidate' && destination.endsWith(path.join('drivers', 'RollbackProfile'))) {
        const err = new Error('simulated candidate install failure');
        err.code = 'EIO';
        throw err;
      }
      return originalRename(source, destination);
    });

    try {
      const { extractArchive } = getModule();
      const profileDir = path.join(env.driversBase, 'RollbackProfile');
      fs.mkdirSync(profileDir, { recursive: true });
      fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');
      fs.writeFileSync(path.join(profileDir, 'existing.inf'), 'original driver');
      const archivePath = createZip('rollback.zip', { 'new-driver.inf': 'new driver' });

      await expect(extractArchive('RollbackProfile', archivePath, 'rollback.zip'))
        .rejects.toThrow(/simulated candidate install failure/);
      expect(fs.readFileSync(path.join(profileDir, 'match.conf'), 'utf8')).toContain('vendor=Original');
      expect(fs.readFileSync(path.join(profileDir, 'existing.inf'), 'utf8')).toBe('original driver');
      expect(fs.existsSync(path.join(profileDir, 'new-driver.inf'))).toBe(false);
    } finally {
      renameSpy.mockRestore();
    }
  });

  test('uses the streaming ZIP parser instead of parsing locale-dependent unzip output', async () => {
    const childProcess = require('child_process');
    const execSpy = jest.spyOn(childProcess, 'execFile').mockImplementation(() => {
      throw new Error('external unzip must not be called');
    });
    try {
      const { extractArchive } = getModule();
      const profileDir = path.join(env.driversBase, 'InternalZipProfile');
      fs.mkdirSync(profileDir, { recursive: true });
      fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');
      const archivePath = createZip('internal.zip', { 'driver.inf': 'driver' });

      await extractArchive('InternalZipProfile', archivePath, 'internal.zip');

      expect(execSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(profileDir, 'driver.inf'), 'utf8')).toBe('driver');
    } finally {
      execSpy.mockRestore();
    }
  });

  test('rejects ZIP symlinks before extraction', async () => {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile('driver-link', Buffer.from('../../outside'));
    zip.getEntry('driver-link').attr = ((0o120777 << 16) >>> 0);
    const archivePath = path.join(env.tmpRoot, 'symlink.zip');
    zip.writeZip(archivePath);

    const { extractArchive } = getModule();
    const profileDir = path.join(env.driversBase, 'ZipSymlinkProfile');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');

    await expect(extractArchive('ZipSymlinkProfile', archivePath, 'symlink.zip'))
      .rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/symbolic link/) });
    expect(fs.existsSync(path.join(profileDir, 'driver-link'))).toBe(false);
  });

  test('rejects case-colliding ZIP paths before they reach a Windows target', async () => {
    const archivePath = createZip('case-collision.zip', {
      'Driver.INF': 'first',
      'driver.inf': 'second',
    });
    const { extractArchive } = getModule();
    const profileDir = path.join(env.driversBase, 'CaseCollisionProfile');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');

    await expect(extractArchive('CaseCollisionProfile', archivePath, 'case-collision.zip'))
      .rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/case-colliding/) });
  });

  test.each(['symbolic', 'hard'])('rejects a %s-linked archive input', async linkType => {
    const originalPath = createZip(`${linkType}-source.zip`, { 'driver.inf': 'driver' });
    const linkedPath = path.join(env.tmpRoot, `${linkType}-input.zip`);
    if (linkType === 'symbolic') fs.symlinkSync(originalPath, linkedPath);
    else fs.linkSync(originalPath, linkedPath);

    const { extractArchive } = getModule();
    const profileDir = path.join(env.driversBase, `LinkedArchive${linkType}`);
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');

    await expect(extractArchive(`LinkedArchive${linkType}`, linkedPath, `${linkType}-input.zip`))
      .rejects.toMatchObject({ statusCode: 400 });
  });

  test('restores the original profile immediately from a dead interrupted extraction', async () => {
    const { recoverInterruptedExtractions } = getModule();
    const workspace = path.join(env.driversBase, '.extract-RecoverProfile-fixture');
    const original = path.join(workspace, 'original');
    fs.mkdirSync(original, { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.owner.json'),
      JSON.stringify({ profile: 'RecoverProfile', pid: 99999999, createdAt: new Date().toISOString() })
    );
    fs.writeFileSync(path.join(original, 'match.conf'), '[match]\nvendor=Recovered\n');
    fs.writeFileSync(path.join(original, 'driver.inf'), 'recovered driver');

    const result = await recoverInterruptedExtractions();

    expect(result.recovered).toEqual(['RecoverProfile']);
    expect(fs.readFileSync(path.join(env.driversBase, 'RecoverProfile', 'driver.inf'), 'utf8'))
      .toBe('recovered driver');
    expect(fs.existsSync(workspace)).toBe(false);
  });

  test('reclaims an old dead-owner extraction lock but not a live lock', async () => {
    const { extractArchive } = getModule();
    const profileDir = path.join(env.driversBase, 'StaleLockProfile');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');
    const archivePath = createZip('stale-lock.zip', { 'driver.inf': 'driver' });
    const lockPath = path.join(env.driversBase, '.extract-StaleLockProfile.lock');
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: 99999999,
      nonce: 'stale-nonce',
      profile: 'StaleLockProfile',
      createdAt: '2000-01-01T00:00:00.000Z',
    }));
    const old = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(lockPath, old, old);

    await extractArchive('StaleLockProfile', archivePath, 'stale-lock.zip');

    expect(fs.readFileSync(path.join(profileDir, 'driver.inf'), 'utf8')).toBe('driver');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test('counts every member of a solid 7z block and rejects link fields fail-closed', () => {
    const { _testingArchive } = getModule();
    const solidListing = [
      'Path = one.inf',
      'Size = 10',
      'Folder = -',
      'Attributes = A',
      'Block = 0',
      '',
      'Path = nested/two.sys',
      'Size = 20',
      'Folder = -',
      'Attributes = A',
      'Block = 0',
    ].join('\n');
    expect(_testingArchive.parse7zTechnicalListing(solidListing))
      .toEqual({ entryCount: 2, totalUncompressed: 30 });

    const linkListing = [
      'Path = link.inf',
      'Size = 0',
      'Folder = -',
      'Attributes = A',
      'Symbolic Link = ',
    ].join('\n');
    expect(() => _testingArchive.parse7zTechnicalListing(linkListing)).toThrow(/symbolic or hard link/);
  });

  test('accepts real Linux 7zz listings whose type is reported in Attributes', () => {
    const { _testingArchive } = getModule();
    const linuxListing = [
      'Path = Drivers',
      'Size = 0',
      'Packed Size = 0',
      'Modified = 2026-07-16 12:00:00.0000000',
      'Attributes = D drwxr-xr-x',
      'CRC = ',
      'Encrypted = -',
      'Method = ',
      'Block = ',
      '',
      'Path = Drivers/net.inf',
      'Size = 42',
      'Packed Size = 18',
      'Modified = 2026-07-16 12:00:00.0000000',
      'Attributes = A -rw-r--r--',
      'CRC = 12345678',
      'Encrypted = -',
      'Method = LZMA2:12',
      'Block = 0',
    ].join('\n');

    expect(_testingArchive.parse7zTechnicalListing(linuxListing))
      .toEqual({ entryCount: 2, totalUncompressed: 42 });

    const symlinkListing = [
      'Path = Drivers/link.inf',
      'Size = 10',
      'Attributes = A lrwxrwxrwx',
      'Encrypted = -',
    ].join('\n');
    expect(() => _testingArchive.parse7zTechnicalListing(symlinkListing))
      .toThrow(/special file type/);
  });

  test('reports a configured expanded-size limit as a structured 413 error', () => {
    process.env.PATCHLESS_ARCHIVE_MAX_EXTRACTED_GIB = '4';
    jest.resetModules();
    const { _testingArchive } = getModule();
    const tooLarge = 4 * 1024 * 1024 * 1024 + 1;
    try {
      _testingArchive.parseInnoListing(`${tooLarge} driver.inf`);
      throw new Error('Expected oversized archive listing to be rejected');
    } catch (error) {
      expect(error.statusCode).toBe(413);
      expect(error.code).toBe('ARCHIVE_EXTRACTED_TOO_LARGE');
      expect(error.details).toEqual({
        actualBytes: tooLarge,
        maxBytes: 4 * 1024 * 1024 * 1024,
      });
    }
  });

  test('rejects 7-Zip versions older than 25.01 before listing the archive', async () => {
    const childProcess = require('child_process');
    const execSpy = jest.spyOn(childProcess, 'execFile').mockImplementation((command, args, options, callback) => {
      if (command === '7zz' && args[0] === 'i') {
        callback(null, '7-Zip (z) 24.09 (x64)\n', '');
        return;
      }
      const error = new Error(`${command} unavailable`);
      error.code = 'ENOENT';
      callback(error, '', '');
    });
    try {
      const { extractArchive } = getModule();
      const profileDir = path.join(env.driversBase, 'Old7zipProfile');
      fs.mkdirSync(profileDir, { recursive: true });
      fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');
      const archivePath = path.join(env.tmpRoot, 'old-version.7z');
      fs.writeFileSync(archivePath, 'fixture');

      await expect(extractArchive('Old7zipProfile', archivePath, 'old-version.7z'))
        .rejects.toMatchObject({ statusCode: 503, message: expect.stringMatching(/24\.09.*25\.01/) });
      expect(execSpy.mock.calls.some(([, args]) => args[0] === 'l')).toBe(false);
    } finally {
      execSpy.mockRestore();
    }
  });

  test('rejects hard links created by an external extractor before merge', async () => {
    const childProcess = require('child_process');
    const execSpy = jest.spyOn(childProcess, 'execFile').mockImplementation((command, args, options, callback) => {
      if (args[0] === 'i') {
        callback(null, '7-Zip (z) 25.01 (x64)\n', '');
        return;
      }
      if (args[0] === 'l') {
        callback(null, [
          'Path = one.inf', 'Size = 6', 'Folder = -', 'Attributes = A', '',
          'Path = two.inf', 'Size = 6', 'Folder = -', 'Attributes = A',
        ].join('\n'), '');
        return;
      }
      if (args[0] === 't') {
        callback(null, '', '');
        return;
      }
      if (args[0] === 'x') {
        const outputDir = args.find(arg => arg.startsWith('-o')).slice(2);
        fs.writeFileSync(path.join(outputDir, 'one.inf'), 'driver');
        fs.linkSync(path.join(outputDir, 'one.inf'), path.join(outputDir, 'two.inf'));
        callback(null, '', '');
        return;
      }
      callback(Object.assign(new Error(`unexpected command: ${command}`), { code: 'ENOENT' }), '', '');
    });
    try {
      const { extractArchive } = getModule();
      const profileDir = path.join(env.driversBase, 'HardlinkPayloadProfile');
      fs.mkdirSync(profileDir, { recursive: true });
      fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');
      const archivePath = path.join(env.tmpRoot, 'hardlink.7z');
      fs.writeFileSync(archivePath, 'fixture');

      await expect(extractArchive('HardlinkPayloadProfile', archivePath, 'hardlink.7z'))
        .rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/hard-linked/) });
      expect(fs.existsSync(path.join(profileDir, 'one.inf'))).toBe(false);
    } finally {
      execSpy.mockRestore();
    }
  });

  test('preflights and extracts Inno payload before attempting the 7-Zip fallback', async () => {
    const childProcess = require('child_process');
    let driversService;
    const observedStages = [];
    const execSpy = jest.spyOn(childProcess, 'execFile').mockImplementation((command, args, options, callback) => {
      if (command === 'innoextract' && args.includes('--list')) {
        observedStages.push(driversService.getExtractionStatus('InnoProfile').stage);
        callback(null, '11 app/inno-driver.inf\n', '');
        return;
      }
      if (command === 'innoextract' && args.includes('--extract')) {
        observedStages.push(driversService.getExtractionStatus('InnoProfile').stage);
        const outputDir = args[args.indexOf('--output-dir') + 1];
        fs.mkdirSync(path.join(outputDir, 'app'), { recursive: true });
        fs.writeFileSync(path.join(outputDir, 'app', 'inno-driver.inf'), 'inno driver');
        callback(null, '', '');
        return;
      }
      callback(Object.assign(new Error(`unexpected command: ${command}`), { code: 'ENOENT' }), '', '');
    });

    try {
      driversService = getModule();
      const { extractArchive } = driversService;
      const profileDir = path.join(env.driversBase, 'InnoProfile');
      fs.mkdirSync(profileDir, { recursive: true });
      fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');
      fs.writeFileSync(path.join(profileDir, 'existing.inf'), 'existing driver');
      const setupPath = path.join(env.tmpRoot, 'setup.exe');
      fs.writeFileSync(setupPath, 'fixture');

      await extractArchive('InnoProfile', setupPath, 'setup.exe');

      expect(execSpy).toHaveBeenCalledWith(
        'innoextract',
        expect.arrayContaining(['--list', '--list-sizes', '--no-extract-unknown', '--']),
        expect.objectContaining({ timeout: 120000, env: expect.objectContaining({ LC_ALL: 'C' }) }),
        expect.any(Function)
      );
      const extractionArgs = execSpy.mock.calls.find(([command, args]) => (
        command === 'innoextract' && args.includes('--extract')
      ))[1];
      expect(extractionArgs).toEqual(expect.arrayContaining(['--extract', '--test']));
      expect(execSpy.mock.calls.filter(([command, args]) => (
        command === 'innoextract' && args.includes('--test') && !args.includes('--extract')
      ))).toHaveLength(0);
      expect(execSpy).not.toHaveBeenCalledWith('7zz', expect.any(Array), expect.any(Object), expect.any(Function));
      expect(observedStages).toEqual(['inspecting', 'extracting']);
      expect(driversService.getExtractionStatus('InnoProfile')).toEqual({ active: false, stage: 'idle' });
      expect(fs.readFileSync(path.join(profileDir, 'existing.inf'), 'utf8')).toBe('existing driver');
      expect(fs.readFileSync(path.join(profileDir, 'inno-driver.inf'), 'utf8')).toBe('inno driver');
    } finally {
      execSpy.mockRestore();
    }
  });

  test('keeps the active profile unchanged when combined Inno extraction and checksum validation fails', async () => {
    const childProcess = require('child_process');
    const execSpy = jest.spyOn(childProcess, 'execFile').mockImplementation((command, args, options, callback) => {
      if (command === 'innoextract' && args.includes('--list')) {
        callback(null, '11 driver.inf\n', '');
        return;
      }
      if (command === 'innoextract' && args.includes('--extract')) {
        callback(Object.assign(new Error('checksum mismatch'), { code: 2 }), '', 'checksum mismatch');
        return;
      }
      callback(Object.assign(new Error(`unexpected command: ${command}`), { code: 'ENOENT' }), '', '');
    });

    try {
      const { extractArchive, getExtractionStatus } = getModule();
      const profileDir = path.join(env.driversBase, 'InnoChecksumProfile');
      fs.mkdirSync(profileDir, { recursive: true });
      fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');
      fs.writeFileSync(path.join(profileDir, 'existing.inf'), 'existing driver');
      const setupPath = path.join(env.tmpRoot, 'broken-setup.exe');
      fs.writeFileSync(setupPath, 'fixture');

      await expect(extractArchive('InnoChecksumProfile', setupPath, 'broken-setup.exe'))
        .rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/checksum mismatch/) });
      expect(fs.readFileSync(path.join(profileDir, 'existing.inf'), 'utf8')).toBe('existing driver');
      expect(fs.existsSync(path.join(profileDir, 'driver.inf'))).toBe(false);
      expect(getExtractionStatus('InnoChecksumProfile')).toEqual({ active: false, stage: 'idle' });
    } finally {
      execSpy.mockRestore();
    }
  });

  test('reports a combined Inno extraction timeout as a server timeout', async () => {
    const childProcess = require('child_process');
    const execSpy = jest.spyOn(childProcess, 'execFile').mockImplementation((command, args, options, callback) => {
      if (command === 'innoextract' && args.includes('--list')) {
        callback(null, '11 driver.inf\n', '');
        return;
      }
      if (command === 'innoextract' && args.includes('--extract')) {
        callback(Object.assign(new Error('process timed out'), {
          code: null,
          killed: true,
          signal: 'SIGTERM',
        }), '', '');
        return;
      }
      callback(Object.assign(new Error(`unexpected command: ${command}`), { code: 'ENOENT' }), '', '');
    });

    try {
      const { extractArchive } = getModule();
      const profileDir = path.join(env.driversBase, 'InnoTimeoutProfile');
      fs.mkdirSync(profileDir, { recursive: true });
      fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');
      const setupPath = path.join(env.tmpRoot, 'slow-setup.exe');
      fs.writeFileSync(setupPath, 'fixture');

      await expect(extractArchive('InnoTimeoutProfile', setupPath, 'slow-setup.exe'))
        .rejects.toMatchObject({ statusCode: 504, message: expect.stringMatching(/timed out/) });
      expect(fs.readFileSync(path.join(profileDir, 'match.conf'), 'utf8')).toContain('Original');
    } finally {
      execSpy.mockRestore();
    }
  });

  test('returns a clear 503 when neither 7zz nor 7z is installed', async () => {
    const childProcess = require('child_process');
    const execSpy = jest.spyOn(childProcess, 'execFile').mockImplementation((command, args, options, callback) => {
      const err = new Error(`${command} not installed`);
      err.code = 'ENOENT';
      callback(err, '', '');
    });

    try {
      const { extractArchive } = getModule();
      const profileDir = path.join(env.driversBase, 'No7zipProfile');
      fs.mkdirSync(profileDir, { recursive: true });
      fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Original\n');
      const archivePath = path.join(env.tmpRoot, 'drivers.7z');
      fs.writeFileSync(archivePath, 'fixture');

      await expect(extractArchive('No7zipProfile', archivePath, 'drivers.7z'))
        .rejects.toMatchObject({ statusCode: 503, message: expect.stringMatching(/25\.01.*7zz, 7z/) });
      expect(fs.readFileSync(path.join(profileDir, 'match.conf'), 'utf8')).toContain('vendor=Original');
      expect(fs.readdirSync(env.driversBase).filter(name => name.startsWith('.extract-'))).toEqual([]);
    } finally {
      execSpy.mockRestore();
    }
  });
});

describe('driverpostsync generation', () => {
  test('rejects dotted image basenames even when a matching qcow2 exists', async () => {
    const { setProfileImage } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'win.11');
    const profileDir = path.join(env.driversBase, 'DottedImageProfile');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'win.11.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');

    await expect(setProfileImage('DottedImageProfile', 'win.11'))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(fs.existsSync(path.join(profileDir, 'image.conf'))).toBe(false);
  });

  test('rejects an image directory that only contains a differently named image', async () => {
    const { setProfileImage } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'expected-image');
    const profileDir = path.join(env.driversBase, 'ExpectedImageProfile');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'other-image.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');

    await expect(setProfileImage('ExpectedImageProfile', 'expected-image'))
      .rejects.toMatchObject({ statusCode: 404 });
    expect(fs.existsSync(path.join(profileDir, 'image.conf'))).toBe(false);
  });

  test('writes native .driverpostsync for assigned image profiles only', async () => {
    const { setProfileImage } = getModule();

    const imgDir = path.join(env.linboDir, 'images', 'win11');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'win11.qcow2'), '');

    const assignedDir = path.join(env.driversBase, 'Dell5520');
    fs.mkdirSync(assignedDir, { recursive: true });
    fs.writeFileSync(path.join(assignedDir, 'match.conf'), '[match]\nvendor=Dell\nproduct=5520\n');

    const unassignedDir = path.join(env.driversBase, 'Hp450');
    fs.mkdirSync(unassignedDir, { recursive: true });
    fs.writeFileSync(path.join(unassignedDir, 'match.conf'), '[match]\nvendor=HP\nproduct=450\n');

    const nonProfileDir = path.join(env.driversBase, 'CacheDir');
    fs.mkdirSync(nonProfileDir, { recursive: true });
    fs.writeFileSync(path.join(nonProfileDir, 'image.conf'), 'image = win11\n');

    await setProfileImage('Dell5520', 'win11');

    const driverpostsync = path.join(imgDir, 'win11.driverpostsync');
    const oldTreiberpostsync = path.join(imgDir, 'win11.treiberpostsync');
    expect(fs.existsSync(driverpostsync)).toBe(true);
    expect(fs.existsSync(oldTreiberpostsync)).toBe(false);

    const content = fs.readFileSync(driverpostsync, 'utf8');
    await expect(runCommand('sh', ['-n', driverpostsync])).resolves.toBeDefined();
    expect(fs.statSync(driverpostsync).mode & 0o777).toBe(0o755);
    expect(fs.readdirSync(imgDir).filter(name => name.startsWith('win11.driverpostsync.tmp.')))
      .toEqual([]);
    expect(content).toContain('LINBOSERVER::linbo/drivers/$FOLDER/');
    expect(content).toContain('DRIVERPOSTSYNC_PROFILES="Dell5520"');
    expect(content).not.toContain('Hp450');
    expect(content).not.toContain('CacheDir');
    expect(content).toContain('> "$DRIVERPOSTSYNC_RSYNC_LOG" 2>&1; then');
    expect(content).not.toMatch(/if rsync[^\n]*\|\s*tee/);
    expect(content).toContain('STAGING_PROFILE="$DRIVERPOSTSYNC_CACHE/.staging-$FOLDER-$$"');
    expect(content).toContain('keeping last-known-good cache');
    expect(content).not.toContain('rm -rf "$DRIVERPOSTSYNC_CACHE/$FOLDER"');
    expect(content).toContain('"LinboDriverInstall"=-');
    expect(content).toContain('DRIVERPOSTSYNC_TASK_FILE="$DRIVERPOSTSYNC_WINDOWS_ROOT/Windows/System32/Tasks/LINBO-Patchless-Driver-Install"');
    expect(content).toContain('DRIVERPOSTSYNC_TASK_MARKER="$DRIVERPOSTSYNC_WINDOWS_ROOT/ProgramData/LINBO-Patchless/startup-task-ready"');
    expect(content).toContain('LINBO-Patchless SYSTEM startup task v1');
    expect(content).toContain('"!LinboDriverInstall"="cmd.exe /d /s /c');
    expect(content).toContain('persistent SYSTEM startup task ready');
    expect(content).toContain('administrator logon required');
    expect(content).toContain('pnputil failed with exit code %%LINBO_RC%%; installer retained for retry');
    expect(content).toContain('if "%%LINBO_RC%%"=="259" goto no_action');
    expect(content).toContain('if "%%LINBO_RC%%"=="1641" goto success');
    expect(content).toContain('if "%%LINBO_RC%%"=="3010" goto success');
    expect(content).toContain('no matching device or a better/newer driver is already active');
    expect(content).toContain('%%ProgramData%%\\\\LINBO-Patchless');
    expect(content).toContain('> "$DRIVERPOSTSYNC_REGISTRY_LOG" 2>&1');
    expect(content).not.toMatch(/^linbo_patch_registry[^\n]*\|\s*tee/m);
    expect(content).toContain('LINBO 7.4.5 exit status is not reliable');
    expect(content).toContain('Non-Windows target detected; driver integration skipped.');
    expect(content).toContain('FOUND_MATCH_SECTION=0');
    expect(content).toContain('FOUND_VENDOR=0');
    expect(content).toContain('INVALID_MATCH_ENTRY=0');
    expect(content).toContain('if [ "$FOUND_VENDOR" = "1" ]; then');
    expect(content).toContain("tr '[:upper:]' '[:lower:]'");
    expect(content).toContain(
      'only vendor/product entries, explicit [match], and non-empty vendor are allowed'
    );
  });

  test('supports multiple hardware profiles on one image and downloads only the DMI match', async () => {
    const { setProfileImage } = getModule();
    const imageDir = path.join(env.linboDir, 'images', 'multi-hardware');
    const dellDir = path.join(env.driversBase, 'DellProfile');
    const lenovoDir = path.join(env.driversBase, 'LenovoProfile');
    fs.mkdirSync(imageDir, { recursive: true });
    fs.writeFileSync(path.join(imageDir, 'multi-hardware.qcow2'), '');
    fs.mkdirSync(dellDir, { recursive: true });
    fs.mkdirSync(lenovoDir, { recursive: true });
    fs.writeFileSync(path.join(dellDir, 'match.conf'), '[match]\nvendor=Dell Inc.\nproduct=Latitude 5520\n');
    fs.writeFileSync(path.join(dellDir, 'dell.inf'), 'dell');
    fs.writeFileSync(path.join(lenovoDir, 'match.conf'), '[match]\nvendor=LENOVO\nproduct=21L4S00P00\n');
    fs.writeFileSync(path.join(lenovoDir, 'lenovo.inf'), 'lenovo');

    await setProfileImage('LenovoProfile', 'multi-hardware');
    await setProfileImage('DellProfile', 'multi-hardware');

    const runtimeDir = path.join(env.tmpRoot, 'multi-hardware-runtime');
    const binDir = path.join(runtimeDir, 'bin');
    const windowsRoot = path.join(runtimeDir, 'windows-root');
    const cachePath = path.join(runtimeDir, 'cache');
    const targetPath = path.join(runtimeDir, 'target');
    const rsyncCalls = path.join(runtimeDir, 'rsync-calls.log');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(windowsRoot, 'Windows', 'System32', 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(binDir, 'rsync'),
      `#!/bin/sh
SOURCE=""
for ARG in "$@"; do
  case "$ARG" in *::linbo/drivers/*) SOURCE="$ARG" ;; esac
done
for TARGET do :; done
printf '%s\\n' "$SOURCE" >> "${rsyncCalls}"
case "$SOURCE" in
  */DellProfile/match.conf)
    mkdir -p "$(dirname "$TARGET")"
    /bin/cp "${dellDir}/match.conf" "$TARGET"
    ;;
  */LenovoProfile/match.conf)
    mkdir -p "$(dirname "$TARGET")"
    /bin/cp "${lenovoDir}/match.conf" "$TARGET"
    ;;
  */DellProfile/)
    mkdir -p "$TARGET"
    /bin/cp -a "${dellDir}/." "$TARGET/"
    ;;
  */LenovoProfile/)
    mkdir -p "$TARGET"
    /bin/cp -a "${lenovoDir}/." "$TARGET/"
    ;;
  *) exit 23 ;;
esac
`,
      { mode: 0o755 }
    );
    fs.writeFileSync(path.join(binDir, 'linbo_patch_registry'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const generatedHook = fs.readFileSync(
      path.join(imageDir, 'multi-hardware.driverpostsync'),
      'utf8'
    );
    expect(generatedHook).toContain('DRIVERPOSTSYNC_PROFILES="DellProfile LenovoProfile"');
    expect(generatedHook.indexOf('Syncing match metadata for image-assigned profiles'))
      .toBeLessThan(generatedHook.indexOf('Syncing full payload for matched profiles only'));

    const safeHook = generatedHook
      .replace('DRIVERPOSTSYNC_LOG="/tmp/linbo-driverpostsync.log"', `DRIVERPOSTSYNC_LOG="${path.join(runtimeDir, 'hook.log')}"`)
      .replace('DRIVERPOSTSYNC_RSYNC_LOG="/tmp/linbo-driverpostsync-rsync.$$"', `DRIVERPOSTSYNC_RSYNC_LOG="${path.join(runtimeDir, 'rsync.log')}"`)
      .replace('DRIVERPOSTSYNC_CACHE="/cache/linbo-driverprofiles/$DRIVERPOSTSYNC_IMAGE"', `DRIVERPOSTSYNC_CACHE="${cachePath}"`)
      .replace('DRIVERPOSTSYNC_WINDOWS_ROOT="/mnt"', `DRIVERPOSTSYNC_WINDOWS_ROOT="${windowsRoot}"`)
      .replace('DRIVERPOSTSYNC_TARGET="/mnt/Drivers/LINBO"', `DRIVERPOSTSYNC_TARGET="${targetPath}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_FILE="/tmp/linbo-driver-install.$$.reg"', `DRIVERPOSTSYNC_REGISTRY_FILE="${path.join(runtimeDir, 'registry.reg')}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_LOG="/tmp/linbo-driverpostsync-registry.$$"', `DRIVERPOSTSYNC_REGISTRY_LOG="${path.join(runtimeDir, 'registry.log')}"`)
      .replace(/SYS_VENDOR=.*\n/, 'SYS_VENDOR="LENOVO"\n')
      .replace(/PRODUCT_NAME=.*\n/, 'PRODUCT_NAME="21L4S00P00"\n');
    const safeHookPath = path.join(runtimeDir, 'hook.sh');
    fs.writeFileSync(safeHookPath, safeHook, { mode: 0o755 });

    const { stdout } = await runCommand(
      'sh',
      ['-c', '. "$1"; hook_rc=$?; echo "HOOK_RC=$hook_rc"', 'sh', safeHookPath],
      { encoding: 'utf8', env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    expect(stdout).toContain('HOOK_RC=0');
    expect(fs.existsSync(path.join(targetPath, 'LenovoProfile', 'lenovo.inf'))).toBe(true);
    expect(fs.existsSync(path.join(targetPath, 'DellProfile', 'dell.inf'))).toBe(false);
    expect(fs.existsSync(path.join(cachePath, 'LenovoProfile', 'lenovo.inf'))).toBe(true);
    expect(fs.existsSync(path.join(cachePath, 'DellProfile'))).toBe(false);
    const calls = fs.readFileSync(rsyncCalls, 'utf8').trim().split('\n');
    expect(calls).toEqual(expect.arrayContaining([
      expect.stringMatching(/\/DellProfile\/match\.conf$/),
      expect.stringMatching(/\/LenovoProfile\/match\.conf$/),
      expect.stringMatching(/\/LenovoProfile\/$/),
    ]));
    expect(calls.some(call => /\/DellProfile\/$/.test(call))).toBe(false);
  });

  test.each([
    [
      'an unknown key',
      '[match]\nvendor=LENOVO\nprodcut=21L4S00P00\n',
    ],
    [
      'a value rejected by the API',
      '[match]\nvendor=LENOVO\nproduct=Wrong Model|21L4S00P00\n',
    ],
    [
      'duplicate vendor entries',
      '[match]\nvendor=Dell\nvendor=LENOVO\nproduct=21L4S00P00\n',
    ],
  ])('fails closed when a manually modified match.conf contains %s', async (_case, modifiedConfig) => {
    const { setProfileImage } = getModule();
    const imageDir = path.join(env.linboDir, 'images', 'strict-match');
    const profileDir = path.join(env.driversBase, 'TypoProfile');
    fs.mkdirSync(imageDir, { recursive: true });
    fs.writeFileSync(path.join(imageDir, 'strict-match.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, 'match.conf'),
      '[match]\nvendor=LENOVO\nproduct=21L4S00P00\n'
    );
    fs.writeFileSync(path.join(profileDir, 'driver.inf'), 'must-not-download');

    await setProfileImage('TypoProfile', 'strict-match');

    // Simulate an administrator bypassing the API and introducing a typo on
    // disk after the hook was generated. Without strict client-side parsing,
    // this becomes a broad vendor-only match.
    fs.writeFileSync(
      path.join(profileDir, 'match.conf'),
      modifiedConfig
    );

    const runtimeDir = path.join(env.tmpRoot, 'strict-match-runtime');
    const binDir = path.join(runtimeDir, 'bin');
    const windowsRoot = path.join(runtimeDir, 'windows-root');
    const cachePath = path.join(runtimeDir, 'cache');
    const targetPath = path.join(runtimeDir, 'target');
    const logPath = path.join(runtimeDir, 'hook.log');
    const rsyncCalls = path.join(runtimeDir, 'rsync-calls.log');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(windowsRoot, 'Windows', 'System32', 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(binDir, 'rsync'),
      `#!/bin/sh
SOURCE=""
for ARG in "$@"; do
  case "$ARG" in *::linbo/drivers/*) SOURCE="$ARG" ;; esac
done
for TARGET do :; done
printf '%s\\n' "$SOURCE" >> "${rsyncCalls}"
case "$SOURCE" in
  */TypoProfile/match.conf)
    mkdir -p "$(dirname "$TARGET")"
    /bin/cp "${profileDir}/match.conf" "$TARGET"
    ;;
  */TypoProfile/)
    mkdir -p "$TARGET"
    /bin/cp -a "${profileDir}/." "$TARGET/"
    ;;
  *) exit 23 ;;
esac
`,
      { mode: 0o755 }
    );
    fs.writeFileSync(path.join(binDir, 'linbo_patch_registry'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const generatedHook = fs.readFileSync(
      path.join(imageDir, 'strict-match.driverpostsync'),
      'utf8'
    );
    const safeHook = generatedHook
      .replace('DRIVERPOSTSYNC_LOG="/tmp/linbo-driverpostsync.log"', `DRIVERPOSTSYNC_LOG="${logPath}"`)
      .replace('DRIVERPOSTSYNC_RSYNC_LOG="/tmp/linbo-driverpostsync-rsync.$$"', `DRIVERPOSTSYNC_RSYNC_LOG="${path.join(runtimeDir, 'rsync.log')}"`)
      .replace('DRIVERPOSTSYNC_CACHE="/cache/linbo-driverprofiles/$DRIVERPOSTSYNC_IMAGE"', `DRIVERPOSTSYNC_CACHE="${cachePath}"`)
      .replace('DRIVERPOSTSYNC_WINDOWS_ROOT="/mnt"', `DRIVERPOSTSYNC_WINDOWS_ROOT="${windowsRoot}"`)
      .replace('DRIVERPOSTSYNC_TARGET="/mnt/Drivers/LINBO"', `DRIVERPOSTSYNC_TARGET="${targetPath}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_FILE="/tmp/linbo-driver-install.$$.reg"', `DRIVERPOSTSYNC_REGISTRY_FILE="${path.join(runtimeDir, 'registry.reg')}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_LOG="/tmp/linbo-driverpostsync-registry.$$"', `DRIVERPOSTSYNC_REGISTRY_LOG="${path.join(runtimeDir, 'registry.log')}"`)
      .replace(/SYS_VENDOR=.*\n/, 'SYS_VENDOR="LENOVO"\n')
      .replace(/PRODUCT_NAME=.*\n/, 'PRODUCT_NAME="21L4S00P00"\n');
    const safeHookPath = path.join(runtimeDir, 'hook.sh');
    fs.writeFileSync(safeHookPath, safeHook, { mode: 0o755 });

    const { stdout } = await runCommand(
      'sh',
      ['-c', '. "$1"; hook_rc=$?; echo "HOOK_RC=$hook_rc"', 'sh', safeHookPath],
      { encoding: 'utf8', env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    expect(stdout).toContain('HOOK_RC=1');
    expect(fs.readFileSync(logPath, 'utf8')).toMatch(/invalid match\.conf/i);
    expect(fs.existsSync(path.join(cachePath, 'TypoProfile'))).toBe(false);
    expect(fs.existsSync(path.join(targetPath, 'TypoProfile', 'driver.inf'))).toBe(false);
    expect(fs.existsSync(path.join(targetPath, 'pnputil-install.cmd'))).toBe(false);

    const calls = fs.readFileSync(rsyncCalls, 'utf8').trim().split('\n');
    expect(calls).toEqual(expect.arrayContaining([
      expect.stringMatching(/\/TypoProfile\/match\.conf$/),
    ]));
    expect(calls.some(call => /\/TypoProfile\/$/.test(call))).toBe(false);
  });

  test('uses the persistent SYSTEM task and creates a retryable logged installer batch', async () => {
    const { setProfileImage } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'system-task');
    const profileDir = path.join(env.driversBase, 'SystemTaskProfile');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'system-task.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=*\n');
    fs.writeFileSync(path.join(profileDir, 'driver.inf'), 'driver');
    await setProfileImage('SystemTaskProfile', 'system-task');

    const runtimeDir = path.join(env.tmpRoot, 'system-task-runtime');
    const binDir = path.join(runtimeDir, 'bin');
    const windowsRoot = path.join(runtimeDir, 'windows-root');
    const cachePath = path.join(runtimeDir, 'cache');
    const targetPath = path.join(runtimeDir, 'target');
    const logPath = path.join(runtimeDir, 'hook.log');
    const registryCapture = path.join(runtimeDir, 'registry-capture.reg');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(windowsRoot, 'Windows', 'System32', 'config'), { recursive: true });
    fs.mkdirSync(path.join(windowsRoot, 'Windows', 'System32', 'Tasks'), { recursive: true });
    fs.mkdirSync(path.join(windowsRoot, 'ProgramData', 'LINBO-Patchless'), { recursive: true });
    fs.writeFileSync(
      path.join(windowsRoot, 'Windows', 'System32', 'Tasks', 'LINBO-Patchless-Driver-Install'),
      'task'
    );
    fs.writeFileSync(
      path.join(windowsRoot, 'ProgramData', 'LINBO-Patchless', 'startup-task-ready'),
      'LINBO-Patchless SYSTEM startup task v1'
    );
    fs.writeFileSync(
      path.join(binDir, 'rsync'),
      profileRsyncScript(profileDir),
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(binDir, 'linbo_patch_registry'),
      `#!/bin/sh\n/bin/cp "$1" "${registryCapture}"\nexit 0\n`,
      { mode: 0o755 }
    );

    const generatedHook = fs.readFileSync(path.join(imgDir, 'system-task.driverpostsync'), 'utf8');
    const safeHook = generatedHook
      .replace('DRIVERPOSTSYNC_LOG="/tmp/linbo-driverpostsync.log"', `DRIVERPOSTSYNC_LOG="${logPath}"`)
      .replace('DRIVERPOSTSYNC_RSYNC_LOG="/tmp/linbo-driverpostsync-rsync.$$"', `DRIVERPOSTSYNC_RSYNC_LOG="${path.join(runtimeDir, 'rsync.log')}"`)
      .replace('DRIVERPOSTSYNC_CACHE="/cache/linbo-driverprofiles/$DRIVERPOSTSYNC_IMAGE"', `DRIVERPOSTSYNC_CACHE="${cachePath}"`)
      .replace('DRIVERPOSTSYNC_WINDOWS_ROOT="/mnt"', `DRIVERPOSTSYNC_WINDOWS_ROOT="${windowsRoot}"`)
      .replace('DRIVERPOSTSYNC_TARGET="/mnt/Drivers/LINBO"', `DRIVERPOSTSYNC_TARGET="${targetPath}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_FILE="/tmp/linbo-driver-install.$$.reg"', `DRIVERPOSTSYNC_REGISTRY_FILE="${path.join(runtimeDir, 'registry.reg')}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_LOG="/tmp/linbo-driverpostsync-registry.$$"', `DRIVERPOSTSYNC_REGISTRY_LOG="${path.join(runtimeDir, 'registry.log')}"`);
    const safeHookPath = path.join(runtimeDir, 'hook.sh');
    fs.writeFileSync(safeHookPath, safeHook, { mode: 0o755 });

    const { stdout } = await runCommand(
      'sh',
      ['-c', '. "$1"; hook_rc=$?; echo "HOOK_RC=$hook_rc"', 'sh', safeHookPath],
      { encoding: 'utf8', env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    expect(stdout).toContain('HOOK_RC=0');
    const registry = fs.readFileSync(registryCapture, 'utf8');
    expect(registry).toContain('"LinboDriverInstall"=-');
    expect(registry).toContain('"!LinboDriverInstall"=-');
    expect(registry).not.toContain('cmd.exe');
    expect(fs.readFileSync(logPath, 'utf8')).toContain('persistent SYSTEM startup task ready');

    const batch = fs.readFileSync(path.join(targetPath, 'pnputil-install.cmd'), 'utf8');
    expect(batch).toContain('set "LINBO_LOG_DIR=%ProgramData%\\LINBO-Patchless"\r\n');
    expect(batch).toContain('pnputil.exe" /add-driver C:\\Drivers\\LINBO\\*.inf /subdirs /install');
    expect(batch).toContain('if "%LINBO_RC%"=="259" goto no_action');
    expect(batch).toContain('if "%LINBO_RC%"=="1641" goto success');
    expect(batch).toContain('if "%LINBO_RC%"=="3010" goto success');
    expect(batch).toContain(':no_action\r\n');
    expect(batch).toContain('no matching device or a better/newer driver is already active');
    expect(batch).toContain('goto cleanup\r\n');
    expect(batch).toContain(':cleanup\r\n');
    expect(batch).toContain('installer retained for retry');
    expect(batch.indexOf('exit /b %LINBO_RC%')).toBeLessThan(batch.indexOf(':no_action'));
    expect(batch.indexOf(':no_action')).toBeLessThan(batch.indexOf(':success'));
    expect(batch.indexOf(':success')).toBeLessThan(batch.indexOf(':cleanup'));
    expect(batch.indexOf(':cleanup')).toBeLessThan(batch.indexOf('del "%~f0"'));

    // An orphan task file is not sufficient proof of a verified task.
    const markerPath = path.join(windowsRoot, 'ProgramData', 'LINBO-Patchless', 'startup-task-ready');
    const taskPath = path.join(
      windowsRoot,
      'Windows',
      'System32',
      'Tasks',
      'LINBO-Patchless-Driver-Install'
    );
    fs.unlinkSync(markerPath);
    await runCommand(
      'sh',
      ['-c', '. "$1"', 'sh', safeHookPath],
      { encoding: 'utf8', env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );
    let fallbackRegistry = fs.readFileSync(registryCapture, 'utf8');
    expect(fallbackRegistry).toContain(
      '"!LinboDriverInstall"="cmd.exe /d /s /c C:\\\\Drivers\\\\LINBO\\\\pnputil-install.cmd"'
    );
    expect(fs.readFileSync(logPath, 'utf8')).toContain('SYSTEM startup task missing');

    // A marker without the actual registered task file is equally insufficient.
    fs.writeFileSync(markerPath, 'LINBO-Patchless SYSTEM startup task v1');
    fs.unlinkSync(taskPath);
    await runCommand(
      'sh',
      ['-c', '. "$1"', 'sh', safeHookPath],
      { encoding: 'utf8', env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );
    fallbackRegistry = fs.readFileSync(registryCapture, 'utf8');
    expect(fallbackRegistry).toContain(
      '"!LinboDriverInstall"="cmd.exe /d /s /c C:\\\\Drivers\\\\LINBO\\\\pnputil-install.cmd"'
    );
  });

  test('disables installation and clears fallbacks when the managed target cannot be reset', async () => {
    const { setProfileImage } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'target-failure');
    const profileDir = path.join(env.driversBase, 'TargetFailureProfile');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'target-failure.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=*\n');
    fs.writeFileSync(path.join(profileDir, 'new.inf'), 'new');
    await setProfileImage('TargetFailureProfile', 'target-failure');

    const runtimeDir = path.join(env.tmpRoot, 'target-failure-runtime');
    const binDir = path.join(runtimeDir, 'bin');
    const windowsRoot = path.join(runtimeDir, 'windows-root');
    const cachePath = path.join(runtimeDir, 'cache');
    const targetPath = path.join(runtimeDir, 'target');
    const logPath = path.join(runtimeDir, 'hook.log');
    const registryCapture = path.join(runtimeDir, 'registry-capture.reg');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(windowsRoot, 'Windows', 'System32', 'config'), { recursive: true });
    fs.mkdirSync(targetPath, { recursive: true });
    fs.writeFileSync(path.join(targetPath, 'stale.inf'), 'stale');
    fs.writeFileSync(path.join(targetPath, 'pnputil-install.cmd'), 'stale batch');
    fs.writeFileSync(
      path.join(binDir, 'rsync'),
      profileRsyncScript(profileDir),
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(binDir, 'rm'),
      `#!/bin/sh\nfor arg in "$@"; do [ "$arg" = "${targetPath}" ] && exit 7; done\nexec /bin/rm "$@"\n`,
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(binDir, 'linbo_patch_registry'),
      `#!/bin/sh\n/bin/cp "$1" "${registryCapture}"\nexit 0\n`,
      { mode: 0o755 }
    );

    const generatedHook = fs.readFileSync(path.join(imgDir, 'target-failure.driverpostsync'), 'utf8');
    const safeHook = generatedHook
      .replace('DRIVERPOSTSYNC_LOG="/tmp/linbo-driverpostsync.log"', `DRIVERPOSTSYNC_LOG="${logPath}"`)
      .replace('DRIVERPOSTSYNC_RSYNC_LOG="/tmp/linbo-driverpostsync-rsync.$$"', `DRIVERPOSTSYNC_RSYNC_LOG="${path.join(runtimeDir, 'rsync.log')}"`)
      .replace('DRIVERPOSTSYNC_CACHE="/cache/linbo-driverprofiles/$DRIVERPOSTSYNC_IMAGE"', `DRIVERPOSTSYNC_CACHE="${cachePath}"`)
      .replace('DRIVERPOSTSYNC_WINDOWS_ROOT="/mnt"', `DRIVERPOSTSYNC_WINDOWS_ROOT="${windowsRoot}"`)
      .replace('DRIVERPOSTSYNC_TARGET="/mnt/Drivers/LINBO"', `DRIVERPOSTSYNC_TARGET="${targetPath}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_FILE="/tmp/linbo-driver-install.$$.reg"', `DRIVERPOSTSYNC_REGISTRY_FILE="${path.join(runtimeDir, 'registry.reg')}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_LOG="/tmp/linbo-driverpostsync-registry.$$"', `DRIVERPOSTSYNC_REGISTRY_LOG="${path.join(runtimeDir, 'registry.log')}"`);
    const safeHookPath = path.join(runtimeDir, 'hook.sh');
    fs.writeFileSync(safeHookPath, safeHook, { mode: 0o755 });

    const { stdout } = await runCommand(
      'sh',
      ['-c', '. "$1"; hook_rc=$?; echo "HOOK_RC=$hook_rc"', 'sh', safeHookPath],
      { encoding: 'utf8', env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    expect(stdout).toContain('HOOK_RC=1');
    expect(fs.readFileSync(logPath, 'utf8')).toContain('installation disabled');
    expect(fs.existsSync(path.join(targetPath, 'pnputil-install.cmd'))).toBe(false);
    const registry = fs.readFileSync(registryCapture, 'utf8');
    expect(registry).toContain('"LinboDriverInstall"=-');
    expect(registry).toContain('"!LinboDriverInstall"=-');
    expect(registry).not.toContain('cmd.exe');
  });

  test('skips rsync and Windows target changes for a non-Windows image target', async () => {
    const { setProfileImage } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'linux-image');
    const profileDir = path.join(env.driversBase, 'NonWindowsProfile');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'linux-image.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=*\n');
    await setProfileImage('NonWindowsProfile', 'linux-image');

    const runtimeDir = path.join(env.tmpRoot, 'non-windows-runtime');
    const binDir = path.join(runtimeDir, 'bin');
    const cachePath = path.join(runtimeDir, 'cache');
    const targetPath = path.join(runtimeDir, 'target');
    const windowsRoot = path.join(runtimeDir, 'not-windows');
    const logPath = path.join(runtimeDir, 'hook.log');
    const rsyncMarker = path.join(runtimeDir, 'rsync-called');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(targetPath, { recursive: true });
    fs.writeFileSync(path.join(targetPath, 'keep.txt'), 'untouched');
    fs.writeFileSync(
      path.join(binDir, 'rsync'),
      `#!/bin/sh\ntouch "${rsyncMarker}"\nexit 0\n`,
      { mode: 0o755 }
    );

    const generatedHook = fs.readFileSync(path.join(imgDir, 'linux-image.driverpostsync'), 'utf8');
    const safeHook = generatedHook
      .replace('DRIVERPOSTSYNC_LOG="/tmp/linbo-driverpostsync.log"', `DRIVERPOSTSYNC_LOG="${logPath}"`)
      .replace('DRIVERPOSTSYNC_CACHE="/cache/linbo-driverprofiles/$DRIVERPOSTSYNC_IMAGE"', `DRIVERPOSTSYNC_CACHE="${cachePath}"`)
      .replace('DRIVERPOSTSYNC_WINDOWS_ROOT="/mnt"', `DRIVERPOSTSYNC_WINDOWS_ROOT="${windowsRoot}"`)
      .replace('DRIVERPOSTSYNC_TARGET="/mnt/Drivers/LINBO"', `DRIVERPOSTSYNC_TARGET="${targetPath}"`);
    const safeHookPath = path.join(runtimeDir, 'hook.sh');
    fs.writeFileSync(safeHookPath, safeHook, { mode: 0o755 });

    const { stdout } = await runCommand(
      'sh',
      ['-c', '. "$1"; hook_rc=$?; echo "HOOK_RC=$hook_rc"', 'sh', safeHookPath],
      { encoding: 'utf8', env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    expect(stdout).toContain('HOOK_RC=0');
    expect(fs.readFileSync(logPath, 'utf8')).toContain('Non-Windows target detected');
    expect(fs.existsSync(rsyncMarker)).toBe(false);
    expect(fs.readFileSync(path.join(targetPath, 'keep.txt'), 'utf8')).toBe('untouched');
  });

  test('vendor wildcard still enforces a final product line without trailing newline', async () => {
    const { setProfileImage } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'product-filter');
    const profileDir = path.join(env.driversBase, 'WildcardProduct');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'product-filter.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor = *\nproduct = NeverThisModel');
    fs.writeFileSync(path.join(profileDir, 'driver.inf'), 'must-not-copy');
    await setProfileImage('WildcardProduct', 'product-filter');

    const runtimeDir = path.join(env.tmpRoot, 'wildcard-product-runtime');
    const binDir = path.join(runtimeDir, 'bin');
    const cachePath = path.join(runtimeDir, 'cache');
    const targetPath = path.join(runtimeDir, 'target');
    const windowsRoot = path.join(runtimeDir, 'windows-root');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(windowsRoot, 'Windows', 'System32', 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(binDir, 'rsync'),
      profileRsyncScript(profileDir),
      { mode: 0o755 }
    );
    fs.writeFileSync(path.join(binDir, 'linbo_patch_registry'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const generatedHook = fs.readFileSync(path.join(imgDir, 'product-filter.driverpostsync'), 'utf8');
    const safeHook = generatedHook
      .replace('DRIVERPOSTSYNC_LOG="/tmp/linbo-driverpostsync.log"', `DRIVERPOSTSYNC_LOG="${path.join(runtimeDir, 'hook.log')}"`)
      .replace('DRIVERPOSTSYNC_RSYNC_LOG="/tmp/linbo-driverpostsync-rsync.$$"', `DRIVERPOSTSYNC_RSYNC_LOG="${path.join(runtimeDir, 'rsync.log')}"`)
      .replace('DRIVERPOSTSYNC_CACHE="/cache/linbo-driverprofiles/$DRIVERPOSTSYNC_IMAGE"', `DRIVERPOSTSYNC_CACHE="${cachePath}"`)
      .replace('DRIVERPOSTSYNC_WINDOWS_ROOT="/mnt"', `DRIVERPOSTSYNC_WINDOWS_ROOT="${windowsRoot}"`)
      .replace('DRIVERPOSTSYNC_TARGET="/mnt/Drivers/LINBO"', `DRIVERPOSTSYNC_TARGET="${targetPath}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_FILE="/tmp/linbo-driver-install.$$.reg"', `DRIVERPOSTSYNC_REGISTRY_FILE="${path.join(runtimeDir, 'registry.reg')}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_LOG="/tmp/linbo-driverpostsync-registry.$$"', `DRIVERPOSTSYNC_REGISTRY_LOG="${path.join(runtimeDir, 'registry.log')}"`)
      .replace(/SYS_VENDOR=.*\n/, 'SYS_VENDOR="Any Vendor"\n')
      .replace(/PRODUCT_NAME=.*\n/, 'PRODUCT_NAME="Different Product"\n');
    const safeHookPath = path.join(runtimeDir, 'hook.sh');
    fs.writeFileSync(safeHookPath, safeHook, { mode: 0o755 });

    const { stdout } = await runCommand(
      'sh',
      ['-c', '. "$1"; hook_rc=$?; echo "HOOK_RC=$hook_rc"', 'sh', safeHookPath],
      { encoding: 'utf8', env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    expect(stdout).toContain('HOOK_RC=0');
    expect(fs.existsSync(path.join(targetPath, 'WildcardProduct', 'driver.inf'))).toBe(false);
  });

  test('product wildcard matches from a non-empty working directory without glob expansion', async () => {
    const { setProfileImage } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'product-wildcard');
    const profileDir = path.join(env.driversBase, 'AllLenovoProducts');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'product-wildcard.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, 'match.conf'),
      '[match]\n; keep standard INI comments compatible\nvendor = LENOVO\nproduct = *\n'
    );
    fs.writeFileSync(path.join(profileDir, 'driver.inf'), 'must-copy');
    await setProfileImage('AllLenovoProducts', 'product-wildcard');

    const runtimeDir = path.join(env.tmpRoot, 'product-wildcard-runtime');
    const nonEmptyCwd = path.join(runtimeDir, 'non-empty-cwd');
    const binDir = path.join(runtimeDir, 'bin');
    const cachePath = path.join(runtimeDir, 'cache');
    const targetPath = path.join(runtimeDir, 'target');
    const windowsRoot = path.join(runtimeDir, 'windows-root');
    const logPath = path.join(runtimeDir, 'hook.log');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(nonEmptyCwd, { recursive: true });
    fs.writeFileSync(path.join(nonEmptyCwd, 'glob-target-one'), '');
    fs.writeFileSync(path.join(nonEmptyCwd, 'glob-target-two'), '');
    fs.mkdirSync(path.join(windowsRoot, 'Windows', 'System32', 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(binDir, 'rsync'),
      profileRsyncScript(profileDir),
      { mode: 0o755 }
    );
    fs.writeFileSync(path.join(binDir, 'linbo_patch_registry'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const generatedHook = fs.readFileSync(
      path.join(imgDir, 'product-wildcard.driverpostsync'),
      'utf8'
    );
    const safeHook = generatedHook
      .replace('DRIVERPOSTSYNC_LOG="/tmp/linbo-driverpostsync.log"', `DRIVERPOSTSYNC_LOG="${logPath}"`)
      .replace('DRIVERPOSTSYNC_RSYNC_LOG="/tmp/linbo-driverpostsync-rsync.$$"', `DRIVERPOSTSYNC_RSYNC_LOG="${path.join(runtimeDir, 'rsync.log')}"`)
      .replace('DRIVERPOSTSYNC_CACHE="/cache/linbo-driverprofiles/$DRIVERPOSTSYNC_IMAGE"', `DRIVERPOSTSYNC_CACHE="${cachePath}"`)
      .replace('DRIVERPOSTSYNC_WINDOWS_ROOT="/mnt"', `DRIVERPOSTSYNC_WINDOWS_ROOT="${windowsRoot}"`)
      .replace('DRIVERPOSTSYNC_TARGET="/mnt/Drivers/LINBO"', `DRIVERPOSTSYNC_TARGET="${targetPath}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_FILE="/tmp/linbo-driver-install.$$.reg"', `DRIVERPOSTSYNC_REGISTRY_FILE="${path.join(runtimeDir, 'registry.reg')}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_LOG="/tmp/linbo-driverpostsync-registry.$$"', `DRIVERPOSTSYNC_REGISTRY_LOG="${path.join(runtimeDir, 'registry.log')}"`)
      .replace(/SYS_VENDOR=.*\n/, 'SYS_VENDOR="LENOVO"\n')
      .replace(/PRODUCT_NAME=.*\n/, 'PRODUCT_NAME="Any Lenovo Model"\n');
    const safeHookPath = path.join(runtimeDir, 'hook.sh');
    fs.writeFileSync(safeHookPath, safeHook, { mode: 0o755 });

    const { stdout } = await runCommand(
      'sh',
      ['-c', '. "$1"; hook_rc=$?; echo "HOOK_RC=$hook_rc"', 'sh', safeHookPath],
      {
        cwd: nonEmptyCwd,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      }
    );

    expect(stdout).toContain('HOOK_RC=0');
    expect(fs.readFileSync(logPath, 'utf8')).toContain('wildcard product');
    expect(fs.readFileSync(
      path.join(targetPath, 'AllLenovoProducts', 'driver.inf'),
      'utf8'
    )).toBe('must-copy');
  });

  test('propagates a driver payload copy failure into the hook status', async () => {
    const { setProfileImage } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'copy-failure');
    const profileDir = path.join(env.driversBase, 'CopyFailureProfile');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'copy-failure.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=*\n');
    fs.writeFileSync(path.join(profileDir, 'driver.inf'), 'driver');
    await setProfileImage('CopyFailureProfile', 'copy-failure');

    const runtimeDir = path.join(env.tmpRoot, 'copy-failure-runtime');
    const binDir = path.join(runtimeDir, 'bin');
    const windowsRoot = path.join(runtimeDir, 'windows-root');
    const cachePath = path.join(runtimeDir, 'cache');
    const targetPath = path.join(runtimeDir, 'target');
    const logPath = path.join(runtimeDir, 'hook.log');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(windowsRoot, 'Windows', 'System32', 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(binDir, 'rsync'),
      profileRsyncScript(profileDir),
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(binDir, 'cp'),
      '#!/bin/sh\nif [ "$1" = "-R" ]; then exit 7; fi\nexec /bin/cp "$@"\n',
      { mode: 0o755 }
    );
    fs.writeFileSync(path.join(binDir, 'linbo_patch_registry'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const generatedHook = fs.readFileSync(path.join(imgDir, 'copy-failure.driverpostsync'), 'utf8');
    const safeHook = generatedHook
      .replace('DRIVERPOSTSYNC_LOG="/tmp/linbo-driverpostsync.log"', `DRIVERPOSTSYNC_LOG="${logPath}"`)
      .replace('DRIVERPOSTSYNC_RSYNC_LOG="/tmp/linbo-driverpostsync-rsync.$$"', `DRIVERPOSTSYNC_RSYNC_LOG="${path.join(runtimeDir, 'rsync.log')}"`)
      .replace('DRIVERPOSTSYNC_CACHE="/cache/linbo-driverprofiles/$DRIVERPOSTSYNC_IMAGE"', `DRIVERPOSTSYNC_CACHE="${cachePath}"`)
      .replace('DRIVERPOSTSYNC_WINDOWS_ROOT="/mnt"', `DRIVERPOSTSYNC_WINDOWS_ROOT="${windowsRoot}"`)
      .replace('DRIVERPOSTSYNC_TARGET="/mnt/Drivers/LINBO"', `DRIVERPOSTSYNC_TARGET="${targetPath}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_FILE="/tmp/linbo-driver-install.$$.reg"', `DRIVERPOSTSYNC_REGISTRY_FILE="${path.join(runtimeDir, 'registry.reg')}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_LOG="/tmp/linbo-driverpostsync-registry.$$"', `DRIVERPOSTSYNC_REGISTRY_LOG="${path.join(runtimeDir, 'registry.log')}"`);
    const safeHookPath = path.join(runtimeDir, 'hook.sh');
    fs.writeFileSync(safeHookPath, safeHook, { mode: 0o755 });

    const { stdout } = await runCommand(
      'sh',
      ['-c', '. "$1"; hook_rc=$?; echo "HOOK_RC=$hook_rc"', 'sh', safeHookPath],
      { encoding: 'utf8', env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    expect(stdout).toContain('HOOK_RC=1');
    expect(fs.readFileSync(logPath, 'utf8')).toContain('Failed to copy driver payload: CopyFailureProfile');
    expect(fs.existsSync(path.join(targetPath, 'CopyFailureProfile'))).toBe(false);
  });

  test('keeps the previous hook intact if atomic replacement fails', async () => {
    const { setProfileImage, regeneratePostsync } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'atomic-image');
    const firstProfileDir = path.join(env.driversBase, 'FirstProfile');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'atomic-image.qcow2'), '');
    fs.mkdirSync(firstProfileDir, { recursive: true });
    fs.writeFileSync(path.join(firstProfileDir, 'match.conf'), '[match]\nvendor=First\n');
    await setProfileImage('FirstProfile', 'atomic-image');

    const hookPath = path.join(imgDir, 'atomic-image.driverpostsync');
    const originalHook = fs.readFileSync(hookPath, 'utf8');
    const secondProfileDir = path.join(env.driversBase, 'SecondProfile');
    fs.mkdirSync(secondProfileDir, { recursive: true });
    fs.writeFileSync(path.join(secondProfileDir, 'match.conf'), '[match]\nvendor=Second\n');
    fs.writeFileSync(path.join(secondProfileDir, 'image.conf'), 'image = atomic-image\n');

    const nodeFs = require('fs');
    const originalRename = nodeFs.promises.rename.bind(nodeFs.promises);
    const renameSpy = jest.spyOn(nodeFs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (destination === hookPath && source.startsWith(hookPath + '.tmp.')) {
        const err = new Error('simulated atomic hook rename failure');
        err.code = 'EIO';
        throw err;
      }
      return originalRename(source, destination);
    });

    try {
      await expect(regeneratePostsync('atomic-image'))
        .rejects.toThrow(/simulated atomic hook rename failure/);
    } finally {
      renameSpy.mockRestore();
    }

    expect(fs.readFileSync(hookPath, 'utf8')).toBe(originalHook);
    expect(fs.readdirSync(imgDir).filter(name => name.startsWith('atomic-image.driverpostsync.tmp.')))
      .toEqual([]);
  });

  test('records a real rsync failure and keeps the last-known-good cached profile', async () => {
    const { setProfileImage } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'rsync-failure');
    const profileDir = path.join(env.driversBase, 'FailureProfile');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'rsync-failure.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    await setProfileImage('FailureProfile', 'rsync-failure');

    const generatedHook = fs.readFileSync(
      path.join(imgDir, 'rsync-failure.driverpostsync'),
      'utf8'
    );
    const runtimeDir = path.join(env.tmpRoot, 'hook-runtime');
    const binDir = path.join(runtimeDir, 'bin');
    const logPath = path.join(runtimeDir, 'driverpostsync.log');
    const rsyncLogPath = path.join(runtimeDir, 'rsync.log');
    const cachePath = path.join(runtimeDir, 'cache');
    const targetPath = path.join(runtimeDir, 'target');
    const windowsRoot = path.join(runtimeDir, 'windows-root');
    const persistedLog = path.join(runtimeDir, 'persisted.log');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(windowsRoot, 'Windows', 'System32', 'config'), { recursive: true });
    fs.mkdirSync(path.join(cachePath, 'FailureProfile'), { recursive: true });
    fs.mkdirSync(path.join(cachePath, '.match'), { recursive: true });
    fs.writeFileSync(path.join(cachePath, '.match', 'FailureProfile.conf'), '[match]\nvendor=*\n');
    fs.writeFileSync(path.join(cachePath, 'FailureProfile', 'match.conf'), '[match]\nvendor=*\n');
    fs.writeFileSync(path.join(cachePath, 'FailureProfile', 'cached.inf'), 'last-known-good');
    const fakeRsync = path.join(binDir, 'rsync');
    fs.writeFileSync(fakeRsync, '#!/bin/sh\necho "simulated rsync failure" >&2\nexit 23\n', { mode: 0o755 });

    const safeHook = generatedHook
      .replace('DRIVERPOSTSYNC_LOG="/tmp/linbo-driverpostsync.log"', `DRIVERPOSTSYNC_LOG="${logPath}"`)
      .replace('DRIVERPOSTSYNC_RSYNC_LOG="/tmp/linbo-driverpostsync-rsync.$$"', `DRIVERPOSTSYNC_RSYNC_LOG="${rsyncLogPath}"`)
      .replace('DRIVERPOSTSYNC_CACHE="/cache/linbo-driverprofiles/$DRIVERPOSTSYNC_IMAGE"', `DRIVERPOSTSYNC_CACHE="${cachePath}"`)
      .replace('DRIVERPOSTSYNC_WINDOWS_ROOT="/mnt"', `DRIVERPOSTSYNC_WINDOWS_ROOT="${windowsRoot}"`)
      .replace('DRIVERPOSTSYNC_TARGET="/mnt/Drivers/LINBO"', `DRIVERPOSTSYNC_TARGET="${targetPath}"`)
      .replace(
        'cp "$DRIVERPOSTSYNC_LOG" "/cache/linbo-driverpostsync.log" 2>/dev/null',
        `cp "$DRIVERPOSTSYNC_LOG" "${persistedLog}" 2>/dev/null`
      );
    const safeHookPath = path.join(runtimeDir, 'hook.sh');
    fs.writeFileSync(safeHookPath, safeHook, { mode: 0o755 });

    const { stdout } = await runCommand(
      'sh',
      ['-c', '. "$1"; hook_rc=$?; echo "HOOK_RC=$hook_rc"', 'sh', safeHookPath],
      { encoding: 'utf8', env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    expect(stdout).toContain('HOOK_RC=1');
    expect(fs.readFileSync(logPath, 'utf8')).toContain('simulated rsync failure');
    expect(fs.readFileSync(logPath, 'utf8')).toContain('Failed to sync match metadata: FailureProfile');
    expect(fs.readFileSync(logPath, 'utf8')).toContain('Failed to sync matched profile: FailureProfile');
    expect(fs.readFileSync(logPath, 'utf8')).not.toContain('Synced matched profile: FailureProfile');
    expect(fs.readFileSync(path.join(cachePath, 'FailureProfile', 'cached.inf'), 'utf8'))
      .toBe('last-known-good');
    expect(fs.readdirSync(cachePath).filter(name => name.startsWith('.staging-'))).toEqual([]);
  });

  test('logs an unreliable registry helper status without marking the hook failed', async () => {
    const { setProfileImage } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'registry-failure');
    const profileDir = path.join(env.driversBase, 'RegistryProfile');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'registry-failure.qcow2'), '');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');
    await setProfileImage('RegistryProfile', 'registry-failure');

    const generatedHook = fs.readFileSync(
      path.join(imgDir, 'registry-failure.driverpostsync'),
      'utf8'
    );
    const runtimeDir = path.join(env.tmpRoot, 'registry-hook-runtime');
    const binDir = path.join(runtimeDir, 'bin');
    const logPath = path.join(runtimeDir, 'driverpostsync.log');
    const cachePath = path.join(runtimeDir, 'cache');
    const targetPath = path.join(runtimeDir, 'target');
    const windowsRoot = path.join(runtimeDir, 'windows-root');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(windowsRoot, 'Windows', 'System32', 'config'), { recursive: true });
    fs.writeFileSync(path.join(binDir, 'rsync'), profileRsyncScript(profileDir), { mode: 0o755 });
    fs.writeFileSync(
      path.join(binDir, 'linbo_patch_registry'),
      '#!/bin/sh\necho "simulated registry failure" >&2\nexit 9\n',
      { mode: 0o755 }
    );

    const safeHook = generatedHook
      .replace('DRIVERPOSTSYNC_LOG="/tmp/linbo-driverpostsync.log"', `DRIVERPOSTSYNC_LOG="${logPath}"`)
      .replace('DRIVERPOSTSYNC_RSYNC_LOG="/tmp/linbo-driverpostsync-rsync.$$"', `DRIVERPOSTSYNC_RSYNC_LOG="${path.join(runtimeDir, 'rsync.log')}"`)
      .replace('DRIVERPOSTSYNC_CACHE="/cache/linbo-driverprofiles/$DRIVERPOSTSYNC_IMAGE"', `DRIVERPOSTSYNC_CACHE="${cachePath}"`)
      .replace('DRIVERPOSTSYNC_WINDOWS_ROOT="/mnt"', `DRIVERPOSTSYNC_WINDOWS_ROOT="${windowsRoot}"`)
      .replace('DRIVERPOSTSYNC_TARGET="/mnt/Drivers/LINBO"', `DRIVERPOSTSYNC_TARGET="${targetPath}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_FILE="/tmp/linbo-driver-install.$$.reg"', `DRIVERPOSTSYNC_REGISTRY_FILE="${path.join(runtimeDir, 'registry.reg')}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_LOG="/tmp/linbo-driverpostsync-registry.$$"', `DRIVERPOSTSYNC_REGISTRY_LOG="${path.join(runtimeDir, 'registry.log')}"`)
      .replace(
        'cp "$DRIVERPOSTSYNC_LOG" "/cache/linbo-driverpostsync.log" 2>/dev/null',
        `cp "$DRIVERPOSTSYNC_LOG" "${path.join(runtimeDir, 'persisted.log')}" 2>/dev/null`
      );
    const safeHookPath = path.join(runtimeDir, 'hook.sh');
    fs.writeFileSync(safeHookPath, safeHook, { mode: 0o755 });

    const { stdout } = await runCommand(
      'sh',
      ['-c', '. "$1"; hook_rc=$?; echo "HOOK_RC=$hook_rc"', 'sh', safeHookPath],
      { encoding: 'utf8', env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    const log = fs.readFileSync(logPath, 'utf8');
    expect(stdout).toContain('HOOK_RC=0');
    expect(log).toContain('simulated registry failure');
    expect(log).toContain('LINBO 7.4.5 exit status is not reliable');
    expect(log).not.toContain('Removed stale LinboDriverInstall RunOnce value');
  });

  test('writes a cleanup tombstone when last profile assignment is removed', async () => {
    const { setProfileImage, removeProfileImage } = getModule();

    const imgDir = path.join(env.linboDir, 'images', 'win12');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'win12.qcow2'), '');

    const profileDir = path.join(env.driversBase, 'LenovoX1');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Lenovo\nproduct=X1\n');

    await setProfileImage('LenovoX1', 'win12');
    const driverpostsync = path.join(imgDir, 'win12.driverpostsync');
    expect(fs.existsSync(driverpostsync)).toBe(true);

    await removeProfileImage('LenovoX1');
    expect(fs.existsSync(driverpostsync)).toBe(true);
    const tombstone = fs.readFileSync(driverpostsync, 'utf8');
    expect(tombstone).toContain('driverpostsync tombstone');
    expect(tombstone).toContain('rm -rf "$DRIVERPOSTSYNC_TARGET" "$DRIVERPOSTSYNC_CACHE"');
    expect(tombstone).toContain('"LinboDriverInstall"=-');
    expect(tombstone).toContain('"!LinboDriverInstall"=-');
    expect(tombstone).toContain('> "$DRIVERPOSTSYNC_REGISTRY_LOG" 2>&1');
    expect(tombstone).not.toMatch(/^linbo_patch_registry[^\n]*\|\s*tee/m);
    expect(tombstone).toContain('LINBO 7.4.5 exit status is not reliable');
    expect(tombstone).toContain('DRIVERPOSTSYNC_RC=0');
    expect(tombstone).toContain('return "$DRIVERPOSTSYNC_RC"');
    expect(fs.statSync(driverpostsync).mode & 0o111).not.toBe(0);
    await expect(runCommand('sh', ['-n', driverpostsync])).resolves.toBeDefined();
  });

  test('returns failure from a cleanup tombstone when managed state cannot be removed', async () => {
    const { regeneratePostsync } = getModule();
    const imgDir = path.join(env.linboDir, 'images', 'tombstone-failure');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'tombstone-failure.qcow2'), '');
    await regeneratePostsync('tombstone-failure');

    const runtimeDir = path.join(env.tmpRoot, 'tombstone-failure-runtime');
    const binDir = path.join(runtimeDir, 'bin');
    const windowsRoot = path.join(runtimeDir, 'windows-root');
    const cachePath = path.join(runtimeDir, 'cache');
    const targetPath = path.join(runtimeDir, 'target');
    const logPath = path.join(runtimeDir, 'hook.log');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(windowsRoot, 'Windows', 'System32', 'config'), { recursive: true });
    fs.mkdirSync(cachePath, { recursive: true });
    fs.mkdirSync(targetPath, { recursive: true });
    fs.writeFileSync(
      path.join(binDir, 'rm'),
      `#!/bin/sh\nfor arg in "$@"; do [ "$arg" = "${targetPath}" ] && exit 7; done\nexec /bin/rm "$@"\n`,
      { mode: 0o755 }
    );
    fs.writeFileSync(path.join(binDir, 'linbo_patch_registry'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const generatedHook = fs.readFileSync(
      path.join(imgDir, 'tombstone-failure.driverpostsync'),
      'utf8'
    );
    const safeHook = generatedHook
      .replace('DRIVERPOSTSYNC_LOG="/tmp/linbo-driverpostsync.log"', `DRIVERPOSTSYNC_LOG="${logPath}"`)
      .replace('DRIVERPOSTSYNC_CACHE="/cache/linbo-driverprofiles/$DRIVERPOSTSYNC_IMAGE"', `DRIVERPOSTSYNC_CACHE="${cachePath}"`)
      .replace('DRIVERPOSTSYNC_WINDOWS_ROOT="/mnt"', `DRIVERPOSTSYNC_WINDOWS_ROOT="${windowsRoot}"`)
      .replace('DRIVERPOSTSYNC_TARGET="/mnt/Drivers/LINBO"', `DRIVERPOSTSYNC_TARGET="${targetPath}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_FILE="/tmp/linbo-driver-install-remove.$$.reg"', `DRIVERPOSTSYNC_REGISTRY_FILE="${path.join(runtimeDir, 'registry.reg')}"`)
      .replace('DRIVERPOSTSYNC_REGISTRY_LOG="/tmp/linbo-driverpostsync-registry.$$"', `DRIVERPOSTSYNC_REGISTRY_LOG="${path.join(runtimeDir, 'registry.log')}"`);
    const safeHookPath = path.join(runtimeDir, 'hook.sh');
    fs.writeFileSync(safeHookPath, safeHook, { mode: 0o755 });

    const { stdout } = await runCommand(
      'sh',
      ['-c', '. "$1"; hook_rc=$?; echo "HOOK_RC=$hook_rc"', 'sh', safeHookPath],
      { encoding: 'utf8', env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } }
    );

    expect(stdout).toContain('HOOK_RC=1');
    expect(fs.readFileSync(logPath, 'utf8')).toContain('Failed to clear managed target or image cache');
  });

  test('regenerates the old image hook when a profile moves to a new image', async () => {
    const { setProfileImage } = getModule();
    for (const image of ['old-image', 'new-image']) {
      const imageDir = path.join(env.linboDir, 'images', image);
      fs.mkdirSync(imageDir, { recursive: true });
      fs.writeFileSync(path.join(imageDir, `${image}.qcow2`), '');
    }
    const profileDir = path.join(env.driversBase, 'MovingProfile');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Moving\n');

    await setProfileImage('MovingProfile', 'old-image');
    await setProfileImage('MovingProfile', 'new-image');

    const oldHook = fs.readFileSync(
      path.join(env.linboDir, 'images', 'old-image', 'old-image.driverpostsync'),
      'utf8'
    );
    const newHook = fs.readFileSync(
      path.join(env.linboDir, 'images', 'new-image', 'new-image.driverpostsync'),
      'utf8'
    );
    expect(oldHook).toContain('driverpostsync tombstone');
    expect(oldHook).not.toContain('DRIVERPOSTSYNC_PROFILES="MovingProfile"');
    expect(newHook).toContain('DRIVERPOSTSYNC_PROFILES="MovingProfile"');
  });
});
