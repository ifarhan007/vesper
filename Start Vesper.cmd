@echo off
rem For running Vesper from source. It installs what the project needs the
rem first time, then hands over to Vesper.exe, which runs everything in the
rem background, and closes straight away.
cd /d "%~dp0"
if not exist "node_modules\" (
  echo First run in this folder: installing what the project needs. This takes a minute.
  call npm install
  if errorlevel 1 (
    echo The install failed. The messages above say why.
    pause
    exit /b 1
  )
)
start "" "%~dp0Vesper.exe"
