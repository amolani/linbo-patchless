"""Isolated contract tests for the LINBO driver profile router.

The production security module and linuxmuster-tools need a configured LMN
server. These tests replace both boundaries and call the thin route functions
directly. This keeps the API contract testable without LDAP, `/srv/linbo` or a
running ASGI server.
"""

import sys
from copy import deepcopy
from pathlib import Path
from types import ModuleType

import pytest
from fastapi import HTTPException
from pydantic import BaseModel, ValidationError


API_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(API_ROOT))


try:
    from security import AuthenticatedUser, RoleChecker
except ModuleNotFoundError:
    security_stub = ModuleType("security")

    class AuthenticatedUser(BaseModel):
        dn: str
        user: str
        role: str | None = None
        school: str | None = None

    class RoleChecker:
        ROLES_MAPPING = {"G": "globaladministrator"}

        def __init__(self, roles):
            self.roles = [
                self.ROLES_MAPPING[alias]
                for alias in roles
                if alias in self.ROLES_MAPPING
            ]

        def __call__(self):
            return AuthenticatedUser(
                dn="CN=global-admin",
                user="global-admin",
                role="globaladministrator",
                school="global",
            )

    security_stub.AuthenticatedUser = AuthenticatedUser
    security_stub.RoleChecker = RoleChecker
    sys.modules["security"] = security_stub


from routers_v1 import linbo_drivers  # noqa: E402
from routers_v1.linbo_driver_schemas import (  # noqa: E402
    LinboDriverImageAssignment,
    LinboDriverMatchUpdate,
    LinboDriverProfileCreate,
    LinboDriverProfileFromInventory,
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
        ]
        self.assignments = {}
        self.remove_conflicts = set()
        self.reconcile_conflict = False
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
        profile = self.profiles.get(name)
        return deepcopy(profile) if profile is not None else None

    def create_profile(self, name, vendor, products=None):
        self.calls.append(("create_profile", name, vendor, list(products or [])))
        self._validate_name(name)
        if name in self.profiles:
            raise FileExistsError(f"Driver profile '{name}' already exists")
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
            raise FileExistsError(
                f"Driver profile '{name}' is assigned to image "
                f"'{self.assignments[name]}'"
            )
        return self.profiles.pop(name, None) is not None

    def list_available_images(self):
        self.calls.append(("list_available_images",))
        return deepcopy(self.images)

    def set_profile_image(self, profile_name, image_name):
        self.calls.append(("set_profile_image", profile_name, image_name))
        self._validate_name(profile_name)
        if profile_name not in self.profiles:
            raise FileNotFoundError(f"Driver profile not found: {profile_name}")
        if "." in image_name:
            raise ValueError("Invalid LINBO image name")
        if not any(image["name"] == image_name for image in self.images):
            raise FileNotFoundError(f"LINBO image not found: {image_name}")
        if image_name == "conflict_image":
            raise RuntimeError("Refusing to overwrite unmanaged driverpostsync hook")
        self.assignments[profile_name] = image_name
        return {"folder": profile_name, "image": image_name}

    def remove_profile_image(self, profile_name):
        self.calls.append(("remove_profile_image", profile_name))
        self._validate_name(profile_name)
        if profile_name not in self.profiles:
            raise FileNotFoundError(f"Driver profile not found: {profile_name}")
        if profile_name in self.remove_conflicts:
            raise RuntimeError("Driver hook rollback failed")
        self.assignments.pop(profile_name, None)
        return {"folder": profile_name, "image": None}

    def reconcile_driver_hooks(self):
        self.calls.append(("reconcile_driver_hooks",))
        if self.reconcile_conflict:
            raise RuntimeError("Unmanaged driverpostsync hook exists")
        return {"regenerated": ["win11"], "failed": []}

    def list_inventory(self, include_devices=False):
        self.calls.append(("list_inventory", include_devices))
        inventories = deepcopy(list(self.inventories.values()))
        if not include_devices:
            for inventory in inventories:
                inventory.pop("devices", None)
        return inventories

    def get_inventory(self, hostname, include_devices=True):
        self.calls.append(("get_inventory", hostname, include_devices))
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

    def create_profile_from_inventory(self, hostname, name=None):
        self.calls.append(("create_profile_from_inventory", hostname, name))
        inventory = self.get_inventory(hostname, include_devices=False)
        if inventory is None:
            raise FileNotFoundError(f"LINBO hardware inventory '{hostname}' not found")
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
    assert all(dependency.roles == ["globaladministrator"] for dependency in dependencies)


def test_request_schemas_validate_required_fields_and_defaults():
    profile = LinboDriverProfileCreate(name="GENERIC", vendor="VENDOR")
    match = LinboDriverMatchUpdate(vendor="VENDOR")
    inventory = LinboDriverProfileFromInventory(hostname="client01")
    image = LinboDriverImageAssignment(image="win11")

    assert profile.products == []
    assert match.products == []
    assert inventory.name is None
    assert image.image == "win11"
    with pytest.raises(ValidationError):
        LinboDriverProfileCreate(name="NO_VENDOR")
    with pytest.raises(ValidationError):
        LinboDriverMatchUpdate(vendor="")
    with pytest.raises(ValidationError):
        LinboDriverProfileFromInventory(hostname="")
    with pytest.raises(ValidationError):
        LinboDriverImageAssignment(image="")


def test_list_images_returns_manager_result_directly(manager, who):
    result = linbo_drivers.list_driver_images(who=who, manager=manager)

    assert result == [
        {"name": "conflict_image", "filename": "conflict_image.qcow2"},
        {"name": "win11", "filename": "win11.qcow2"},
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
        ("LENOVO_21L4S00P00", "bad.name", 400, "Invalid LINBO image name"),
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
    assert error.value.detail == "Driver hook rollback failed"


def test_reconcile_hooks_returns_manager_result_directly(manager, who):
    result = linbo_drivers.reconcile_driver_hooks(who=who, manager=manager)

    assert result == {"regenerated": ["win11"], "failed": []}
    assert manager.calls == [("reconcile_driver_hooks",)]


def test_reconcile_hooks_maps_hook_conflict_to_409(manager, who):
    manager.reconcile_conflict = True

    with pytest.raises(HTTPException) as error:
        linbo_drivers.reconcile_driver_hooks(who=who, manager=manager)

    assert error.value.status_code == 409
    assert error.value.detail == "Unmanaged driverpostsync hook exists"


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
        ("include_devices", False)
    ]
    assert [(field.alias, field.default) for field in detail_query] == [
        ("include_devices", True)
    ]


def test_list_inventory_excludes_devices_by_default(manager, who):
    result = linbo_drivers.list_driver_inventory(
        include_devices=False,
        who=who,
        manager=manager,
    )

    assert all("devices" not in inventory for inventory in result)
    assert manager.calls == [("list_inventory", False)]


def test_list_inventory_can_include_device_details(manager, who):
    result = linbo_drivers.list_driver_inventory(
        include_devices=True,
        who=who,
        manager=manager,
    )

    assert result[0]["devices"] == [
        {"bus": "PCI", "hardwareIds": ["PCI\\VEN_8086"]}
    ]
    assert manager.calls == [("list_inventory", True)]


def test_get_inventory_is_direct_and_includes_devices_by_default(manager, who):
    result = linbo_drivers.get_driver_inventory(
        hostname="CLIENT01",
        include_devices=True,
        who=who,
        manager=manager,
    )

    assert result["hostname"] == "client01"
    assert result["devices"][0]["bus"] == "PCI"
    assert manager.calls == [("get_inventory", "CLIENT01", True)]


@pytest.mark.parametrize(
    ("hostname", "expected_status", "expected_detail"),
    [
        ("missing", 404, "LINBO hardware inventory 'missing' not found"),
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


@pytest.mark.parametrize(
    ("content", "expected_status", "expected_detail"),
    [
        (
            LinboDriverProfileFromInventory(hostname="missing"),
            404,
            "LINBO hardware inventory 'missing' not found",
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
            "Driver profile 'LENOVO_21L4S00P00' already exists",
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
    assert error.value.detail == "Driver profile 'LENOVO_21L4S00P00' already exists"


def test_create_profile_maps_domain_validation_to_400(manager, who):
    content = LinboDriverProfileCreate(
        name="BAD_VENDOR",
        vendor="INVALID-DOMAIN-VENDOR",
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
    content = LinboDriverMatchUpdate(vendor=vendor)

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
        "Driver profile 'LENOVO_21L4S00P00' is assigned to image 'win11'"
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
