@echo off
cd /d "%~dp0"
if not exist install.py goto notunzipped
if exist ".venv\ready.txt" goto run
if exist ".venv\Scripts\python.exe" goto choose
where py >nul 2>nul
if errorlevel 1 (set "PY=python") else (set "PY=py -3")
for %%V in (3.10 3.14 3.11 3.13 3.12) do (
  py -%%V -c "import sys; sys.exit(sys.maxsize < 2**32)" >nul 2>nul && set "PY=py -%%V"
)
%PY% -m venv .venv
if errorlevel 1 goto nopython
:choose
if exist "mode.txt" goto install
echo.
echo   1 = LIGHT: small download, works on any computer, slower
echo   2 = FULL:  several GB, needs an NVIDIA graphics card, best masks
echo.
choice /c 12 /m "Which version"
if errorlevel 2 (echo full>mode.txt) else (echo light>mode.txt)
:install
set "MODE=light"
findstr /b "full" mode.txt >nul && set "MODE=full"
echo Installing the %MODE% version. If the internet cuts, leave this window open.
echo You can also close it and start PanoMask.bat again later: it continues.
".venv\Scripts\python.exe" install.py %MODE%
if errorlevel 1 goto failed
:run
".venv\Scripts\python.exe" pano_mask.py %*
if errorlevel 1 pause
exit /b
:nopython
echo Python was not found. Install 64-bit Python 3.12 from python.org, then run this again.
pause
exit /b 1
:failed
echo The installer stopped. The REASON is written above and in install_log.txt.
echo To continue, start PanoMask.bat again.
echo To change between LIGHT and FULL, delete mode.txt first.
pause
exit /b 1
:notunzipped
echo Files are missing. Right-click PanoMask.zip, choose "Extract All",
echo then start PanoMask.bat from the extracted folder.
pause
exit /b 1
