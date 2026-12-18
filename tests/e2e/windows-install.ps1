# Windows 安装包检查（CI 用）：
#   -Action install   （可选）先装旧版，再静默安装新版，检查卸载列表只有一个 Glyph、版本号正确，输出已安装的主程序路径
#   -Action launch    启动已安装的主程序，确认进程持续运行、WebView2 界面进程已启动，然后关闭
#   -Action uninstall 静默卸载，检查程序被移除，而用户的书（文档\GlyphBooks）和写作统计数据都还在
param(
  [Parameter(Mandatory)] [ValidateSet('install', 'launch', 'uninstall')] [string]$Action,
  [string]$Setup = '',
  [string]$OldSetup = '',
  [string]$ExpectVersion = ''
)
$ErrorActionPreference = 'Stop'

function Get-GlyphEntries {
  $roots = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
           'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
           'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
  @(Get-ChildItem $roots -ErrorAction SilentlyContinue |
    Get-ItemProperty -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -eq 'Glyph' })
}

function Get-UninstallerPath($entry) {
  ($entry.UninstallString -replace '^\s*"([^"]+)".*$', '$1').Trim()
}

function Get-MainExe($entry) {
  $dir = if ($entry.InstallLocation) { $entry.InstallLocation.Trim('"') } else { Split-Path (Get-UninstallerPath $entry) }
  Get-ChildItem $dir -Filter *.exe | Where-Object { $_.Name -notmatch 'uninstall' } | Select-Object -First 1
}

function Install-Silently($exe) {
  Write-Host "静默安装：$exe"
  $p = Start-Process $exe -ArgumentList '/S' -Wait -PassThru
  if ($p.ExitCode -ne 0) { throw "安装程序退出码 $($p.ExitCode)：$exe" }
}

$books = Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Documents\GlyphBooks'
$appData = Join-Path $env:APPDATA 'com.sean.glyph'

if ($Action -eq 'install') {
  if ($OldSetup) {
    Install-Silently $OldSetup
    $old = Get-GlyphEntries
    if ($old.Count -ne 1) { throw "旧版安装后卸载列表里有 $($old.Count) 个 Glyph" }
    $oldExe = Get-MainExe $old[0]
    Write-Host "旧版已安装：$($old[0].DisplayVersion) → $($oldExe.FullName)"
    # 旧版留下的用户数据：升级后必须原样保留
    New-Item -ItemType Directory -Force (Join-Path $books '升级前的书') | Out-Null
    Set-Content -Encoding utf8NoBOM (Join-Path $books '升级前的书\第一章.md') "# 第一章`n`n升级前写的内容，，。"
  }

  Install-Silently $Setup
  $entries = Get-GlyphEntries
  if ($entries.Count -ne 1) { throw "安装后卸载列表里有 $($entries.Count) 个 Glyph（应为 1 个，升级不应产生重复安装）" }
  $e = $entries[0]
  if ($ExpectVersion -and $e.DisplayVersion -ne $ExpectVersion) { throw "安装后版本为 $($e.DisplayVersion)，期望 $ExpectVersion" }
  $exe = Get-MainExe $e
  if (-not $exe) { throw '安装目录里找不到主程序' }
  Write-Host "已安装 $($e.DisplayVersion)：$($exe.FullName)（文件版本 $($exe.VersionInfo.ProductVersion)）"
  if ($ExpectVersion -and -not $exe.VersionInfo.ProductVersion.StartsWith($ExpectVersion)) {
    throw "主程序文件版本 $($exe.VersionInfo.ProductVersion) 与期望 $ExpectVersion 不符"
  }
  if ($OldSetup) {
    $kept = Get-Content -Raw -Encoding utf8 (Join-Path $books '升级前的书\第一章.md')
    if ($kept -notmatch '升级前写的内容') { throw '升级后旧版的书内容丢失' }
    Write-Host '升级后旧版的书仍在，内容完整'
  }
  "GLYPH_EXE=$($exe.FullName)" >> $env:GITHUB_ENV
}

if ($Action -eq 'launch') {
  $entries = Get-GlyphEntries
  if ($entries.Count -ne 1) { throw "卸载列表里有 $($entries.Count) 个 Glyph" }
  $exe = Get-MainExe $entries[0]
  $p = Start-Process $exe.FullName -PassThru
  Start-Sleep 12
  if ($p.HasExited) { throw "程序启动后退出了，退出码 $($p.ExitCode)" }
  $views = @(Get-CimInstance Win32_Process -Filter "name='msedgewebview2.exe'" |
    Where-Object { $_.CommandLine -match "--webview-exe-name=$([regex]::Escape($exe.Name))" })
  if ($views.Count -eq 0) { throw '程序在运行，但没有启动 WebView2 界面进程' }
  $p.Refresh()
  Write-Host "已安装的程序正常运行：窗口标题「$($p.MainWindowTitle)」，WebView2 进程 $($views.Count) 个"
  if ($p.MainWindowTitle -ne 'Glyph') { throw "窗口标题应为 Glyph，实际为「$($p.MainWindowTitle)」" }
  Stop-Process $p.Id -Force
  Start-Sleep 3
  Get-Process msedgewebview2 -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
}

if ($Action -eq 'uninstall') {
  $entries = Get-GlyphEntries
  if ($entries.Count -ne 1) { throw "卸载前卸载列表里有 $($entries.Count) 个 Glyph" }
  $exe = Get-MainExe $entries[0]
  $uninstaller = Get-UninstallerPath $entries[0]
  $bookCount = @(Get-ChildItem $books -Directory).Count
  $hadLogs = Test-Path (Join-Path $appData 'writing_logs.json')
  Write-Host "卸载前：$bookCount 本书；写作统计文件存在：$hadLogs"

  Start-Process $uninstaller -ArgumentList '/S' -Wait | Out-Null
  # NSIS 卸载程序会把自己复制到临时目录再运行，等主程序真的被删掉
  $deadline = (Get-Date).AddSeconds(60)
  while ((Test-Path $exe.FullName) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  if (Test-Path $exe.FullName) { throw "卸载后主程序仍在：$($exe.FullName)" }
  if ((Get-GlyphEntries).Count -ne 0) { throw '卸载后卸载列表里仍有 Glyph' }

  $after = @(Get-ChildItem $books -Directory).Count
  if ($after -ne $bookCount) { throw "卸载删掉了用户的书：卸载前 $bookCount 本，卸载后 $after 本" }
  if ($hadLogs -and -not (Test-Path (Join-Path $appData 'writing_logs.json'))) { throw '静默卸载删掉了写作统计数据' }
  Write-Host "卸载完成：程序已移除；$after 本书与写作统计数据都保留"
}
