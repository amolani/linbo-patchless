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
    expect(rules).toContain('THIRD-PARTY-NOTICES.txt');
    expect(rules).toContain('README.Debian');
    expect(rules).toContain("-name '.eslintrc.*'");
    expect(rules).toContain("-name '.npmignore'");
    expect(rules).toContain('pino-http/scripts/benchmark');
    expect(workflow).toContain('Package contains npm development metadata rejected by Lintian');
    expect(workflow).toContain('node_modules/pino-http/scripts/benchmark');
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

    expect(sourceFormat.trim()).toBe('3.0 (native)');
    expect(changelog).toMatch(/^linbo-patchless \(1\.0\.0\)/);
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
    expect(unit).not.toMatch(/api[-_]?key/i);
    expect(postinst).toContain('/usr/sbin/linbo-patchless-configure');
    expect(postinst).toContain('systemctl is-active --quiet linbo-patchless.service');
    expect(postinst).toContain('/health/live');
    expect(configurator).toContain('ensure_env PATCHLESS_HOST "127.0.0.1"');
    expect(configurator).toContain('removed legacy API-key file');
    expect(configurator).toContain('WorkingDirectory=/opt/linbo-patchless');
    expect(configurator).toContain('LEGACY_WANTS_LINK');
    expect(configurator).toContain('removed the legacy source-installer systemd unit');
  });

  test('purge never removes LINBO images or driver profiles', () => {
    const postrm = read('debian/linbo-patchless.postrm');

    expect(postrm).toContain('if [ "$1" = "purge" ]');
    expect(postrm).not.toMatch(/rm[^\n]*\/srv\/linbo/);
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
