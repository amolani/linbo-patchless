"""Isolated contract tests for the LINBO driver profile router.

The production security module and linuxmuster-tools need a configured LMN
server. These tests replace both boundaries, exercise the thin functions and
mount the real router in a small FastAPI application. This keeps the contract
testable without LDAP or `/srv/linbo`.
"""

import importlib.machinery
import sys
from copy import deepcopy
from pathlib import Path
from types import ModuleType

import pytest
from fastapi import Depends, FastAPI, HTTPException
from fastapi.security import APIKeyHeader
from fastapi.testclient import TestClient
from pydantic import BaseModel, ValidationError


API_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(API_ROOT))

# In this workbench the Tools files live in a sibling overlay without parent
# ``__init__.py`` files. Install minimal namespace packages so these API tests
# exercise the real Tools exception contract. After transplant the sibling is
# absent and the installed linuxmuster-tools package is imported normally.
WORKBENCH_TOOLS_PATH = (
    Path(__file__).resolve().parents[8]
    / "native/linuxmuster-tools/usr/lib/python3/dist-packages/linuxmusterTools"
)


def _namespace_module(name: str, path: Path) -> ModuleType:
    module = ModuleType(name)
    module.__file__ = None
    module.__package__ = name
    module.__path__ = [str(path)]
    spec = importlib.machinery.ModuleSpec(name, loader=None, is_package=True)
    spec.submodule_search_locations = module.__path__
    module.__spec__ = spec
    return module


if WORKBENCH_TOOLS_PATH.is_dir():
    for loaded_name in list(sys.modules):
        if loaded_name == "linuxmusterTools" or loaded_name.startswith(
            "linuxmusterTools."
        ):
            del sys.modules[loaded_name]
    tools_package = _namespace_module("linuxmusterTools", WORKBENCH_TOOLS_PATH)
    linbo_package = _namespace_module(
        "linuxmusterTools.linbo",
        WORKBENCH_TOOLS_PATH / "linbo",
    )
    tools_package.linbo = linbo_package
    sys.modules["linuxmusterTools"] = tools_package
    sys.modules["linuxmusterTools.linbo"] = linbo_package


security_stub = ModuleType("security")


class AuthenticatedUser(BaseModel):
    dn: str
    user: str
    role: str | None = None
    school: str | None = None


X_API_KEY = APIKeyHeader(name="X-API-Key", auto_error=False)


def check_authentication_header(
    api_key: str | None = Depends(X_API_KEY),
) -> AuthenticatedUser:
    """Mimic the existing LMN X-API-Key boundary without LDAP or secrets."""

    if api_key == "test-global-admin-token":
        return AuthenticatedUser(
            dn="CN=global-admin",
            user="global-admin",
            role="globaladministrator",
            school="global",
        )
    if api_key == "test-teacher-token":
        return AuthenticatedUser(
            dn="CN=teacher",
            user="teacher",
            role="teacher",
            school="default-school",
        )
    raise HTTPException(status_code=401, detail="Invalid API Key")


class RoleChecker:
    ROLES_MAPPING = {"G": "globaladministrator"}

    def __init__(self, roles):
        self.roles = [
            self.ROLES_MAPPING[alias]
            for alias in roles
            if alias in self.ROLES_MAPPING
        ]

    def __call__(
        self,
        who: AuthenticatedUser = Depends(check_authentication_header),
    ):
        if who.role == "globaladministrator" or who.role in self.roles:
            return who
        raise HTTPException(status_code=401, detail="Permission denied")


security_stub.AuthenticatedUser = AuthenticatedUser
security_stub.RoleChecker = RoleChecker
sys.modules["security"] = security_stub


utils_stub = ModuleType("utils")
checks_stub = ModuleType("utils.checks")


def check_valid_school_or_404(school):
    if school not in {"default-school", "school-a"}:
        raise HTTPException(
            status_code=404,
            detail=f"{school} is not a valid school",
        )
    return school


checks_stub.check_valid_school_or_404 = check_valid_school_or_404
utils_stub.checks = checks_stub
sys.modules["utils"] = utils_stub
sys.modules["utils.checks"] = checks_stub


from routers_v1 import linbo_drivers  # noqa: E402
from routers_v1.linbo_driver_schemas import (  # noqa: E402
    LinboDriverImageAssignment,
    LinboDriverMatchUpdate,
    LinboDriverProfileCreate,
    LinboDriverProfileFromInventory,
)
from linuxmusterTools.linbo.driver_hooks import (  # noqa: E402
    DriverHookOwnershipError,
    DriverHookTransactionError,
)
from linuxmusterTools.linbo.driver_storage import StorageSecurityError  # noqa: E402
from linuxmusterTools.linbo.drivers import (  # noqa: E402
    DriverInventoryNotFoundError,
    DriverProfileAssignedError,
    DriverProfileConflictError,
    DriverProfileExistsError,
)


def _profile_summary(name, vendor="LENOVO", products=None):
    return {
        "name": name,
        "path": f"/srv/linbo/drivers/{name}",
        "hasMatchConf": True,
        "matchConf": {
            "vendor": vendor,
            "products": list(products or ["21L4S00P00"]),
            "schema": "canonical",
        },
    }


def _profile(name, vendor="LENOVO", products=None):
    return {
        **_profile_summary(name, vendor=vendor, products=products),
        "files": [],
        "totalSize": 0,
    }


class DriverManagerStub:
    """In-memory implementation of the public LinboDriverManager contract."""

    def __init__(self):
        initial = _profile("LENOVO_21L4S00P00")
        self.profiles = {initial["name"]: initial}
        self.inventories = {
            "client01": {
                "hostname": "client01",
                "room": "r101",
                "group": "win11",
                "capturedAt": "2026-07-15T10:00:00.000Z",
                "stale": False,
                "dmi": {"vendor": "LENOVO", "product": "21L4S00P00"},
                "deviceCount": 1,
                "devices": [{"bus": "PCI", "hardwareIds": ["PCI\\VEN_8086"]}],
            },
            "no-dmi": {
                "hostname": "no-dmi",
                "capturedAt": "2026-07-15T10:00:00.000Z",
                "stale": False,
                "dmi": None,
                "deviceCount": 0,
                "devices": [],
            },
        }
        self.images = [
            {"name": "conflict_image", "filename": "conflict_image.qcow2"},
            {"name": "win11", "filename": "win11.qcow2"},
            {"name": "win11.24.04", "filename": "win11.24.04.qcow2"},
        ]
        self.assignments = {}
        self.remove_conflicts = set()
        self.remove_failures = set()
        self.reconcile_failures = []
        self.reconcile_exception = None
        self.calls = []

    @staticmethod
    def _validate_name(name):
        if name == "invalid!":
            raise ValueError("Invalid driver profile name")

    def list_profiles(self):
        self.calls.append(("list_profiles",))
        return [
            deepcopy({key: value for key, value in profile.items()
                      if key not in {"files", "totalSize"}})
            for profile in self.profiles.values()
        ]

    def get_profile(self, name):
        self.calls.append(("get_profile", name))
        self._validate_name(name)
        if name == "unsafe-storage":
            raise StorageSecurityError(
                "symlink escapes /srv/linbo/drivers/secret-profile"
            )
        profile = self.profiles.get(name)
        return deepcopy(profile) if profile is not None else None

    def create_profile(self, name, vendor, products=None):
        self.calls.append(("create_profile", name, vendor, list(products or [])))
        self._validate_name(name)
        if name in self.profiles:
            raise DriverProfileExistsError(name)
        if vendor == "INVALID-DOMAIN-VENDOR":
            raise ValueError("Invalid vendor")
        profile = _profile(name, vendor=vendor, products=products or [])
        self.profiles[name] = profile
        return deepcopy(profile)

    def update_match(self, name, vendor, products=None):
        self.calls.append(("update_match", name, vendor, list(products or [])))
        self._validate_name(name)
        if name not in self.profiles:
            raise FileNotFoundError(f"Driver profile '{name}' not found")
        if vendor == "INVALID-DOMAIN-VENDOR":
            raise ValueError("Invalid vendor")
        self.profiles[name]["matchConf"] = {
            "vendor": vendor,
            "products": list(products or []),
            "schema": "canonical",
        }
        return deepcopy(self.profiles[name])

    def delete_profile(self, name):
        self.calls.append(("delete_profile", name))
        self._validate_name(name)
        if name in self.assignments:
            raise DriverProfileAssignedError(name, self.assignments[name])
        return self.profiles.pop(name, None) is not None

    def list_available_images(self):
        self.calls.append(("list_available_images",))
        return deepcopy(self.images)

    def set_profile_image(self, profile_name, image_name):
        self.calls.append(("set_profile_image", profile_name, image_name))
        self._validate_name(profile_name)
        if profile_name not in self.profiles:
            raise FileNotFoundError(f"Driver profile not found: {profile_name}")
        if "/" in image_name or ".." in image_name:
            raise ValueError("Invalid LINBO image name")
        if not any(image["name"] == image_name for image in self.images):
            raise FileNotFoundError(f"LINBO image not found: {image_name}")
        if image_name == "conflict_image":
            cause = DriverHookOwnershipError(
                "Refusing to overwrite unmanaged driverpostsync hook"
            )
            raise DriverHookTransactionError(
                "Driver profile image assignment failed and was rolled back",
                cause=cause,
            ) from cause
        self.assignments[profile_name] = image_name
        return {"folder": profile_name, "image": image_name}

    def remove_profile_image(self, profile_name):
        self.calls.append(("remove_profile_image", profile_name))
        self._validate_name(profile_name)
        if profile_name not in self.profiles:
            raise FileNotFoundError(f"Driver profile not found: {profile_name}")
        if profile_name in self.remove_conflicts:
            cause = DriverHookOwnershipError(
                "Refusing to overwrite unmanaged driverpostsync hook"
            )
            raise DriverHookTransactionError(
                "Driver profile image assignment failed and was rolled back",
                cause=cause,
            ) from cause
        if profile_name in self.remove_failures:
            cause = OSError("No space left on device")
            raise DriverHookTransactionError(
                "Driver profile image assignment failed and was rolled back",
                cause=cause,
            ) from cause
        self.assignments.pop(profile_name, None)
        return {"folder": profile_name, "image": None}

    def reconcile_driver_hooks(self):
        self.calls.append(("reconcile_driver_hooks",))
        if self.reconcile_exception is not None:
            raise self.reconcile_exception
        return {
            "regenerated": ["win11"],
            "failed": deepcopy(self.reconcile_failures),
        }

    def list_inventory(self, include_devices=False, *, school="default-school"):
        self.calls.append(("list_inventory", include_devices, school))
        inventories = deepcopy(list(self.inventories.values()))
        if not include_devices:
            for inventory in inventories:
                inventory.pop("devices", None)
        return inventories

    def get_inventory(
        self,
        hostname,
        include_devices=True,
        *,
        school="default-school",
    ):
        self.calls.append(("get_inventory", hostname, include_devices, school))
        if hostname == "invalid!":
            raise ValueError("Invalid inventory hostname")
        inventory = next(
            (
                deepcopy(value)
                for key, value in self.inventories.items()
                if key.casefold() == hostname.casefold()
            ),
            None,
        )
        if inventory is not None and not include_devices:
            inventory.pop("devices", None)
        return inventory

    def create_profile_from_inventory(
        self,
        hostname,
        name=None,
        *,
        school="default-school",
    ):
        self.calls.append(
            ("create_profile_from_inventory", hostname, name, school)
        )
        inventory = self.get_inventory(
            hostname,
            include_devices=False,
            school=school,
        )
        if inventory is None:
            raise DriverInventoryNotFoundError(school, hostname)
        dmi = inventory.get("dmi")
        if not dmi or not dmi.get("vendor") or not dmi.get("product"):
            raise ValueError(f"Inventory '{hostname}' has no usable DMI data")
        profile_name = name or f"{dmi['vendor']}_{dmi['product']}"
        return self.create_profile(
            profile_name,
            dmi["vendor"],
            [dmi["product"]],
        )


@pytest.fixture
def manager():
    return DriverManagerStub()


@pytest.fixture
def who():
    return AuthenticatedUser(
        dn="CN=global-admin",
        user="global-admin",
        role="globaladministrator",
        school="global",
    )


def _role_dependencies():
    dependencies = []
    for route in linbo_drivers.router.routes:
        for dependency in route.dependant.dependencies:
            if isinstance(dependency.call, RoleChecker):
                dependencies.append(dependency.call)
    return dependencies


def test_router_contract_contains_only_the_implemented_native_routes():
    routes = {
        (method, route.path, route.status_code or 200)
        for route in linbo_drivers.router.routes
        for method in route.methods
    }

    assert routes == {
        ("GET", "/linbo/drivers/inventory", 200),
        ("GET", "/linbo/drivers/inventory/{hostname}", 200),
        ("GET", "/linbo/drivers/images", 200),
        ("POST", "/linbo/drivers/hooks/reconcile", 200),
        ("GET", "/linbo/drivers/profiles", 200),
        ("POST", "/linbo/drivers/profiles", 201),
        ("POST", "/linbo/drivers/profiles/from-inventory", 201),
        ("GET", "/linbo/drivers/profiles/{profile_name}", 200),
        ("PUT", "/linbo/drivers/profiles/{profile_name}/match", 200),
        ("PUT", "/linbo/drivers/profiles/{profile_name}/image", 200),
        ("DELETE", "/linbo/drivers/profiles/{profile_name}/image", 200),
        ("DELETE", "/linbo/drivers/profiles/{profile_name}", 200),
    }


def test_all_routes_require_global_administrator_role():
    dependencies = _role_dependencies()

    assert len(dependencies) == len(linbo_drivers.router.routes)
    assert all(
        dependency.roles == ["globaladministrator"]
        for dependency in dependencies
    )


def test_router_uses_the_real_linuxmuster_tools_exception_contract():
    errors = linbo_drivers._get_driver_error_types()

    assert errors == linbo_drivers._DriverErrorTypes(
        inventory_not_found=DriverInventoryNotFoundError,
        profile_conflict=DriverProfileConflictError,
        profile_assigned=DriverProfileAssignedError,
        hook_ownership=DriverHookOwnershipError,
        hook_transaction=DriverHookTransactionError,
        storage_security=StorageSecurityError,
    )


def test_real_fastapi_router_exposes_openapi_and_enforces_auth(manager):
    app = FastAPI()
    app.include_router(linbo_drivers.router)
    app.dependency_overrides[linbo_drivers.get_driver_manager] = lambda: manager
    client = TestClient(app)

    openapi = client.get("/openapi.json")
    assert openapi.status_code == 200
    schema = openapi.json()
    operation = schema["paths"]["/linbo/drivers/profiles"]["get"]
    assert operation["tags"] == ["LINBO"]
    security_schemes = schema["components"]["securitySchemes"]
    api_key_scheme_names = {
        name
        for name, definition in security_schemes.items()
        if definition == {"type": "apiKey", "in": "header", "name": "X-API-Key"}
    }
    assert api_key_scheme_names
    assert any(
        api_key_scheme_names.intersection(requirement)
        for requirement in operation["security"]
    )

    unauthorized = client.get("/linbo/drivers/profiles")
    assert unauthorized.status_code == 401
    assert unauthorized.json() == {"detail": "Invalid API Key"}
    assert manager.calls == []

    wrong_role = client.get(
        "/linbo/drivers/profiles",
        headers={"X-API-Key": "test-teacher-token"},
    )
    assert wrong_role.status_code == 401
    assert wrong_role.json() == {"detail": "Permission denied"}
    assert manager.calls == []

    authorized = client.get(
        "/linbo/drivers/profiles",
        headers={"X-API-Key": "test-global-admin-token"},
    )
    assert authorized.status_code == 200
    assert authorized.json() == [_profile_summary("LENOVO_21L4S00P00")]
    assert manager.calls == [("list_profiles",)]


def test_real_fastapi_request_validation_requires_product_rules(manager):
    app = FastAPI()
    app.include_router(linbo_drivers.router)
    app.dependency_overrides[linbo_drivers.get_driver_manager] = lambda: manager
    client = TestClient(app)

    response = client.post(
        "/linbo/drivers/profiles",
        headers={"X-API-Key": "test-global-admin-token"},
        json={"name": "GENERIC", "vendor": "VENDOR"},
    )

    assert response.status_code == 422
    assert response.json()["detail"][0]["loc"] == ["body", "products"]
    assert manager.calls == []


def test_request_schemas_validate_required_fields_and_defaults():
    profile = LinboDriverProfileCreate(
        name="GENERIC",
        vendor="VENDOR",
        products=["*"],
    )
    match = LinboDriverMatchUpdate(vendor="VENDOR", products=["*"])
    inventory = LinboDriverProfileFromInventory(hostname="client01")
    image = LinboDriverImageAssignment(image="win11")

    assert profile.products == ["*"]
    assert match.products == ["*"]
    assert inventory.name is None
    assert inventory.school == "default-school"
    assert image.image == "win11"
    with pytest.raises(ValidationError):
        LinboDriverProfileCreate(name="NO_VENDOR")
    with pytest.raises(ValidationError):
        LinboDriverProfileCreate(name="NO_PRODUCTS", vendor="VENDOR")
    with pytest.raises(ValidationError):
        LinboDriverProfileCreate(
            name="EMPTY_PRODUCTS",
            vendor="VENDOR",
            products=[],
        )
    with pytest.raises(ValidationError):
        LinboDriverMatchUpdate(vendor="", products=["*"])
    with pytest.raises(ValidationError):
        LinboDriverMatchUpdate(vendor="VENDOR", products=[])
    with pytest.raises(ValidationError):
        LinboDriverProfileFromInventory(hostname="")
    with pytest.raises(ValidationError):
        LinboDriverProfileFromInventory(hostname="client01", school="")
    with pytest.raises(ValidationError):
        LinboDriverImageAssignment(image="")


def test_list_images_returns_manager_result_directly(manager, who):
    result = linbo_drivers.list_driver_images(who=who, manager=manager)

    assert result == [
        {"name": "conflict_image", "filename": "conflict_image.qcow2"},
        {"name": "win11", "filename": "win11.qcow2"},
        {"name": "win11.24.04", "filename": "win11.24.04.qcow2"},
    ]
    assert manager.calls == [("list_available_images",)]


def test_set_profile_image_returns_manager_result_directly(manager, who):
    content = LinboDriverImageAssignment(image="win11")

    result = linbo_drivers.set_driver_profile_image(
        profile_name="LENOVO_21L4S00P00",
        content=content,
        who=who,
        manager=manager,
    )

    assert result == {"folder": "LENOVO_21L4S00P00", "image": "win11"}
    assert manager.calls == [
        ("set_profile_image", "LENOVO_21L4S00P00", "win11")
    ]


def test_set_profile_image_accepts_native_dotted_image_name(manager, who):
    content = LinboDriverImageAssignment(image="win11.24.04")

    result = linbo_drivers.set_driver_profile_image(
        profile_name="LENOVO_21L4S00P00",
        content=content,
        who=who,
        manager=manager,
    )

    assert result == {
        "folder": "LENOVO_21L4S00P00",
        "image": "win11.24.04",
    }


@pytest.mark.parametrize(
    ("profile_name", "image", "expected_status", "expected_detail"),
    [
        ("MISSING", "win11", 404, "Driver profile not found: MISSING"),
        (
            "LENOVO_21L4S00P00",
            "missing_image",
            404,
            "LINBO image not found: missing_image",
        ),
        ("LENOVO_21L4S00P00", "bad..name", 400, "Invalid LINBO image name"),
        (
            "LENOVO_21L4S00P00",
            "conflict_image",
            409,
            "Refusing to overwrite unmanaged driverpostsync hook",
        ),
    ],
)
def test_set_profile_image_maps_manager_failures(
    manager, who, profile_name, image, expected_status, expected_detail
):
    content = LinboDriverImageAssignment(image=image)

    with pytest.raises(HTTPException) as error:
        linbo_drivers.set_driver_profile_image(
            profile_name=profile_name,
            content=content,
            who=who,
            manager=manager,
        )

    assert error.value.status_code == expected_status
    assert error.value.detail == expected_detail


def test_set_profile_image_does_not_relabel_unexpected_runtime_error(manager, who):
    def fail_unexpectedly(_profile_name, _image_name):
        raise RuntimeError("renderer bug")

    manager.set_profile_image = fail_unexpectedly
    content = LinboDriverImageAssignment(image="win11")

    with pytest.raises(RuntimeError, match="renderer bug"):
        linbo_drivers.set_driver_profile_image(
            profile_name="LENOVO_21L4S00P00",
            content=content,
            who=who,
            manager=manager,
        )


def test_remove_profile_image_returns_manager_result_directly(manager, who):
    manager.assignments["LENOVO_21L4S00P00"] = "win11"

    result = linbo_drivers.remove_driver_profile_image(
        profile_name="LENOVO_21L4S00P00",
        who=who,
        manager=manager,
    )

    assert result == {"folder": "LENOVO_21L4S00P00", "image": None}
    assert "LENOVO_21L4S00P00" not in manager.assignments


def test_remove_profile_image_maps_missing_profile_to_404(manager, who):
    with pytest.raises(HTTPException) as error:
        linbo_drivers.remove_driver_profile_image(
            profile_name="MISSING",
            who=who,
            manager=manager,
        )

    assert error.value.status_code == 404
    assert error.value.detail == "Driver profile not found: MISSING"


def test_remove_profile_image_maps_hook_conflict_to_409(manager, who):
    manager.remove_conflicts.add("LENOVO_21L4S00P00")

    with pytest.raises(HTTPException) as error:
        linbo_drivers.remove_driver_profile_image(
            profile_name="LENOVO_21L4S00P00",
            who=who,
            manager=manager,
        )

    assert error.value.status_code == 409
    assert error.value.detail == (
        "Refusing to overwrite unmanaged driverpostsync hook"
    )


def test_remove_profile_image_maps_non_conflict_transaction_to_500(manager, who):
    manager.remove_failures.add("LENOVO_21L4S00P00")

    with pytest.raises(HTTPException) as error:
        linbo_drivers.remove_driver_profile_image(
            profile_name="LENOVO_21L4S00P00",
            who=who,
            manager=manager,
        )

    assert error.value.status_code == 500
    assert error.value.detail == (
        "Driver profile image assignment failed and was rolled back"
    )


def test_reconcile_hooks_returns_manager_result_directly(manager, who):
    result = linbo_drivers.reconcile_driver_hooks(who=who, manager=manager)

    assert result == {"regenerated": ["win11"], "failed": []}
    assert manager.calls == [("reconcile_driver_hooks",)]


def test_reconcile_hooks_returns_isolated_failures_in_batch_result(manager, who):
    failure = {
        "image": "conflict_image",
        "message": "Refusing to overwrite unmanaged driverpostsync hook",
    }
    manager.reconcile_failures.append(failure)

    result = linbo_drivers.reconcile_driver_hooks(who=who, manager=manager)

    assert result == {"regenerated": ["win11"], "failed": [failure]}


def test_reconcile_hooks_does_not_relabel_unexpected_runtime_error(manager, who):
    manager.reconcile_exception = RuntimeError("lock subsystem failed")

    with pytest.raises(RuntimeError, match="lock subsystem failed"):
        linbo_drivers.reconcile_driver_hooks(who=who, manager=manager)


def test_inventory_query_contract_uses_upstream_snake_case_and_expected_defaults():
    inventory_routes = {
        route.path: route
        for route in linbo_drivers.router.routes
        if route.path.startswith("/linbo/drivers/inventory")
    }

    list_query = inventory_routes["/linbo/drivers/inventory"].dependant.query_params
    detail_query = inventory_routes[
        "/linbo/drivers/inventory/{hostname}"
    ].dependant.query_params

    assert [(field.alias, field.default) for field in list_query] == [
        ("include_devices", False),
        ("school", "default-school"),
    ]
    assert [(field.alias, field.default) for field in detail_query] == [
        ("include_devices", True),
        ("school", "default-school"),
    ]


def test_list_inventory_excludes_devices_by_default(manager, who):
    result = linbo_drivers.list_driver_inventory(
        include_devices=False,
        school="default-school",
        who=who,
        manager=manager,
    )

    assert all("devices" not in inventory for inventory in result)
    assert manager.calls == [("list_inventory", False, "default-school")]


def test_list_inventory_can_include_device_details(manager, who):
    result = linbo_drivers.list_driver_inventory(
        include_devices=True,
        school="default-school",
        who=who,
        manager=manager,
    )

    assert result[0]["devices"] == [
        {"bus": "PCI", "hardwareIds": ["PCI\\VEN_8086"]}
    ]
    assert manager.calls == [("list_inventory", True, "default-school")]


def test_get_inventory_is_direct_and_includes_devices_by_default(manager, who):
    result = linbo_drivers.get_driver_inventory(
        hostname="CLIENT01",
        include_devices=True,
        school="default-school",
        who=who,
        manager=manager,
    )

    assert result["hostname"] == "client01"
    assert result["devices"][0]["bus"] == "PCI"
    assert manager.calls == [
        ("get_inventory", "CLIENT01", True, "default-school")
    ]


def test_inventory_endpoints_forward_explicit_school(manager, who):
    listed = linbo_drivers.list_driver_inventory(
        include_devices=False,
        school="school-a",
        who=who,
        manager=manager,
    )
    selected = linbo_drivers.get_driver_inventory(
        hostname="client01",
        include_devices=False,
        school="school-a",
        who=who,
        manager=manager,
    )

    assert listed[0]["hostname"] == "client01"
    assert selected["hostname"] == "client01"
    assert manager.calls == [
        ("list_inventory", False, "school-a"),
        ("get_inventory", "client01", False, "school-a"),
    ]


def test_inventory_endpoints_reject_unknown_school_before_manager(manager, who):
    with pytest.raises(HTTPException) as error:
        linbo_drivers.list_driver_inventory(
            include_devices=False,
            school="unknown-school",
            who=who,
            manager=manager,
        )

    assert error.value.status_code == 404
    assert error.value.detail == "unknown-school is not a valid school"
    assert manager.calls == []


@pytest.mark.parametrize(
    ("hostname", "expected_status", "expected_detail"),
    [
        (
            "missing",
            404,
            "LINBO hardware inventory 'missing' not found",
        ),
        ("invalid!", 400, "Invalid inventory hostname"),
    ],
)
def test_get_inventory_maps_manager_failures(
    manager, who, hostname, expected_status, expected_detail
):
    with pytest.raises(HTTPException) as error:
        linbo_drivers.get_driver_inventory(
            hostname=hostname,
            include_devices=True,
            school="default-school",
            who=who,
            manager=manager,
        )

    assert error.value.status_code == expected_status
    assert error.value.detail == expected_detail


def test_create_profile_from_inventory_delegates_optional_name(manager, who):
    content = LinboDriverProfileFromInventory(
        hostname="client01",
        name="LENOVO_L14_CLASS",
    )

    result = linbo_drivers.create_driver_profile_from_inventory(
        content=content,
        who=who,
        manager=manager,
    )

    assert result["name"] == "LENOVO_L14_CLASS"
    assert result["matchConf"]["vendor"] == "LENOVO"
    assert (
        "create_profile_from_inventory",
        "client01",
        "LENOVO_L14_CLASS",
        "default-school",
    ) in manager.calls


def test_create_profile_from_inventory_allows_generated_name(manager, who):
    content = LinboDriverProfileFromInventory(hostname="client01")

    # The initial stub profile has the generated name, so remove it to exercise
    # successful automatic profile creation.
    manager.profiles.clear()
    result = linbo_drivers.create_driver_profile_from_inventory(
        content=content,
        who=who,
        manager=manager,
    )

    assert result["name"] == "LENOVO_21L4S00P00"
    assert result["matchConf"]["products"] == ["21L4S00P00"]


def test_create_profile_from_inventory_forwards_explicit_school(manager, who):
    manager.profiles.clear()
    content = LinboDriverProfileFromInventory(
        hostname="client01",
        school="school-a",
    )

    result = linbo_drivers.create_driver_profile_from_inventory(
        content=content,
        who=who,
        manager=manager,
    )

    assert result["name"] == "LENOVO_21L4S00P00"
    assert (
        "create_profile_from_inventory",
        "client01",
        None,
        "school-a",
    ) in manager.calls


def test_create_profile_from_inventory_rejects_unknown_school_first(manager, who):
    content = LinboDriverProfileFromInventory(
        hostname="client01",
        school="unknown-school",
    )

    with pytest.raises(HTTPException) as error:
        linbo_drivers.create_driver_profile_from_inventory(
            content=content,
            who=who,
            manager=manager,
        )

    assert error.value.status_code == 404
    assert error.value.detail == "unknown-school is not a valid school"
    assert manager.calls == []


@pytest.mark.parametrize(
    ("content", "expected_status", "expected_detail"),
    [
        (
            LinboDriverProfileFromInventory(hostname="missing"),
            404,
            "hardware inventory not found: default-school/missing",
        ),
        (
            LinboDriverProfileFromInventory(hostname="no-dmi"),
            400,
            "Inventory 'no-dmi' has no usable DMI data",
        ),
        (
            LinboDriverProfileFromInventory(
                hostname="client01",
                name="LENOVO_21L4S00P00",
            ),
            409,
            "driver profile already exists: LENOVO_21L4S00P00",
        ),
    ],
)
def test_create_profile_from_inventory_maps_manager_failures(
    manager, who, content, expected_status, expected_detail
):
    with pytest.raises(HTTPException) as error:
        linbo_drivers.create_driver_profile_from_inventory(
            content=content,
            who=who,
            manager=manager,
        )

    assert error.value.status_code == expected_status
    assert error.value.detail == expected_detail


def test_list_profiles_returns_manager_result_directly(manager, who):
    result = linbo_drivers.list_driver_profiles(who=who, manager=manager)

    assert result == [_profile_summary("LENOVO_21L4S00P00")]
    assert manager.calls == [("list_profiles",)]


def test_create_profile_returns_direct_profile(manager, who):
    content = LinboDriverProfileCreate(
        name="DELL_OPTIPLEX_7010",
        vendor="Dell Inc.",
        products=["OptiPlex 7010", "OptiPlex Micro 7010"],
    )

    result = linbo_drivers.create_driver_profile(
        content=content,
        who=who,
        manager=manager,
    )

    assert result["name"] == "DELL_OPTIPLEX_7010"
    assert result["matchConf"]["products"] == [
        "OptiPlex 7010",
        "OptiPlex Micro 7010",
    ]
    assert manager.calls[-1] == (
        "create_profile",
        "DELL_OPTIPLEX_7010",
        "Dell Inc.",
        ["OptiPlex 7010", "OptiPlex Micro 7010"],
    )


def test_create_profile_maps_existing_profile_to_409(manager, who):
    content = LinboDriverProfileCreate(
        name="LENOVO_21L4S00P00",
        vendor="LENOVO",
        products=["21L4S00P00"],
    )

    with pytest.raises(HTTPException) as error:
        linbo_drivers.create_driver_profile(content=content, who=who, manager=manager)

    assert error.value.status_code == 409
    assert error.value.detail == (
        "driver profile already exists: LENOVO_21L4S00P00"
    )


def test_create_profile_does_not_relabel_raw_filesystem_collision(manager, who):
    def fail_unexpectedly(**_kwargs):
        raise FileExistsError("unclassified filesystem collision")

    manager.create_profile = fail_unexpectedly
    content = LinboDriverProfileCreate(
        name="DELL_OPTIPLEX_7010",
        vendor="Dell Inc.",
        products=["OptiPlex 7010"],
    )

    with pytest.raises(FileExistsError, match="unclassified filesystem collision"):
        linbo_drivers.create_driver_profile(content=content, who=who, manager=manager)


def test_create_profile_maps_domain_validation_to_400(manager, who):
    content = LinboDriverProfileCreate(
        name="BAD_VENDOR",
        vendor="INVALID-DOMAIN-VENDOR",
        products=["*"],
    )

    with pytest.raises(HTTPException) as error:
        linbo_drivers.create_driver_profile(content=content, who=who, manager=manager)

    assert error.value.status_code == 400
    assert error.value.detail == "Invalid vendor"


def test_get_profile_returns_direct_profile(manager, who):
    result = linbo_drivers.get_driver_profile(
        profile_name="LENOVO_21L4S00P00",
        who=who,
        manager=manager,
    )

    assert result == _profile("LENOVO_21L4S00P00")


@pytest.mark.parametrize(
    ("name", "expected_status", "expected_detail"),
    [
        ("MISSING", 404, "Driver profile 'MISSING' not found"),
        ("invalid!", 400, "Invalid driver profile name"),
    ],
)
def test_get_profile_maps_manager_failures(
    manager, who, name, expected_status, expected_detail
):
    with pytest.raises(HTTPException) as error:
        linbo_drivers.get_driver_profile(
            profile_name=name,
            who=who,
            manager=manager,
        )

    assert error.value.status_code == expected_status
    assert error.value.detail == expected_detail


def test_get_profile_maps_storage_security_to_sanitized_500(manager, who):
    with pytest.raises(HTTPException) as error:
        linbo_drivers.get_driver_profile(
            profile_name="unsafe-storage",
            who=who,
            manager=manager,
        )

    assert error.value.status_code == 500
    assert error.value.detail == "LINBO driver storage safety check failed"
    assert "/srv/linbo" not in error.value.detail


def test_update_match_returns_manager_result_directly(manager, who):
    content = LinboDriverMatchUpdate(
        vendor="LENOVO",
        products=["21L4", "21L5"],
    )

    result = linbo_drivers.update_driver_profile_match(
        profile_name="LENOVO_21L4S00P00",
        content=content,
        who=who,
        manager=manager,
    )

    assert result["matchConf"] == {
        "vendor": "LENOVO",
        "products": ["21L4", "21L5"],
        "schema": "canonical",
    }
    assert manager.calls[-1] == (
        "update_match",
        "LENOVO_21L4S00P00",
        "LENOVO",
        ["21L4", "21L5"],
    )


@pytest.mark.parametrize(
    ("name", "vendor", "expected_status", "expected_detail"),
    [
        ("MISSING", "LENOVO", 404, "Driver profile 'MISSING' not found"),
        ("LENOVO_21L4S00P00", "INVALID-DOMAIN-VENDOR", 400, "Invalid vendor"),
    ],
)
def test_update_match_maps_manager_failures(
    manager, who, name, vendor, expected_status, expected_detail
):
    content = LinboDriverMatchUpdate(vendor=vendor, products=["*"])

    with pytest.raises(HTTPException) as error:
        linbo_drivers.update_driver_profile_match(
            profile_name=name,
            content=content,
            who=who,
            manager=manager,
        )

    assert error.value.status_code == expected_status
    assert error.value.detail == expected_detail


def test_delete_profile_returns_explicit_result(manager, who):
    result = linbo_drivers.delete_driver_profile(
        profile_name="LENOVO_21L4S00P00",
        who=who,
        manager=manager,
    )

    assert result == {
        "deleted": True,
        "name": "LENOVO_21L4S00P00",
    }
    assert manager.calls[-1] == ("delete_profile", "LENOVO_21L4S00P00")


def test_delete_profile_maps_assigned_profile_conflict_to_409(manager, who):
    manager.assignments["LENOVO_21L4S00P00"] = "win11"

    with pytest.raises(HTTPException) as error:
        linbo_drivers.delete_driver_profile(
            profile_name="LENOVO_21L4S00P00",
            who=who,
            manager=manager,
        )

    assert error.value.status_code == 409
    assert error.value.detail == (
        "driver profile 'LENOVO_21L4S00P00' is assigned to image 'win11'; "
        "remove the image assignment before deleting the profile"
    )
    assert "LENOVO_21L4S00P00" in manager.profiles


@pytest.mark.parametrize(
    ("name", "expected_status", "expected_detail"),
    [
        ("MISSING", 404, "Driver profile 'MISSING' not found"),
        ("invalid!", 400, "Invalid driver profile name"),
    ],
)
def test_delete_profile_maps_manager_failures(
    manager, who, name, expected_status, expected_detail
):
    with pytest.raises(HTTPException) as error:
        linbo_drivers.delete_driver_profile(
            profile_name=name,
            who=who,
            manager=manager,
        )

    assert error.value.status_code == expected_status
    assert error.value.detail == expected_detail
