# Debian package

The Debian package is the supported deployment format for Ubuntu 26.04
linuxmuster servers. It installs the application in
`/usr/lib/linbo-patchless`, keeps host configuration in
`/etc/linbo-patchless`, and stores runtime state below
`/var/lib/linbo-patchless`.

[linuxmuster.net 7.3 uses Ubuntu 24.04 and LINBO
4.3](https://docs.linuxmuster.net/de/latest/about/what-is-new.html), but this
package does not claim support for that host yet. Noble's standard repositories
provide [Node.js 18](https://packages.ubuntu.com/noble/nodejs) and [7-Zip
23.01](https://packages.ubuntu.com/noble/7zip); both are below this project's
supported runtime/security baseline. Do not bypass the operating-system check.
A Noble build needs a maintained source for the newer dependencies and its own
end-to-end test job.

## Build

Build on Ubuntu 26.04 (or in a matching clean build environment):

```bash
sudo apt install build-essential debhelper devscripts nodejs npm
./scripts/build-deb.sh
```

The build runs `npm ci --omit=dev --omit=optional` against `package-lock.json`
in an isolated staging directory. The resulting production `node_modules` tree
is contained in the `.deb`; package installation itself never contacts npm.
The build host therefore needs npm-registry access, while the target server does
not. This is an application distribution package, not yet a Debian-archive
source package with every npm source vendored as a Debian build dependency.

Optional native modules are omitted; `ssh2` uses its supported JavaScript
fallback. The resulting package is therefore architecture-independent.
`package.json` and `debian/changelog` must carry the same version. CI artifacts
are test snapshots; every published update must increment that version so APT
can order upgrades correctly.

## Install or upgrade

```bash
sudo apt install ./dist/linbo-patchless_1.1.0_all.deb
```

APT installs the declared runtime dependencies. The package configurator then:

- verifies Ubuntu 26.04 and a compatible `linuxmuster-linbo7` installation;
- creates the unprivileged `linbo-patchless` system account;
- creates or retains the dedicated LINBO client SSH key;
- embeds its public key into `linbofs` only when necessary;
- writes host-specific runtime settings without overwriting operator settings;
- removes legacy API-key settings and a regular legacy API-key file;
- grants only the filesystem ACLs needed by the service; and
- lets debhelper enable and restart the hardened systemd unit.

The configurator is idempotent and is run again on package upgrades. Driver
profiles below `/srv/linbo/drivers` are never removed by package operations.
When migrating from `install.sh`, the configurator removes its known
`/etc/systemd/system/linbo-patchless.service` file so that it cannot shadow the
package-owned unit; its matching `multi-user.target.wants` link is migrated as
well. An unknown local unit or symlink is never deleted; package configuration
stops with an actionable error instead. The old application tree
below `/opt/linbo-patchless` is retained and may be removed manually only after
the packaged service has been verified.
Administrators can reapply host integration and ACLs at any time with:

```bash
sudo linbo-patchless-configure
```

On a fresh installation, the configurator detects the private address of the
linuxmuster `addc` host from `devices.csv`, verifies that it is assigned locally,
and binds Patchless to that exact address. It writes the same address to
`PATCHLESS_ALLOWED_HOSTS`. The package never hard-codes the reference-server
address. If no single private address can be determined, it falls back to
`127.0.0.1:3001`.

A local HTTPS reverse proxy should switch Patchless to the loopback bind and
add its public name to `/etc/linbo-patchless/env`, for example:

```ini
PATCHLESS_HOST=127.0.0.1
PATCHLESS_ALLOW_PLAINTEXT_REMOTE=false
PATCHLESS_ALLOWED_HOSTS=linbo-drivers.example.internal
TRUST_PROXY=1
```

The detected direct interface bind consists of `PATCHLESS_HOST`,
`PATCHLESS_ALLOW_PLAINTEXT_REMOTE=true`, and the exposed address in
`PATCHLESS_ALLOWED_HOSTS`. For example on the reference server:

```ini
PATCHLESS_HOST=10.0.0.14
PATCHLESS_ALLOW_PLAINTEXT_REMOTE=true
PATCHLESS_ALLOWED_HOSTS=10.0.0.14
```

After changing the configuration, run:

```bash
sudo systemctl restart linbo-patchless
```

This package intentionally does not create or require a Patchless API key.
