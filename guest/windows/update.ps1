#requires -Version 5.1
[CmdletBinding()]
param([Parameter(Mandatory=$true)][switch]$ExistingWin10,[switch]$StartInteractive,[switch]$Plan,[switch]$Rollback,
    [switch]$ResumeStaged,[ValidatePattern('\A[0-9a-fA-F]{64}\z')][string]$StagedManifestSha256,[switch]$StopPreviousBridge)
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME,'Modules')
Set-StrictMode -Version Latest
if (!$ExistingWin10) { throw 'Explicit -ExistingWin10 is required.' }
if (($Rollback -and ($ResumeStaged -or $StopPreviousBridge)) -or ($StagedManifestSha256 -and !$ResumeStaged)) {
    throw 'Use -StagedManifestSha256 with -ResumeStaged. Recovery flags cannot be combined with -Rollback.'
}
& (Join-Path $PSScriptRoot 'install.ps1') -Preflight
. (Join-Path $PSScriptRoot 'upgrade-policy.ps1')
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$root = 'C:\ProgramData\Agent_VMware_v3\private'
$oldDir = Join-Path $root '1.0.1'
$oldConfig = Join-Path $root 'bridge.json'
$newDir = Join-Path $root '1.1.0'
$newConfig = Join-Path $root 'bridge-1.1.0.json'
$backup = Join-Path $root 'rollback-1.1.0'

function Test-PrivateLocation([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Reparse points are not supported.' }
    $acl = Get-Acl -LiteralPath $Path
    $sid = [Security.Principal.SecurityIdentifier]
    $trusted = @($identity.User.Value,'S-1-5-18','S-1-5-32-544')
    if ($acl.GetOwner($sid).Value -notin $trusted) { throw "Untrusted owner on $Path" }
    $deny = [Security.AccessControl.FileSystemRights]'Write,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership,ReadData'
    foreach ($rule in $acl.GetAccessRules($true,$true,$sid)) {
        if ($rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band $deny) -and
            $rule.IdentityReference.Value -notin $trusted -and !($rule.IdentityReference.Value -eq 'S-1-3-0' -and
            ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly))) {
            throw "Unsafe private access on $Path"
        }
    }
}
function Write-NewPrivateFile([string]$Path,[string]$Text) {
    $stream = [IO.File]::Open($Path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try {
        $bytes = [Text.UTF8Encoding]::new($false).GetBytes($Text)
        $stream.Write($bytes,0,$bytes.Length)
        $stream.Flush($true)
    } finally { $stream.Dispose() }
    Test-PrivateLocation $Path
}
function Stop-RegisteredBridge($Row) {
    $task = $folder.GetTask($Row.Name)
    if ($task.State -eq 4) { $task.Stop(0) }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($folder.GetTask($Row.Name).State -ne 3) {
        if ($timer.ElapsedMilliseconds -gt 8000) { throw "Task did not stop: $($Row.Name)" }
        Start-Sleep -Milliseconds 150
    }
}
function Start-RegisteredBridge($Row) {
    $task = $folder.GetTask($Row.Name)
    if ($task.State -eq 3) { $null = $task.Run($null) }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $lock = if ($Row.Mode -eq 'serve') { 'listener.lock' } else { 'gui\interactive.lock' }
    $file = Join-Path $settings.state $lock
    do {
        Start-Sleep -Milliseconds 250
        if ($folder.GetTask($Row.Name).State -eq 4 -and (Test-Path -LiteralPath $file -PathType Leaf)) {
            try { [IO.File]::Open($file,'Open','Read','None').Dispose() }
            catch [IO.IOException] {
                if (($_.Exception.GetBaseException().HResult -band 65535) -in 32,33) { return }
                throw
            }
        }
    } while ($timer.ElapsedMilliseconds -lt 10000)
    throw "Task startup could not be confirmed: $($Row.Name)"
}

function Test-InstalledVersion([string]$Directory,[string]$Version) {
    $media = Get-Content -LiteralPath (Join-Path $Directory 'manifest.json') -Encoding UTF8 -Raw | ConvertFrom-Json
    if ($media.version -ne $Version -or $media.protocol -ne 3) { throw "Expected guest media $Version with protocol 3." }
    foreach ($file in 'AgentVMware.Bridge.exe','watchdog.ps1','interactive.ps1') {
        $path = Join-Path $Directory $file
        $entry = @($media.files | Where-Object { $_.name -eq $file })
        if ($entry.Count -ne 1 -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $entry[0].sha256) {
            throw "Previous media verification failed for $file."
        }
    }
}
function Test-StoppedTasks {
    foreach ($row in $rows) {
        $task = $folder.GetTask($row.Name)
        if ($task.State -ne 3 -or $task.Xml -cne $row.Xml) { throw "Task not stopped or changed: $($row.Name)" }
    }
}
function Get-PreviousBridgeRecords([int]$OnlyId=0) {
    $filter = "Name='AgentVMware.Bridge.exe' AND SessionId=$session"
    if ($OnlyId -gt 0) { $filter += " AND ProcessId=$OnlyId" }
    $items = @(Get-CimInstance -ClassName Win32_Process -Filter $filter -OperationTimeoutSec 3)
    foreach ($item in $items) {
        if ($item.ExecutablePath -ne $exe -or $item.SessionId -ne $session -or !$item.CreationDate) { continue }
        $owner = Invoke-CimMethod -InputObject $item -MethodName GetOwnerSid -OperationTimeoutSec 3
        if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne $identity.User.Value) { continue }
        $record = [pscustomobject]@{
            Id=[int]$item.ProcessId; Session=$item.SessionId; Owner=$owner.Sid; Path=$item.ExecutablePath
            Command=$item.CommandLine; Created=$item.CreationDate.ToUniversalTime().Ticks; Started=0L; Mode=''
        }
        $record.Mode = Get-BridgeProcessMode $record $exe $oldConfig $identity.User.Value $session
        if ($record.Mode) {
            # Compare each time source with itself. CIM creation timestamps can
            # have lower precision than the original Win32 process timestamps.
            $candidateProcess = [Diagnostics.Process]::GetProcessById($record.Id)
            try {
                if ($candidateProcess.SessionId -ne $session -or $candidateProcess.MainModule.FileName -ne $exe) { continue }
                $record.Started = $candidateProcess.StartTime.ToUniversalTime().Ticks
                $record
            } finally { $candidateProcess.Dispose() }
        }
    }
}
function Stop-PreviousBridgeProcess([string]$Mode) {
    if (!$StopPreviousBridge -or $Rollback) { throw 'Previous bridge termination not enabled.' }
    Test-StoppedTasks
    $found = @($previous | Where-Object { $_.Mode -eq $Mode })
    if ($found.Count -ne 1) { throw "No unique original $Mode process. Lock retained." }
    $record = $found[0]
    # Open the process handle BEFORE the second identity query. Never send a
    # terminate request to a PID looked up after validating a different handle.
    $process = [Diagnostics.Process]::GetProcessById($record.Id)
    try {
        $handle = $process.Handle
        $current = @(Get-PreviousBridgeRecords $record.Id)
        if ($current.Count -ne 1) { throw 'Previous process is absent or ambiguous.' }
        Test-BridgeProcessIdentity $record $current[0] $Mode
        if ($handle -eq [IntPtr]::Zero -or $process.HasExited -or $process.SessionId -ne $session -or
            $process.MainModule.FileName -ne $exe -or
            $process.StartTime.ToUniversalTime().Ticks -ne $record.Started -or
            (Get-FileHash -LiteralPath $oldConfig -Algorithm SHA256).Hash -ne $configHash -or
            (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne $originalHash) {
            throw 'Original executable or process changed. Refusing to terminate.'
        }
        Test-StoppedTasks
        if ($Mode -notin @(Wait-BridgeLocks $settings.state 0)) { return }
        if ($process.Handle -ne $handle -or $process.HasExited) { throw 'Original process ended during validation.' }
        Write-Output "Stopping verified previous $Mode process after lock timeout."
        $process.Kill()
        if (!$process.WaitForExit(2500)) { throw "Previous $Mode process exit unconfirmed." }
    } finally { $process.Dispose() }
}
function Test-IncomingStage {
    foreach ($path in $newDir,$newConfig,$backup) { Test-PrivateLocation $path }
    Test-BridgeStagedMedia $newDir $stagePin
    Test-BridgeStagedState $newConfig $candidateText $backup $rows
}
foreach ($path in $root,$oldDir,$oldConfig) { Test-PrivateLocation $path }
$exe = Join-Path $oldDir 'AgentVMware.Bridge.exe'
$originalHash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
$configHash = (Get-FileHash -LiteralPath $oldConfig -Algorithm SHA256).Hash
$settings = Get-Content -LiteralPath $oldConfig -Raw -Encoding UTF8 | ConvertFrom-Json
if ($settings.state -ne (Join-Path $root 'state') -or $settings.workspace -ne (Join-Path $root 'workspace')) {
    throw 'Unexpected private directory layout.'
}
if (!$ResumeStaged) {
    foreach ($path in $newDir,$newConfig) {
        if (Test-Path -LiteralPath $path) { throw "Existing artifact preserved. Review $path before retrying." }
    }
}
if ($Rollback) {
    $incoming = Join-Path $backup '1.0.1'
    $target = Join-Path $backup 'bridge.json'
    foreach ($path in $backup,$incoming,$target) { Test-PrivateLocation $path }
    Test-InstalledVersion $oldDir '1.1.0'
    Test-InstalledVersion $incoming '1.0.1'
} else {
    $incoming = $newDir; $target = $newConfig
    Test-InstalledVersion $oldDir '1.0.1'
    if (!$ResumeStaged -and (Test-Path -LiteralPath $backup)) { throw "Existing backup preserved. Review $backup before retrying." }
    $stagePin = if ($StagedManifestSha256) { $StagedManifestSha256 } else {
        (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') -Algorithm SHA256).Hash
    }
    $examples = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'programs.example.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $candidate = New-BridgeUpgradeConfig $settings $examples $root $StartInteractive.IsPresent
    $candidateText = $candidate | ConvertTo-Json -Depth 32
}
$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder = $scheduler.GetFolder('\')
$rows = foreach ($role in 'Bridge','Desktop') {
    $mode = if ($role -eq 'Bridge') { 'serve' } else { 'gui' }
    $name = 'AgentVMwareV3-' + $role
    $task = $folder.GetTask($name)
    $original = $task.Definition
    if ($task.State -notin 3,4 -or $original.Triggers.Count -ne 1 -or $original.Triggers.Item(1).Type -ne 9) {
        throw "Expected an enabled logon task: $name"
    }
    Test-BridgeTaskAction $original $mode $oldDir $oldConfig $identity
    [pscustomobject]@{Name=$name; Mode=$mode; Running=($task.State -eq 4); Xml=$task.Xml}
}
if ($ResumeStaged) {
    Test-IncomingStage
    & (Join-Path $incoming 'AgentVMware.Bridge.exe') check-update $target
    if ($LASTEXITCODE -ne 0) { throw 'Staged configuration preflight failed. No tasks stopped.' }
    Write-Output 'Verified the pinned staged package, exact configuration and two original task snapshots.'
}
if ($StopPreviousBridge) {
    $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    if ($session -le 0 -or ![Environment]::UserInteractive) { throw 'A local interactive standard user session is required.' }
    $previous = @(Get-PreviousBridgeRecords)
    Write-Output "Verified original Bridge candidates in this login session: $($previous.Count). Termination only after both tasks stop and locks time out."
}
if ($Plan) {
    Write-Output "Checked media, layout and both task actions. Active path stays $oldDir. No changes made."
    return
}
if (!$Rollback -and !$ResumeStaged) {
    Write-NewPrivateFile $newConfig $candidateText
    & (Join-Path $PSScriptRoot 'install.ps1') -Config $newConfig -Destination $newDir -UpdateFrom $oldDir
    Test-InstalledVersion $newDir '1.1.0'
    $null = New-Item -Path $backup -ItemType Directory
    Test-PrivateLocation $backup
    foreach ($row in $rows) {
        Write-NewPrivateFile (Join-Path $backup ($row.Name+'.xml')) ($row.Xml -replace 'encoding="UTF-16"','encoding="UTF-8"')
    }
}
if (!$Rollback) { Test-IncomingStage }
# No task, credential or firewall rule is registered or modified.
foreach ($row in $rows) {
    if ($folder.GetTask($row.Name).Xml -cne $row.Xml) { throw 'A task changed during preparation.' }
}
$switched = $false
try {
    foreach ($row in $rows) { Stop-RegisteredBridge $row }
    Test-StoppedTasks
    $busy = @(Wait-BridgeLocks $settings.state)
    if ($busy.Count -and $StopPreviousBridge) {
        foreach ($mode in $busy) {
            if ($mode -in @(Wait-BridgeLocks $settings.state 0)) { Stop-PreviousBridgeProcess $mode }
        }
        $busy = @(Wait-BridgeLocks $settings.state 3000)
    }
    if ($busy.Count) { throw "Still waiting for $busy lock release. No files switched." }
    Test-StoppedTasks
    if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne $originalHash -or
        (Get-FileHash -LiteralPath $oldConfig -Algorithm SHA256).Hash -ne $configHash) { throw 'Active version changed.' }
    if (!$Rollback) { Test-IncomingStage }
    & (Join-Path $incoming 'AgentVMware.Bridge.exe') check $target
    if ($LASTEXITCODE -ne 0) { throw 'Target preflight after releasing the listener failed.' }
    Switch-BridgeVersion $root $Rollback.IsPresent
    $switched = $true
    & (Join-Path $oldDir 'AgentVMware.Bridge.exe') check $oldConfig
    if ($LASTEXITCODE -ne 0) { throw 'Active path preflight failed.' }
    foreach ($row in $rows) {
        if ($row.Mode -eq 'serve' -or $StartInteractive -or $row.Running) { Start-RegisteredBridge $row }
    }
} catch {
    $reason = $_.Exception.Message
    $issues = @()
    if ($switched) {
        foreach ($row in $rows) { Stop-RegisteredBridge $row }
        Test-StoppedTasks
        if (@(Wait-BridgeLocks $settings.state).Count) { throw "Cannot safely restore while locked. Check retained files. Cause: $reason" }
        Switch-BridgeVersion $root (!$Rollback.IsPresent)
    }
    foreach ($row in $rows) {
        try {
            if ($row.Running) { Start-RegisteredBridge $row }
        } catch { $issues += $row.Name }
    }
    if ($issues.Count) { throw "Update failed ($reason). Examine preserved task definitions and manually verify $issues" }
    throw "Update failed ($reason). Check retained files and the previous tasks before retrying."
}
Write-Output "Started from unchanged path $oldDir. Verify pinned host connection, capabilities and workspace round-trip."
