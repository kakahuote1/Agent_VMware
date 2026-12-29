[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$OutDir,
    [switch]$CoreOnly
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
function Get-BridgeFileDigest([string]$File) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($File)
    try { return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-','') }
    finally { $stream.Dispose(); $algorithm.Dispose() }
}

$destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutDir)
if (Test-Path -LiteralPath $destination) {
    $dir = Get-Item -LiteralPath $destination -Force
    if (!$dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        (Get-ChildItem -LiteralPath $destination -Force | Select-Object -First 1)) {
        throw 'Output must be a new or empty normal directory. Existing artifacts were left intact.'
    }
}
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'Requires the 64-bit .NET Framework 4.8 C# compiler.' }
$sources = 'Common.cs','Workspace.cs','Commands.cs','Jobs.cs','Backend.cs','Interactive.cs','Desktop.cs','WindowDesktop.cs','Bridge.cs' |
    ForEach-Object { Join-Path $PSScriptRoot $_ }
$files = @('install.ps1','watchdog.ps1','verify.ps1','config.example.json','programs.example.json','README.md')
if (!$CoreOnly) { $files += 'interactive.ps1','update.ps1','upgrade-policy.ps1' }
foreach ($name in @($sources) + @($files | ForEach-Object { Join-Path $PSScriptRoot $_ })) {
    if (!(Test-Path -LiteralPath $name -PathType Leaf)) { throw "Missing input $name" }
}
$null = [IO.Directory]::CreateDirectory($destination)
$temp = [IO.Directory]::CreateDirectory((Join-Path $destination 'tmp'))
$originalTemp = $env:TEMP
$originalTmp = $env:TMP
try {
    $env:TEMP = $temp.FullName
    $env:TMP = $temp.FullName
    $exe = Join-Path $destination 'AgentVMware.Bridge.exe'
    $options = @('/nologo','/codepage:65001','/utf8output','/optimize+','/warnaserror+','/target:exe','/r:System.Web.Extensions.dll',"/out:$exe")
    $wpf = Join-Path (Split-Path -LiteralPath $compiler) 'WPF'
    $options += @('/r:System.Drawing.dll','/r:System.Security.dll',"/lib:$wpf",'/r:WindowsBase.dll','/r:UIAutomationClient.dll','/r:UIAutomationTypes.dll')
    if ($CoreOnly) { $options += '/define:CORE_ONLY' }
    & $compiler $options $sources
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Guest compiler failed.' }
    foreach ($file in $files) { Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $destination }
    $entries = foreach ($name in @('AgentVMware.Bridge.exe') + $files) {
        $hash = Get-BridgeFileDigest (Join-Path $destination $name)
        [ordered]@{name=$name; sha256=$hash}
    }
    $manifest = [ordered]@{version='1.1.0'; protocol=3; interactiveLauncher=(!$CoreOnly); files=@($entries)}
    [IO.File]::WriteAllText((Join-Path $destination 'manifest.json'), ($manifest | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
} finally {
    $env:TEMP=$originalTemp
    $env:TMP=$originalTmp
    if (![IO.Directory]::GetFileSystemEntries($temp.FullName).Length) { [IO.Directory]::Delete($temp.FullName) }
}
Write-Output "Built Windows Bridge v3. No service was started. $destination"
