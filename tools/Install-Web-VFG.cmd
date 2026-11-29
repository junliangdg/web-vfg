@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0runtime\install-native-host.ps1" -OpenChrome
set "install_exit=%ERRORLEVEL%"
if not "%install_exit%"=="0" echo Web VFG setup failed. See the message above.
pause
exit /b %install_exit%
