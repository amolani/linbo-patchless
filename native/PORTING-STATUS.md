# Native porting status

This is a transplantable integration workbench, not a second production
service. The unchanged Node.js implementation is the current end-to-end oracle;
the Python files mirror their eventual paths in the official linuxmuster
repositories.

## Reviewable implementation stack

| Stack | Target repository | Scope | State in this branch |
|---|---|---|---|
| 1 | `linuxmuster-tools:lmn74` | strict `match.conf`, safe profile storage and read-only server inventory primitives | implemented and unit-tested |
| 2 | `linuxmuster-tools:lmn74` | image assignment and deterministic `.driverpostsync` publisher | implemented and unit-tested |
| 3 | `linuxmuster-tools:lmn74` | public manager facade over stacks 1 and 2 | implemented and unit-tested |
| 4 | `linuxmuster-api:lmn74` | authenticated profile, inventory, assignment and reconciliation routes | implemented as thin FastAPI adapters and unit-tested |
| 5 | `linuxmuster-tools:lmn74` | bounded archive ingestion, extraction transactions and durable jobs | not ported yet; Node remains the reference |
| 6 | `linuxmuster-api:lmn74` | resumable archive/job endpoints | specified, not ported until stack 5 is stable |
| 7 | `linuxmuster-webui7:lmn74` | native WebUI module using the authenticated API | specified, not ported yet |
| 8 | `linuxmuster-linbo7` | supported Windows bootstrap delivery and hook-ownership decision | upstream decision required |

The first four stacks intentionally contain no Node.js, Express, systemd unit,
extra TCP port, Patchless API key, live-SSH inventory scan or direct filesystem
access from FastAPI.

For a direct transplant, Tools stacks 1–3 belong in one upstream Tools PR,
followed by stack 4 as one API PR. They are separate commits here to make the
review order clear, not to claim that the final facade or final combined router
can be cherry-picked before their dependencies. A maintainer who wants smaller
stacked PRs must grow `drivers.py`, `linbo_drivers.py`, schemas and tests in each
stack. See [TRANSPLANT-CHECKLIST.md](TRANSPLANT-CHECKLIST.md).

The overlay tests isolate unavailable operating-system services and therefore
do not replace a final import/package test after copying the files into real
upstream checkouts. That transplant check, the two one-line router/export
edits and the API package dependency bump are explicit hand-off steps rather
than hidden assumptions.

## Behavioral compatibility carried forward

- canonical root `/srv/linbo/drivers`;
- canonical `vendor` plus repeated `product` entries;
- read compatibility with the old `sys_vendor`/`product_name` WIP aliases;
- lock-safe migration of those aliases before a profile becomes deployable;
- one Golden Image can use many hardware profiles;
- only matching payloads are copied during LINBO sync;
- the existing SYSTEM startup-task and `pnputil` contract remains unchanged;
- profile and hook writes are locked and atomic;
- malformed or ambiguous matching data fails closed.

The rendered full hook and cleanup tombstone were byte-compared with the
working Node v1.1.1 generator. After removing the one additional native
ownership header, both outputs are identical; both also pass `/bin/sh -n`.

## Still requiring maintainer decisions

1. Who owns or composes `<image>.driverpostsync` if another feature already
   uses that single LINBO hook name?
2. Is `/srv/linbo/drivers` accepted as the canonical upstream data path?
3. Should the Windows bootstrap ship through `linuxmuster-linbo7`, a GPO, or a
   documented administrator-managed Golden-Image step?
4. Which first released `linuxmuster-tools7` version becomes the dependency of
   the corresponding `linuxmuster-api7` package?

## Migration rule

Never run the Node service and native Python manager as concurrent writers.
Compare the Python reader and hook renderer against existing profiles first,
stop the Node writer, reconcile once with the native manager and then perform a
real test-client `Sync + Start`. The existing `.deb` remains the rollback path
until that pilot is accepted.
