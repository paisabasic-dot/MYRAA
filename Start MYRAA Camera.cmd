@echo off
cd /d "%~dp0"
if exist "release-camera-vision\win-unpacked\MYRAA.exe" (
  start "MYRAA Camera" "release-camera-vision\win-unpacked\MYRAA.exe" --camera
  exit /b
)
if not exist "dist\server.cjs" (
  call npm.cmd run build
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
start "MYRAA Camera" ".\node_modules\electron\dist\electron.exe" . --camera
