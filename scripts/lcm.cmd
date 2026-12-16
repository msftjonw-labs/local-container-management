@echo off
setlocal
if not defined LCM__Settings set "LCM__Settings=%~dp0LocalContainerManagement.settings.json"
"%~dp0node.exe" "%~dp0cli.cjs" %*
exit /b %errorlevel%
