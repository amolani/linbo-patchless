# Native linuxmuster integration overlay

This directory is the upstream-oriented Python port of the working
`linbo-patchless` reference implementation.

The production Node.js implementation remains unchanged outside this directory
and continues to be the behavioral and end-to-end reference. Files below
`native/` mirror their intended target paths in the official linuxmuster
repositories so maintainers can review and transplant small, focused changes
instead of rewriting the feature from an unrelated monolith.

## Target architecture

```text
linuxmuster-webui7
        │
        │ authenticated HTTP
        ▼
linuxmuster-api
        │ thin FastAPI router, JWT and RoleChecker("G")
        ▼
linuxmuster-tools
        │ all driver-profile business and filesystem logic
        ▼
/srv/linbo/drivers
/srv/linbo/images/<image>/<image>.driverpostsync
```

There is deliberately no Patchless-specific API key in the native overlay.
Authentication belongs to `linuxmuster-api`; the tools layer has no FastAPI or
HTTP dependency.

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

## Porting order

1. strict profile matching and atomic profile storage;
2. read-only server inventory (`*_hwinfo.gz` plus `devices.csv`);
3. image assignments and deterministic `.driverpostsync` publishing;
4. authenticated profile, inventory and hook API adapter;
5. secure archive import and persistent jobs;
6. WebUI integration.

The current branch is organized as reviewable commits, but its three Tools
commits form one directly transplantable `linuxmuster-tools` change: the public
facade is added only after inventory and hook modules exist. A maintainer can
either submit those three commits as one Tools PR or extend the facade
incrementally when splitting them into stacked PRs. The current API overlay is
one corresponding API PR. Large archive handling is intentionally not mixed
into either of those first two upstream PRs.

## Compatibility contract

The native implementation keeps the proven on-disk and Windows contract:

```text
/srv/linbo/drivers/<profile>/match.conf
/srv/linbo/drivers/<profile>/image.conf
/srv/linbo/images/<image>/<image>.driverpostsync

C:\ProgramData\LINBO-Patchless\startup-task-ready
C:\Drivers\LINBO\pnputil-install.cmd
Task: LINBO-Patchless-Driver-Install
```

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

## Writer ownership

The Node service and the native Python manager must never write profiles or
hooks concurrently. A safe migration is:

1. keep Node as the only writer;
2. run the Python manager in read-only/audit mode;
3. compare profiles and rendered hooks;
4. stop `linbo-patchless`;
5. enable the native manager and reconcile;
6. perform one real LINBO `Sync + Start` pilot;
7. retain the unchanged Node package as a rollback path until acceptance.

The native storage layer uses process-independent file locks because API, CLI
and future workers may run in separate processes.

The hook publisher has its own narrow public manager for the third stacked PR.
It refuses to overwrite foreign `.driverpostsync` files. Reconciliation only
touches images with valid assignments or an existing hook carrying the native
or legacy Patchless ownership header; unrelated LINBO images remain untouched.

## Running the native tests

From the repository root:

```bash
bash scripts/test-native.sh
```

The existing Node test suite remains the behavioral regression suite:

```bash
npm test
```
