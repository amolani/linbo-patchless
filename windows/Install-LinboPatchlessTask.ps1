#requires -Version 5.1
#requires -RunAsAdministrator

[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

# Compatibility entry point for installations and documentation that still
# reference the historical Patchless filename.  New integrations must invoke
# Install-LinboDriverTask.ps1 directly.
$CanonicalScript = Join-Path $PSScriptRoot 'Install-LinboDriverTask.ps1'
if (-not (Test-Path -LiteralPath $CanonicalScript -PathType Leaf)) {
    [Console]::Error.WriteLine(
        "Canonical LINBO driver task installer not found: $CanonicalScript. " +
        'Copy both installer scripts into the same directory and try again.'
    )
    exit 2
}

$WindowsPowerShell = Join-Path $PSHOME 'powershell.exe'
if (-not (Test-Path -LiteralPath $WindowsPowerShell -PathType Leaf)) {
    [Console]::Error.WriteLine(
        "Windows PowerShell executable not found: $WindowsPowerShell"
    )
    exit 3
}

try {
    & $WindowsPowerShell `
        -NoProfile `
        -NonInteractive `
        -ExecutionPolicy Bypass `
        -File $CanonicalScript
    $CanonicalExitCode = $LASTEXITCODE
}
catch {
    [Console]::Error.WriteLine(
        "Failed to launch the canonical LINBO driver task installer: $($_.Exception.Message)"
    )
    exit 1
}

if ($CanonicalExitCode -ne 0) {
    [Console]::Error.WriteLine(
        "Canonical LINBO driver task installer failed with exit code $CanonicalExitCode."
    )
}

exit $CanonicalExitCode
