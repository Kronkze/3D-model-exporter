@echo off
REM Build script for 3D Model Exporter
REM Delegates to scripts/build.js so the ZIP always contains every required
REM file (including background.js) with forward-slash path separators.

setlocal

echo Building 3D Model Exporter...
echo ========================================

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js was not found in PATH. Install it from https://nodejs.org
  pause
  exit /b 1
)

node "%~dp0scripts\build.js"
if errorlevel 1 (
  echo.
  echo [ERROR] Build failed.
  pause
  exit /b 1
)

echo.
pause
