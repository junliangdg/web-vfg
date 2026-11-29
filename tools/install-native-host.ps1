param(
    [string]$Launcher = 'build/native-player/Release/webvfg-native-host.exe',
    [switch]$OpenChrome,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$hostName = 'com.webvfg.frames'
$registryPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName"
$manifestPath = Join-Path $root "build/$hostName.json"

if ($Uninstall) {
    if ((Test-Path -LiteralPath $registryPath) -and
        (Get-Item -LiteralPath $registryPath).GetValue('') -eq $manifestPath) {
        Remove-Item -LiteralPath $registryPath
    }
    return
}

$launcherCandidate = if ([IO.Path]::IsPathRooted($Launcher)) { $Launcher } else { Join-Path $root $Launcher }
$launcherPath = (Resolve-Path -LiteralPath $launcherCandidate).Path
$packaged = Test-Path -LiteralPath (Join-Path $root 'Install-Web-VFG.cmd') -PathType Leaf
if ($packaged) {
    $vfx = Join-Path $root 'build/sdk-cache/nvvfx'
    $licenses = Join-Path $vfx 'licenses'
    foreach ($file in @(
        (Join-Path $root 'build/native-player/Release/vfg-frames.exe')
        (Join-Path $vfx 'libs/cudart64_12.dll')
        (Join-Path $vfx 'libs/NVCVImage.dll')
        (Join-Path $vfx 'libs/NVVideoEffects.dll')
        (Join-Path $vfx 'libs/nvVFXVideoFrameGeneration.dll')
        (Join-Path $vfx 'libs/nvngxruntime.dll')
        (Join-Path $licenses 'NVIDIA-Software-License-Agreement-2025.05.05.pdf')
        (Join-Path $licenses 'product-specific-terms-for-nvidia-ai-products-2025.05.05.pdf')
    )) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) {
            throw "Missing packaged file: $file. Extract the complete Web VFG ZIP and rerun setup."
        }
    }
    Write-Host 'Review the NVIDIA Software License Agreement and the Product-Specific Terms for NVIDIA AI Products:'
    Write-Host $licenses
    if ((Read-Host 'Enter ACCEPT to agree to these terms for the bundled NVIDIA software') -cne 'ACCEPT') {
        throw 'The NVIDIA license terms were not accepted. Web VFG setup was cancelled.'
    }
}
$extensionDir = if ($packaged) { Join-Path $root 'chrome-extension' } else { Join-Path $root 'build/native-player/chrome-extension' }
$extensionManifest = Join-Path $extensionDir 'manifest.json'
if (!$packaged -and !(Test-Path -LiteralPath $extensionManifest -PathType Leaf)) {
    throw 'Generate the development extension first with cmake --preset windows-dev.'
}
$extension = Get-Content -Raw -Encoding UTF8 -LiteralPath $extensionManifest | ConvertFrom-Json
$digest = [Security.Cryptography.SHA256]::Create()
try {
    $bytes = $digest.ComputeHash([Convert]::FromBase64String($extension.key))
} finally {
    $digest.Dispose()
}
$extensionId = -join ($bytes[0..15] | ForEach-Object { [char](97 + ($_ -shr 4)); [char](97 + ($_ -band 15)) })
$utf8 = [Text.UTF8Encoding]::new($false)
$configuration = [IO.Path]::ChangeExtension($launcherPath, '.txt')
[IO.File]::WriteAllLines($configuration, @($root, "chrome-extension://$extensionId"), $utf8)
$manifest = @{
    name = $hostName
    description = 'Web VFG local frame backend'
    path = $launcherPath
    type = 'stdio'
    allowed_origins = @("chrome-extension://$extensionId/")
} | ConvertTo-Json
[IO.File]::WriteAllText($manifestPath, $manifest, $utf8)
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Software\Google\Chrome\NativeMessagingHosts\$hostName")
try {
    $key.SetValue('', $manifestPath)
} finally {
    $key.Dispose()
}
Write-Output "Web VFG native host registered for $extensionId."
if ($OpenChrome) {
    Write-Output 'In Chrome, enable Developer mode and load this folder as an unpacked extension:'
    Write-Output $extensionDir
    $chrome = foreach ($registry in 'HKCU:', 'HKLM:') {
        $app = Get-Item -LiteralPath "$registry\Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe" -ErrorAction SilentlyContinue
        if ($app) { $app.GetValue('') }
    }
    $chromePath = @($chrome) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
    if ($chromePath) {
        Start-Process -FilePath $chromePath -ArgumentList 'chrome://extensions'
    } else {
        Write-Output 'Open chrome://extensions in Google Chrome.'
    }
}
