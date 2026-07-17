# Native linuxmuster integration overlay

This directory is the upstream-oriented Python port of the field-tested
`linbo-patchless` data contract. The standalone implementation is intentionally
absent from this branch. Tag
[`v1.1.1`](https://github.com/amolani/linbo-patchless/tree/v1.1.1) is the
historical end-to-end oracle for the data contract; it is not the current
standalone release. The current linuxmuster 7.3 pilot is
[`v1.1.2+lm73.1`](https://github.com/amolani/linbo-patchless/tree/v1.1.2+lm73.1).
Files below `native/` mirror their intended target paths in the official
linuxmuster repositories so maintainers can review and transplant focused
changes without carrying a second server runtime.

## Target architecture

```text
Browser                                  external API client
   │                                            │
   ▼                                            ▼
linuxmuster-webui7 Ajenti handler       linuxmuster-api FastAPI router
@authorize(...)                          JWT + RoleChecker("G")
   │                                            │
   └──────────────────┬──────────────────┘
                      ▼
             LinboDriverManager
             linuxmuster-tools
                      │
                      ▼
             /srv/linbo/drivers
             /srv/linbo/images/<image>/<image>.driverpostsync
```

There is deliberately no Patchless-specific API key in the native overlay.
Authentication belongs to each existing adapter: JWT/RBAC in
`linuxmuster-api` and `@authorize(...)` in the future Ajenti handler. Both call
`LinboDriverManager`; the WebUI does not proxy through the API and neither
adapter performs direct filesystem work. The tools layer has no FastAPI, Ajenti
or HTTP dependency.

## Mirrored repository roots

```text
native/
├── linuxmuster-tools/
│   └── usr/lib/python3/dist-packages/linuxmusterTools/linbo/
└── linuxmuster-api/
    └── usr/lib/python3/dist-packages/linuxmusterApi/
```

The small integration edits that remain in the upstream repositories are
documented in [UPSTREAM-INTEGRATION.md](UPSTREAM-INTEGRATION.md).
The exact hand-off sequence is in
[TRANSPLANT-CHECKLIST.md](TRANSPLANT-CHECKLIST.md).

LINBO already downloads and sources `.driverpostsync`: upstream PR
[`#149`](https://github.com/linuxmuster/linuxmuster-linbo7/pull/149) was merged
on 2026-04-28. The remaining LINBO work is bootstrap packaging, not another
companion-hook transport patch.

## Porting order

1. strict profile matching and atomic profile storage;
2. read-only, school-scoped server inventory (`*_hwinfo.gz` plus
   `Devices(school)` metadata);
3. image assignments and deterministic `.driverpostsync` publishing;
4. authenticated profile, inventory and hook API adapter;
5. secure archive import and persistent jobs;
6. WebUI integration.

The earlier workbench commits document the review order, but later Phase-0
fixes mean they are not a complete patch source. Upstream work starts on fresh
Tools 7.4.9 and API 7.4.5 branches and transplants the current overlay as small
thematic commits. The public facade must land only with its inventory and hook
dependencies. Large archive handling is intentionally not mixed into either of
the first two upstream PRs.

## Compatibility contract

The native implementation keeps the proven on-disk behavior while using the
neutral Windows contract for new golden images:

```text
/srv/linbo/drivers/<profile>/match.conf
/srv/linbo/drivers/<profile>/image.conf
/srv/linbo/images/<image>/<image>.driverpostsync

C:\ProgramData\LINBO\Drivers\startup-task-ready
C:\Drivers\LINBO\pnputil-install.cmd
Task: LINBO-Driver-Install
```

New golden images use the neutral native names above and the marker value
`LINBO SYSTEM driver startup task v1`. Existing golden images remain readable
through the legacy task `LINBO-Patchless-Driver-Install`, marker root
`C:\ProgramData\LINBO-Patchless` and its historical marker value. The canonical
bootstrap is `windows/Install-LinboDriverTask.ps1`; the old
`Install-LinboPatchlessTask.ps1` name is a compatibility wrapper only.

Canonical matching continues to use:

```ini
[match]
vendor = LENOVO
product = 21L4
product = 21L5
```

The Python reader may accept the former linuxmuster-tools WIP aliases
`sys_vendor` and `product_name` for migration. New writes always use the
canonical `vendor` and repeated `product` keys. Ambiguous mixed formats fail
closed. Assigning a readable legacy profile through `LinboDriverManager`
migrates the currently locked rule before hook publication; the lower-level
hook publisher rejects an unmigrated legacy rule so the canonical-only client
parser can never report a misleading successful assignment.

A vendor-only rule or an empty product list is invalid. A profile needs at
least one concrete `product`; use the explicit `product = *` wildcard only when
the administrator intentionally targets every product from that vendor.

## Writer ownership

The current standalone `v1.1.2+lm73.1` pilot and the native Python manager must
never write profiles or hooks concurrently. When migrating an existing
installation:

1. keep the installed standalone pilot as the only writer;
2. compare its profiles and rendered hooks with the Python reader;
3. stop and disable `linbo-patchless`;
4. enable the native manager and reconcile once;
5. perform one real LINBO `Sync + Start` pilot;
6. retain the installed `v1.1.2+lm73.1` package as rollback until acceptance.

The native storage layer uses process-independent file locks because API, CLI
and future workers may run in separate processes.

The hook publisher has its own narrow public manager for the third stacked PR.
It refuses to overwrite foreign `.driverpostsync` files. Reconciliation only
touches images with valid assignments or an existing hook carrying the native
or legacy Patchless ownership header; unrelated LINBO images remain untouched.

## Running the native tests

From the repository root:

```bash
python3 -m pip install -r requirements-test.txt
bash scripts/test-native.sh
```

The script checks the Tools overlay, API overlay and retained Windows bootstrap
contract. The current result is 112 Tools, 52 API and six Windows tests (170
total), plus Ruff and `compileall`. Hook tests execute the generated script
under `/bin/sh` with mock rsync/DMI for both canonical and legacy task/marker
pairs; the API suite uses the real Tools exception contract, and the Windows
suite covers the legacy wrapper. Historical `v1.1.1` remains a contract
reference. The current standalone pilot is `v1.1.2+lm73.1`; neither standalone
release is a runtime dependency of this native branch.
