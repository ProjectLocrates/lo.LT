@echo off
setlocal
cd /d "%~dp0"
set "LOOPTONE_DATA_DIR=%LOCALAPPDATA%\Locrates Labs\lo.LT"
set "LOOPTONE_PORT=4519"
set "APP=apps\native\src-tauri\target\debug"
if not exist "%APP%\looptone.exe" (
 echo Build the UI and run cargo build in apps\native\src-tauri first.
 pause
 exit /b 1
)
start "" "%APP%\looptone.exe"