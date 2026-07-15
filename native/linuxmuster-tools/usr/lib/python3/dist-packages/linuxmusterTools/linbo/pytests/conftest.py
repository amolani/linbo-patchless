import importlib.machinery
import sys
import types
from pathlib import Path


# A linuxmuster server already has a regular ``linuxmusterTools`` package in
# /usr/lib/python3/dist-packages.  Such a package wins over this overlay's
# implicit namespace package even when PYTHONPATH points here.  Install two
# deliberately minimal package modules so the port can be tested in isolation
# without adding upstream-owned parent __init__.py files to this repository.
DIST_PACKAGES = Path(__file__).resolve().parents[3]
TOOLS_PATH = DIST_PACKAGES / "linuxmusterTools"
LINBO_PATH = TOOLS_PATH / "linbo"


def _namespace_module(name: str, path: Path) -> types.ModuleType:
    module = types.ModuleType(name)
    module.__file__ = None
    module.__package__ = name
    module.__path__ = [str(path)]
    spec = importlib.machinery.ModuleSpec(name, loader=None, is_package=True)
    spec.submodule_search_locations = module.__path__
    module.__spec__ = spec
    return module


for loaded_name in list(sys.modules):
    if loaded_name == "linuxmusterTools" or loaded_name.startswith("linuxmusterTools."):
        del sys.modules[loaded_name]

tools_package = _namespace_module("linuxmusterTools", TOOLS_PATH)
linbo_package = _namespace_module("linuxmusterTools.linbo", LINBO_PATH)
tools_package.linbo = linbo_package
sys.modules["linuxmusterTools"] = tools_package
sys.modules["linuxmusterTools.linbo"] = linbo_package
