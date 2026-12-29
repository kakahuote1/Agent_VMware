[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Config)
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'AgentVMware.Bridge.exe') gui (Resolve-Path -LiteralPath $Config).Path
if ($LASTEXITCODE -ne 0) { throw 'Interactive companion is not available.' }
