param([switch]$PlainHost)
$ErrorActionPreference = 'Stop'
$root = 'build/midpoint/reference'
$cache = (Resolve-Path 'build/sdk-cache').Path
$bin = "$root/build/native-player"
if ($PlainHost) { $bin = "$root/build/plain-host" }
$libs = 'build/sdk-cache/nvvfx/libs'
New-Item -ItemType Directory -Path "$root/$libs" -Force | Out-Null
Copy-Item -Path "$cache/nvidia_cuda_nvrtc_cu12-*.whl" -Destination "$root/build/sdk-cache"
foreach ($dll in 'cudart64_12','NVCVImage','nvngxruntime','nvVFXVideoFrameGeneration','NVVideoEffects') {
  Copy-Item -LiteralPath "$libs/$dll.dll" -Destination "$root/$libs"
}
$study = if ($PlainHost) { 'OFF' } else { 'ON' }
cmake -S $root -B $bin -G 'Visual Studio 18 2026' -A x64 "-DWEBVFG_HOST_BUFFER_STUDY=$study" -DWEBVFG_PREPARE_VFX_RUNTIME=OFF "-DNVENC_ROOT=$cache/nvenc" "-DBOOST_ROOT=$cache/boost_1_89_0"
if ($LASTEXITCODE) { throw 'Configure failed' }
$targets = @('webvfg-native-host')
if (!$PlainHost) { $targets += 'vfg-frames' }
cmake --build $bin --config Release --target $targets
if ($LASTEXITCODE) { throw 'Build failed' }
@((Resolve-Path $root).Path,(Get-Content build/native-player/Release/webvfg-native-host.txt)[1]) |
  Set-Content -LiteralPath "$bin/Release/webvfg-native-host.txt" -Encoding utf8NoBOM
