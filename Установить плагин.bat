@echo off
chcp 65001 >nul
setlocal EnableExtensions
set "SCRIPT_DIR=%~dp0"
title Установка The Tunnel v4.10.0
cd /d "%SCRIPT_DIR%"

set "SILENT_MODE=0"
call :PARSE_ARGS %*
setlocal EnableDelayedExpansion

call :FIND_NODE
if not defined NODE_EXE (
  echo ====================================================================
  echo  Для работы плагина требуется Node.js ^(версия 22+ / LTS^).
  echo ====================================================================
  where winget >nul 2>nul
  if !ERRORLEVEL! EQU 0 (
    if "!SILENT_MODE!"=="1" (
      echo Автоматическая установка Node.js LTS через winget...
      winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements
      call :FIND_NODE
    ) else (
      choice /C YN /M "Установить Node.js LTS автоматически через winget прямо сейчас?"
      if !ERRORLEVEL! EQU 1 (
        winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
        call :FIND_NODE
      )
    )
  )
)

if not defined NODE_EXE (
  echo.
  echo [ОШИБКА] Node.js не найден. Скачайте LTS-версию с https://nodejs.org/
  echo и затем снова запустите этот файл.
  if "!SILENT_MODE!"=="0" pause
  exit /b 1
)

echo Запуск установщика The Tunnel...
"!NODE_EXE!" "!SCRIPT_DIR!install.js" %*
set "EXIT_CODE=!ERRORLEVEL!"
if !EXIT_CODE! NEQ 0 (
  echo.
  echo [ОШИБКА] Установка завершилась с кодом !EXIT_CODE!.
  if "!SILENT_MODE!"=="0" pause
  exit /b !EXIT_CODE!
)

echo.
if "!SILENT_MODE!"=="0" pause
exit /b 0

:PARSE_ARGS
if "%~1"=="" goto :EOF
if /I "%~1"=="--silent" set "SILENT_MODE=1"
if /I "%~1"=="/S" set "SILENT_MODE=1"
shift
goto :PARSE_ARGS

:FIND_NODE
set "NODE_EXE="
for /f "delims=" %%P in ('where node.exe 2^>nul') do (
  if not defined NODE_EXE if exist "%%~P" set "NODE_EXE=%%~P"
)
if defined NODE_EXE goto :EOF
for %%D in (
  "%ProgramFiles%\nodejs"
  "%ProgramFiles(x86)%\nodejs"
  "%LOCALAPPDATA%\Programs\nodejs"
  "%NVM_SYMLINK%"
  "%VOLTA_HOME%\bin"
  "%USERPROFILE%\scoop\apps\nodejs\current"
  "%USERPROFILE%\scoop\apps\nodejs-lts\current"
) do (
  if not defined NODE_EXE if not "%%~D"=="" if exist "%%~D\node.exe" (
    set "NODE_EXE=%%~D\node.exe"
    set "PATH=%%~D;!PATH!"
  )
)
goto :EOF
