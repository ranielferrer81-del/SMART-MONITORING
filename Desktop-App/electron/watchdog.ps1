<#
  SMART Monitoring — Built-in Auto-Reopen Watchdog
  Launched via Windows Task Scheduler (user-level schtasks) + hidden wscript wrapper so:
    1. Task Manager "End Task" on SMART Monitoring cannot kill this watchdog.
    2. Relaunched SMART Monitoring.exe opens visibly in the user's interactive desktop session.
    3. Staff "Exit App" (staff-exit.flag) and a crash-loop breaker stop relaunches safely.
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$ConfigFile,

    [int]$CheckIntervalSec = 2,
    [int]$MaxRestartsPerMinute = 5
)

$ErrorActionPreference = 'SilentlyContinue'

if (-not (Test-Path -LiteralPath $ConfigFile)) {
    exit 0
}

try {
    $cfg = Get-Content -LiteralPath $ConfigFile -Raw -ErrorAction Stop | ConvertFrom-Json
} catch {
    exit 0
}

$TargetPid = [int]$cfg.targetPid
$ExePath = [string]$cfg.exePath
$FlagFile = [string]$cfg.flagFile
$CrashLogFile = [string]$cfg.crashLogFile
$LogFile = [string]$cfg.logFile

function Write-WatchdogLog([string]$Message) {
    if (-not $LogFile) { return }
    try {
        $stamp = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        Add-Content -LiteralPath $LogFile -Value "[$stamp] $Message" -Encoding UTF8
    } catch {}
}

if ($TargetPid -le 0 -or -not $ExePath) {
    exit 0
}

# Respect staff-exit.flag immediately if present before starting
if ($FlagFile -and (Test-Path -LiteralPath $FlagFile)) {
    Write-WatchdogLog "Staff exit flag present at startup — exiting cleanly"
    exit 0
}

Write-WatchdogLog "Watchdog started (PID=$PID, Session=$((Get-Process -Id $PID).SessionId)) monitoring TargetPid=$TargetPid"

# Wait while the target Electron main process is still alive
while ($true) {
    if ($FlagFile -and (Test-Path -LiteralPath $FlagFile)) {
        Write-WatchdogLog "Staff exit flag detected — watchdog exiting cleanly"
        exit 0
    }

    # Exit if a newer app launch wrote a different targetPid
    try {
        $latestCfg = Get-Content -LiteralPath $ConfigFile -Raw -ErrorAction Stop | ConvertFrom-Json
        if ([int]$latestCfg.targetPid -ne $TargetPid) {
            Write-WatchdogLog "Superseded by newer TargetPid=$($latestCfg.targetPid) — exiting"
            exit 0
        }
    } catch {}

    $proc = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
    if (-not $proc) {
        break
    }

    Start-Sleep -Seconds $CheckIntervalSec
}

# Brief grace pause so a staff-triggered Exit App can finish writing staff-exit.flag
Start-Sleep -Seconds 1

if ($FlagFile -and (Test-Path -LiteralPath $FlagFile)) {
    Write-WatchdogLog "Staff exit flag detected after exit — skipping relaunch"
    exit 0
}

# Stop if the executable was uninstalled or moved
if (-not (Test-Path -LiteralPath $ExePath)) {
    Write-WatchdogLog "Executable not found at $ExePath — exiting"
    exit 0
}

# Wait briefly for any dying Electron GPU/Renderer child processes to finish closing
$exeName = [System.IO.Path]::GetFileNameWithoutExtension($ExePath)
for ($i = 0; $i -lt 8; $i++) {
    $leftover = Get-Process -Name $exeName -ErrorAction SilentlyContinue
    if (-not $leftover) { break }
    Start-Sleep -Milliseconds 500
}

# Crash-loop circuit breaker: allow at most $MaxRestartsPerMinute restarts within 60 seconds
$nowUnix = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$recentRestarts = @()

if ($CrashLogFile -and (Test-Path -LiteralPath $CrashLogFile)) {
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
    Write-WatchdogLog "Crash-loop limit reached ($MaxRestartsPerMinute in 60s) — pausing auto-reopen"
    exit 0
}

$recentRestarts += $nowUnix
if ($CrashLogFile) {
    try {
        $dir = Split-Path -Parent $CrashLogFile
        if ($dir -and -not (Test-Path -LiteralPath $dir)) {
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
        }
        ConvertTo-Json -InputObject @($recentRestarts) -Compress | Set-Content -LiteralPath $CrashLogFile -Encoding UTF8
    } catch {}
}

# Relaunch the Desktop App in its install folder inside the user's interactive session
Write-WatchdogLog "TargetPid=$TargetPid ended unexpectedly — relaunching $ExePath"
$workDir = Split-Path -Parent $ExePath
Start-Process -FilePath $ExePath -WorkingDirectory $workDir
exit 0
