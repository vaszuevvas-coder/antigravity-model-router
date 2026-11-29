@echo off
chcp 65001 >nul
setlocal EnableExtensions
set "SCRIPT_DIR=%~dp0"
title Установка The Tunnel v4.11.3
cd /d "%SCRIPT_DIR%"

set "SILENT_MODE=0"
set _ARGS_RAW=%*
call :DETECT_FLAGS

call :FIND_NODE
if not defined NODE_EXE (
  echo ====================================================================
  echo  Для работы плагина требуется Node.js ^(версия 22+ / LTS^).
  echo ====================================================================
  call :TRY_WINGET_NODE
  call :FIND_NODE
)

if not defined NODE_EXE (
  echo.
  echo [ОШИБКА] Node.js не найден. Скачайте LTS-версию с https://nodejs.org/
  echo и затем снова запустите этот файл.
  if "%SILENT_MODE%"=="0" pause
  exit /b 1
)

echo Запуск установщика The Tunnel...
"%NODE_EXE%" "%SCRIPT_DIR%install.js" %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo [ОШИБКА] Установка завершилась с кодом %EXIT_CODE%.
  if "%SILENT_MODE%"=="0" pause
  exit /b %EXIT_CODE%
)

echo.
if "%SILENT_MODE%"=="0" pause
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
if not defined _ARGS_RAW goto :DETECT_FLAGS_DONE
set "_BUF= !_ARGS_RAW! "
set "_BUF=!_BUF:"= !"
if /I not "!_BUF: --silent =!"=="!_BUF!" set "_S=1"
if /I not "!_BUF: /S =!"=="!_BUF!" set "_S=1"
:DETECT_FLAGS_DONE
for /f "tokens=1" %%A in ("!_S!") do (
  endlocal
  set "SILENT_MODE=%%A"
)
goto :EOF

:FIND_NODE
set "NODE_EXE="
for /f "delims=" %%P in ('where node.exe 2^>nul') do (
  if not defined NODE_EXE if exist "%%~P" set "NODE_EXE=%%~P"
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
if not exist "%~1\node.exe" goto :EOF
set "NODE_EXE=%~1\node.exe"
goto :EOF
