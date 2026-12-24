# Use the local dependency cache and the existing development extension ID.
param([switch]$Baseline, [ValidatePattern('^[a-zA-Z0-9_-]+$')][string]$Directory='midpoint')
$ErrorActionPreference = 'Stop'
$root = "build/$Directory"
if (Test-Path -LiteralPath $root) { throw "Use a new build directory" }
$cache = (Resolve-Path 'build/sdk-cache').Path
$bin = "$root/build/native-player"
$libs = 'build/sdk-cache/nvvfx/libs'
New-Item -ItemType Directory -Path "$root/$libs" | Out-Null
git archive --format=zip "--output=$root/historical.zip" 264b902 src cmake chrome-extension tools CMakeLists.txt
if ($LASTEXITCODE) { throw 'Historical source 264b902 is required' }
Expand-Archive -LiteralPath "$root/historical.zip" -DestinationPath $root
if (!$Baseline) {
  git apply "--directory=$root" tools/midpoint-study/host.patch
  if ($LASTEXITCODE) { throw 'Patch does not match this checkout' }
}
Copy-Item -Path "$cache/nvidia_cuda_nvrtc_cu12-*.whl" -Destination "$root/build/sdk-cache"
foreach ($dll in 'cudart64_12','NVCVImage','nvngxruntime','nvVFXVideoFrameGeneration','NVVideoEffects') {
  Copy-Item -LiteralPath "$libs/$dll.dll" -Destination "$root/$libs"
}
cmake -S $root -B $bin -G 'Visual Studio 18 2026' -A x64 -DWEBVFG_FRAME_STAGE_CHECK=ON -DWEBVFG_PREPARE_VFX_RUNTIME=OFF "-DNVENC_ROOT=$cache/nvenc" "-DBOOST_ROOT=$cache/boost_1_89_0"
if ($LASTEXITCODE) { throw 'Configure failed' }
cmake --build $bin --config Release --target webvfg-native-host vfg-frames
if ($LASTEXITCODE) { throw 'Build failed' }
@((Resolve-Path $root).Path,(Get-Content build/native-player/Release/webvfg-native-host.txt)[1]) |
  Set-Content -LiteralPath "$bin/Release/webvfg-native-host.txt" -Encoding utf8NoBOM
