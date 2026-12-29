[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Config,
    [Parameter(Mandatory=$true)][string]$InstanceId
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$settings = Get-Content -LiteralPath $Config -Raw -Encoding UTF8 | ConvertFrom-Json
$record = Get-Content -LiteralPath (Join-Path $settings.state 'verified.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$age = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $record.at
if ($age -lt 0 -or $age -gt 60000 -or $record.instanceId -cne $InstanceId -or $record.version -ne 3) {
    throw 'No recent verified workspace round-trip for this instance.'
}
Write-Output 'The guest handled a recent authenticated workspace stat. Confirm the response arrived at the host before accepting the build.'
