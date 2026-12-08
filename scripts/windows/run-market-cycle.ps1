[CmdletBinding()]
param(
  [switch]$SkipQuality
)

$ErrorActionPreference = "Stop"
$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
Set-Location $ProjectRoot

$LogDir = Join-Path $ProjectRoot "logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$LogFile = Join-Path $LogDir ("market-cycle-" + (Get-Date -Format "yyyy-MM-dd") + ".log")
$QualityMarker = Join-Path $LogDir "market-quality-last-run.txt"

function Invoke-MarketStep {
  param([Parameter(Mandatory=$true)][string]$Name,[Parameter(Mandatory=$true)][string]$Command)
  Write-Host ""
  Write-Host ("===== " + $Name + " | " + (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + " =====")
  "===== $Name | $(Get-Date -Format o) =====" | Add-Content -Path $LogFile
  & npm.cmd run $Command 2>&1 | Tee-Object -FilePath $LogFile -Append
  if ($LASTEXITCODE -ne 0) {
    throw "$Name failed with exit code $LASTEXITCODE. See $LogFile"
  }
}

try {
  if (-not (Test-Path (Join-Path $ProjectRoot ".env"))) {
    throw ".env was not found in the project root. It must remain local and must never be committed."
  }
  $nodeVersion = (& node.exe --version).Trim()
  if ($LASTEXITCODE -ne 0) { throw "Node.js is not available in PATH." }
  if ([version]($nodeVersion.TrimStart("v")) -lt [version]"24.0") {
    throw "Node.js 24 or newer is required. Detected $nodeVersion."
  }

  # A scheduled cycle must collect the full enabled universe, not only a stale retry queue.
  $env:MARKET_RETRY_FAILED_ONLY = "false"
  $env:MARKET_INSTRUMENT_KEYS = ""

  Write-Host "Market cycle started. Secrets are not printed."
  Invoke-MarketStep -Name "Incremental market collection" -Command "market:collect"
  Invoke-MarketStep -Name "Signal scan" -Command "market:scan"
  Invoke-MarketStep -Name "Paper outcome evaluation" -Command "market:outcomes"

  $today = (Get-Date).ToString("yyyy-MM-dd")
  $lastQuality = if (Test-Path $QualityMarker) { (Get-Content $QualityMarker -Raw).Trim() } else { "" }
  if (-not $SkipQuality -and $lastQuality -ne $today) {
    Invoke-MarketStep -Name "Daily candle quality audit" -Command "market:quality"
    Set-Content -Path $QualityMarker -Value $today -NoNewline
  }

  Write-Host ""
  Write-Host "MARKET CYCLE COMPLETED"
  Write-Host "Log: $LogFile"
}
catch {
  $message = "MARKET CYCLE FAILED: $($_.Exception.Message)"
  Write-Error $message
  $message | Add-Content -Path $LogFile
  exit 1
}
