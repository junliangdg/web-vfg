param([string]$Baseline='build/midpoint-base',
      [ValidatePattern('^[a-zA-Z0-9_-]+$')][string]$Name='replay')
$ErrorActionPreference = 'Stop'
$env:WEBVFG_TEST_UPLOAD = 'registered'
$env:WEBVFG_REPLAY_REUSE_INPUT = '1'
$env:WEBVFG_REPLAY_PAGE_CREDITS = '1'
$env:WEBVFG_REPLAY_SEPARATE_RECEIVER = '1'
$ffmpeg = 'build/sdk-cache/ffmpeg/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe'
$sample = 'build/midpoint/segment.nv12'
if (!(Test-Path -LiteralPath $sample)) {
  & $ffmpeg -hide_banner -loglevel error -ss 9.5 -i build/4K30FPS.mp4 -map 0:v:0 -an -frames:v 144 -pix_fmt nv12 -f rawvideo -n $sample
  if ($LASTEXITCODE) { throw 'Sample extraction failed' }
}
if ((Get-Item $sample).Length -ne 12441600*144) { throw 'Invalid segment' }
$i = 0
foreach ($side in 'A','B','B','A') {
  $i++
  $root = if ($side -eq 'A') { $Baseline } else { 'build/midpoint' }
  $script = "$root/tools/measure-frame-stages.mjs"
  $out = "build/midpoint/$Name$i$side"
  if (Test-Path -LiteralPath $out) { throw 'Run already exists' }
  $extra = @()
  if ($i -le 2) { $extra += $ffmpeg }
  node $script "$root/build/native-player/Release/webvfg-native-host.exe" $sample $out 2160 144 @extra *> "$out.log"
  if ($LASTEXITCODE) { Get-Content "$out.log" -Tail 15; throw "Failed $out" }
}
$control = Get-Content -Raw "build/midpoint/$($Name)1A/summary.json" | ConvertFrom-Json
$study = Get-Content -Raw "build/midpoint/$($Name)2B/summary.json" | ConvertFrom-Json
if ($control.sha256 -ne $study.sha256) { throw 'Input mismatch' }
for ($i = 0; $i -lt 16; $i++) {
  if ($control.pixels.hashes[2*$i+1] -ne $study.pixels.hashes[$i]) { throw "Pixel mismatch at $i" }
}
