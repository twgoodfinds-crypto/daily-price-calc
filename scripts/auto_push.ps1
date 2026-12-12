$ErrorActionPreference = "Continue"
$repo = "C:\Users\ATE088\Documents\daily-price-calc"
$syncScript = Join-Path $repo "scripts\git_safe_sync.py"
$logFile = Join-Path $repo "scripts\auto_push.log"

Set-Location $repo

# Resolve python binary reliably even under minimal Windows Task Scheduler PATH
$pythonExe = $null
$pythonCmd = Get-Command python -ErrorAction SilentlyContinue
if ($pythonCmd) {
    $pythonExe = $pythonCmd.Source
}
if (-not $pythonExe) {
    $candidates = @(
        "$env:LOCALAPPDATA\Programs\Python\Python315\python.exe",
        "$env:LOCALAPPDATA\Programs\Python\Python314\python.exe",
        "$env:LOCALAPPDATA\Programs\Python\Python313\python.exe",
        "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe",
        "$env:LOCALAPPDATA\Programs\Python\Python311\python.exe",
        "C:\Python312\python.exe"
    )
    foreach ($cand in $candidates) {
        if (Test-Path $cand) {
            $pythonExe = $cand
            break
        }
    }
}

if (-not $pythonExe) {
    $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    Add-Content -Path $logFile -Value "[$ts] ERROR: Cannot locate python executable for git_safe_sync.py" -Encoding UTF8
    exit 1
}

$env:PYTHONUTF8 = "1"
$env:PYTHONIOENCODING = "utf-8"
$env:ASTRO_TELEMETRY_DISABLED = "1"

& $pythonExe $syncScript --auto-push --log-file $logFile
exit $LASTEXITCODE
