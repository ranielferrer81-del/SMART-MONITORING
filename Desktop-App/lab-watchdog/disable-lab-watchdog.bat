@echo off
setlocal
title SMART Monitoring - Disable Lab Auto-Reopen Watchdog

:: Require Administrator privileges to remove the Windows Scheduled Task
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Please right-click this file and choose "Run as administrator".
    echo.
    pause
    exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "Unregister-ScheduledTask -TaskName 'SMART-Monitoring-AutoReopen' -Confirm:$false -ErrorAction SilentlyContinue"

if exist "%ProgramData%\SMART-Monitoring\lab-watchdog-check.ps1" (
    del /F /Q "%ProgramData%\SMART-Monitoring\lab-watchdog-check.ps1" >nul 2>&1
)

echo.
echo [SUCCESS] SMART Monitoring Lab Auto-Reopen Scheduled Task has been DISABLED.
echo.
pause
exit /b 0
