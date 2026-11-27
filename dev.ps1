$ErrorActionPreference = "Stop"

$mingwBin = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\BrechtSanders.WinLibs.POSIX.MSVCRT*" -Recurse -Filter "gcc.exe" -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty DirectoryName

if (-not $mingwBin) {
    $gccCmd = Get-Command gcc.exe -ErrorAction SilentlyContinue
    if ($gccCmd) { $mingwBin = Split-Path $gccCmd.Source }
}

if (-not $mingwBin) {
    Write-Error "未找到 MinGW-w64 (gcc.exe)，请确认已安装 BrechtSanders.WinLibs.POSIX.MSVCRT。"
}

$env:PATH = "$env:USERPROFILE\.cargo\bin;$mingwBin;$env:PATH"

# Ensure WebView2Loader.dll is next to target/debug/ferrodb.exe if target exists
$debugDir = Join-Path $PSScriptRoot "src-tauri\target\debug"
$dllDest = Join-Path $debugDir "WebView2Loader.dll"
if ((Test-Path $debugDir) -and -not (Test-Path $dllDest)) {
    $dllSrc = Get-ChildItem (Join-Path $PSScriptRoot "src-tauri\target"), "$env:USERPROFILE\.cargo\registry" -Recurse -Filter "WebView2Loader.dll" -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -notmatch '\\x86\\' -and $_.FullName -notmatch 'arm64' } |
        Select-Object -First 1
    if ($dllSrc) {
        Copy-Item $dllSrc.FullName $dllDest -Force
    }
}

Set-Location $PSScriptRoot
npm.cmd run tauri dev
