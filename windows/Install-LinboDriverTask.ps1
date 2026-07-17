#requires -Version 5.1
#requires -RunAsAdministrator

[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$TaskName = 'LINBO-Driver-Install'
$LegacyTaskName = 'LINBO-Patchless-Driver-Install'
$InstallRoot = Join-Path $env:ProgramData 'LINBO\Drivers'
$LegacyInstallRoot = Join-Path $env:ProgramData 'LINBO-Patchless'
$RunnerPath = Join-Path $InstallRoot 'Invoke-DriverInstall.ps1'
$ReadyMarkerPath = Join-Path $InstallRoot 'startup-task-ready'
$LegacyReadyMarkerPath = Join-Path $LegacyInstallRoot 'startup-task-ready'
$DriversRoot = 'C:\Drivers'
$DriverPayloadRoot = Join-Path $DriversRoot 'LINBO'
$PowerShellPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

function Set-AdminOnlyDirectoryAcl {
    param([Parameter(Mandatory = $true)][string]$Path)

    $systemSid = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $administratorsSid = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
    $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor
        [System.Security.AccessControl.InheritanceFlags]::ObjectInherit

    $acl = [System.Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($administratorsSid)

    foreach ($sid in @($systemSid, $administratorsSid)) {
        $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
            $sid,
            [System.Security.AccessControl.FileSystemRights]::FullControl,
            $inheritance,
            [System.Security.AccessControl.PropagationFlags]::None,
            [System.Security.AccessControl.AccessControlType]::Allow
        )
        [void]$acl.AddAccessRule($rule)
    }

    Set-Acl -LiteralPath $Path -AclObject $acl
}

New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null
New-Item -ItemType Directory -Path $DriversRoot -Force | Out-Null
New-Item -ItemType Directory -Path $DriverPayloadRoot -Force | Out-Null
Remove-Item -LiteralPath $ReadyMarkerPath -Force -ErrorAction SilentlyContinue

# The task invokes only this administrator-owned runner. Driver payloads and
# the generated batch inherit the protected C:\Drivers ACL in the golden image.
$runner = @'
$ErrorActionPreference = 'Stop'
$driversRoot = 'C:\Drivers'
$batchPath = 'C:\Drivers\LINBO\pnputil-install.cmd'

function Test-AdminOnlyAcl {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [switch]$RequireProtected
    )

    $trustedSids = @('S-1-5-18', 'S-1-5-32-544')
    $presentSids = @{}
    try {
        $acl = Get-Acl -LiteralPath $Path
        $ownerSid = $acl.GetOwner(
            [System.Security.Principal.SecurityIdentifier]
        ).Value
        if ($trustedSids -notcontains $ownerSid) {
            return $false
        }
        if ($RequireProtected -and -not $acl.AreAccessRulesProtected) {
            return $false
        }
        foreach ($rule in $acl.Access) {
            if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) {
                continue
            }
            $sid = $rule.IdentityReference.Translate(
                [System.Security.Principal.SecurityIdentifier]
            ).Value
            if ($trustedSids -notcontains $sid) {
                return $false
            }
            $presentSids[$sid] = $true
        }
        return $presentSids.ContainsKey('S-1-5-18') -and
            $presentSids.ContainsKey('S-1-5-32-544')
    }
    catch {
        return $false
    }
}

if (-not (Test-Path -LiteralPath $batchPath -PathType Leaf)) {
    exit 0
}

# Never execute a writable-by-users payload as SYSTEM. The golden-image setup
# protects C:\Drivers; this check fails closed if offline NTFS handling changed
# either the inherited directory ACL or the generated batch ACL.
if (-not (Test-AdminOnlyAcl -Path $driversRoot -RequireProtected) -or
    -not (Test-AdminOnlyAcl -Path $batchPath)) {
    exit 5
}

try {
    & $batchPath
    if ($null -eq $LASTEXITCODE) {
        exit 1
    }
    exit ([int]$LASTEXITCODE)
}
catch {
    exit 1
}
'@

Set-Content -LiteralPath $RunnerPath -Value $runner -Encoding UTF8 -NoNewline
Set-AdminOnlyDirectoryAcl -Path $InstallRoot
Set-AdminOnlyDirectoryAcl -Path $DriversRoot
Set-AdminOnlyDirectoryAcl -Path $DriverPayloadRoot

$actionArguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$RunnerPath`""
$action = New-ScheduledTaskAction `
    -Execute $PowerShellPath `
    -Argument $actionArguments
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal `
    -UserId 'SYSTEM' `
    -LogonType ServiceAccount `
    -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Hours 2)

$task = New-ScheduledTask `
    -Action $action `
    -Trigger $trigger `
    -Principal $principal `
    -Settings $settings `
    -Description 'Installs LINBO-staged Windows drivers as SYSTEM during startup.'

Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -InputObject $task -Force | Out-Null

$registered = Get-ScheduledTask -TaskName $TaskName -TaskPath '\'
$registeredActions = @($registered.Actions)
$bootTriggers = @($registered.Triggers | Where-Object {
    $_.CimClass.CimClassName -eq 'MSFT_TaskBootTrigger'
})
$principalValid = $registered.Principal.UserId -match '^(SYSTEM|S-1-5-18)$' -and
    $registered.Principal.RunLevel -eq 'Highest'
$actionValid = $registeredActions.Count -eq 1 -and
    $registeredActions[0].Execute -ieq $PowerShellPath -and
    $registeredActions[0].Arguments -eq $actionArguments
$taskEnabled = $registered.State -ne 'Disabled' -and $registered.Settings.Enabled

if (-not $principalValid -or -not $actionValid -or $bootTriggers.Count -ne 1 -or -not $taskEnabled) {
    throw "Scheduled task '$TaskName' failed post-registration verification."
}

Set-Content `
    -LiteralPath $ReadyMarkerPath `
    -Value 'LINBO SYSTEM driver startup task v1' `
    -Encoding ASCII `
    -NoNewline

# Migrate only after the canonical task and marker passed verification.  The
# old directory is retained so an administrator can still inspect historical
# installation logs from already deployed golden images.
$legacyTask = Get-ScheduledTask `
    -TaskName $LegacyTaskName `
    -TaskPath '\' `
    -ErrorAction SilentlyContinue
if ($null -ne $legacyTask) {
    Unregister-ScheduledTask `
        -TaskName $LegacyTaskName `
        -TaskPath '\' `
        -Confirm:$false
}
Remove-Item -LiteralPath $LegacyReadyMarkerPath -Force -ErrorAction SilentlyContinue

Write-Host "Scheduled task '$TaskName' is installed for SYSTEM startup execution."
Write-Host 'Capture or resynchronize the prepared Windows installation into the LINBO golden image.'
