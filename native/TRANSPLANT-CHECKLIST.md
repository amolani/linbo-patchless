# Upstream transplant checklist

This checklist turns the workbench overlay into two ordinary linuxmuster pull
requests. It deliberately names every remaining integration edit; copying the
Python files alone is not presented as a complete package change.

## 1. Tools pull request

Target: `linuxmuster/linuxmuster-tools`, branch `lmn74`.

1. Apply the three commits whose subjects begin with `feat(tools):`, in their
   existing order.
2. Copy the content below `native/linuxmuster-tools/` onto the repository root,
   preserving the relative paths.
3. In
   `usr/lib/python3/dist-packages/linuxmusterTools/linbo/__init__.py`, activate
   the existing WIP export line:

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

The direct-transplant PR includes all three Tools commits. If they are split
into stacked PRs, evolve `drivers.py` in every stack so it never imports a
module that has not landed yet.

## 2. API pull request

Target: `linuxmuster/linuxmuster-api`, branch `lmn74`. Start this PR only after
the Tools package version is known.

1. Apply the commit whose subject is
   `feat(api): add authenticated LINBO driver routes`.
2. Copy the content below `native/linuxmuster-api/` onto the repository root.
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

Before production activation:

1. confirm the maintainer decisions listed in
   [UPSTREAM-INTEGRATION.md](UPSTREAM-INTEGRATION.md), especially the canonical
   `/srv/linbo/drivers` root and `.driverpostsync` ownership;
2. stop any installed standalone v1.1.1 writer before enabling native writes;
3. compare parsed existing profiles and rendered hooks;
4. reconcile once through `LinboDriverManager`;
5. inspect one assigned image hook and its executable mode;
6. use the authenticated API as a global administrator;
7. perform one real LINBO `Sync + Start` on a disposable client;
8. verify the Windows task result and driver log before broad rollout.

The unchanged v1.1.1 release on `main` remains the behavioral oracle and
rollback path until this staging sequence succeeds; it is not shipped by this
native branch.
