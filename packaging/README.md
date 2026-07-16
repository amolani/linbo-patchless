# Debian package

`linbo-patchless_1.1.2+lm73.1_amd64.deb` is the supported package for:

- linuxmuster.net 7.3 on Ubuntu 24.04;
- linuxmuster.net 7.4 on Ubuntu 26.04; and
- `linuxmuster-linbo7 >= 4.3.33-0`.

The package is `amd64` because it contains pinned Linux x86-64 runtime
binaries. It installs the application in `/usr/lib/linbo-patchless`, keeps host
configuration in `/etc/linbo-patchless`, driver profiles below
`/srv/linbo/drivers`, and generated image hooks below `/srv/linbo/images`.

Node.js `24.18.0` and 7-Zip `26.02` are bundled privately below
`/usr/lib/linbo-patchless/runtime/`. They are used only by Patchless and do not
replace `/usr/bin/node`, Ubuntu's `nodejs` package, or Ubuntu's `7zip` package.
The target server therefore needs neither NodeSource nor another third-party
APT repository.

## Build

Build on an `amd64` Ubuntu 24.04 or Ubuntu 26.04 host, or in a matching clean
build environment:

```bash
sudo apt install build-essential ca-certificates curl debhelper devscripts rsync xz-utils
./scripts/build-deb.sh
```

The build helper downloads the pinned upstream archives
`node-v24.18.0-linux-x64.tar.xz` and `7z2602-linux-x64.tar.xz` when they are not
already present in `packaging/runtime/`. It verifies their fixed SHA-256
checksums before using them. Exact source URLs, checksums and runtime licenses
are included in the binary package below
`/usr/share/doc/linbo-patchless/runtime/`.

The bundled Node.js runtime then runs
`npm ci --omit=dev --omit=optional` against `package-lock.json` in an isolated
staging directory. The resulting production `node_modules` tree is contained
in the `.deb`; package installation itself never contacts npm or the runtime
download sites. The build host needs access to nodejs.org, the official 7-Zip
GitHub release and the npm registry, while the target server does not.

This is an application distribution package, not yet a Debian-archive source
package with every npm source vendored as a Debian build dependency.

Optional native modules are omitted. The package is nevertheless
architecture-specific because the private Node.js and 7-Zip executables are
x86-64 binaries. `package.json` and `debian/changelog` must carry the same
version. CI artifacts are test snapshots; every published update must increment
that version so APT can order upgrades correctly.

## Install or upgrade

```bash
sudo apt update
apt-cache policy linuxmuster-linbo7
sudo apt install ./dist/linbo-patchless_1.1.2+lm73.1_amd64.deb
```

The package has a strict dependency on
`linuxmuster-linbo7 (>= 4.3.33-0)`, because that is the first supported package
version providing the required native `.driverpostsync` hook. If an older
LINBO package is installed on a 7.3 server, APT upgrades it from the configured
official linuxmuster.net repository as part of the installation, provided that
repository offers a candidate at or above `4.3.33-0`.

If `apt-cache policy linuxmuster-linbo7` shows no suitable candidate, update the
official linuxmuster.net package sources or the server's official package level
before retrying. Do not use `dpkg --force-depends`, an `equivs` dummy package,
or another dependency bypass: an older LINBO lacks the hook required by the
runtime flow.

APT installs the remaining declared system dependencies. The package
configurator then:

- verifies Ubuntu 24.04 or Ubuntu 26.04 and a compatible
  `linuxmuster-linbo7` installation;
- verifies the private Node.js runtime and selects the bundled secure 7-Zip
  extractor;
- creates the unprivileged `linbo-patchless` system account;
- configures read-only access to LINBO's server-side hardware inventories;
- writes host-specific runtime settings without overwriting operator settings;
- removes legacy API-key settings and a regular legacy API-key file;
- grants only the filesystem ACLs needed by the service; and
- lets debhelper enable and restart the hardened systemd unit.

The server-side `*_hwinfo.gz` files are the only hardware source. Normal
operation never opens an SSH connection to a LINBO client, creates no client
key, injects no public key, and does not rebuild or otherwise modify `linbofs`.
An upgrade from a release that stored an obsolete authorized key may rebuild
`linbofs` once solely to withdraw that key.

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

For a temporary administrative connection to that loopback listener, use:

```bash
ssh -L 3001:127.0.0.1:3001 root@<server>
```

This tunnel forwards only the Patchless HTTP interface. It is unrelated to
hardware discovery and does not give Patchless SSH access to LINBO clients.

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
