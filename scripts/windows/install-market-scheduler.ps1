[CmdletBinding()]
param(
  [ValidateRange(10,1440)][int]$IntervalMinutes = 30
)

$ErrorActionPreference = "Stop"
$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$Runner = Join-Path $PSScriptRoot "run-market-cycle.ps1"
$TaskName = "CryptoMarketIntelligence-Cycle"

if (-not (Test-Path (Join-Path $ProjectRoot ".env"))) {
  throw ".env was not found in $ProjectRoot. Create it locally first; do not put secrets in this script."
}
if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) {
  throw "Node.js is not available in PATH."
}
$nodeVersion = (& node.exe --version).Trim()
if ([version]($nodeVersion.TrimStart("v")) -lt [version]"24.0") {
  throw "Node.js 24 or newer is required. Detected $nodeVersion."
}

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$Runner`""
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$repeatTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes) -RepetitionDuration (New-TimeSpan -Days 3650)
$triggers = @($logonTrigger, $repeatTrigger)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 2) -MultipleInstances IgnoreNew -RunOnlyIfNetworkAvailable
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Settings $settings -Principal $principal -Description "Collect market candles, scan signals and evaluate paper outcomes. Runs in the logged-in user session so local VPN routing and .env remain available." -Force | Out-Null
Write-Host "Scheduled task installed: $TaskName"
Write-Host "Interval: every $IntervalMinutes minutes after user logon"
Write-Host "Run context: current Windows user; VPN must be connected"
Write-Host "To start now: Start-ScheduledTask -TaskName '$TaskName'"
Write-Host "To inspect: Get-ScheduledTaskInfo -TaskName '$TaskName'"
Write-Host "Logs: $ProjectRoot\logs"
