[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Config)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$path = (Resolve-Path -LiteralPath $Config).Path
$settings = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
$marker = Join-Path $settings.state 'maintenance.json'
$exe = Join-Path $PSScriptRoot 'AgentVMware.Bridge.exe'
# Foreground supervision, no scheduled task and no system account.
for ($attempt=0; $attempt -lt 3; $attempt++) {
    if (Test-Path -LiteralPath $marker) {
        $maintenance = Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($maintenance.until -gt [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) {
            Write-Output 'Maintenance window is active. Manual restart is required afterwards.'
            return
        }
    }
    & $exe serve $path
    if ($LASTEXITCODE -eq 0) { return }
    if ($LASTEXITCODE -ne 1) { throw 'Refused configuration. Correct it before restarting.' }
    if ($attempt -lt 2) { Start-Sleep -Seconds (3 * ($attempt+1)) }
}
throw 'Three crashes. Stopping supervision.'
