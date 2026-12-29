# Upgrade policy shared by the optional Win10 updater and offline fixtures.
function New-BridgeUpgradeConfig($Settings, $Examples, [string]$Root, [bool]$Desktop) {
    if ($Settings.version -ne 3 -or $Settings.workspace -ne (Join-Path $Root 'workspace') -or
        $Settings.state -ne (Join-Path $Root 'state')) { throw 'Unexpected v3 directory layout.' }
    $copy = $Settings | ConvertTo-Json -Depth 32 | ConvertFrom-Json
    foreach ($key in 'whoami','ipconfig','tasklist','systeminfo') {
        $choice = $Examples.programs.$key
        if ($copy.programs.PSObject.Properties[$key]) {
            if (($copy.programs.$key | ConvertTo-Json -Depth 8 -Compress) -cne ($choice | ConvertTo-Json -Depth 8 -Compress)) {
                throw "Refusing to replace configured program $key."
            }
        } else { $copy.programs | Add-Member -MemberType NoteProperty -Name $key -Value $choice }
    }
    if ($Desktop) {
        $app = $copy.apps.notepad
        if ($app.path -ne (Join-Path $env:SystemRoot 'System32\notepad.exe') -or
            $app.allowForeground -isnot [bool] -or !$app.allowForeground) {
            throw 'Requires an existing foreground-approved system notepad application.'
        }
        $app | Add-Member -MemberType NoteProperty -Name allowDesktop -Value $true -Force
    }
    return $copy
}

function Test-BridgeTaskAction($Definition,[string]$Mode,[string]$Directory,[string]$Config,$Identity) {
    $principal = $Definition.Principal
    $localName = $Identity.Name -eq ($env:COMPUTERNAME + '\' + $principal.UserId)
    if ($principal.RunLevel -ne 0 -or $principal.LogonType -ne 3 -or
        (!$localName -and $principal.UserId -ne $Identity.Name -and $principal.UserId -ne $Identity.User.Value) -or
        $Definition.Actions.Count -ne 1) {
        throw 'Only one existing non-elevated interactive action for the current account is supported.'
    }
    $action = $Definition.Actions.Item(1)
    if ($action.Type -ne 0) { throw 'Only existing executable actions are supported.' }
    $exe = Join-Path $Directory 'AgentVMware.Bridge.exe'
    $cfg = [regex]::Escape($Config)
    $file = [Environment]::ExpandEnvironmentVariables($action.Path).Trim('"')
    if ($file -eq $exe -and $action.Arguments -match ('^\s*'+$Mode+'\s+(?:"'+$cfg+'"|'+$cfg+')\s*$')) { return }
    $script = if ($Mode -eq 'serve') { 'watchdog.ps1' } else { 'interactive.ps1' }
    $entry = [regex]::Escape((Join-Path $Directory $script))
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $pattern = '^\s*(?:-(?:NoLogo|NoProfile|NonInteractive|WindowStyle\s+Hidden|ExecutionPolicy\s+\w+)\s+)*-File\s+(?:"'+
        $entry+'"|'+$entry+')\s+-Config\s+(?:"'+$cfg+'"|'+$cfg+')\s*$'
    if ($file -eq $powershell -and $action.Arguments -match $pattern) { return }
    throw "Unrecognized $Mode launcher. Both original task actions must be reviewed manually."
}

function Test-BridgeStagedMedia([string]$Directory,[string]$ManifestSha256) {
    $manifest = Join-Path $Directory 'manifest.json'
    if ($ManifestSha256 -notmatch '\A[0-9a-f]{64}\z' -or
        ((Get-Item -LiteralPath $manifest -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        (Get-FileHash -LiteralPath $manifest -Algorithm SHA256).Hash -ne $ManifestSha256) {
        throw 'Staged manifest does not match the trusted distribution digest.'
    }
    $media = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
    $names = @('AgentVMware.Bridge.exe','config.example.json','programs.example.json','install.ps1',
        'watchdog.ps1','verify.ps1','README.md','interactive.ps1','update.ps1','upgrade-policy.ps1')
    if ($media.version -ne '1.1.0' -or $media.protocol -ne 3 -or $media.interactiveLauncher -ne $true -or
        $media.files.Count -ne $names.Count -or [IO.Directory]::GetFileSystemEntries($Directory).Length -ne $names.Count+1) {
        throw 'Staged directory is not complete Windows 1.1.0 media.'
    }
    foreach ($name in $names) {
        $entry = @($media.files | Where-Object { $_.name -ceq $name })
        $path = Join-Path $Directory $name
        $file = Get-Item -LiteralPath $path -Force
        if ($entry.Count -ne 1 -or $file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $entry[0].sha256) {
            throw "Invalid staged file $name."
        }
    }
}

function Test-BridgeExactText([string]$Path,[string]$Expected) {
    $file = Get-Item -LiteralPath $Path -Force
    $bytes = [Text.UTF8Encoding]::new($false).GetBytes($Expected)
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $file.Length -ne $bytes.Length -or ![string]::Equals([Convert]::ToBase64String([IO.File]::ReadAllBytes($Path)),
        [Convert]::ToBase64String($bytes),[StringComparison]::Ordinal)) { throw "Staged content differs at $Path." }
}

function Test-BridgeStagedState([string]$ConfigPath,[string]$CandidateText,[string]$BackupPath,$Rows) {
    Test-BridgeExactText $ConfigPath $CandidateText
    if ($Rows.Count -ne 2 -or [IO.Directory]::GetFileSystemEntries($BackupPath).Length -ne 2) {
        throw 'Expected exactly two original task snapshots before the first switch.'
    }
    foreach ($row in $Rows) {
        Test-BridgeExactText (Join-Path $BackupPath ($row.Name+'.xml')) ($row.Xml -replace 'encoding="UTF-16"','encoding="UTF-8"')
    }
}

function Wait-BridgeLocks([string]$StatePath,[ValidateRange(0,10000)][int]$TimeoutMs=5000) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $busy = @()
        foreach ($mode in 'serve','gui') {
            $name = if ($mode -eq 'serve') { 'listener.lock' } else { 'gui\interactive.lock' }
            $path = Join-Path $StatePath $name
            if (!(Test-Path -LiteralPath $path)) { continue }
            if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected lock path.' }
            try { [IO.File]::Open($path,'Open','Read','None').Dispose() }
            catch [IO.IOException] {
                if (($_.Exception.GetBaseException().HResult -band 65535) -notin 32,33) { throw }
                $busy += $mode
            }
        }
        if (!$busy.Count -or $timer.ElapsedMilliseconds -ge $TimeoutMs) { return $busy }
        Start-Sleep -Milliseconds 125
    } while ($true)
}

function Get-BridgeProcessMode($Record,[string]$Exe,[string]$Config,[string]$Owner,[int]$Session) {
    if ($Session -le 0 -or $Record.Session -ne $Session -or $Record.Owner -ne $Owner -or
        $Record.Id -le 0 -or $Record.Created -le 0 -or $Record.Path -ne $Exe) { return }
    $image = [regex]::Escape($Exe)
    $cfg = [regex]::Escape($Config)
    $pattern = '\A(?:"'+$image+'"|'+$image+')[ \t]+("?(?:serve|gui)"?)[ \t]+(?:"'+$cfg+'"|'+$cfg+')[ \t]*\z'
    if ($Record.Command -match $pattern) {
        $value = $Matches[1]
        if ($value -cin 'serve','gui','"serve"','"gui"') { return $value.Trim('"') }
    }
}

function Test-BridgeProcessIdentity($Before,$After,[string]$Mode) {
    if (!$After -or $Before.Mode -ne $Mode -or $After.Mode -ne $Mode -or $Before.Id -ne $After.Id -or
        $Before.Created -ne $After.Created -or $Before.Started -le 0 -or $Before.Started -ne $After.Started -or
        $Before.Session -ne $After.Session -or $Before.Owner -ne $After.Owner -or
        $Before.Path -cne $After.Path -or $Before.Command -cne $After.Command) {
        throw 'Previous bridge process identity changed. Refusing to terminate.'
    }
}

function Switch-BridgeVersion([string]$PrivateRoot,[bool]$Restore) {
    # The existing firewall rule and both scheduled tasks name the original EXE.
    # Retain every version, including the replacement when rolling back.
    $base = (Get-Item -LiteralPath $PrivateRoot -Force).FullName
    $active = Join-Path $base '1.0.1'
    $current = Join-Path $base 'bridge.json'
    $backupDir = Join-Path $base 'rollback-1.1.0'
    $saved = Join-Path $backupDir '1.0.1'
    $original = Join-Path $backupDir 'bridge.json'
    $staged = Join-Path $base '1.1.0'
    $candidate = Join-Path $base 'bridge-1.1.0.json'
    if ($Restore) {
        $incoming = $saved; $next = $original; $outgoing = $staged; $previous = $candidate
    } else {
        $incoming = $staged; $next = $candidate; $outgoing = $saved; $previous = $original
    }
    foreach ($path in $base,$backupDir,$active,$current,$incoming,$next) {
        $item = Get-Item -LiteralPath $path -Force
        if ($item.FullName -ne $path -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Refusing to move an unexpected or redirected path.'
        }
    }
    foreach ($path in $outgoing,$previous) {
        if ((Test-Path -LiteralPath $path) -or
            ![IO.Path]::GetFullPath($path).StartsWith($base+'\',[StringComparison]::OrdinalIgnoreCase)) {
            throw 'The requested backup path must be new and confined to private storage.'
        }
    }
    [IO.Directory]::Move($active,$outgoing)
    try { [IO.Directory]::Move($incoming,$active) }
    catch { [IO.Directory]::Move($outgoing,$active); throw }
    try { [IO.File]::Replace($next,$current,$previous) }
    catch {
        [IO.Directory]::Move($active,$incoming)
        [IO.Directory]::Move($outgoing,$active)
        throw
    }
}
