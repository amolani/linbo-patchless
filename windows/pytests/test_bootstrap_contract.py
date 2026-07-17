from pathlib import Path


SCRIPT_PATH = Path(__file__).parents[1] / "Install-LinboDriverTask.ps1"
SCRIPT = SCRIPT_PATH.read_text(encoding="utf-8")
LEGACY_SCRIPT_PATH = Path(__file__).parents[1] / "Install-LinboPatchlessTask.ps1"
LEGACY_SCRIPT = LEGACY_SCRIPT_PATH.read_text(encoding="utf-8")


def test_registers_enabled_system_startup_task_at_highest_run_level():
    required_fragments = (
        "#requires -RunAsAdministrator",
        "$TaskName = 'LINBO-Driver-Install'",
        "New-ScheduledTaskTrigger -AtStartup",
        "-UserId 'SYSTEM'",
        "-LogonType ServiceAccount",
        "-RunLevel Highest",
        "$registered.State -ne 'Disabled'",
        "MSFT_TaskBootTrigger",
    )

    for fragment in required_fragments:
        assert fragment in SCRIPT


def test_runner_executes_only_the_fixed_acl_protected_batch():
    required_fragments = (
        "$batchPath = 'C:\\Drivers\\LINBO\\pnputil-install.cmd'",
        "Test-AdminOnlyAcl -Path $driversRoot -RequireProtected",
        "Test-AdminOnlyAcl -Path $batchPath",
        "$acl.GetOwner(",
        "$acl.AreAccessRulesProtected",
        "Set-AdminOnlyDirectoryAcl -Path $DriversRoot",
        "Set-AdminOnlyDirectoryAcl -Path $DriverPayloadRoot",
        "S-1-5-18",
        "S-1-5-32-544",
    )

    for fragment in required_fragments:
        assert fragment in SCRIPT


def test_ready_marker_is_published_only_after_task_verification():
    verification = SCRIPT.index("if (-not $principalValid")
    marker_write = SCRIPT.index(
        "-Value 'LINBO SYSTEM driver startup task v1'"
    )

    assert marker_write > verification
    assert "Remove-Item -LiteralPath $ReadyMarkerPath" in SCRIPT
    assert "$registeredActions[0].Arguments -eq $actionArguments" in SCRIPT


def test_legacy_entry_point_delegates_to_canonical_installer():
    assert "Install-LinboDriverTask.ps1" in LEGACY_SCRIPT
    assert "$WindowsPowerShell = Join-Path $PSHOME 'powershell.exe'" in LEGACY_SCRIPT
    assert "& $WindowsPowerShell `" in LEGACY_SCRIPT
    assert "-NoProfile `" in LEGACY_SCRIPT
    assert "-NonInteractive `" in LEGACY_SCRIPT
    assert "-ExecutionPolicy Bypass `" in LEGACY_SCRIPT
    assert "-File $CanonicalScript" in LEGACY_SCRIPT
    assert "$CanonicalExitCode = $LASTEXITCODE" in LEGACY_SCRIPT
    assert "exit $CanonicalExitCode" in LEGACY_SCRIPT
    assert "Register-ScheduledTask" not in LEGACY_SCRIPT


def test_legacy_entry_point_fails_clearly_without_canonical_installer():
    assert "Test-Path -LiteralPath $CanonicalScript -PathType Leaf" in LEGACY_SCRIPT
    assert "Canonical LINBO driver task installer not found" in LEGACY_SCRIPT
    assert "Copy both installer scripts into the same directory" in LEGACY_SCRIPT
    assert "exit 2" in LEGACY_SCRIPT


def test_canonical_install_migrates_legacy_task_only_after_verification():
    marker_write = SCRIPT.index("-Value 'LINBO SYSTEM driver startup task v1'")
    legacy_removal = SCRIPT.index("Unregister-ScheduledTask")

    assert "$LegacyTaskName = 'LINBO-Patchless-Driver-Install'" in SCRIPT
    assert "$InstallRoot = Join-Path $env:ProgramData 'LINBO\\Drivers'" in SCRIPT
    assert legacy_removal > marker_write
