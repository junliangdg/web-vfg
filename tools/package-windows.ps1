param(
    [string]$Python = 'python',
    [string]$Build = 'build/release-windows',
    [string]$Output = 'build/releases'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$Build = [IO.Path]::GetFullPath($Build, $root)
$Output = [IO.Path]::GetFullPath($Output, $root)
$nvencCommit = 'e844e5b26f46bb77479f063029595293aa8f812d'

function Run([string]$Command, [Parameter(ValueFromRemainingArguments)][string[]]$Parameters) {
    & $Command @Parameters
    if ($LASTEXITCODE) { throw "$Command exited with code $LASTEXITCODE." }
}

function Fetch([string]$Url, [string]$Path) {
    Run $Python '-c' 'from urllib.request import urlretrieve; import sys; urlretrieve(sys.argv[1], sys.argv[2])' $Url $Path
}

Run $Python '-c' 'import sys; assert sys.version_info >= (3,11), "Use Python 3.11 or later to prepare the SDK files"'
$nvenc = Join-Path $Build 'nvenc'
$nvencInclude = Join-Path $nvenc 'include'
New-Item -ItemType Directory -Force -Path $nvencInclude, $Output | Out-Null
Fetch "https://raw.githubusercontent.com/FFmpeg/nv-codec-headers/$nvencCommit/include/ffnvcodec/nvEncodeAPI.h" (Join-Path $nvencInclude 'nvEncodeAPI.h')
Run 'cmake' '-S' $root '-B' $Build '-A' 'x64' "-DNVENC_ROOT=$nvenc" '-DWEBVFG_PACKAGE=ON' '-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded'
Run 'cmake' '--build' $Build '--config' 'Release' '--target' 'vfg-frames' 'webvfg-native-host'

$stageRoot = (Get-Item -LiteralPath $Build).FullName
$stage = Join-Path $stageRoot ('package-' + [Guid]::NewGuid().ToString('N'))
try {
    $runtime = Join-Path $stage 'runtime'
    $extension = Join-Path $stage 'chrome-extension'
    Run 'cmake' '--install' $Build '--config' 'Release' '--prefix' $stage
    $manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $extension 'manifest.json') | ConvertFrom-Json
    if ($manifest.default_locale -cne 'en') { throw 'The extension must use English as its default locale.' }
    $version = $manifest.version
    foreach ($name in 'webvfg-native-host.exe', 'vfg-frames.exe') {
        $nativeVersion = (Get-Item -LiteralPath (Join-Path $stage "build/native-player/Release/$name")).VersionInfo
        if ($nativeVersion.FileVersion -cne $version -or $nativeVersion.ProductVersion -cne $version) {
            throw "Version mismatch: $name must match Chrome extension version $version."
        }
    }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'install-native-host.ps1') -Destination $runtime
    Run $Python (Join-Path $PSScriptRoot 'install-vfg-runtime.py') (Join-Path $stage 'build/sdk-cache/nvvfx/libs')
    $installer = Join-Path $stage 'Install-Web-VFG.cmd'
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Install-Web-VFG.cmd') -Destination $installer
    Copy-Item -LiteralPath (Join-Path $root 'docs/windows-package.md') -Destination (Join-Path $stage 'README.md')

    $name = "web-vfg-$version-windows-x64.zip"
    $package = Join-Path $Output $name
    $archive = Join-Path $stage $name
    Compress-Archive -LiteralPath $installer, (Join-Path $stage 'README.md'), $extension, $runtime, (Join-Path $stage 'build') -DestinationPath $archive
    $zip = [IO.Compression.ZipFile]::OpenRead($archive)
    try {
        foreach ($locale in 'en', 'zh_CN') {
            $entry = $zip.GetEntry("chrome-extension/_locales/$locale/messages.json")
            if (!$entry -or !$entry.Length) { throw "Missing packaged Chrome locale: $locale" }
        }
    } finally {
        $zip.Dispose()
    }
    $sha256 = (Get-FileHash -LiteralPath $archive).Hash.ToLowerInvariant()
    Move-Item -LiteralPath $archive -Destination $package -Force
    Set-Content -LiteralPath (Join-Path $Output "$name.sha256") -Value "$sha256  $name" -Encoding ascii
    Write-Output $package
} finally {
    $resolvedStage = (Resolve-Path -LiteralPath $stage -ErrorAction SilentlyContinue).Path
    if ($resolvedStage -and [IO.Path]::GetDirectoryName($resolvedStage) -eq $stageRoot) {
        Remove-Item -LiteralPath $resolvedStage -Recurse -Force
    }
}
