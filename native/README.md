# Native linuxmuster integration overlay

This directory is the upstream-oriented Python port of the field-tested
`linbo-patchless` data contract. The standalone implementation is intentionally
absent from this branch; it remains unchanged on
[`main`](https://github.com/amolani/linbo-patchless/tree/main) and at tag
[`v1.1.1`](https://github.com/amolani/linbo-patchless/tree/v1.1.1) as the
behavioral and end-to-end reference. Files below `native/` mirror their intended
target paths in the official linuxmuster repositories so maintainers can review
and transplant focused changes without carrying a second server runtime.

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

The standalone v1.1.1 service and the native Python manager must never write
profiles or hooks concurrently. When migrating an existing installation:

1. keep the installed v1.1.1 service as the only writer;
2. compare its profiles and rendered hooks with the Python reader;
3. stop and disable `linbo-patchless`;
4. enable the native manager and reconcile once;
5. perform one real LINBO `Sync + Start` pilot;
6. retain the v1.1.1 package from `main`/the release as rollback until
   acceptance.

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
contract. The historical end-to-end implementation and its regression suite
are kept on `main`; they are not runtime or test dependencies of this native
branch.
