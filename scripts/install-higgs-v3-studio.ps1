<#
.SYNOPSIS
  Устанавливает, проверяет и запускает нативный Windows CUDA-клиент Higgs Audio v3 Studio (4B)
  с локальным OpenAI-совместимым API (http://127.0.0.1:7077) для видео-скриптов репозитория.
#>
param(
  [string]$InstallDir = 'D:\HiggsAudioV3Studio',
  [string]$ReleaseTag = 'v0.3.0',
  [string]$ModelId = 'higgs-q8_0',
  [string]$ApiUrl = 'http://127.0.0.1:7077',
  [int]$Port = 7077,
  [switch]$InstallOnly,
  [switch]$DownloadAssets,
  [switch]$SetupServer,
  [switch]$StartServer,
  [switch]$Foreground,
  [switch]$StopServer,
  [switch]$CheckApi,
  [switch]$Launch
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

if (-not $PSBoundParameters.ContainsKey('ApiUrl')) {
  $ApiUrl = "http://127.0.0.1:$Port"
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ServerScript = Join-Path $ScriptDir 'higgs-studio-server.py'
$VenvDir = Join-Path $InstallDir '.venv'
$PidFile = Join-Path $InstallDir 'higgs-server.pid'
$LogOut = Join-Path $InstallDir 'higgs-server.out.log'
$LogErr = Join-Path $InstallDir 'higgs-server.err.log'
$ManifestUrl = 'https://huggingface.co/drbaph/Higgs-Audio-v3-Studio/resolve/main/manifest.json'

function Show-GpuProfile {
  try {
    $gpuLines = @(& nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader 2>$null | Where-Object { $_ -and "$_".Trim() })
    if ($gpuLines.Count -gt 0) {
      $primaryGpu = "$($gpuLines[0])".Trim()
      Write-Host "[GPU] Обнаружена карта: $primaryGpu" -ForegroundColor Cyan
      if ($primaryGpu -match '(\d+)\s*MiB') {
        $vramMb = [int]$Matches[1]
        if ($vramMb -ge 15000) {
          Write-Host "[GPU] 16 ГБ VRAM: оптимально ставить GGUF Q8_0 (~12 ГБ) или Q6_K (~10 ГБ)." -ForegroundColor Green
        } elseif ($vramMb -ge 11000) {
          Write-Host "[GPU] 12 ГБ VRAM: оптимально ставить GGUF Q6_K (~10 ГБ) или Q5_K (~9 ГБ)." -ForegroundColor Green
        } else {
          Write-Host "[GPU] Меньше 12 ГБ VRAM: выбирай GGUF Q4_K_M (~8 ГБ)." -ForegroundColor Yellow
        }
      }
    }
  } catch {
    Write-Host "[GPU] nvidia-smi не найден — проверь драйвер NVIDIA." -ForegroundColor Yellow
  }
}

function Test-HiggsStudioApi {
  param([string]$BaseUrl)
  $cleanUrl = $BaseUrl.TrimEnd('/')
  try {
    $res = Invoke-RestMethod -Uri "$cleanUrl/health" -TimeoutSec 3
    Write-Host "[API] Локальный сервер Higgs Audio v3 Studio отвечает на $cleanUrl/health" -ForegroundColor Green
    Write-Host ($res | ConvertTo-Json -Compress)
    return $true
  } catch {
    Write-Host "[API] Локальный сервер на $cleanUrl/health пока не запущен." -ForegroundColor Yellow
    return $false
  }
}

function Invoke-ResumableDownload {
  param(
    [string]$Url,
    [string]$OutFile,
    [string]$ExpectedSha256 = ''
  )
  $parentDir = Split-Path -Parent $OutFile
  New-Item -ItemType Directory -Force -Path $parentDir | Out-Null

  if ((Test-Path $OutFile) -and $ExpectedSha256) {
    $actual = (Get-FileHash -Path $OutFile -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -eq $ExpectedSha256.ToLowerInvariant()) {
      Write-Host "  [OK] $(Split-Path -Leaf $OutFile) (SHA-256 совпал)" -ForegroundColor DarkGreen
      return
    }
  }

  Write-Host "  [DL] $(Split-Path -Leaf $OutFile) ..." -ForegroundColor Cyan
  & curl.exe -fL --retry 4 --retry-delay 2 -C - -o $OutFile $Url
  if ($LASTEXITCODE -ne 0) {
    & curl.exe -fL --retry 4 --retry-delay 2 -o $OutFile $Url
    if ($LASTEXITCODE -ne 0) {
      throw "Ошибка скачивания $Url (exit $LASTEXITCODE)"
    }
  }

  if ($ExpectedSha256) {
    $actual = (Get-FileHash -Path $OutFile -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $ExpectedSha256.ToLowerInvariant()) {
      throw "SHA-256 не совпал для $OutFile (ожидалось $ExpectedSha256, получено $actual)"
    }
    Write-Host "  [OK] $(Split-Path -Leaf $OutFile) проверен" -ForegroundColor Green
  }
}

if ($StopServer) {
  if (Test-Path $PidFile) {
    $rawPid = Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1
    $savedPid = if ($null -ne $rawPid) { "$rawPid".Trim() } else { '' }
    if ($savedPid -match '^\d+$') {
      Stop-Process -Id ([int]$savedPid) -Force -ErrorAction SilentlyContinue
      Write-Host "[Server] Остановлен процесс PID=$savedPid" -ForegroundColor Yellow
    }
    Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
  } else {
    Write-Host "[Server] PID-файл не найден ($PidFile)" -ForegroundColor DarkGray
  }
  exit 0
}

if ($CheckApi) {
  Show-GpuProfile
  $ok = Test-HiggsStudioApi -BaseUrl $ApiUrl
  if ($ok) { exit 0 } else { exit 1 }
}

Show-GpuProfile

# Clean up any leftover C:\Users\...\AppData\Local\HiggsAudioV3Studio when installing to D:\
$legacyDir = Join-Path $env:LOCALAPPDATA 'HiggsAudioV3Studio'
$normInstallDir = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\', '/')
$normLegacyDir = [System.IO.Path]::GetFullPath($legacyDir).TrimEnd('\', '/')
if (($normInstallDir -ine $normLegacyDir) -and (Test-Path $legacyDir)) {
  Write-Host "[Clean] Удаляю старую копию с диска C ($legacyDir) ..." -ForegroundColor DarkYellow
  Remove-Item -Path $legacyDir -Recurse -Force -ErrorAction SilentlyContinue
}

$assetName = "Higgs.Audio.v3.Studio.$($ReleaseTag.TrimStart('v')).Portable.zip"
$downloadUrl = "https://github.com/Saganaki22/Higgs-Audio-v3-Studio/releases/download/$ReleaseTag/$assetName"

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$existingExe = Get-ChildItem -Path $InstallDir -Filter '*.exe' -Recurse -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -match 'Higgs.*Studio' } |
  Select-Object -First 1

if (-not $existingExe) {
  $zipPath = Join-Path $InstallDir $assetName
  Write-Host "[Download] Скачиваю $downloadUrl ..." -ForegroundColor Cyan
  Invoke-ResumableDownload -Url $downloadUrl -OutFile $zipPath
  Write-Host "[Extract] Распаковываю в $InstallDir ..." -ForegroundColor Cyan
  Expand-Archive -Path $zipPath -DestinationPath $InstallDir -Force
  Remove-Item -Path $zipPath -Force -ErrorAction SilentlyContinue
  $existingExe = Get-ChildItem -Path $InstallDir -Filter '*.exe' -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match 'Higgs.*Studio' } |
    Select-Object -First 1
} else {
  Write-Host "[Install] Уже установлено: $($existingExe.FullName)" -ForegroundColor Green
}

if (-not $existingExe) {
  throw "Не найден исполняемый файл Higgs Audio v3 Studio после распаковки в $InstallDir"
}

$StudioRoot = $existingExe.DirectoryName
$EngineDir = Join-Path $StudioRoot 'resources\engine'
$ModelsRoot = Join-Path $StudioRoot 'models'
$TargetModelDir = Join-Path $ModelsRoot $ModelId

function Resolve-SafeAssetPath {
  param(
    [Parameter(Mandatory = $true)][string]$BaseDir,
    [AllowEmptyString()][string]$RelName
  )
  if ([string]::IsNullOrWhiteSpace($RelName)) {
    throw "Недопустимое пустое имя файла ассета в manifest.json"
  }
  $trimmed = $RelName.Trim()
  if ($trimmed -match '[\x00-\x1f]') {
    throw "Недопустимые управляющие символы в имени ассета: '$RelName'"
  }
  if ($trimmed.StartsWith('\\') -or $trimmed.StartsWith('//')) {
    throw "Запрещён UNC-путь в имени ассета: '$RelName'"
  }
  if ($trimmed.Contains(':')) {
    throw "Запрещён спецификатор диска или ADS (':') в имени ассета: '$RelName'"
  }
  if ([System.IO.Path]::IsPathRooted($trimmed) -or $trimmed.StartsWith('\') -or $trimmed.StartsWith('/')) {
    throw "Запрещён абсолютный путь в имени ассета: '$RelName'"
  }
  $segments = $trimmed -split '[\\/]'
  foreach ($seg in $segments) {
    if ($seg -eq '..') {
      throw "Запрещён выход за пределы каталога ('..') в имени ассета: '$RelName'"
    }
  }
  $baseFull = [System.IO.Path]::GetFullPath($BaseDir).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
  $destFull = [System.IO.Path]::GetFullPath((Join-Path $BaseDir $trimmed))
  if (-not $destFull.StartsWith($baseFull, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Путь ассета '$RelName' выходит за пределы базового каталога '$BaseDir'"
  }
  return $destFull
}

if ($DownloadAssets) {
  Write-Host "[Manifest] Загружаю манифест весов и движка..." -ForegroundColor Cyan
  $manifest = Invoke-RestMethod -Uri $ManifestUrl -TimeoutSec 20
  $baseUrl = $manifest.base_url.TrimEnd('/')

  Write-Host "[Engine] Скачиваю CUDA 13 DLL-движок в $EngineDir ..." -ForegroundColor Cyan
  foreach ($f in $manifest.engine.package_files) {
    $fileUrl = "$baseUrl/$($f.file)"
    $destPath = Resolve-SafeAssetPath -BaseDir $EngineDir -RelName $f.filename
    Invoke-ResumableDownload -Url $fileUrl -OutFile $destPath -ExpectedSha256 $f.sha256
  }

  $modelSpec = $manifest.models | Where-Object { $_.id -eq $ModelId } | Select-Object -First 1
  if (-not $modelSpec) {
    throw "Модель '$ModelId' не найдена в manifest.json"
  }
  Write-Host "[Model] Скачиваю модель $($modelSpec.name) в $TargetModelDir ..." -ForegroundColor Cyan
  foreach ($f in $modelSpec.package_files) {
    $fileUrl = "$baseUrl/$($f.file)"
    $destPath = Resolve-SafeAssetPath -BaseDir $TargetModelDir -RelName $f.filename
    Invoke-ResumableDownload -Url $fileUrl -OutFile $destPath -ExpectedSha256 $f.sha256
  }
}

$startApiUrl = "http://127.0.0.1:$Port"
$serverAlreadyRunning = $false
if ($StartServer) {
  $serverAlreadyRunning = Test-HiggsStudioApi -BaseUrl $startApiUrl
}

if ($SetupServer -or ($StartServer -and -not $serverAlreadyRunning)) {
  $VenvPy = Join-Path $VenvDir 'Scripts\python.exe'
  $depsReady = $false
  if (-not $SetupServer -and (Test-Path $VenvPy)) {
    $prevEap = $ErrorActionPreference
    try {
      $ErrorActionPreference = 'Continue'
      $global:LASTEXITCODE = 0
      & $VenvPy -c "import fastapi, uvicorn, pydantic" 2>$null
      if ($LASTEXITCODE -eq 0) {
        $depsReady = $true
      }
    } catch {
      $depsReady = $false
    } finally {
      $ErrorActionPreference = $prevEap
    }
  }
  if (-not $depsReady) {
    $uvCache = Join-Path $InstallDir '.uv-cache'
    New-Item -ItemType Directory -Force -Path $uvCache | Out-Null
    $env:UV_CACHE_DIR = $uvCache
    if (-not (Test-Path $VenvPy)) {
      Write-Host "[uv] Создаю изолированное окружение в $VenvDir ..." -ForegroundColor Cyan
      & uv venv --python 3.11 $VenvDir
      if ($LASTEXITCODE -ne 0) {
        & uv venv $VenvDir
        if ($LASTEXITCODE -ne 0) { throw "Не удалось создать uv venv в $VenvDir" }
      }
    }
    Write-Host "[uv] Проверяю/ставлю fastapi, uvicorn, pydantic ..." -ForegroundColor Cyan
    & uv pip install --python $VenvPy fastapi uvicorn pydantic
    if ($LASTEXITCODE -ne 0) { throw "Ошибка установки зависимостей сервера" }
  }
}

if ($StartServer) {
  if ($serverAlreadyRunning) {
    Write-Host "[Server] Сервер уже запущен и отвечает на $startApiUrl" -ForegroundColor Green
  } else {
    $VenvPy = Join-Path $VenvDir 'Scripts\python.exe'
    if (-not (Test-Path $VenvPy)) { throw "Не найден Python окружения: $VenvPy" }
    if (-not (Test-Path $ServerScript)) { throw "Не найден скрипт сервера: $ServerScript" }

    $env:HIGGS_STUDIO_DIR = $StudioRoot
    $env:HIGGS_ENGINE_DIR = $EngineDir
    $env:HIGGS_MODEL_NAME = $ModelId
    $env:HIGGS_MODEL_DIR = $TargetModelDir
    $env:HIGGS_WEIGHT_TYPE = $ModelId -replace '^higgs-', ''
    $env:HIGGS_PORT = [string]$Port

    if ($Foreground) {
      Write-Host "[Server] Запускаю локальный CUDA-сервер Higgs Audio v3 на http://127.0.0.1:$Port (foreground)..." -ForegroundColor Cyan
      & $VenvPy $ServerScript
      exit $LASTEXITCODE
    }

    Write-Host "[Server] Запускаю локальный CUDA-сервер Higgs Audio v3 на http://127.0.0.1:$Port ..." -ForegroundColor Cyan
    $proc = Start-Process -FilePath $VenvPy -ArgumentList @("`"$ServerScript`"") -WorkingDirectory $StudioRoot -RedirectStandardOutput $LogOut -RedirectStandardError $LogErr -WindowStyle Hidden -PassThru
    Set-Content -Path $PidFile -Value $proc.Id -Encoding ascii

    $ready = $false
    for ($i = 0; $i -lt 90; $i++) {
      Start-Sleep -Seconds 2
      if ($proc.HasExited) {
        $errTail = (Get-Content $LogErr -ErrorAction SilentlyContinue | Select-Object -Last 30) -join "`n"
        throw "Сервер завершился при старте (exit=$($proc.ExitCode)):`n$errTail"
      }
      try {
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2
        if ($h.loaded -eq $true) {
          Write-Host "[Server] Готово! Модель загружена в VRAM: $($h.model)" -ForegroundColor Green
          $ready = $true
          break
        }
      } catch {}
    }
    if (-not $ready) {
      if ($proc -and -not $proc.HasExited) {
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
      }
      Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
      $errTail = (Get-Content $LogErr -ErrorAction SilentlyContinue | Select-Object -Last 30) -join "`n"
      throw "Таймаут ожидания загрузки модели в VRAM:`n$errTail"
    }
  }
}

if ($Launch -and -not $InstallOnly) {
  Start-Process -FilePath $existingExe.FullName -WorkingDirectory $existingExe.DirectoryName
}
