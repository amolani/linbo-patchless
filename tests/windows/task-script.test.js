const fs = require('fs');
const path = require('path');

describe('Windows SYSTEM startup task bootstrap', () => {
  const scriptPath = path.join(
    __dirname,
    '..',
    '..',
    'windows',
    'Install-LinboPatchlessTask.ps1'
  );
  const script = fs.readFileSync(scriptPath, 'utf8');

  test('requires elevation and registers an enabled AtStartup SYSTEM task at highest run level', () => {
    expect(script).toContain('#requires -RunAsAdministrator');
    expect(script).toContain("$TaskName = 'LINBO-Patchless-Driver-Install'");
    expect(script).toContain('New-ScheduledTaskTrigger -AtStartup');
    expect(script).toContain("-UserId 'SYSTEM'");
    expect(script).toContain('-LogonType ServiceAccount');
    expect(script).toContain('-RunLevel Highest');
    expect(script).toContain("$registered.State -ne 'Disabled'");
    expect(script).toContain("MSFT_TaskBootTrigger");
  });

  test('executes only the fixed generated batch through an administrator-owned runner', () => {
    expect(script).toContain("$batchPath = 'C:\\Drivers\\LINBO\\pnputil-install.cmd'");
    expect(script).toContain('Test-AdminOnlyAcl -Path $driversRoot -RequireProtected');
    expect(script).toContain('Test-AdminOnlyAcl -Path $batchPath');
    expect(script).toContain('$acl.GetOwner(');
    expect(script).toContain('$acl.AreAccessRulesProtected');
    expect(script).toContain("Set-AdminOnlyDirectoryAcl -Path $DriversRoot");
    expect(script).toContain("Set-AdminOnlyDirectoryAcl -Path $DriverPayloadRoot");
    expect(script).toContain("S-1-5-18");
    expect(script).toContain("S-1-5-32-544");
  });

  test('publishes the project marker only after full task verification', () => {
    const verification = script.indexOf('if (-not $principalValid');
    const markerWrite = script.indexOf("-Value 'LINBO-Patchless SYSTEM startup task v1'");
    expect(verification).toBeGreaterThan(0);
    expect(markerWrite).toBeGreaterThan(verification);
    expect(script).toContain('Remove-Item -LiteralPath $ReadyMarkerPath');
    expect(script).toContain('$registeredActions[0].Arguments -eq $actionArguments');
  });
});
