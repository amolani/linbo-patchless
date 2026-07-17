# Upstream transplant checklist

This checklist turns the workbench overlay into two ordinary linuxmuster pull
requests after the remaining gate in [PORTING-STATUS.md](PORTING-STATUS.md) is
green. It deliberately names every remaining integration edit; copying the
Python files alone is not presented as a complete package change.

The Phase-0 baseline before transplant is 112 Tools, 52 API and six Windows
tests (170 total), plus Ruff and `compileall`. It includes real `/bin/sh` hook
execution with mock rsync/DMI for canonical and legacy task/marker pairs, the
real API-to-Tools exception contract and the Windows legacy wrapper.

## 1. Tools pull request

Target: `linuxmuster/linuxmuster-tools`, branch `lmn74`, rebased on `v7.4.9`
(`935c40f`).

1. Create a fresh branch from Tools 7.4.9 (`935c40f`). Do not cherry-pick only
   the earlier three `feat(tools)` commits; later Phase-0 fixes are required.
2. Transplant the current content below `native/linuxmuster-tools/` onto the
   repository root as small thematic commits, preserving the relative paths.
3. In
   `usr/lib/python3/dist-packages/linuxmusterTools/linbo/__init__.py`, add the
   production-facade export; do not activate an import from `.WIP.drivers`:

   ```python
   from .drivers import *
   ```

4. Do not separately export `driver_hooks` unless its lower-level API is meant
   to be public.
5. Add the package changelog/version entry required by the Tools release
   process.
6. Run the transplanted tests from the Tools checkout and verify the real
   package import, not only the isolated workbench import:

   ```bash
   PYTHONPATH=usr/lib/python3/dist-packages \
     python3 -m pytest \
     usr/lib/python3/dist-packages/linuxmusterTools/linbo/pytests

   PYTHONPATH=usr/lib/python3/dist-packages \
     python3 -c 'from linuxmusterTools.linbo import LinboDriverManager'
   ```

7. Record the first published `linuxmuster-tools7` version containing
   `LinboDriverManager`; the API PR depends on that exact version.
8. Audit explicit imports of `linuxmusterTools.linbo.WIP.drivers` and record the
   maintainer decision: delete the WIP implementation or replace it with a
   time-bounded deprecated shim. Do not ship two independent manager classes.
9. Inventory every existing `match.conf`: vendor-only and empty-product rules
   are invalid. Add at least one concrete `product`, or use explicit
   `product = *` only for an intentional vendor-wide assignment.

If the thematic changes are split into stacked PRs, evolve `drivers.py` in
every stack so it never imports a module that has not landed yet.

## 2. API pull request

Target: `linuxmuster/linuxmuster-api`, branch `lmn74`, rebased on `v7.4.5`
(`3d5583d`). Start this PR only after the Tools package version is known.

1. Create a fresh branch from API 7.4.5 (`3d5583d`). The earlier API commit
   alone does not contain every Phase-0 fix.
2. Transplant the current content below `native/linuxmuster-api/` onto the
   repository root as a focused adapter change.
3. Add `linbo_drivers` to the `routers_v1` import in
   `usr/lib/python3/dist-packages/linuxmusterApi/main.py`.
4. Include the router next to the existing LINBO router:

   ```python
   app.include_router(linbo_drivers.router, prefix="/v1")
   ```

5. In `debian/control`, raise the `linuxmuster-tools7` lower bound from
   `7.2.36` to the released version recorded in step 1.7.
6. Add the package changelog/version entry required by the API release process.
7. Run the API tests in the real API environment and verify that application
   startup imports the included router:

   ```bash
   PYTHONPATH=usr/lib/python3/dist-packages \
     python3 -m pytest \
     usr/lib/python3/dist-packages/linuxmusterApi/pytests/test_linbo_drivers.py
   ```

All routes use the existing linuxmuster authentication and
`RoleChecker("G")`; this PR must not add another API key, service or listening
port.

## 3. Staging validation

Do not open a duplicate LINBO transport PR: `.driverpostsync` download and
execution already landed through
[`linuxmuster-linbo7` PR #149](https://github.com/linuxmuster/linuxmuster-linbo7/pull/149).

Before production activation:

1. confirm the maintainer decisions listed in
   [UPSTREAM-INTEGRATION.md](UPSTREAM-INTEGRATION.md), especially the canonical
   `/srv/linbo/drivers` root and `.driverpostsync` ownership;
2. stop any installed standalone `v1.1.2+lm73.1` writer before enabling native
   writes;
3. compare parsed existing profiles and rendered hooks;
4. reconcile once through `LinboDriverManager`;
5. inspect one assigned image hook and its executable mode;
6. use the authenticated API as a global administrator;
7. perform one real LINBO `Sync + Start` on a disposable client;
8. verify the Windows task result and driver log before broad rollout.

Historical `v1.1.1` remains the end-to-end oracle for the data contract. The
installed `v1.1.2+lm73.1` linuxmuster 7.3 pilot is the operational rollback
path until this staging sequence succeeds; neither is shipped by this native
branch.
