const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..', '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

describe('Debian package', () => {
  test('declares an amd64 self-contained payload without distribution runtime dependencies', () => {
    const control = read('debian/control');
    const buildDependencies = control.match(
      /^Build-Depends:\n([\s\S]*?)^Standards-Version:/m
    )?.[1];
    const runtimeDependencies = control.match(
      /^Depends:\n([\s\S]*?)^Description:/m
    )?.[1];

    expect(control).toContain('Package: linbo-patchless');
    expect(control).toContain('Architecture: amd64');
    expect(control).toContain('${shlibs:Depends}');
    expect(control).toMatch(/linuxmuster-linbo7 \(>= 4\.3\.33-0\)/);
    expect(buildDependencies).toBeDefined();
    expect(runtimeDependencies).toBeDefined();
    expect(buildDependencies).not.toMatch(/\b(?:nodejs|npm|7zip)\b/);
    expect(runtimeDependencies).not.toMatch(
      /\b(?:nodejs|npm|7zip|dropbear-bin|openssh-client|cpio|xz-utils)\b/
    );
    expect(control).toMatch(/\n curl,/);
    expect(control).toContain('a private Node.js LTS runtime and a private secure 7-Zip');
  });

  test('bundles pinned private runtimes and locked production dependencies', () => {
    const rules = read('debian/rules');
    const builder = read('scripts/build-deb.sh');
    const runtimeFetcher = read('packaging/fetch-lmn73-runtime.sh');
    const runtimeSources = read('packaging/runtime/SOURCES.txt');
    const workflow = read('.github/workflows/ci.yml');
    const lintianOverrides = read('debian/linbo-patchless.lintian-overrides');
    const buildCommands = builder.match(/for command_name in ([^;]+); do/)?.[1];

    expect(rules).toContain(
      'NODE_ARCHIVE := $(CURDIR)/packaging/runtime/node-v24.18.0-linux-x64.tar.xz'
    );
    expect(rules).toContain(
      'SEVEN_ZIP_ARCHIVE := $(CURDIR)/packaging/runtime/7z2602-linux-x64.tar.xz'
    );
    expect(rules).toContain('test "$$("$(NODE_BIN)" --version)" = "v24.18.0"');
    expect(rules).toContain('"$(SEVEN_ZIP_DIST_DIR)/7zz" i');
    expect(rules).toContain(
      '"$(NODE_BIN)" "$(NPM_CLI)" ci --omit=dev --omit=optional --no-audit --no-fund'
    );
    expect(rules).toContain('node_modules');
    expect(rules).toContain('"$(NODE_BIN)" scripts/generate-third-party-notices.js');
    expect(rules).toContain('"$(NODE_BIN)" scripts/sanitize-production-manifests.js');
    expect(rules).toContain('THIRD-PARTY-NOTICES.txt');
    expect(rules).toContain('README.Debian');
    expect(rules).toContain('linbo-patchless-configure.8');
    expect(rules).toContain(
      'install -m 0755 "$(NODE_BIN)" "$(APP_RUNTIME_DIR)/node"'
    );
    expect(rules).toContain(
      'install -m 0755 "$(SEVEN_ZIP_DIST_DIR)/7zz" "$(APP_RUNTIME_DIR)/7zz"'
    );
    expect(rules).toContain('runtime/NODE-LICENSE.txt');
    expect(rules).toContain('runtime/7ZIP-LICENSE.txt');
    expect(rules).toContain('runtime/SOURCES.txt');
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
    expect(workflow).toContain("-type f -name '*.node'");
    expect(workflow).toContain('Package contains npm development metadata rejected by Lintian');
    expect(workflow).toContain('Package contains npm tests, benchmarks, or CI metadata');
    expect(workflow).toContain('Package contains npm benchmark files or private test keys');
    expect(workflow).toContain('Package contains non-license npm documentation');
    expect(workflow).toContain("-name 'id_rsa*'");
    expect(workflow).toContain("-name 'Jenkinsfile'");
    expect(workflow).toContain("-iname 'test-*.js'");
    expect(workflow).toContain("-iname '*.bat'");
    expect(workflow).toContain('test ! -e "$package_root/usr/lib/linbo-patchless/package-lock.json"');
    expect(workflow).toContain(
      'test ! -e "$package_root/usr/lib/linbo-patchless/node_modules/ssh2"'
    );
    expect(workflow).toContain('runtime/NODE-LICENSE.txt.gz');
    expect(workflow).toContain('runtime/7ZIP-LICENSE.txt.gz');
    expect(workflow).toContain('gzip -t');
    expect(workflow).toContain('sanitize-production-manifests.js');
    expect(workflow).toContain('--check');
    expect(lintianOverrides.trim().split('\n').at(-1)).toBe(
      'linbo-patchless binary: embedded-library zlib [usr/lib/linbo-patchless/runtime/node]'
    );
    expect(lintianOverrides).not.toMatch(/^\s*linbo-patchless(?:\s+binary)?:\s*\*/m);
    expect(JSON.parse(read('package.json')).dependencies).not.toHaveProperty('ssh2');
    expect(read('debian/linbo-patchless.docs')).not.toContain('packaging/README.md');
    expect(builder).toContain('mktemp -d /tmp/linbo-patchless-build.');
    expect(builder).toContain('dpkg-buildpackage --build=binary --no-sign');
    expect(builder).toContain('"$PROJECT_DIR/packaging/fetch-lmn73-runtime.sh"');
    expect(buildCommands).toBeDefined();
    expect(buildCommands).not.toMatch(/\b(?:node|npm)\b/);
    expect(builder).toContain('APP_VERSION');
    expect(builder).toContain('DEBIAN_VERSION');
    expect(runtimeFetcher).toContain('NODE_VERSION="24.18.0"');
    expect(runtimeFetcher).toContain('SEVEN_ZIP_VERSION="26.02"');
    expect(runtimeFetcher).toContain(
      'NODE_SHA256="55aa7153f9d88f28d765fcdad5ae6945b5c0f98a36881703817e4c450fa76742"'
    );
    expect(runtimeFetcher).toContain(
      'SEVEN_ZIP_SHA256="41aaba7b1235304ab5aa0624530c67ae829496cd29e875925271efdccc28c03e"'
    );
    expect(runtimeFetcher).toContain('sha256sum --check --status');
    expect(runtimeSources).toContain('node-v24.18.0-linux-x64.tar.xz');
    expect(runtimeSources).toContain('7z2602-linux-x64.tar.xz');
    expect(runtimeSources).toContain('/usr/lib/linbo-patchless/runtime');
  });

  test('uses a buildable native source format and records bundled licenses', () => {
    const changelog = read('debian/changelog');
    const sourceFormat = read('debian/source/format');
    const copyright = read('debian/copyright');
    const appVersion = JSON.parse(read('package.json')).version;

    expect(sourceFormat.trim()).toBe('3.0 (native)');
    expect(changelog.startsWith(`linbo-patchless (${appVersion})`)).toBe(true);
    expect(copyright).toContain('THIRD-PARTY-NOTICES.txt');
    expect(copyright).toContain('pinned upstream Node.js');
    expect(copyright).toContain('/usr/share/doc/linbo-patchless/runtime/');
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

  test('uses the private runtime on Ubuntu 24.04 and 26.04 without an application API key', () => {
    const unit = read('debian/linbo-patchless.service');
    const postinst = read('debian/linbo-patchless.postinst');
    const configurator = read('packaging/configure-host');
    const sourceInstaller = read('install.sh');

    expect(unit).toContain('User=linbo-patchless');
    expect(unit).toContain(
      'ExecStart=/usr/lib/linbo-patchless/runtime/node /usr/lib/linbo-patchless/src/index.js'
    );
    expect(unit).not.toContain('ExecStart=/usr/bin/node ');
    expect(unit).toContain('ProtectSystem=strict');
    expect(unit).toContain('MemoryMax=2G');
    expect(unit).toContain('MemorySwapMax=512M');
    expect(unit).toContain('CPUQuota=100%');
    expect(unit).not.toMatch(/api[-_]?key/i);
    expect(unit).not.toContain('/etc/linbo-patchless/client_key');
    expect(unit).not.toContain('/var/lib/linbo-patchless');
    expect(unit).toContain('ReadOnlyPaths=-/var/log/linuxmuster/linbo');
    expect(unit).toContain('ReadWritePaths=/srv/linbo/drivers /srv/linbo/images');
    expect(postinst).toContain('linbo-patchless-configure');
    expect(postinst).not.toContain('/usr/sbin/linbo-patchless-configure');
    expect(postinst).toContain('systemctl is-active --quiet linbo-patchless.service');
    expect(postinst).toContain('systemctl restart linbo-patchless.service');
    expect(postinst.indexOf('systemctl restart linbo-patchless.service'))
      .toBeLessThan(postinst.indexOf('/health/live'));
    expect(postinst).toContain('/health/live');
    expect(postinst).toContain('single_quote = sprintf("%c", 39)');
    expect(postinst).not.toContain(String.raw`value ~ /^\"`);
    expect(configurator).toContain('[[ "${ID:-}" == "ubuntu" ]]');
    expect(configurator).toContain('24.04|26.04)');
    expect(configurator).toContain('Ubuntu 24.04 or 26.04 is required');
    expect(configurator).not.toContain('"${VERSION_ID:-}" != "26.04"');
    expect(configurator).toContain(
      'BUNDLED_NODE="/usr/lib/linbo-patchless/runtime/node"'
    );
    expect(configurator).toContain(
      'BUNDLED_SEVEN_ZIP="/usr/lib/linbo-patchless/runtime/7zz"'
    );
    expect(configurator).toContain(
      '[[ -x "$BUNDLED_NODE" ]] || fail "bundled Node.js runtime is missing: $BUNDLED_NODE"'
    );
    expect(configurator).toContain(
      '[[ "$NODE_VERSION" == "24.18.0" ]]'
    );
    expect(configurator).toContain(
      '[[ -x "$BUNDLED_SEVEN_ZIP" ]]'
    );
    expect(configurator).toContain(
      '[[ "$SEVEN_ZIP_VERSION" == "26.02" ]]'
    );
    expect(configurator).toContain('SEVEN_ZIP_BIN="$BUNDLED_SEVEN_ZIP"');
    expect(configurator).not.toContain('/usr/bin/7zz /usr/bin/7z');
    expect(configurator).toContain('upsert_env SEVEN_ZIP_BIN "$SEVEN_ZIP_BIN"');
    expect(configurator).toContain('detect_server_ipv4');
    expect(configurator).toContain('device" == "server" && "$role" == "addc"');
    expect(configurator).toContain('DEFAULT_PATCHLESS_HOST="127.0.0.1"');
    expect(configurator).toContain('ensure_env PATCHLESS_HOST "$DEFAULT_PATCHLESS_HOST"');
    expect(configurator).toContain('ensure_env PATCHLESS_ALLOWED_HOSTS "$DEFAULT_PATCHLESS_HOST"');
    expect(configurator).toContain('ensure_env PATCHLESS_ARCHIVE_MAX_EXTRACTED_GIB "8"');
    expect(configurator).toContain('upsert_env LINBO_HWINFO_DIR "$SERVER_HWINFO_DIR"');
    expect(configurator).toContain('single_quote = sprintf("%c", 39)');
    expect(sourceInstaller).toContain('single_quote = sprintf("%c", 39)');
    expect(configurator).toContain('removed legacy API-key file');
    expect(configurator).toContain('WorkingDirectory=/opt/linbo-patchless');
    expect(configurator).toContain('LEGACY_WANTS_LINK');
    expect(configurator).toContain('removed the legacy source-installer systemd unit');

    for (const provisioner of [configurator, sourceInstaller]) {
      expect(provisioner).not.toMatch(/^CLIENT_(?:KEY|PUB)=/m);
      expect(provisioner).not.toMatch(/^DROPBEAR_[A-Z_]+=/m);
      expect(provisioner).not.toMatch(/^LINBOFS_ARCHIVE=/m);
      expect(provisioner).not.toMatch(/\bssh-keygen\b/);
      expect(provisioner).not.toMatch(/\bdropbearkey\b/);
      expect(provisioner).not.toContain('linbofs_contains_client_key');
      expect(provisioner).not.toContain('linbofs_contains_host_key');
      expect(provisioner).not.toMatch(
        /(?:upsert_env|ensure_env)\s+(?:LINBO_CLIENT_SSH_[A-Z_]+|SSH_[A-Z_]+|HEALTH_REQUIRE_SSH)\b/
      );
      expect(provisioner).not.toMatch(/^STATE_DIR=/m);
      expect(provisioner).not.toMatch(/^HWINFO_DIR=/m);
      expect(provisioner).not.toContain('upsert_env HWINFO_DIR');
      expect(provisioner).not.toMatch(/install -d[^\n]*"\$STATE_DIR"/);
      expect(provisioner).not.toMatch(/chown -R[^\n]*"\$STATE_DIR"/);

      expect(provisioner).toContain(
        'LEGACY_CLIENT_KEY_PUBLIC="$CONFIG_DIR/client_key.pub"'
      );
      expect(provisioner).toContain(
        'LEGACY_CLIENT_KEY_MARKER="$CONFIG_DIR/client-key-linbofs.sha256"'
      );
      expect(provisioner).toContain(
        'LEGACY_ROOT_PUBLIC_KEY="/root/.ssh/id_linbo_patchless.pub"'
      );
      expect(provisioner).toContain(
        'if [[ "$legacy_client_material_present" -eq 1 ]]; then'
      );
      expect(provisioner).toContain(
        'expected_hash="$(awk \'NR == 1 { print $1 }\' "$LEGACY_CLIENT_KEY_MARKER")"'
      );
      expect(provisioner).toContain(
        'actual_hash="$(sha256sum "$LEGACY_ROOT_PUBLIC_KEY" | awk \'{ print $1 }\')"'
      );
      expect(provisioner).toContain(
        'cmp -s "$LEGACY_ROOT_PUBLIC_KEY" "$LEGACY_CLIENT_KEY_PUBLIC"'
      );
      expect(provisioner).toContain('rm -f -- "$LEGACY_ROOT_PUBLIC_KEY"');
      expect(provisioner).toContain('command -v update-linbofs');
      expect(provisioner).toContain('! update-linbofs');
      expect(provisioner).toContain(
        'install -o root -g root -m 0644'
      );
      expect(provisioner).toContain('"$LEGACY_CLIENT_KEY_MARKER"');
      expect(provisioner).toContain('rm -rf -- "$LEGACY_HWINFO_DIR"');
      expect(provisioner).toContain('rmdir -- "$LEGACY_STATE_DIR"');

      const publicKeyRemoval = provisioner.indexOf('rm -f -- "$LEGACY_ROOT_PUBLIC_KEY"');
      const linbofsRebuild = provisioner.indexOf('! update-linbofs', publicKeyRemoval);
      const legacyKeyCleanup = provisioner.indexOf(
        'rm -f -- \\\n        "$LEGACY_CLIENT_KEY"',
        linbofsRebuild
      );
      expect(publicKeyRemoval).toBeGreaterThan(-1);
      expect(linbofsRebuild).toBeGreaterThan(publicKeyRemoval);
      expect(legacyKeyCleanup).toBeGreaterThan(linbofsRebuild);
    }

    expect(fs.existsSync(path.join(root, 'src/services/ssh.service.js'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'src/lib/network.js'))).toBe(false);
  });

  test('purge safely revokes a proven legacy client key without touching LINBO data', () => {
    const postrm = read('debian/linbo-patchless.postrm');

    expect(postrm).toContain('if [ "$1" = "purge" ]');
    expect(postrm).not.toMatch(/rm[^\n]*\/srv\/linbo/);
    expect(postrm).not.toMatch(/\bssh-keygen\b/);
    expect(postrm).not.toMatch(/\bdropbearkey\b/);
    expect(postrm).toContain('client_public_key="$config_dir/client_key.pub"');
    expect(postrm).toContain('client_key_marker="$config_dir/client-key-linbofs.sha256"');
    expect(postrm).toContain('root_public_key=/root/.ssh/id_linbo_patchless.pub');
    expect(postrm).toContain(
      'expected_hash="$(awk \'NR == 1 { print $1 }\' "$client_key_marker")"'
    );
    expect(postrm).toContain(
      'actual_hash="$(sha256sum "$root_public_key" | awk \'{ print $1 }\')"'
    );
    expect(postrm).toContain('cmp -s "$client_public_key" "$root_public_key"');
    expect(postrm).toContain('public_key_verified=1');
    expect(postrm).toContain('cannot prove ownership of $root_public_key; purge stopped');
    expect(postrm).toContain('rm -f -- "$root_public_key"');
    expect(postrm).toContain('update-linbofs');
    expect(postrm).toContain('install -m 0644 "$public_key_backup" "$root_public_key"');
    expect(postrm).toContain('rm -rf -- "$config_dir" "$state_dir"');

    const publicKeyRemoval = postrm.indexOf('rm -f -- "$root_public_key"');
    const linbofsRebuild = postrm.indexOf('! update-linbofs', publicKeyRemoval);
    const purgeDataRemoval = postrm.indexOf(
      'rm -rf -- "$config_dir" "$state_dir"',
      linbofsRebuild
    );
    expect(publicKeyRemoval).toBeGreaterThan(-1);
    expect(linbofsRebuild).toBeGreaterThan(publicKeyRemoval);
    expect(purgeDataRemoval).toBeGreaterThan(linbofsRebuild);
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
