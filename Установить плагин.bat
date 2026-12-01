@echo off
chcp 65001 >nul
setlocal EnableExtensions
set "SCRIPT_DIR=%~dp0"
title Установка The Tunnel v4.12.1

set "SILENT_MODE=0"
set "JSON_MODE=0"
set "HELP_MODE=0"
set "STATUS_MODE=0"
set "UNINSTALL_MODE=0"
set _ARGS_RAW=%*
call :DETECT_FLAGS

set "QUIET_BANNER=0"
if "%JSON_MODE%"=="1" set "QUIET_BANNER=1"
if "%HELP_MODE%"=="1" set "QUIET_BANNER=1"
set "NO_PAUSE=0"
if "%SILENT_MODE%"=="1" set "NO_PAUSE=1"
if "%QUIET_BANNER%"=="1" set "NO_PAUSE=1"

call :FIND_NODE
if not defined NODE_EXE (
  if "%QUIET_BANNER%"=="0" (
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
setlocal EnableDelayedExpansion
set "_S=0"
set "_J=0"
set "_H=0"
set "_ST=0"
set "_U=0"
if not defined _ARGS_RAW goto :DETECT_FLAGS_DONE
set "_BUF= !_ARGS_RAW! "
set "_BUF=!_BUF:"= !"
if /I not "!_BUF: --silent =!"=="!_BUF!" set "_S=1"
if /I not "!_BUF: /S =!"=="!_BUF!" set "_S=1"
if /I not "!_BUF: --json =!"=="!_BUF!" set "_J=1"
if /I not "!_BUF: --help =!"=="!_BUF!" set "_H=1"
if /I not "!_BUF: -h =!"=="!_BUF!" set "_H=1"
if /I not "!_BUF: /? =!"=="!_BUF!" set "_H=1"
if /I not "!_BUF: --status =!"=="!_BUF!" set "_ST=1"
if /I not "!_BUF: --uninstall =!"=="!_BUF!" set "_U=1"
if /I not "!_BUF: /U =!"=="!_BUF!" set "_U=1"
:DETECT_FLAGS_DONE
for /f "tokens=1,2,3,4,5" %%A in ("!_S! !_J! !_H! !_ST! !_U!") do (
  endlocal
  set "SILENT_MODE=%%A"
  set "JSON_MODE=%%B"
  set "HELP_MODE=%%C"
  set "STATUS_MODE=%%D"
  set "UNINSTALL_MODE=%%E"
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
set "_NODE_MAJOR="
for /f "usebackq tokens=1 delims=v." %%V in (`""%~1" -v" 2^>nul`) do set "_NODE_MAJOR=%%V"
if not defined _NODE_MAJOR goto :EOF
for /f "delims=0123456789" %%X in ("%_NODE_MAJOR%") do goto :EOF
if %_NODE_MAJOR% GEQ 22 set "NODE_EXE=%~1"
set "_NODE_MAJOR="
goto :EOF
