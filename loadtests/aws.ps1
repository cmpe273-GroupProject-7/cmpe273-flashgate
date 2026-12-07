# Windows version of loadtests/aws.sh (#132). Run from the repo root on a laptop:
#   .\loadtests\aws.ps1 smoke
#   .\loadtests\aws.ps1 full 200
#   .\loadtests\aws.ps1 queue 2000
# Env overrides: $env:SITE (default https://54-190-117-8.sslip.io), $env:EVENT_ID (default evt-load-aws).
param(
  [ValidateSet('smoke', 'full', 'queue')][string]$Mode = 'smoke',
  [int]$Vus = 0
)
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')

$site = if ($env:SITE) { $env:SITE.TrimEnd('/') } else { 'https://54-190-117-8.sslip.io' }
$eventId = if ($env:EVENT_ID) { $env:EVENT_ID } else { 'evt-load-aws' }
if ($Mode -eq 'smoke') { $Vus = 1 }
elseif ($Vus -le 0) { $Vus = if ($Mode -eq 'full') { 200 } else { 2000 } }
$timeout = [math]::Floor($Vus / 10) + 60
New-Item -ItemType Directory -Force loadtests/results | Out-Null
$out = "loadtests/results/aws-$Mode-$Vus-$(Get-Date -Format yyyyMMdd-HHmmss).json"

Write-Host "== ${Mode}: $Vus users on $site, event $eventId, timeout ${timeout}s"
Write-Host "== watch: $site/grafana/  (FlashGate overview / sale dashboards)"
if ($Mode -eq 'queue') {
  $ramp = if ($env:RAMP) { $env:RAMP } else { '30s' }
  k6 run --summary-export $out -e BASE_URL=$site -e EVENT_ID=$eventId -e VUS=$Vus -e RAMP=$ramp `
    -e TIMEOUT_SECONDS=$timeout loadtests/flash-sale.js
} else {
  k6 run --summary-export $out -e INGRESS_URL=$site -e GATEWAY_URL=$site -e EVENT_ID=$eventId -e VUS=$Vus `
    -e TIMEOUT_SECONDS=$timeout -e CONFIRM_TIMEOUT_SECONDS=30 loadtests/full-flash-sale.js
}
Write-Host "== summary saved to $out"
