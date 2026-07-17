# Native porting status

This is an integration workbench, not a second production service. Historical
`v1.1.1` is the end-to-end oracle for the data contract; the current standalone
linuxmuster 7.3 pilot is `v1.1.2+lm73.1`. This branch contains only files
mirroring their eventual paths in the official linuxmuster repositories plus
the Windows contract reference.

The overlay is not yet ready to submit unchanged. Phase 0 is the hardening and
reverification gate described below; "implemented" in this document means that
code exists in the workbench, not that an upstream package or production client
has accepted it.

## Reviewable implementation stack

| Stack | Target repository | Scope | State in this branch |
|---|---|---|---|
| 1 | `linuxmuster-tools:lmn74` | strict `match.conf`, safe profile storage and read-only multi-school inventory primitives | implemented and workbench-tested |
| 2 | `linuxmuster-tools:lmn74` | image assignment and deterministic `.driverpostsync` publisher | implemented; Golden/shell/permission tests pass in the workbench |
| 3 | `linuxmuster-tools:lmn74` | public manager facade over stacks 1 and 2 | implemented; upstream `WIP/drivers.py` transition unresolved |
| 4 | `linuxmuster-api:lmn74` | authenticated profile, inventory, assignment and reconciliation routes | implemented; FastAPI/TestClient/OpenAPI and domain-error tests pass with a Security stub |
| 5 | `linuxmuster-tools:lmn74` | bounded archive ingestion, extraction transactions and durable jobs | not ported yet; the standalone releases remain implementation references |
| 6 | `linuxmuster-api:lmn74` | resumable archive/job endpoints | specified, not ported until stack 5 is stable |
| 7 | `linuxmuster-webui7:lmn74` | Ajenti handlers calling `LinboDriverManager` | specified, not ported yet |
| 8 | `linuxmuster-linbo7` | supported Windows bootstrap delivery | `.driverpostsync` transport/execution already merged in PR #149; bootstrap packaging remains |

The first four stacks are intended to introduce no second application service,
systemd unit, extra TCP port, Patchless API key, live-SSH inventory scan or
direct filesystem access from FastAPI.

After Phase 0, Tools stacks 1–3 can belong in one upstream Tools PR, followed by
stack 4 as one API PR. The earlier workbench commits only document review order;
they predate later Phase-0 fixes and are not a complete patch source. Start from
the current upstream baselines and transplant the current overlay as small
thematic commits. See [TRANSPLANT-CHECKLIST.md](TRANSPLANT-CHECKLIST.md).

The overlay tests isolate unavailable operating-system services and therefore
do not replace a final import/package test after copying the files into real
upstream checkouts. That transplant check, the two one-line router/export
edits and the API package dependency bump are explicit hand-off steps rather
than hidden assumptions.

## Phase-0 verification and remaining gate

The current workbench run is green: 112 Tools tests, 52 API tests and six
Windows-bootstrap tests (170 total), plus Ruff and `compileall`. It covers
multi-school lookup, explicit wildcard matching, typed API errors, the neutral
Windows contract with legacy reads and deterministic hook publication.

The API suite uses real FastAPI, `TestClient` and OpenAPI wiring, but replaces
the security dependency with a stub. Its API-to-Tools exception mapping uses
the real Tools exception contract. Real JWT/RBAC passed only in the earlier
reference-server smoke and must be repeated after the fresh package transplant.
The Windows suite also verifies the legacy wrapper.

This does not yet make an upstream release. Before either Draft PR leaves its
workbench, the following external checks or decisions remain:

1. run the same suite in GitHub Actions after the Phase-0 changes are pushed;
2. rehearse imports, tests and package builds in clean Tools 7.4.9 and API 7.4.5
   checkouts;
3. resolve the transition from upstream `linbo/WIP/drivers.py`;
4. obtain maintainer decisions on the canonical data root and hook ownership;
5. perform a native client `Sync + Start` with a real signed payload.

Archive jobs, WebUI implementation and the final upstream submissions remain
later phases.

## Reference-server transplant

Commit `e55df3a` was transplanted reversibly onto a clean linuxmuster 7.4
reference server with `linuxmuster-tools7 7.4.6`, `linuxmuster-api7 7.4.3`,
Python 3.14.4 and FastAPI 0.139. The public manager import, isolated hook
lifecycle, official API startup, OpenAPI registration, existing JWT/RBAC,
authenticated profile CRUD and profile creation from real LINBO inventory all
passed. Test profiles were removed and no real image hook was changed. A real
client `Sync + Start` with an actual signed driver payload remains pending.

## Behavioral compatibility carried forward

- canonical root `/srv/linbo/drivers`;
- canonical `vendor` plus at least one repeated `product` entry;
- explicit `product = *` for an intentional vendor-wide assignment; an empty
  product list never means "all models";
- read compatibility with the old `sys_vendor`/`product_name` WIP aliases;
- lock-safe migration of those aliases before a profile becomes deployable;
- one Golden Image can use many hardware profiles;
- only matching payloads are copied during LINBO sync;
- neutral `LINBO-Driver-Install` and `C:\ProgramData\LINBO\Drivers` names for
  new golden images, with read compatibility for legacy Patchless names;
- profile and hook writes are locked and atomic;
- malformed or ambiguous matching data fails closed.

The current full hook is protected by a reviewed SHA-256 Golden digest and
passes `/bin/sh -n` plus BusyBox `ash -n`; executable modes and multi-profile
ordering are tested. Three runtime tests also execute it under `/bin/sh` with
mock rsync and DMI for the canonical and legacy task/marker pairs. It is
intentionally no longer byte-identical to the historical v1.1.1 hook because
neutral Windows names and fail-closed product matching changed. Legacy task and
marker names are read-only compatibility inputs.

## Still requiring maintainer decisions

1. Who owns or composes `<image>.driverpostsync` if another feature already
   uses that single LINBO hook name?
2. Is `/srv/linbo/drivers` accepted as the canonical upstream data path?
3. Should the Windows bootstrap ship through `linuxmuster-linbo7`, a GPO, or a
   documented administrator-managed Golden-Image step?
4. Which first released `linuxmuster-tools7` version becomes the dependency of
   the corresponding `linuxmuster-api7` package?
5. Does the new production facade replace and delete
   `linuxmusterTools/linbo/WIP/drivers.py`, or is that module retained for one
   release as an explicitly deprecated compatibility import? It must not remain
   a second active `LinboDriverManager` with a different path and match schema.

## Migration rule

Never run the standalone `v1.1.2+lm73.1` pilot and native Python manager as
concurrent writers. Compare the Python reader and hook renderer against
existing profiles first, stop the standalone writer, reconcile once with the
native manager and then perform a real test-client `Sync + Start`. Keep the
installed `v1.1.2+lm73.1` package as the rollback path until that pilot is
accepted. Historical `v1.1.1` remains only the end-to-end data-contract oracle.
