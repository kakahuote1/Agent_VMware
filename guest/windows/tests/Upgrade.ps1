# Offline only. No scheduler, process manager, registry, network or configuration access.
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME,'Modules')
Set-StrictMode -Version Latest
$src = Split-Path -LiteralPath $PSScriptRoot
foreach ($script in 'build.ps1','install.ps1','update.ps1','upgrade-policy.ps1') {
    $errors = $null
    $tokens = $null
    $null = [Management.Automation.Language.Parser]::ParseFile((Join-Path $src $script),[ref]$tokens,[ref]$errors)
    if ($errors.Count) { throw $errors[0].Message }
}
. (Join-Path $src 'upgrade-policy.ps1')
function Assert-Blocked([scriptblock]$Check) {
    try { & $Check } catch { return }
    throw 'Expected upgrade policy refusal.'
}
$root = 'C:\Private test'
$old = Join-Path $root '1.0.1'
$new = Join-Path $root '1.1.0'
$before = Join-Path $root 'bridge.json'
$after = Join-Path $root 'bridge-1.1.0.json'
$examples = Get-Content -LiteralPath (Join-Path $src 'programs.example.json') -Encoding UTF8 -Raw | ConvertFrom-Json
$settings = [pscustomobject]@{
    version=3; workspace=(Join-Path $root 'workspace'); state=(Join-Path $root 'state');
    programs=[pscustomobject]@{hostname=[pscustomobject]@{path='C:\Windows\System32\hostname.exe';args=@()}};
    apps=[pscustomobject]@{notepad=[pscustomobject]@{path=(Join-Path $env:SystemRoot 'System32\notepad.exe');allowForeground=$true;args=@()}}
}
$oldText = $settings | ConvertTo-Json -Depth 32
$config = New-BridgeUpgradeConfig $settings $examples $root $true
if (!$config.apps.notepad.allowDesktop -or $config.programs.ipconfig.argumentSets.Count -ne 2 -or
    $config.programs.hostname.path -ne $settings.programs.hostname.path -or
    ($settings | ConvertTo-Json -Depth 32) -cne $oldText) { throw 'Configuration was modified or lost.' }
$noDesktop = New-BridgeUpgradeConfig $settings $examples $root $false
if ($noDesktop.apps.notepad.PSObject.Properties['allowDesktop']) { throw 'Desktop was silently enabled.' }
$settings.apps.notepad.allowForeground=$false
Assert-Blocked { New-BridgeUpgradeConfig $settings $examples $root $true }
$settings.programs | Add-Member -MemberType NoteProperty -Name whoami -Value 'other'
Assert-Blocked { New-BridgeUpgradeConfig $settings $examples $root $false }
$user = [pscustomobject]@{Name='Local\User';User=[pscustomobject]@{Value='test-sid'}}
$actions = [pscustomobject]@{Count=1;Exec=[pscustomobject]@{Type=0;Path='';Arguments='';WorkingDirectory=$old}}
$actions | Add-Member -MemberType ScriptMethod -Name Item -Value {param([int]$Index) if ($Index -ne 1) {throw 'Wrong index'};return $this.Exec}
$definition = [pscustomobject]@{Principal=[pscustomobject]@{RunLevel=0;LogonType=3;UserId=$user.Name};Actions=$actions}
foreach ($mode in 'serve','gui') {
    foreach ($direct in $true,$false) {
        $entry = if ($mode -eq 'serve') {'watchdog.ps1'} else {'interactive.ps1'}
        if ($direct) {
            $actions.Exec.Path = Join-Path $old 'AgentVMware.Bridge.exe'
            $actions.Exec.Arguments = $mode+' "'+$before+'"'
        } else {
            $actions.Exec.Path = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
            $actions.Exec.Arguments = '-NoProfile -WindowStyle Hidden -File "'+(Join-Path $old $entry)+'" -Config "'+$before+'"'
        }
        $original = $actions.Exec | ConvertTo-Json
        Test-BridgeTaskAction $definition $mode $old $before $user
        if (($actions.Exec | ConvertTo-Json) -cne $original) { throw 'Verification changed the task action.' }
        $definition.Principal.RunLevel=1
        Assert-Blocked { Test-BridgeTaskAction $definition $mode $old $before $user }
        $definition.Principal.RunLevel=0
        $definition.Principal.UserId='stranger'
        Assert-Blocked { Test-BridgeTaskAction $definition $mode $old $before $user }
        $definition.Principal.UserId=$user.Name
        $actions.Exec.Arguments += ' extra'
        Assert-Blocked { Test-BridgeTaskAction $definition $mode $old $before $user }
    }
}
$private = Join-Path $env:TEMP ('Private test-' + [guid]::NewGuid().ToString('N'))
$active = Join-Path $private '1.0.1'
$staged = Join-Path $private '1.1.0'
$backup = Join-Path $private 'rollback-1.1.0'
foreach ($dir in $private,$active,$staged,$backup) { $null = New-Item -Path $dir -ItemType Directory }
$activeConfig = Join-Path $private 'bridge.json'
$nextConfig = Join-Path $private 'bridge-1.1.0.json'
$activeExe = Join-Path $active 'AgentVMware.Bridge.exe'
$stagedExe = Join-Path $staged 'AgentVMware.Bridge.exe'
[IO.File]::WriteAllText($activeExe,'old')
[IO.File]::WriteAllText($stagedExe,'next')
[IO.File]::WriteAllText($activeConfig,'original')
[IO.File]::WriteAllText($nextConfig,'updated')
$lock = [IO.File]::Open($activeConfig,'Open','Read','None')
try { Assert-Blocked { Switch-BridgeVersion $private $false } } finally { $lock.Dispose() }
if ([IO.File]::ReadAllText($activeExe) -cne 'old') { throw 'Failed update did not restore the previous directory.' }
Switch-BridgeVersion $private $false
if ([IO.File]::ReadAllText($activeExe) -cne 'next' -or [IO.File]::ReadAllText($activeConfig) -cne 'updated' -or
    [IO.File]::ReadAllText((Join-Path $backup 'bridge.json')) -cne 'original') { throw 'Active path changed or backup lost.' }
Assert-Blocked { Switch-BridgeVersion $private $false }
Switch-BridgeVersion $private $true
if ([IO.File]::ReadAllText($activeExe) -cne 'old' -or [IO.File]::ReadAllText($activeConfig) -cne 'original' -or
    [IO.File]::ReadAllText($stagedExe) -cne 'next' -or [IO.File]::ReadAllText($nextConfig) -cne 'updated') {
    throw 'Rollback lost an artifact.'
}
$pinRoot = Join-Path $private 'pinned-media'
$null = New-Item -Path $pinRoot -ItemType Directory
$entries = foreach ($name in 'AgentVMware.Bridge.exe','config.example.json','programs.example.json','install.ps1',
        'watchdog.ps1','verify.ps1','README.md','interactive.ps1','update.ps1','upgrade-policy.ps1') {
    $file = Join-Path $pinRoot $name
    [IO.File]::WriteAllText($file,'fixture-'+$name)
    [pscustomobject]@{name=$name;sha256=(Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash}
}
$manifest = Join-Path $pinRoot 'manifest.json'
[IO.File]::WriteAllText($manifest,([pscustomobject]@{version='1.1.0';protocol=3;interactiveLauncher=$true;files=$entries} | ConvertTo-Json -Depth 5))
$pin = (Get-FileHash -LiteralPath $manifest -Algorithm SHA256).Hash
Test-BridgeStagedMedia $pinRoot $pin
Assert-Blocked { Test-BridgeStagedMedia $pinRoot ('0'*64) }
[IO.File]::WriteAllText((Join-Path $pinRoot 'AgentVMware.Bridge.exe'),'other executable build')
Assert-Blocked { Test-BridgeStagedMedia $pinRoot $pin }
$rows = @([pscustomobject]@{Name='AgentVMwareV3-Bridge';Xml='<?xml encoding="UTF-16"?><first/>'},
    [pscustomobject]@{Name='AgentVMwareV3-Desktop';Xml='<?xml encoding="UTF-16"?><second/>'})
foreach ($row in $rows) {
    [IO.File]::WriteAllText((Join-Path $backup ($row.Name+'.xml')),($row.Xml -replace 'encoding="UTF-16"','encoding="UTF-8"'))
}
Test-BridgeStagedState $nextConfig 'updated' $backup $rows
Assert-Blocked { Test-BridgeStagedState $nextConfig 'other' $backup $rows }
$rows[0].Xml = '<other/>'
Assert-Blocked { Test-BridgeStagedState $nextConfig 'updated' $backup $rows }
$statePath = Join-Path $private 'state'
$null = New-Item -Path (Join-Path $statePath 'gui') -ItemType Directory -Force
$listener = Join-Path $statePath 'listener.lock'
$interactive = Join-Path $statePath 'gui\interactive.lock'
$held = [IO.File]::Open($listener,'CreateNew','ReadWrite','None')
$guiHeld = [IO.File]::Open($interactive,'CreateNew','ReadWrite','None')
try {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $locks = @(Wait-BridgeLocks $statePath 200)
    if ($locks.Count -ne 2 -or $locks[0] -ne 'serve' -or $locks[1] -ne 'gui' -or
        $clock.ElapsedMilliseconds -lt 200 -or $clock.ElapsedMilliseconds -gt 3000) { throw 'Lock wait failed.' }
    $guiHeld.Dispose()
    if ((Wait-BridgeLocks $statePath 0) -ne 'serve') { throw 'Wrong held lock.' }
} finally { $guiHeld.Dispose(); $held.Dispose() }
if (@(Wait-BridgeLocks $statePath 0).Count -or !(Test-Path -LiteralPath $listener) -or
    !(Test-Path -LiteralPath $interactive)) { throw 'Lock files must survive release.' }
$record = [pscustomobject]@{
    Id=37;Created=1234;Started=12345L;Session=3;Owner='test-sid';Path=$activeExe;Mode='serve'
    Command=('"'+$activeExe+'" serve "'+$activeConfig+'"')
}
if ((Get-BridgeProcessMode $record $activeExe $activeConfig 'test-sid' 3) -ne 'serve') { throw 'Exact process mismatch.' }
Test-BridgeProcessIdentity $record $record 'serve'
foreach ($field in 'Id','Created','Started','Session','Owner','Path','Command','Mode') {
    $other = $record.PSObject.Copy()
    $other.$field = if ($field -in 'Id','Created','Started','Session') { 9999 } else { 'other' }
    Assert-Blocked { Test-BridgeProcessIdentity $record $other 'serve' }
}
if ((Get-BridgeProcessMode $record $activeExe $activeConfig 'other' 3) -or
    (Get-BridgeProcessMode $record $activeExe $activeConfig 'test-sid' 4) -or
    (Get-BridgeProcessMode $record $stagedExe $activeConfig 'test-sid' 3)) { throw 'Wrong process accepted.' }
foreach ($bad in ($record.Command+' extra'),($record.Command.Replace('serve','check')),
    ($record.Command.Replace('bridge.json','other.json')),($record.Command.Replace('serve','"gui'))) {
    $other = $record.PSObject.Copy()
    $other.Command = $bad
    if (Get-BridgeProcessMode $other $activeExe $activeConfig 'test-sid' 3) { throw 'Unexpected command accepted.' }
}
Write-Output 'W19 upgrade policy and task rollback PASS'
