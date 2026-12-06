<#
  SMART Monitoring — Built-in Auto-Reopen Watchdog
  - With -LaunchDetached: spawns itself under explorer.exe (via Shell.Application) so Task Manager
    "End Task" on SMART Monitoring cannot kill the watchdog, and the relaunched GUI opens in the
    user's interactive desktop session.
  - Otherwise: monitors targetPid from ConfigFile and relaunches SMART Monitoring.exe after a crash
    or Task Manager End Task, while respecting staff-exit.flag and a crash-loop circuit breaker.
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$ConfigFile,

    [switch]$LaunchDetached,
    [int]$CheckIntervalSec = 2,
    [int]$MaxRestartsPerMinute = 5
)

$ErrorActionPreference = 'SilentlyContinue'

# Mode 1: Hand off to explorer.exe so the real watchdog lives outside Electron's Task Manager group
if ($LaunchDetached) {
    try {
        $shell = New-Object -ComObject Shell.Application
        $scriptPath = $PSCommandPath
        $argLine = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $scriptPath + '" -ConfigFile "' + $ConfigFile + '"'
        $shell.ShellExecute('powershell.exe', $argLine, '', 'open', 0)
    } catch {
        # Fallback if Shell.Application is unavailable
        Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @(
            '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
            '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath,
            '-ConfigFile', $ConfigFile
        )
    }
    exit 0
}

# Mode 2: Real detached watchdog — read JSON config written by main.ts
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

Write-WatchdogLog "Watchdog started (PID=$PID) monitoring TargetPid=$TargetPid"

# Wait while the target Electron main process is still alive
while ($true) {
    if ($FlagFile -and (Test-Path -LiteralPath $FlagFile)) {
        Write-WatchdogLog "Staff exit flag detected while running — watchdog exiting cleanly"
        exit 0
    }

    # Exit if a newer app instance already wrote a newer targetPid to config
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

# Relaunch the Desktop App in the user's interactive session (single-instance lock prevents duplicates)
Write-WatchdogLog "TargetPid=$TargetPid ended unexpectedly — relaunching $ExePath"
Start-Process -FilePath $ExePath
exit 0
