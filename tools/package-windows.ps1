param(
    [string]$Build = 'build/release-windows',
    [string]$Output = 'build/releases'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$Build = [IO.Path]::GetFullPath($Build, $root)
$Output = [IO.Path]::GetFullPath($Output, $root)

function Run([string]$Command, [Parameter(ValueFromRemainingArguments)][string[]]$Parameters) {
    & $Command @Parameters
    if ($LASTEXITCODE) { throw "$Command exited with code $LASTEXITCODE." }
}

New-Item -ItemType Directory -Force -Path $Output | Out-Null
Run 'cmake' '-S' $root '-B' $Build '-A' 'x64' '-DNVENC_ROOT:PATH=' '-DWEBVFG_PACKAGE=ON' '-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded'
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
    Run 'cmake' "-DVFX_RUNTIME_DIR=$(Join-Path $stage 'build/sdk-cache/nvvfx')" '-P' (Join-Path $root 'cmake/PrepareVfx.cmake')
    $installer = Join-Path $stage 'Install-Web-VFG.cmd'
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Install-Web-VFG.cmd') -Destination $installer
    $projectLicense = Join-Path $stage 'LICENSE'
    Copy-Item -LiteralPath (Join-Path $root 'LICENSE') -Destination $projectLicense
    $guideLinks = @{ 'README.md' = 'README.zh-CN.md'; 'README.zh-CN.md' = 'README.md' }
    $guides = foreach ($guide in $guideLinks.Keys) {
        Copy-Item -LiteralPath (Join-Path $root "docs/windows-package/$guide") -Destination $stage
        Join-Path $stage $guide
    }

    $name = "web-vfg-$version-windows-x64.zip"
    $package = Join-Path $Output $name
    $archive = Join-Path $stage $name
    $packagePaths = @($installer, $extension, $runtime, (Join-Path $stage 'build'), $projectLicense) + $guides
    Compress-Archive -LiteralPath $packagePaths -DestinationPath $archive
    $zip = [IO.Compression.ZipFile]::OpenRead($archive)
    try {
        $licenseEntry = $zip.GetEntry('LICENSE')
        if (!$licenseEntry -or !$licenseEntry.Length) { throw 'Missing or empty packaged Web VFG LICENSE.' }
        foreach ($locale in 'en', 'zh_CN') {
            $entry = $zip.GetEntry("chrome-extension/_locales/$locale/messages.json")
            if (!$entry -or !$entry.Length) { throw "Missing packaged Chrome locale: $locale" }
        }
        foreach ($guide in $guideLinks.Keys) {
            $entry = $zip.GetEntry($guide)
            if (!$entry -or !$entry.Length) { throw "Missing packaged installation guide: $guide" }
            $reader = [IO.StreamReader]::new($entry.Open())
            try { $text = $reader.ReadToEnd() } finally { $reader.Dispose() }
            $target = $guideLinks[$guide]
            if ($text -cnotmatch "\[[^\]\r\n]+\]\($([regex]::Escape($target))\)") {
                throw "Missing relative language link from $guide to $target."
            }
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
