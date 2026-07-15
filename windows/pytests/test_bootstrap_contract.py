from pathlib import Path


SCRIPT_PATH = Path(__file__).parents[1] / "Install-LinboPatchlessTask.ps1"
SCRIPT = SCRIPT_PATH.read_text(encoding="utf-8")


def test_registers_enabled_system_startup_task_at_highest_run_level():
    required_fragments = (
        "#requires -RunAsAdministrator",
        "$TaskName = 'LINBO-Patchless-Driver-Install'",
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
        "-Value 'LINBO-Patchless SYSTEM startup task v1'"
    )

    assert marker_write > verification
    assert "Remove-Item -LiteralPath $ReadyMarkerPath" in SCRIPT
    assert "$registeredActions[0].Arguments -eq $actionArguments" in SCRIPT
