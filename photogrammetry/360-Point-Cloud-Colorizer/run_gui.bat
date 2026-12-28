@echo off
rem Double-click to start the 360 Point Cloud Colorizer.
rem The first start creates a private Python environment (.venv) and installs the packages.
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe (
  echo First start: installing packages, this takes a few minutes...
  python -m venv .venv
  if errorlevel 1 (
    echo.
    echo Python 3.10 - 3.13 ^(64-bit^) is required: https://www.python.org/downloads/
    echo Tick "Add python.exe to PATH" during installation, then run this file again.
    pause
    exit /b 1
  )
  .venv\Scripts\python -m pip install --upgrade pip
  .venv\Scripts\python -m pip install -r requirements.txt
  if errorlevel 1 (
    echo Installation failed - see the messages above.
    rmdir /s /q .venv
    pause
    exit /b 1
  )
)
.venv\Scripts\python -m pc360 gui
if errorlevel 1 pause
