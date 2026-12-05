@echo off
chcp 65001 >nul
setlocal EnableExtensions DisableDelayedExpansion
set "SCRIPT_DIR=%~dp0"

set "SILENT_MODE=0"
set "JSON_MODE=0"
set "HELP_MODE=0"
set "STATUS_MODE=0"
set "UNINSTALL_MODE=0"
set "DRY_RUN_MODE=0"
set "_ARGC=0"
set "_SKIP_NEXT=0"
:PARSE_ARGS_LOOP
if "%~1"=="" (
  if "%~2"=="" goto :PARSE_ARGS_DONE
  set "_SKIP_NEXT=0"
  shift
  goto :PARSE_ARGS_LOOP
)
set /a "_ARGC+=1"
set "_ARG=%~1"
set "_ARG_%_ARGC%=%~1"
setlocal EnableDelayedExpansion
set "_NEXT_SKIP=0"
set "_NS=!SILENT_MODE!"
set "_NJ=!JSON_MODE!"
set "_NH=!HELP_MODE!"
set "_NST=!STATUS_MODE!"
set "_NU=!UNINSTALL_MODE!"
set "_NDR=!DRY_RUN_MODE!"
if "!_SKIP_NEXT!"=="1" (
  set "_IS_FLAG=0"
  set "_FIRST=!_ARG:~0,1!"
  if "!_FIRST!"=="-" set "_IS_FLAG=1"
  if /I "!_ARG!"=="/S" set "_IS_FLAG=1"
  if /I "!_ARG!"=="/U" set "_IS_FLAG=1"
  if /I "!_ARG!"=="/?" set "_IS_FLAG=1"
  if "!_IS_FLAG!"=="0" (
    for /f "tokens=1-7" %%A in ("!_NS! !_NJ! !_NH! !_NST! !_NU! !_NDR! 0") do (
      endlocal
      set "SILENT_MODE=%%A"
      set "JSON_MODE=%%B"
      set "HELP_MODE=%%C"
      set "STATUS_MODE=%%D"
      set "UNINSTALL_MODE=%%E"
      set "DRY_RUN_MODE=%%F"
      set "_SKIP_NEXT=%%G"
    )
    shift
    goto :PARSE_ARGS_LOOP
  )
)
if /I "!_ARG!"=="--lang" (
  set "_NEXT_SKIP=1"
) else if /I "!_ARG!"=="--target" (
  set "_NEXT_SKIP=1"
) else if /I "!_ARG!"=="--silent" (
  set "_NS=1"
) else if /I "!_ARG!"=="/S" (
  set "_NS=1"
) else if /I "!_ARG!"=="--json" (
  set "_NJ=1"
) else if /I "!_ARG!"=="--help" (
  set "_NH=1"
) else if /I "!_ARG!"=="-h" (
  set "_NH=1"
) else if /I "!_ARG!"=="/?" (
  set "_NH=1"
) else if /I "!_ARG!"=="--status" (
  set "_NST=1"
) else if /I "!_ARG!"=="status" (
  set "_NST=1"
) else if /I "!_ARG!"=="--uninstall" (
  set "_NU=1"
) else if /I "!_ARG!"=="uninstall" (
  set "_NU=1"
) else if /I "!_ARG!"=="/U" (
  set "_NU=1"
) else if /I "!_ARG!"=="--dry-run" (
  set "_NDR=1"
)
for /f "tokens=1-7" %%A in ("!_NS! !_NJ! !_NH! !_NST! !_NU! !_NDR! !_NEXT_SKIP!") do (
  endlocal
  set "SILENT_MODE=%%A"
  set "JSON_MODE=%%B"
  set "HELP_MODE=%%C"
  set "STATUS_MODE=%%D"
  set "UNINSTALL_MODE=%%E"
  set "DRY_RUN_MODE=%%F"
  set "_SKIP_NEXT=%%G"
)
shift
goto :PARSE_ARGS_LOOP
:PARSE_ARGS_DONE
set "_ARG="
set "_SKIP_NEXT="

set "QUIET_BANNER=0"
if "%JSON_MODE%"=="1" set "QUIET_BANNER=1"
if "%HELP_MODE%"=="1" set "QUIET_BANNER=1"
set "NO_PAUSE=0"
if "%SILENT_MODE%"=="1" set "NO_PAUSE=1"
if "%QUIET_BANNER%"=="1" set "NO_PAUSE=1"

set "ALLOW_WINGET_INSTALL=1"
if "%QUIET_BANNER%"=="1" set "ALLOW_WINGET_INSTALL=0"
if "%STATUS_MODE%"=="1" set "ALLOW_WINGET_INSTALL=0"
if "%UNINSTALL_MODE%"=="1" set "ALLOW_WINGET_INSTALL=0"
if "%DRY_RUN_MODE%"=="1" set "ALLOW_WINGET_INSTALL=0"

call :FIND_NODE
if not defined NODE_EXE (
  if "%ALLOW_WINGET_INSTALL%"=="1" (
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
setlocal EnableDelayedExpansion
set "_FWD_ARGS="
set "_IDX=0"
:FWD_ARGS_LOOP
set /a "_IDX+=1"
if !_IDX! GTR !_ARGC! goto :FWD_ARGS_DONE
for %%I in (!_IDX!) do set "_TOK=!_ARG_%%I!"
set "_BS="
:FWD_BS_LOOP
if defined _TOK if "!_TOK:~-1!"=="\" (
  set "_BS=!_BS!\\"
  set "_TOK=!_TOK:~0,-1!"
  goto :FWD_BS_LOOP
)
set "_FWD_ARGS=!_FWD_ARGS! "!_TOK!!_BS!""
goto :FWD_ARGS_LOOP
:FWD_ARGS_DONE
"!NODE_EXE!" "!SCRIPT_DIR!install.js"!_FWD_ARGS!
for /f "tokens=1" %%E in ("!ERRORLEVEL!") do (
  endlocal
  set "EXIT_CODE=%%E"
)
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

:FIND_NODE
set "NODE_EXE="
for /f "delims=" %%P in ('where node.exe 2^>nul') do (
  if not defined NODE_EXE call :CHECK_NODE_CANDIDATE "%%~P"
)
if defined NODE_EXE goto :EOF
if defined ProgramFiles call :CHECK_NODE_DIR "%ProgramFiles%\nodejs"
if defined ProgramFiles(x86) call :CHECK_NODE_DIR "%ProgramFiles(x86)%\nodejs"
if defined LOCALAPPDATA call :CHECK_NODE_DIR "%LOCALAPPDATA%\Programs\nodejs"
if defined NVM_SYMLINK call :CHECK_NODE_DIR "%NVM_SYMLINK%"
if defined VOLTA_HOME call :CHECK_NODE_DIR "%VOLTA_HOME%\bin"
if defined USERPROFILE call :CHECK_NODE_DIR "%USERPROFILE%\scoop\apps\nodejs\current"
if defined USERPROFILE call :CHECK_NODE_DIR "%USERPROFILE%\scoop\apps\nodejs-lts\current"
goto :EOF

:CHECK_NODE_DIR
if defined NODE_EXE goto :EOF
if "%~1"=="" goto :EOF
call :CHECK_NODE_CANDIDATE "%~1\node.exe"
goto :EOF

:CHECK_NODE_CANDIDATE
if defined NODE_EXE goto :EOF
if "%~1"=="" goto :EOF
if not exist "%~1" goto :EOF
set "_NODE_CAND=%~1"
set "_NODE_MAJOR="
for /f "usebackq tokens=1 delims=v." %%V in (`""%%_NODE_CAND%%" -v" 2^>nul`) do set "_NODE_MAJOR=%%V"
set "_NODE_CAND="
if not defined _NODE_MAJOR goto :EOF
for /f "delims=0123456789" %%X in ("%_NODE_MAJOR%") do goto :EOF
if %_NODE_MAJOR% GEQ 22 set "NODE_EXE=%~1"
set "_NODE_MAJOR="
goto :EOF
