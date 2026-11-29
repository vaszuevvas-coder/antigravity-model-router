@echo off
chcp 65001 >nul
setlocal EnableExtensions
set "SCRIPT_DIR=%~dp0"

set "SILENT_MODE=0"
set "JSON_MODE=0"
set "HELP_MODE=0"
set "STATUS_MODE=0"
set "UNINSTALL_MODE=0"
call :PARSE_ARGS %*

set "QUIET_BANNER=0"
if "%JSON_MODE%"=="1" set "QUIET_BANNER=1"
if "%HELP_MODE%"=="1" set "QUIET_BANNER=1"
set "NO_PAUSE=0"
if "%SILENT_MODE%"=="1" set "NO_PAUSE=1"
if "%QUIET_BANNER%"=="1" set "NO_PAUSE=1"

call :FIND_NODE
if not defined NODE_EXE (
  if "%QUIET_BANNER%"=="0" (
    echo Node.js v22+ LTS is required to install The Tunnel.
    call :TRY_WINGET_NODE
    call :FIND_NODE
  )
)

if not defined NODE_EXE (
  if "%JSON_MODE%"=="1" (
    echo {"ok":false,"error":"Node.js not found in PATH"}
  ) else (
    echo [ERR] Node.js not found in PATH. Install Node.js LTS from https://nodejs.org/
  )
  if "%NO_PAUSE%"=="0" pause
  exit /b 1
)

if "%QUIET_BANNER%"=="0" (
  if "%UNINSTALL_MODE%"=="1" (
    echo Uninstalling The Tunnel plugin...
  ) else if "%STATUS_MODE%"=="1" (
    echo Checking The Tunnel plugin status...
  ) else (
    echo Installing The Tunnel plugin...
  )
)
"%NODE_EXE%" "%SCRIPT_DIR%install.js" %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  if "%QUIET_BANNER%"=="0" echo [ERR] Installation failed with exit code %EXIT_CODE%.
  if "%NO_PAUSE%"=="0" pause
  exit /b %EXIT_CODE%
)

if "%QUIET_BANNER%"=="0" echo.
if "%NO_PAUSE%"=="0" pause
exit /b 0

:TRY_WINGET_NODE
where winget >nul 2>nul
if errorlevel 1 goto :EOF
if "%SILENT_MODE%"=="1" (
  echo Installing OpenJS.NodeJS.LTS via winget...
  winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements
  goto :EOF
)
choice /C YN /M "Install Node.js LTS automatically via winget now?"
if errorlevel 2 goto :EOF
if not errorlevel 1 goto :EOF
winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
goto :EOF

:PARSE_ARGS
if "%~1"=="" goto :EOF
if /I "%~1"=="--silent" set "SILENT_MODE=1"
if /I "%~1"=="/S" set "SILENT_MODE=1"
if /I "%~1"=="--json" set "JSON_MODE=1"
if /I "%~1"=="--help" set "HELP_MODE=1"
if /I "%~1"=="-h" set "HELP_MODE=1"
if /I "%~1"=="/?" set "HELP_MODE=1"
if /I "%~1"=="--status" set "STATUS_MODE=1"
if /I "%~1"=="--uninstall" set "UNINSTALL_MODE=1"
if /I "%~1"=="/U" set "UNINSTALL_MODE=1"
shift
goto :PARSE_ARGS

:FIND_NODE
set "NODE_EXE="
for /f "delims=" %%P in ('where node.exe 2^>nul') do (
  if not defined NODE_EXE if exist "%%~P" set "NODE_EXE=%%~P"
)
if defined NODE_EXE goto :EOF
if defined ProgramFiles call :CHECK_NODE_DIR "%ProgramFiles%\nodejs"
if not "%ProgramFiles(x86)%"=="" call :CHECK_NODE_DIR "%ProgramFiles(x86)%\nodejs"
if defined LOCALAPPDATA call :CHECK_NODE_DIR "%LOCALAPPDATA%\Programs\nodejs"
if defined NVM_SYMLINK call :CHECK_NODE_DIR "%NVM_SYMLINK%"
if defined VOLTA_HOME call :CHECK_NODE_DIR "%VOLTA_HOME%\bin"
if defined USERPROFILE call :CHECK_NODE_DIR "%USERPROFILE%\scoop\apps\nodejs\current"
if defined USERPROFILE call :CHECK_NODE_DIR "%USERPROFILE%\scoop\apps\nodejs-lts\current"
goto :EOF

:CHECK_NODE_DIR
if defined NODE_EXE goto :EOF
if "%~1"=="" goto :EOF
if exist "%~1\node.exe" (
  set "NODE_EXE=%~1\node.exe"
  set "PATH=%~1;%PATH%"
)
goto :EOF
