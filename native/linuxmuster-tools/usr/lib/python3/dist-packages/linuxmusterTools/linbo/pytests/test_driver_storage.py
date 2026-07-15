import pytest

import linuxmusterTools.linbo.driver_storage as storage
from linuxmusterTools.linbo.driver_storage import (
    StorageSecurityError,
    atomic_write_text,
    list_regular_files,
    read_text_limited,
    validate_profile_name,
)


def test_atomic_write_creates_complete_file_with_requested_mode(tmp_path):
    target = tmp_path / "match.conf"

    atomic_write_text(target, "[match]\nvendor = Dell\n", mode=0o640)

    assert target.read_text(encoding="utf-8") == "[match]\nvendor = Dell\n"
    assert target.stat().st_mode & 0o777 == 0o640
    assert list(tmp_path.glob(".match.conf.tmp-*")) == []


def test_failed_replace_preserves_original_and_cleans_temporary(tmp_path, monkeypatch):
    target = tmp_path / "match.conf"
    target.write_text("original\n", encoding="utf-8")

    def fail_replace(_source, _target):
        raise OSError("simulated replace failure")

    monkeypatch.setattr(storage.os, "replace", fail_replace)

    with pytest.raises(OSError, match="simulated replace failure"):
        atomic_write_text(target, "replacement\n")

    assert target.read_text(encoding="utf-8") == "original\n"
    assert list(tmp_path.glob(".match.conf.tmp-*")) == []


def test_atomic_write_refuses_symlink_target(tmp_path):
    outside = tmp_path / "outside"
    outside.write_text("unchanged", encoding="utf-8")
    target = tmp_path / "match.conf"
    target.symlink_to(outside)

    with pytest.raises(StorageSecurityError, match="not a regular file"):
        atomic_write_text(target, "changed")

    assert outside.read_text(encoding="utf-8") == "unchanged"


def test_bounded_reader_rejects_oversized_file(tmp_path):
    target = tmp_path / "match.conf"
    target.write_bytes(b"x" * 11)

    with pytest.raises(ValueError, match="too large"):
        read_text_limited(target, 10)


def test_bounded_reader_never_follows_a_symlink(tmp_path):
    outside = tmp_path / "outside.conf"
    outside.write_text("secret", encoding="utf-8")
    target = tmp_path / "match.conf"
    target.symlink_to(outside)

    with pytest.raises(StorageSecurityError, match="cannot safely open"):
        read_text_limited(target, 1024)


@pytest.mark.parametrize(
    "name",
    ["../escape", "/absolute", ".hidden", "name/child", "name\\child", "", "x" * 101],
)
def test_profile_name_validation_rejects_unsafe_names(name):
    with pytest.raises(ValueError):
        validate_profile_name(name)


def test_profile_name_validation_normalizes_outer_whitespace():
    assert validate_profile_name("  Dell-5520  ") == "Dell-5520"


def test_recursive_listing_rejects_payload_symlinks(tmp_path):
    profile = tmp_path / "Profile"
    profile.mkdir()
    outside = tmp_path / "outside.inf"
    outside.write_text("driver", encoding="utf-8")
    (profile / "linked.inf").symlink_to(outside)

    with pytest.raises(StorageSecurityError, match="symbolic link"):
        list_regular_files(profile)
