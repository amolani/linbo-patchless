# Upstream integration map

This file records the intentionally small edits that cannot live entirely in
the mirrored overlay files.

## Reviewed upstream baseline

The layout and conventions in this overlay were checked on 2026-07-15 against:

| Repository | Branch | Reviewed revision |
|---|---|---|
| `linuxmuster/linuxmuster-tools` | `lmn74` | `2132f37` (`v7.4.8`) |
| `linuxmuster/linuxmuster-api` | `lmn74` | `7a5a327` (`v7.4.4`) |
| `linuxmuster/linuxmuster-webui7` | `lmn74` | `ba4d801` |
| `linuxmuster/linuxmuster-linbo7` | `main` | `4f0fc7b` |

In particular, `routers_v1/linbo.py` already describes itself as a thin REST
layer over `linuxmusterTools.linbo`. This overlay follows that existing split
instead of moving filesystem or driver logic into FastAPI.

The clean reference server at `10.0.0.14` was first checked read-only. It has
`linuxmuster-tools7 7.4.6`, `linuxmuster-api7 7.4.3`,
`linuxmuster-linbo7 7.4.5` and Python 3.14.4. Commit `e55df3a` was then
transplanted reversibly into those package paths. Manager imports, the isolated
hook lifecycle, official API startup, JWT/RBAC, profile CRUD and creation from
real LINBO inventory passed. No real image hook was changed. The overlay thus
matches the installed layout while still requiring a final client
`Sync + Start` with a real signed payload.

## linuxmuster-tools

Target repository and branch:

```text
linuxmuster/linuxmuster-tools:lmn74
```

Copy the files from:

```text
native/linuxmuster-tools/
```

to the same relative paths in `linuxmuster-tools`. Then export only the public
facade in `linuxmusterTools/linbo/__init__.py`:

```python
from .drivers import *
```

No separate wildcard export from `driver_hooks` is required for API operation;
the facade uses it internally. Export it only if maintainers deliberately want
its lower-level classes to become public API. Do not import the old
`WIP/drivers.py`. The native facade defines a narrow `__all__` so implementation
helpers do not leak through the existing wildcard import convention.

The default data root is deliberately `/srv/linbo/drivers`, not the WIP path
`/var/lib/linbo/drivers`, because LINBO clients already read the tested
`$LINBOSERVER::linbo/drivers/...` path.

The three Tools commits in this workbench deliberately layer implementation
modules before the public facade. They are therefore directly transplantable
together as one Tools PR:

```text
feat(tools): add native LINBO driver primitives
feat(tools): add transactional driver hook publisher
feat(tools): expose native LINBO driver manager
```

If maintainers prefer three stacked upstream PRs, `drivers.py` must be evolved
in each stack instead of being taken only from the third commit. A core-only PR
must not copy the final facade because that facade imports inventory and hook
modules. Archive ingestion remains a later, independent Tools PR.

## linuxmuster-api

Target repository and branch:

```text
linuxmuster/linuxmuster-api:lmn74
```

Copy the files from:

```text
native/linuxmuster-api/
```

to the same relative paths. Add the new router beside the existing LINBO
router in `linuxmusterApi/main.py`:

```python
from routers_v1 import (
    # ...
    linbo,
    linbo_drivers,
    # ...
)

app.include_router(linbo.router, prefix="/v1")
app.include_router(linbo_drivers.router, prefix="/v1")
```

The implemented API commit is one thin adapter PR over the complete Tools
manager and exposes:

```text
GET    /v1/linbo/drivers/profiles
POST   /v1/linbo/drivers/profiles
GET    /v1/linbo/drivers/profiles/{name}
PUT    /v1/linbo/drivers/profiles/{name}/match
DELETE /v1/linbo/drivers/profiles/{name}
GET  /v1/linbo/drivers/inventory
GET  /v1/linbo/drivers/inventory/{hostname}
POST /v1/linbo/drivers/profiles/from-inventory
GET    /v1/linbo/drivers/images
PUT    /v1/linbo/drivers/profiles/{profile}/image
DELETE /v1/linbo/drivers/profiles/{profile}/image
POST   /v1/linbo/drivers/hooks/reconcile
```

Every endpoint uses the existing JWT/header authentication and
`RoleChecker("G")`. No router performs direct filesystem operations. If a
maintainer wants separate CRUD, inventory and hook API PRs, the router,
schemas and their tests must be trimmed together per stack; the workbench does
not pretend that its final combined router is independently cherry-pickable in
those smaller slices.

The API package dependency in `debian/control` must be raised from
`linuxmuster-tools7 (>= 7.2.36)` to the first actually published Tools version
that exports `LinboDriverManager`. That version cannot be hard-coded correctly
before the Tools package version is assigned.

## Subsequent API pull requests

Large driver archives should follow the resumable raw-chunk pattern already
used by the LINBO image API, not introduce an unrelated multipart stack:

```text
PUT    /v1/linbo/drivers/profiles/{profile}/archives/{filename}
GET    /v1/linbo/drivers/profiles/{profile}/archives/{filename}/status
DELETE /v1/linbo/drivers/profiles/{profile}/archives/{filename}
POST   /v1/linbo/drivers/profiles/{profile}/archives/{filename}/extract
GET    /v1/linbo/drivers/jobs/{job_id}
DELETE /v1/linbo/drivers/jobs/{job_id}
```

Extraction should return `202 Accepted` and a durable job identifier. Job
state and recovery belong to `linuxmuster-tools`, not FastAPI background task
memory.

## Decisions required before upstream merge

1. confirm `/srv/linbo/drivers` as the canonical profile root;
2. confirm canonical `vendor`/repeated `product` matching keys and legacy alias
   migration;
3. define ownership or composition of `<image>.driverpostsync`;
4. choose the official opt-in Windows bootstrap path in
   `linuxmuster-linbo7`;
5. start with global administrators only until a tenant ownership model exists.
