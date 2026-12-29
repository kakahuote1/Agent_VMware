#requires -Version 5.1
[CmdletBinding(DefaultParameterSetName='Check')]
param(
    [Parameter(Mandatory=$true,ParameterSetName='Stage')]
    [Parameter(ParameterSetName='Preflight')][string]$Config,
    [Parameter(Mandatory=$true,ParameterSetName='Stage')][string]$Destination,
    [Parameter(ParameterSetName='Stage')][string]$UpdateFrom,
    [Parameter(ParameterSetName='Stage')][switch]$Start,
    [Parameter(ParameterSetName='Stage')][switch]$StartInteractive,
    [Parameter(Mandatory=$true,ParameterSetName='Preflight')][switch]$Preflight,
    [Parameter(Mandatory=$true,ParameterSetName='Check')][switch]$VerifyMedia
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
function Get-BridgeFileDigest([string]$File) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($File)
    try { return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-','') }
    finally { $stream.Dispose(); $algorithm.Dispose() }
}
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($manifest.protocol -ne 3 -or $manifest.version -ne '1.1.0') { throw 'Unexpected media version.' }
$expected = @('AgentVMware.Bridge.exe','config.example.json','programs.example.json','install.ps1','watchdog.ps1','verify.ps1','README.md')
if ($manifest.interactiveLauncher) { $expected += 'interactive.ps1','update.ps1','upgrade-policy.ps1' }
function Test-BridgeFiles([string]$Directory) {
    $names = @($manifest.files | ForEach-Object { $_.name })
    if (Compare-Object $expected $names) { throw 'Unexpected media contents.' }
    if (Compare-Object ($expected + 'manifest.json') @(Get-ChildItem -LiteralPath $Directory -Force | ForEach-Object { $_.Name })) {
        throw 'Missing or additional media files.'
    }
    foreach ($entry in $manifest.files) {
        $path = Join-Path $Directory $entry.name
        $item = Get-Item -LiteralPath $path -Force
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            (Get-BridgeFileDigest $path) -ne $entry.sha256) { throw "Invalid media file $($entry.name)" }
    }
}
Test-BridgeFiles $PSScriptRoot
if ($VerifyMedia) {
    Write-Output 'Media digests verified. No service installed or activated.'
    return
}
if (![Environment]::Is64BitProcess -or [Environment]::OSVersion.Platform -ne 'Win32NT' -or
    [Environment]::OSVersion.Version -lt [version]'6.1.7601') {
    throw 'Requires Windows 7 SP1 or later, x64, in 64-bit PowerShell.'
}
$release = [Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full','Release',0)
if ($release -lt 528040) { throw 'Requires .NET Framework 4.8 or later.' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($identity.IsSystem -or $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Use the dedicated non-elevated standard account.'
}
if ($Preflight -and !$Config) {
    Write-Output 'Platform, account and media passed. Configuration, certificates, TLS and guest readiness are untested.'
    return
}
$configPath = (Resolve-Path -LiteralPath $Config).Path
if ($Preflight) {
    & (Join-Path $PSScriptRoot 'AgentVMware.Bridge.exe') check $configPath
    if ($LASTEXITCODE -ne 0) { throw 'Configuration preflight failed.' }
    return
}
$dest = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination)
if ($StartInteractive -and (!$Start -or !$manifest.interactiveLauncher)) {
    throw 'Use -StartInteractive only with -Start and full interactive media.'
}
if (Test-Path -LiteralPath $dest) { throw 'Install into a NEW versioned directory. Keep the previous version for rollback.' }
if ($UpdateFrom) {
    $old = Get-Item -LiteralPath $UpdateFrom -Force
    if (!$old.PSIsContainer -or ($old.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $dest.StartsWith($old.FullName.TrimEnd('\') + '\',[StringComparison]::OrdinalIgnoreCase)) {
        throw 'Update into a separate new directory outside the previous package.'
    }
    $prior = Get-Content -LiteralPath (Join-Path $old.FullName 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($prior.protocol -ne 3) { throw 'Only previous v3 packages can be staged with -UpdateFrom.' }
}
$parent = Split-Path -LiteralPath $dest
if (!(Test-Path -LiteralPath $parent -PathType Container)) { throw 'Parent directory must exist.' }
$stage = Join-Path $parent ('tmp-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -Path $stage -ItemType Directory
foreach ($name in $expected + 'manifest.json') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $stage
}
Test-BridgeFiles $stage
$check = if ($UpdateFrom -and !$Start) { 'check-update' } else { 'check' }
& (Join-Path $stage 'AgentVMware.Bridge.exe') $check $configPath
if ($LASTEXITCODE -ne 0) { throw "Preflight failed. Previous package untouched. Inspect staging directory $stage" }
[IO.Directory]::Move($stage, $dest)
if (!$Start) {
    Write-Output 'Staged only. Start explicitly. A pinned connection and workspace round-trip are required.'
    return
}
$companion = $null
try {
    if ($StartInteractive) {
        $companion = Start-Process -FilePath (Join-Path $dest 'AgentVMware.Bridge.exe') -ArgumentList @('gui',('"' + $configPath + '"')) -WindowStyle Hidden -PassThru
        if ($companion.WaitForExit(1000)) { throw 'Interactive companion did not start.' }
    }
    & (Join-Path $dest 'watchdog.ps1') -Config $configPath
} finally {
    if ($null -ne $companion) {
        if (!$companion.HasExited) { $companion.Kill() }
        $companion.Dispose()
    }
}
