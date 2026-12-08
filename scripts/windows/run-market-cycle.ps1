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

function Write-CycleLog {
  param([Parameter(Mandatory=$true)][string]$Message)
  Write-Host $Message
  Add-Content -Path $LogFile -Value $Message
}

function Invoke-MarketStep {
  param([Parameter(Mandatory=$true)][string]$Name,[Parameter(Mandatory=$true)][string]$Command)

  Write-CycleLog ""
  Write-CycleLog ("===== " + $Name + " | " + (Get-Date -Format o) + " =====")
  Write-CycleLog ("Running: npm run $Command")

  # Capture the complete native output before checking the exit code. This avoids
  # losing the actual Node/npm error behind a PowerShell Tee-Object pipeline.
  $stepOutput = @(& npm.cmd run $Command 2>&1)
  $stepExitCode = $LASTEXITCODE

  foreach ($line in $stepOutput) {
    $lineText = $line.ToString()
    Write-Host $lineText
    Add-Content -Path $LogFile -Value $lineText
  }

  Write-CycleLog ("===== $Name finished with exit code $stepExitCode | " + (Get-Date -Format o) + " =====")

  if ($stepExitCode -ne 0) {
    throw "$Name failed with exit code $stepExitCode. Full command output is recorded in $LogFile"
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

  # Conservative settings: the full-universe manual run succeeded at these values.
  $env:MARKET_RETRY_FAILED_ONLY = "false"
  $env:MARKET_INSTRUMENT_KEYS = ""
  $env:MARKET_CONCURRENCY = "1"
  $env:MARKET_REQUEST_DELAY_MS = "1500"

  Write-CycleLog ("Market cycle started at " + (Get-Date -Format o) + ". Secrets are not printed.")
  Write-CycleLog "Collection settings: concurrency=1, request delay=1500ms, retry-only=false"

  Invoke-MarketStep -Name "Incremental market collection" -Command "market:collect"
  Invoke-MarketStep -Name "Signal scan" -Command "market:scan"
  Invoke-MarketStep -Name "Paper outcome evaluation" -Command "market:outcomes"

  $today = (Get-Date).ToString("yyyy-MM-dd")
  $lastQuality = if (Test-Path $QualityMarker) { (Get-Content $QualityMarker -Raw).Trim() } else { "" }
  if (-not $SkipQuality -and $lastQuality -ne $today) {
    Invoke-MarketStep -Name "Daily candle quality audit" -Command "market:quality"
    Set-Content -Path $QualityMarker -Value $today -NoNewline
  }

  Write-CycleLog ""
  Write-CycleLog "MARKET CYCLE COMPLETED"
  Write-CycleLog ("Log: " + $LogFile)
}
catch {
  $message = "MARKET CYCLE FAILED: $($_.Exception.Message)"
  Write-CycleLog $message
  exit 1
}
