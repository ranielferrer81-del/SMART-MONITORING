<#
  SMART Monitoring — Built-in Auto-Reopen Watchdog
  Monitors the Desktop App PID and relaunches it after a crash or Task Manager End Task.
  Exits cleanly when staff-exit.flag exists or if a crash loop is detected.
#>
param(
    [Parameter(Mandatory = $true)]
    [int]$TargetPid,

    [Parameter(Mandatory = $true)]
    [string]$ExePath,

    [Parameter(Mandatory = $true)]
    [string]$FlagFile,

    [Parameter(Mandatory = $true)]
    [string]$CrashLogFile,

    [int]$CheckIntervalSec = 3,
    [int]$MaxRestartsPerMinute = 5
)

$ErrorActionPreference = 'SilentlyContinue'

# Wait while the Desktop App process is still alive
while ($true) {
    if (Test-Path -LiteralPath $FlagFile) {
        # Staff intentionally exited the app — stop watching without deleting the flag
        exit 0
    }

    $proc = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
    if (-not $proc) {
        break
    }

    Start-Sleep -Seconds $CheckIntervalSec
}

# Brief grace pause so a staff-triggered quit can finish writing staff-exit.flag
Start-Sleep -Seconds 1

if (Test-Path -LiteralPath $FlagFile) {
    exit 0
}

# Stop if the executable was uninstalled or moved
if (-not (Test-Path -LiteralPath $ExePath)) {
    exit 0
}

# Skip relaunch if another instance of the same executable is already running
$exeName = [System.IO.Path]::GetFileNameWithoutExtension($ExePath)
$existing = Get-Process -Name $exeName -ErrorAction SilentlyContinue | Where-Object {
    $_.Id -ne $TargetPid
}
if ($existing) {
    exit 0
}

# Crash-loop circuit breaker: allow at most $MaxRestartsPerMinute restarts within 60 seconds
$nowUnix = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$recentRestarts = @()

if (Test-Path -LiteralPath $CrashLogFile) {
    try {
        $raw = Get-Content -LiteralPath $CrashLogFile -Raw -ErrorAction Stop
        if ($raw) {
            $parsed = $raw | ConvertFrom-Json
            foreach ($ts in @($parsed)) {
                $val = [int64]$ts
                if (($nowUnix - $val) -lt 60) {
                    $recentRestarts += $val
                }
            }
        }
    } catch {
        $recentRestarts = @()
    }
}

if ($recentRestarts.Count -ge $MaxRestartsPerMinute) {
    # Too many rapid crashes — pause auto-reopen to avoid an infinite restart loop
    exit 0
}

$recentRestarts += $nowUnix
try {
    $dir = Split-Path -Parent $CrashLogFile
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    ConvertTo-Json -InputObject @($recentRestarts) -Compress | Set-Content -LiteralPath $CrashLogFile -Encoding UTF8
} catch {
    # Non-fatal if crash log cannot be written
}

# Relaunch the Desktop App (the new instance will spawn its own fresh watchdog)
Start-Process -FilePath $ExePath
exit 0
