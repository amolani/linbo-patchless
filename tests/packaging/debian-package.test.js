const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..', '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

describe('Debian package', () => {
  test('declares the supported runtime and architecture-independent payload', () => {
    const control = read('debian/control');

    expect(control).toContain('Package: linbo-patchless');
    expect(control).toContain('Architecture: all');
    expect(control).toMatch(/linuxmuster-linbo7 \(>= 4\.3\.33-0\)/);
    expect(control).toMatch(/nodejs \(>= 20\)/);
    expect(control).toMatch(/7zip \(>= 25\.01\)/);
    expect(control).toMatch(/\n curl,/);
  });

  test('bundles locked production dependencies without optional native modules', () => {
    const rules = read('debian/rules');
    const builder = read('scripts/build-deb.sh');
    const workflow = read('.github/workflows/ci.yml');

    expect(rules).toContain('npm ci --omit=dev --omit=optional');
    expect(rules).toContain('node_modules');
    expect(rules).toContain('generate-third-party-notices.js');
    expect(rules).toContain('sanitize-production-manifests.js');
    expect(rules).toContain('THIRD-PARTY-NOTICES.txt');
    expect(rules).toContain('README.Debian');
    expect(rules).toContain('linbo-patchless-configure.8');
    expect(read('debian/linbo-patchless-configure.8')).toContain('.TH LINBO-PATCHLESS-CONFIGURE 8');
    expect(rules).toContain("-name '.eslintrc.*'");
    expect(rules).toContain("-name '.npmignore'");
    expect(rules).toContain("-iname tests");
    expect(rules).toContain("-iname benchmarks");
    expect(rules).toContain("-name '.gitattributes'");
    expect(rules).toContain("-name 'tsconfig.json'");
    expect(rules).toContain("-name '.nycrc'");
    expect(rules).toContain("-name '.coveralls.yml'");
    expect(rules).toContain("-iname '*.test.js'");
    expect(rules).toContain("-iname 'example-*.js'");
    expect(rules).toContain("-iname 'bench.js'");
    expect(rules).toContain("-iname examples");
    expect(rules).toContain("-iname fixtures");
    expect(rules).toContain("-iname help");
    expect(rules).toContain("-name '.*'");
    expect(rules).toContain("-iname '*.d.ts'");
    expect(rules).toContain("-iname '*.cts'");
    expect(rules).toContain("-iname '*.gypi'");
    expect(rules).toContain("-iname '*.png'");
    expect(rules).toContain("! -iname 'license*'");
    expect(rules).toContain('pino-http/scripts');
    expect(rules).toContain('node_modules/.bin');
    expect(rules).toContain('mime/src/build.js');
    expect(rules).toContain('pino-pretty/coverage-map.js');
    expect(rules).toContain('pino/index.html');
    expect(rules).toContain('delete pkg.devDependencies');
    expect(rules).toContain('delete pkg.scripts');
    expect(rules).not.toContain('install -m 0644 package.json package-lock.json');
    expect(workflow).toContain('Package contains npm development metadata rejected by Lintian');
    expect(workflow).toContain('Package contains npm tests, benchmarks, or CI metadata');
    expect(workflow).toContain('Package contains npm benchmark files or private test keys');
    expect(workflow).toContain('Package contains non-license npm documentation');
    expect(workflow).toContain("-name 'id_rsa*'");
    expect(workflow).toContain("-name 'Jenkinsfile'");
    expect(workflow).toContain("-iname 'test-*.js'");
    expect(workflow).toContain("-iname '*.bat'");
    expect(workflow).toContain('test ! -e "$package_root/usr/lib/linbo-patchless/package-lock.json"');
    expect(workflow).toContain('sanitize-production-manifests.js');
    expect(workflow).toContain('--check');
    expect(read('debian/linbo-patchless.docs')).not.toContain('packaging/README.md');
    expect(builder).toContain('mktemp -d /tmp/linbo-patchless-build.');
    expect(builder).toContain('dpkg-buildpackage --build=binary --no-sign');
    expect(builder).toContain('APP_VERSION');
    expect(builder).toContain('DEBIAN_VERSION');
  });

  test('uses a buildable native source format and records bundled licenses', () => {
    const changelog = read('debian/changelog');
    const sourceFormat = read('debian/source/format');
    const copyright = read('debian/copyright');
    const appVersion = JSON.parse(read('package.json')).version;

    expect(sourceFormat.trim()).toBe('3.0 (native)');
    expect(changelog.startsWith(`linbo-patchless (${appVersion})`)).toBe(true);
    expect(copyright).toContain('THIRD-PARTY-NOTICES.txt');
  });

  test('generates consolidated notices from the installed dependency tree', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchless-notices-'));
    const outputFile = path.join(tempDir, 'THIRD-PARTY-NOTICES.txt');

    try {
      const result = spawnSync(process.execPath, [
        path.join(root, 'scripts/generate-third-party-notices.js'),
        path.join(root, 'node_modules'),
        outputFile,
      ], { encoding: 'utf8' });

      expect(result.status).toBe(0);
      const notices = fs.readFileSync(outputFile, 'utf8');
      expect(notices).toContain('express 4.22.2');
      expect(notices).toContain('Declared license: MIT');
      expect(notices).toMatch(/--- LICEN[CS]E/i);
      expect(notices).toContain('cookie-signature 1.0.7');
      const cookieNotice = notices.split('='.repeat(78))
        .find(section => section.includes('cookie-signature 1.0.7'));
      expect(cookieNotice).toContain('Readme.md (License section)');
      expect(cookieNotice).toContain('Copyright (c) 2012 LearnBoost');
      expect(cookieNotice).not.toContain('License file: none included by upstream');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('sanitizes development-only package metadata without breaking runtime exports', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchless-manifests-'));
    const moduleDir = path.join(tempDir, 'node_modules', 'example');
    const manifestFile = path.join(moduleDir, 'package.json');

    try {
      fs.mkdirSync(moduleDir, { recursive: true });
      fs.writeFileSync(manifestFile, JSON.stringify({
        name: 'example',
        version: '1.0.0',
        main: 'index.js',
        bin: { example: 'missing-cli.js' },
        scripts: { test: 'exit 1' },
        devDependencies: { jest: '^30.0.0' },
        types: 'missing.d.ts',
        exports: {
          '.': { types: './missing.d.ts', require: './index.js' },
        },
      }));

      const sanitizer = path.join(root, 'scripts/sanitize-production-manifests.js');
      const result = spawnSync(process.execPath, [sanitizer, path.join(tempDir, 'node_modules')], {
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);

      const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      expect(manifest.bin).toBeUndefined();
      expect(manifest.scripts).toBeUndefined();
      expect(manifest.devDependencies).toBeUndefined();
      expect(manifest.types).toBeUndefined();
      expect(manifest.exports['.']).toEqual({ require: './index.js' });

      const check = spawnSync(process.execPath, [
        sanitizer,
        path.join(tempDir, 'node_modules'),
        '--check',
      ], { encoding: 'utf8' });
      expect(check.status).toBe(0);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('installs the hardened service without an application API key', () => {
    const unit = read('debian/linbo-patchless.service');
    const postinst = read('debian/linbo-patchless.postinst');
    const configurator = read('packaging/configure-host');

    expect(unit).toContain('User=linbo-patchless');
    expect(unit).toContain('ProtectSystem=strict');
    expect(unit).toContain('MemoryMax=2G');
    expect(unit).toContain('MemorySwapMax=512M');
    expect(unit).toContain('CPUQuota=100%');
    expect(unit).not.toMatch(/api[-_]?key/i);
    expect(postinst).toContain('linbo-patchless-configure');
    expect(postinst).not.toContain('/usr/sbin/linbo-patchless-configure');
    expect(postinst).toContain('systemctl is-active --quiet linbo-patchless.service');
    expect(postinst).toContain('systemctl restart linbo-patchless.service');
    expect(postinst.indexOf('systemctl restart linbo-patchless.service'))
      .toBeLessThan(postinst.indexOf('/health/live'));
    expect(postinst).toContain('/health/live');
    expect(postinst).toContain('single_quote = sprintf("%c", 39)');
    expect(postinst).not.toContain(String.raw`value ~ /^\"`);
    expect(configurator).toContain('detect_server_ipv4');
    expect(configurator).toContain('device" == "server" && "$role" == "addc"');
    expect(configurator).toContain('DEFAULT_PATCHLESS_HOST="127.0.0.1"');
    expect(configurator).toContain('ensure_env PATCHLESS_HOST "$DEFAULT_PATCHLESS_HOST"');
    expect(configurator).toContain('ensure_env PATCHLESS_ALLOWED_HOSTS "$DEFAULT_PATCHLESS_HOST"');
    expect(configurator).toContain('ensure_env PATCHLESS_ARCHIVE_MAX_EXTRACTED_GIB "8"');
    expect(configurator).toContain('chown "$SERVICE_USER":"$SERVICE_GROUP" "$CLIENT_KEY"');
    expect(configurator).toContain('chmod 0600 "$CLIENT_KEY"');
    expect(configurator).toContain('single_quote = sprintf("%c", 39)');
    expect(configurator).not.toContain('chmod 0640 "$CLIENT_KEY"');
    expect(configurator).not.toContain('chown root:"$SERVICE_GROUP" "$CLIENT_KEY"');
    const sourceInstaller = read('install.sh');
    expect(sourceInstaller).toContain('chown "$SERVICE_USER":"$SERVICE_GROUP" "$CLIENT_KEY"');
    expect(sourceInstaller).toContain('chmod 0600 "$CLIENT_KEY"');
    expect(sourceInstaller).toContain('single_quote = sprintf("%c", 39)');
    expect(sourceInstaller).not.toContain('chown root:"$SERVICE_GROUP" "$CLIENT_KEY"');
    expect(configurator).toContain('removed legacy API-key file');
    expect(configurator).toContain('WorkingDirectory=/opt/linbo-patchless');
    expect(configurator).toContain('LEGACY_WANTS_LINK');
    expect(configurator).toContain('removed the legacy source-installer systemd unit');
  });

  test('purge never removes LINBO images or driver profiles', () => {
    const postrm = read('debian/linbo-patchless.postrm');

    expect(postrm).toContain('if [ "$1" = "purge" ]');
    expect(postrm).not.toMatch(/rm[^\n]*\/srv\/linbo/);
    expect(postrm.indexOf('chmod 0600 "$client_key"'))
      .toBeLessThan(postrm.indexOf('ssh-keygen -y -f "$client_key"'));
    expect(postrm).toContain('ssh-keygen -y -f "$client_key"');
    expect(postrm).toContain('cmp -s "$derived_public_key" "$root_public_key"');
    expect(postrm).toContain('public_key_removed=1');
    expect(postrm).toContain('update-linbofs');
  });

  test.each([
    ['bash', 'packaging/configure-host'],
    ['bash', 'scripts/build-deb.sh'],
    ['sh', 'debian/linbo-patchless.postinst'],
    ['sh', 'debian/linbo-patchless.postrm'],
  ])('%s syntax is valid for %s', (shell, relativePath) => {
    const result = spawnSync(shell, ['-n', path.join(root, relativePath)], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });
});
