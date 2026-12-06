<#
  SMART Monitoring — Optional Lab Scheduled Task Check
  Run by Windows Task Scheduler on user logon and every 1 minute as a backup watchdog.
  Relaunches SMART Monitoring.exe unless staff intentionally exited via "Exit App".
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$ExePath
)

$ErrorActionPreference = 'SilentlyContinue'

# Respect intentional Staff "Exit App" flag
$flagPaths = @(
    (Join-Path $env:APPDATA 'vite-react-typescript-starter\staff-exit.flag'),
    (Join-Path $env:APPDATA 'SMART Monitoring\staff-exit.flag')
)
foreach ($flag in $flagPaths) {
    if ($flag -and (Test-Path -LiteralPath $flag)) {
        exit 0
    }
}

# Stop if the app is no longer installed at this path
if (-not (Test-Path -LiteralPath $ExePath)) {
    exit 0
}

# Skip if SMART Monitoring is already running
$exeName = [System.IO.Path]::GetFileNameWithoutExtension($ExePath)
$running = Get-Process -Name $exeName -ErrorAction SilentlyContinue
if ($running) {
    exit 0
}

# Relaunch SMART Monitoring (it will also start its own 3-second watchdog)
Start-Process -FilePath $ExePath
exit 0
