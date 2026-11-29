<#
.SYNOPSIS
  Устанавливает, проверяет и запускает нативный Windows CUDA-клиент Higgs Audio v3 Studio (4B)
  с локальным OpenAI-совместимым API (http://127.0.0.1:7077) для видео-скриптов репозитория.
#>
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'HiggsAudioV3Studio'),
  [string]$ReleaseTag = 'v0.3.0',
  [string]$ApiUrl = 'http://127.0.0.1:7077',
  [switch]$InstallOnly,
  [switch]$CheckApi,
  [switch]$Launch
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Show-GpuProfile {
  try {
    $gpu = & nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader 2>$null
    if ($gpu) {
      Write-Host "[GPU] Обнаружена карта: $gpu" -ForegroundColor Cyan
      if ($gpu -match '(\d+)\s*MiB') {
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
    $res | ConvertTo-Json -Compress
    return $true
  } catch {
    Write-Host "[API] Локальный сервер на $cleanUrl/health пока не запущен." -ForegroundColor Yellow
    return $false
  }
}

if ($CheckApi) {
  Show-GpuProfile
  $ok = Test-HiggsStudioApi -BaseUrl $ApiUrl
  if ($ok) { exit 0 } else { exit 1 }
}

Show-GpuProfile

$assetName = "Higgs.Audio.v3.Studio.$($ReleaseTag.TrimStart('v')).Portable.zip"
$downloadUrl = "https://github.com/Saganaki22/Higgs-Audio-v3-Studio/releases/download/$ReleaseTag/$assetName"

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$existingExe = Get-ChildItem -Path $InstallDir -Filter '*.exe' -Recurse -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -match 'Higgs.*Studio' } |
  Select-Object -First 1

if (-not $existingExe) {
  $zipPath = Join-Path $env:TEMP $assetName
  Write-Host "[Download] Скачиваю $downloadUrl ..." -ForegroundColor Cyan
  Invoke-WebRequest -Uri $downloadUrl -OutFile $zipPath -UseBasicParsing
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

Write-Host ""
Write-Host "=== Готово к запуску Higgs Audio v3 (4B) ===" -ForegroundColor Green
Write-Host "Путь к приложению: $($existingExe.FullName)"
Write-Host ""
Write-Host "Что сделать 1 раз в окне Higgs Audio v3 Studio:" -ForegroundColor Cyan
Write-Host "  1) Нажми 'Download Engine DLLs' (CUDA 13 движок C++)."
Write-Host "  2) Скачай модель 'higgs-q8_0' (или 'higgs-q6_k') -> нажми 'Load Engine' и 'Load Model'."
Write-Host "  3) Открой вкладку 'API' -> запусти локальный сервер на порту 7077 и скопируй ключ:"
Write-Host '     $env:HIGGS_API_KEY = "<ключ из вкладки API>"' -ForegroundColor White
Write-Host "     (по желанию для клонирования своего голоса: `$env:HIGGS_REF_AUDIO = 'C:\path\voice.wav')" -ForegroundColor DarkGray
Write-Host ""
Write-Host "После этого node scripts/render-showcase-8m-ru.mjs и node scripts/render-shorts-ru.mjs"
Write-Host "автоматически будут озвучивать всё локально через Higgs Audio v3 без лимитов!" -ForegroundColor Green

if ($Launch -and -not $InstallOnly) {
  Start-Process -FilePath $existingExe.FullName -WorkingDirectory $existingExe.DirectoryName
}
