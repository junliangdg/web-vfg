param(
    [string]$Python = 'python',
    [string]$Launcher = 'build/native-player/Release/webvfg-native-host.exe',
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
$pythonPath = (& $Python -c 'import sys; print(sys.executable)').Trim()
if ($LASTEXITCODE -or !(Test-Path -LiteralPath $pythonPath -PathType Leaf)) {
    throw 'Python 3.11+ is required.'
}
& $pythonPath -c 'import sys; assert sys.version_info >= (3, 11); sys.path.append(sys.argv[1]); import aiohttp' (Join-Path $root 'build/webgpu-deps')
if ($LASTEXITCODE) { throw 'Install aiohttp for the selected Python before registering Web VFG.' }

$extension = Get-Content -Raw -LiteralPath (Join-Path $root 'chrome-extension/manifest.json') | ConvertFrom-Json
$digest = [Security.Cryptography.SHA256]::Create()
try {
    $bytes = $digest.ComputeHash([Convert]::FromBase64String($extension.key))
} finally {
    $digest.Dispose()
}
$extensionId = -join ($bytes[0..15] | ForEach-Object { [char](97 + ($_ -shr 4)); [char](97 + ($_ -band 15)) })
$utf8 = [Text.UTF8Encoding]::new($false)
$configuration = [IO.Path]::ChangeExtension($launcherPath, '.txt')
[IO.File]::WriteAllLines($configuration, @($pythonPath, (Join-Path $root 'tools/webgpu-backend.py')), $utf8)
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
