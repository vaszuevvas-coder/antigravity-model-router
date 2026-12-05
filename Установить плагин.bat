@echo off
chcp 65001 >nul
setlocal EnableExtensions
set "SCRIPT_DIR=%~dp0"
title Установка The Tunnel v4.13.0

set "SILENT_MODE=0"
set "JSON_MODE=0"
set "HELP_MODE=0"
set "STATUS_MODE=0"
set "UNINSTALL_MODE=0"
set "DRY_RUN_MODE=0"
call :DETECT_FLAGS %*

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
    echo ====================================================================
    echo  Для работы плагина требуется Node.js ^(версия 22+ / LTS^).
    echo ====================================================================
    call :TRY_WINGET_NODE
    call :FIND_NODE
  )
)

if not defined NODE_EXE (
  if "%JSON_MODE%"=="1" (
    echo {"ok":false,"error":"Node.js v22+ not found in PATH"}
  ) else (
    echo.
    echo [ОШИБКА] Node.js v22+ не найден. Скачайте LTS-версию с https://nodejs.org/
    echo и затем снова запустите этот файл.
  )
  if "%NO_PAUSE%"=="0" pause
  exit /b 1
)

if "%QUIET_BANNER%"=="0" (
  if "%UNINSTALL_MODE%"=="1" (
    echo Удаление плагина The Tunnel...
  ) else if "%STATUS_MODE%"=="1" (
    echo Проверка статуса плагина The Tunnel...
  ) else (
    echo Запуск установщика The Tunnel...
  )
)
"%NODE_EXE%" "%SCRIPT_DIR%install.js" %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  if "%QUIET_BANNER%"=="0" (
    echo.
    echo [ОШИБКА] Установка завершилась с кодом %EXIT_CODE%.
  )
  if "%NO_PAUSE%"=="0" pause
  exit /b %EXIT_CODE%
)

if "%QUIET_BANNER%"=="0" echo.
if "%NO_PAUSE%"=="0" pause
exit /b 0

:TRY_WINGET_NODE
setlocal EnableDelayedExpansion
where winget >nul 2>nul
if !ERRORLEVEL! EQU 0 (
  if "%SILENT_MODE%"=="1" (
    echo Автоматическая установка Node.js LTS через winget...
    winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements
  ) else (
    choice /C YN /M "Установить Node.js LTS автоматически через winget прямо сейчас?"
    if !ERRORLEVEL! EQU 1 (
      winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
    )
  )
)
endlocal
goto :EOF

:DETECT_FLAGS
setlocal DisableDelayedExpansion
set "_S=0"
set "_J=0"
set "_H=0"
set "_ST=0"
set "_U=0"
set "_DR=0"
set "_SKIP_NEXT=0"
:DETECT_FLAGS_LOOP
if "%~1"=="" (
  if "%~2"=="" goto :DETECT_FLAGS_DONE
  shift
  goto :DETECT_FLAGS_LOOP
)
set "_ARG=%~1"
setlocal EnableDelayedExpansion
set "_NEXT_SKIP=0"
set "_NS=!_S!"
set "_NJ=!_J!"
set "_NH=!_H!"
set "_NST=!_ST!"
set "_NU=!_U!"
set "_NDR=!_DR!"
if "!_SKIP_NEXT!"=="1" (
  set "_FIRST=!_ARG:~0,1!"
  if not "!_FIRST!"=="-" if not "!_FIRST!"=="/" (
    for /f "tokens=1-7" %%A in ("!_NS! !_NJ! !_NH! !_NST! !_NU! !_NDR! 0") do (
      endlocal
      set "_S=%%A"
      set "_J=%%B"
      set "_H=%%C"
      set "_ST=%%D"
      set "_U=%%E"
      set "_DR=%%F"
      set "_SKIP_NEXT=%%G"
    )
    shift
    goto :DETECT_FLAGS_LOOP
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
  set "_S=%%A"
  set "_J=%%B"
  set "_H=%%C"
  set "_ST=%%D"
  set "_U=%%E"
  set "_DR=%%F"
  set "_SKIP_NEXT=%%G"
)
shift
goto :DETECT_FLAGS_LOOP
:DETECT_FLAGS_DONE
for /f "tokens=1-6" %%A in ("%_S% %_J% %_H% %_ST% %_U% %_DR%") do (
  endlocal
  set "SILENT_MODE=%%A"
  set "JSON_MODE=%%B"
  set "HELP_MODE=%%C"
  set "STATUS_MODE=%%D"
  set "UNINSTALL_MODE=%%E"
  set "DRY_RUN_MODE=%%F"
)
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
setlocal EnableDelayedExpansion
for /f "delims=0123456789" %%X in ("!_NODE_MAJOR!") do (
  endlocal
  set "_NODE_MAJOR="
  goto :EOF
)
if !_NODE_MAJOR! GEQ 22 (
  endlocal
  goto :ACCEPT_NODE_CANDIDATE
)
endlocal
set "_NODE_MAJOR="
goto :EOF

:ACCEPT_NODE_CANDIDATE
set "NODE_EXE=%~1"
set "_NODE_MAJOR="
goto :EOF
