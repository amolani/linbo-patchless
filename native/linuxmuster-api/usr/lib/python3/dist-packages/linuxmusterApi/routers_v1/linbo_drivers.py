"""Thin REST layer for LINBO driver profiles.

All profile validation, match.conf parsing and filesystem mutations live in
``linuxmusterTools.linbo.LinboDriverManager``.  This module only handles HTTP
authentication, request models, status codes and exception translation.
"""

from typing import NamedTuple

from fastapi import APIRouter, Depends, HTTPException, Query

from security import AuthenticatedUser, RoleChecker
from utils.checks import check_valid_school_or_404

from .linbo_driver_schemas import (
    LinboDriverMatchUpdate,
    LinboDriverImageAssignment,
    LinboDriverProfileCreate,
    LinboDriverProfileFromInventory,
)


router = APIRouter(
    prefix="/linbo/drivers",
    tags=["LINBO"],
    responses={404: {"description": "Not found"}},
)


class _DriverErrorTypes(NamedTuple):
    inventory_not_found: type[Exception]
    profile_conflict: type[Exception]
    profile_assigned: type[Exception]
    hook_ownership: type[Exception]
    hook_transaction: type[Exception]
    storage_security: type[Exception]


def _get_driver_error_types() -> _DriverErrorTypes:
    """Load the tools contract lazily, like :func:`get_driver_manager`."""

    from linuxmusterTools.linbo.driver_hooks import (
        DriverHookOwnershipError,
        DriverHookTransactionError,
    )
    from linuxmusterTools.linbo.drivers import (
        DriverInventoryNotFoundError,
        DriverProfileAssignedError,
        DriverProfileConflictError,
    )
    from linuxmusterTools.linbo.driver_storage import StorageSecurityError

    return _DriverErrorTypes(
        inventory_not_found=DriverInventoryNotFoundError,
        profile_conflict=DriverProfileConflictError,
        profile_assigned=DriverProfileAssignedError,
        hook_ownership=DriverHookOwnershipError,
        hook_transaction=DriverHookTransactionError,
        storage_security=StorageSecurityError,
    )


def _raise_hook_http_error(
    exc: Exception,
    errors: _DriverErrorTypes,
) -> None:
    """Translate only public, expected hook-domain failures to HTTP.

    Ownership conflicts are actionable by an administrator and therefore use
    409. Other transactional publication failures are server errors. Keeping
    that distinction prevents arbitrary ``RuntimeError`` instances from being
    mislabeled as client conflicts.
    """

    if isinstance(exc, errors.hook_ownership):
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if isinstance(exc, errors.hook_transaction):
        if isinstance(exc.cause, errors.hook_ownership):
            raise HTTPException(status_code=409, detail=str(exc.cause)) from exc
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    raise exc


def _raise_storage_http_error(exc: Exception) -> None:
    """Return a generic 500 response without exposing protected server paths."""

    raise HTTPException(
        status_code=500,
        detail="LINBO driver storage safety check failed",
    ) from exc


def get_driver_manager():
    """Return the public linuxmuster-tools driver manager.

    The import is intentionally lazy.  Besides keeping module import free of
    filesystem side effects, this function is a FastAPI dependency and can be
    replaced with a test double through ``app.dependency_overrides``.
    """

    from linuxmusterTools.linbo import LinboDriverManager

    return LinboDriverManager()


@router.get("/images", name="List images available for LINBO driver profiles")
def list_driver_images(
    who: AuthenticatedUser = Depends(RoleChecker("G")),
    manager=Depends(get_driver_manager),
):
    """List complete native QCOW2 images accepted by the driver manager.

    ### Access
    - global-administrators
    """

    return manager.list_available_images()


@router.post("/hooks/reconcile", name="Reconcile all managed driver hooks")
def reconcile_driver_hooks(
    who: AuthenticatedUser = Depends(RoleChecker("G")),
    manager=Depends(get_driver_manager),
):
    """Rebuild every managed driver hook from its server-side assignments.

    ### Access
    - global-administrators
    """

    # Reconciliation is intentionally a best-effort batch operation. Expected
    # per-image/profile failures are returned in the result's ``failed`` list;
    # unexpected process-level failures must remain HTTP 500 errors.
    return manager.reconcile_driver_hooks()


@router.get("/inventory", name="List LINBO server hardware inventories")
def list_driver_inventory(
    include_devices: bool = Query(default=False),
    school: str = Query(default="default-school"),
    who: AuthenticatedUser = Depends(RoleChecker("G")),
    manager=Depends(get_driver_manager),
):
    """List hardware inventories already uploaded by LINBO clients.

    ### Access
    - global-administrators
    """

    check_valid_school_or_404(school)
    try:
        return manager.list_inventory(
            include_devices=include_devices,
            school=school,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get(
    "/inventory/{hostname}",
    name="Get a LINBO server hardware inventory",
)
def get_driver_inventory(
    hostname: str,
    include_devices: bool = Query(default=True),
    school: str = Query(default="default-school"),
    who: AuthenticatedUser = Depends(RoleChecker("G")),
    manager=Depends(get_driver_manager),
):
    """Return one server-side inventory, including device details by default.

    ### Access
    - global-administrators
    """

    check_valid_school_or_404(school)
    try:
        inventory = manager.get_inventory(
            hostname,
            include_devices=include_devices,
            school=school,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if inventory is None:
        raise HTTPException(
            status_code=404,
            detail=f"LINBO hardware inventory '{hostname}' not found",
        )

    return inventory


@router.get("/profiles", name="List LINBO driver profiles")
def list_driver_profiles(
    who: AuthenticatedUser = Depends(RoleChecker("G")),
    manager=Depends(get_driver_manager),
):
    """List all driver profiles.

    ### Access
    - global-administrators
    """

    return manager.list_profiles()


@router.post(
    "/profiles",
    name="Create a LINBO driver profile",
    status_code=201,
)
def create_driver_profile(
    content: LinboDriverProfileCreate,
    who: AuthenticatedUser = Depends(RoleChecker("G")),
    manager=Depends(get_driver_manager),
):
    """Create a driver profile and its canonical match.conf.

    ### Access
    - global-administrators
    """

    errors = _get_driver_error_types()
    try:
        return manager.create_profile(
            name=content.name,
            vendor=content.vendor,
            products=content.products,
        )
    except errors.profile_conflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except errors.storage_security as exc:
        _raise_storage_http_error(exc)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post(
    "/profiles/from-inventory",
    name="Create a LINBO driver profile from server inventory",
    status_code=201,
)
def create_driver_profile_from_inventory(
    content: LinboDriverProfileFromInventory,
    who: AuthenticatedUser = Depends(RoleChecker("G")),
    manager=Depends(get_driver_manager),
):
    """Create a profile from one inventory's DMI vendor and product values.

    ### Access
    - global-administrators
    """

    check_valid_school_or_404(content.school)
    errors = _get_driver_error_types()
    try:
        return manager.create_profile_from_inventory(
            hostname=content.hostname,
            name=content.name,
            school=content.school,
        )
    except errors.inventory_not_found as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except errors.profile_conflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except errors.storage_security as exc:
        _raise_storage_http_error(exc)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get(
    "/profiles/{profile_name}",
    name="Get a LINBO driver profile",
)
def get_driver_profile(
    profile_name: str,
    who: AuthenticatedUser = Depends(RoleChecker("G")),
    manager=Depends(get_driver_manager),
):
    """Return one driver profile including its parsed match rules.

    ### Access
    - global-administrators
    """

    errors = _get_driver_error_types()
    try:
        profile = manager.get_profile(profile_name)
    except errors.storage_security as exc:
        _raise_storage_http_error(exc)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if profile is None:
        raise HTTPException(
            status_code=404,
            detail=f"Driver profile '{profile_name}' not found",
        )

    return profile


@router.put(
    "/profiles/{profile_name}/match",
    name="Update LINBO driver profile matching",
)
def update_driver_profile_match(
    profile_name: str,
    content: LinboDriverMatchUpdate,
    who: AuthenticatedUser = Depends(RoleChecker("G")),
    manager=Depends(get_driver_manager),
):
    """Replace an existing profile's hardware matching rules.

    ### Access
    - global-administrators
    """

    errors = _get_driver_error_types()
    try:
        return manager.update_match(
            profile_name,
            vendor=content.vendor,
            products=content.products,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except errors.storage_security as exc:
        _raise_storage_http_error(exc)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.put(
    "/profiles/{profile_name}/image",
    name="Assign an image to a LINBO driver profile",
)
def set_driver_profile_image(
    profile_name: str,
    content: LinboDriverImageAssignment,
    who: AuthenticatedUser = Depends(RoleChecker("G")),
    manager=Depends(get_driver_manager),
):
    """Persist one image assignment and publish all affected hooks.

    ### Access
    - global-administrators
    """

    errors = _get_driver_error_types()
    try:
        return manager.set_profile_image(profile_name, content.image)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except (errors.hook_ownership, errors.hook_transaction) as exc:
        _raise_hook_http_error(exc, errors)
    except errors.storage_security as exc:
        _raise_storage_http_error(exc)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.delete(
    "/profiles/{profile_name}/image",
    name="Remove an image from a LINBO driver profile",
)
def remove_driver_profile_image(
    profile_name: str,
    who: AuthenticatedUser = Depends(RoleChecker("G")),
    manager=Depends(get_driver_manager),
):
    """Remove one assignment and publish the resulting cleanup hook.

    ### Access
    - global-administrators
    """

    errors = _get_driver_error_types()
    try:
        return manager.remove_profile_image(profile_name)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except (errors.hook_ownership, errors.hook_transaction) as exc:
        _raise_hook_http_error(exc, errors)
    except errors.storage_security as exc:
        _raise_storage_http_error(exc)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.delete(
    "/profiles/{profile_name}",
    name="Delete a LINBO driver profile",
)
def delete_driver_profile(
    profile_name: str,
    who: AuthenticatedUser = Depends(RoleChecker("G")),
    manager=Depends(get_driver_manager),
):
    """Delete an existing driver profile.

    ### Access
    - global-administrators
    """

    errors = _get_driver_error_types()
    try:
        deleted = manager.delete_profile(profile_name)
    except errors.profile_assigned as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except errors.storage_security as exc:
        _raise_storage_http_error(exc)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if not deleted:
        raise HTTPException(
            status_code=404,
            detail=f"Driver profile '{profile_name}' not found",
        )

    return {"deleted": True, "name": profile_name}
