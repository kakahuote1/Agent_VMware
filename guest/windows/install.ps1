[CmdletBinding(DefaultParameterSetName='Check')]
param(
    [Parameter(Mandatory=$true,ParameterSetName='Stage')][string]$Config,
    [Parameter(Mandatory=$true,ParameterSetName='Stage')][string]$Destination,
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
if ($manifest.protocol -ne 3 -or $manifest.version -ne '1.0.1') { throw 'Unexpected media version.' }
$expected = @('AgentVMware.Bridge.exe','config.example.json','install.ps1','watchdog.ps1','verify.ps1','README.md')
if ($manifest.interactiveLauncher) { $expected += 'interactive.ps1' }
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
$dest = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination)
if (Test-Path -LiteralPath $dest) { throw 'Install into a NEW versioned directory. Keep the previous version for rollback.' }
$configPath = (Resolve-Path -LiteralPath $Config).Path
& (Join-Path $PSScriptRoot 'AgentVMware.Bridge.exe') check $configPath
if ($LASTEXITCODE -ne 0) { throw 'Preflight failed. No files copied.' }
$parent = Split-Path -LiteralPath $dest
if (!(Test-Path -LiteralPath $parent -PathType Container)) { throw 'Parent directory must exist.' }
$stage = Join-Path $parent ('tmp-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -Path $stage -ItemType Directory
foreach ($name in $expected + 'manifest.json') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $stage
}
Test-BridgeFiles $stage
[IO.Directory]::Move($stage, $dest)
Write-Output 'Staged only. Start the service explicitly. Require a pinned connection and workspace round-trip before accepting this version.'
