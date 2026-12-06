@echo off
setlocal
title SMART Monitoring - Enable Lab Auto-Reopen Watchdog

:: Require Administrator privileges to register a Windows Scheduled Task
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Please right-click this file and choose "Run as administrator".
    echo.
    pause
    exit /b 1
)

:: Auto-locate the installed SMART Monitoring.exe
set "EXE_PATH="
if exist "%~dp0..\..\SMART Monitoring.exe" set "EXE_PATH=%~dp0..\..\SMART Monitoring.exe"
if not defined EXE_PATH if exist "%LOCALAPPDATA%\Programs\SMART Monitoring\SMART Monitoring.exe" set "EXE_PATH=%LOCALAPPDATA%\Programs\SMART Monitoring\SMART Monitoring.exe"
if not defined EXE_PATH if exist "C:\Program Files\SMART Monitoring\SMART Monitoring.exe" set "EXE_PATH=C:\Program Files\SMART Monitoring\SMART Monitoring.exe"

if not defined EXE_PATH (
    echo [ERROR] Could not find "SMART Monitoring.exe".
    echo Please install SMART Monitoring Setup first, then run this script again.
    echo.
    pause
    exit /b 1
)

:: Copy the check script into a fixed system folder
set "DEST_DIR=%ProgramData%\SMART-Monitoring"
if not exist "%DEST_DIR%" mkdir "%DEST_DIR%"
copy /Y "%~dp0lab-watchdog-check.ps1" "%DEST_DIR%\lab-watchdog-check.ps1" >nul

:: Register Windows Scheduled Task (auto-start at logon + 1-minute backup check for any interactive user)
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$exe = (Resolve-Path '%EXE_PATH%').Path; " ^
  "$script = '%DEST_DIR%\lab-watchdog-check.ps1'; " ^
  "$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File \"' + $script + '\" -ExePath \"' + $exe + '\"'); " ^
  "$tLogon = New-ScheduledTaskTrigger -AtLogOn; " ^
  "$tRepeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650); " ^
  "$principal = New-ScheduledTaskPrincipal -GroupId 'BUILTIN\Users' -RunLevel Limited; " ^
  "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -StartWhenAvailable; " ^
  "Register-ScheduledTask -TaskName 'SMART-Monitoring-AutoReopen' -Action $action -Trigger @($tLogon, $tRepeat) -Principal $principal -Settings $settings -Description 'Keeps SMART Monitoring running on lab PCs unless staff exits the app.' -Force | Out-Null"

if %errorlevel% neq 0 (
    echo [ERROR] Failed to register the Scheduled Task.
    echo.
    pause
    exit /b 1
)

echo.
echo [SUCCESS] SMART Monitoring Lab Auto-Reopen is now ENABLED!
echo   App Path : %EXE_PATH%
echo   Task Name: SMART-Monitoring-AutoReopen
echo   Behavior : Auto-starts on Windows logon and checks every 1 minute.
echo              (Staff "Exit App" pauses auto-reopen until the app is opened again.)
echo.
pause
exit /b 0
