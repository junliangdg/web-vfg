param([Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9_-]+$')][string]$Name,
      [ValidatePattern('^[ABCDEFJKMNPRTUVW]+$')][string]$Order='AUUA',
      [ValidateSet('4K30FPS','direct-ws-1440p30','4K60FPS','web-vfg-1080p60-audio','diagnose-720-1218/720p60')][string]$Sample='4K30FPS',
      [switch]$Recovery, [switch]$Compatibility, [switch]$PauseTrace, [switch]$LightTrace, [switch]$MediaOnly,
      [switch]$GapReference, [switch]$GapRecovery, [switch]$GapConfirm)
$ErrorActionPreference = 'Stop'
if ($GapConfirm) {
  if ($Order -cne 'RJJR' -or $GapRecovery) { throw 'Use RJJR to confirm reference continuity' }
  $GapReference = $true
}
if ($GapRecovery) {
  if ($Order -cne 'R') { throw 'Use R for the targeted recovery trace' }
  $GapReference = $true
}
if ($GapReference -and ($Recovery -or $Compatibility -or $LightTrace -or $MediaOnly -or $PauseTrace -or $Order -cnotmatch '^[JVRW]+$' -or $Sample -ne '4K60FPS')) {
  throw 'Use J, R, V or W and 4K60FPS for gap reference studies'
}
if (!$GapReference -and $Order -match '[RW]') { throw 'Use -GapReference for R and W' }
if ($MediaOnly -and ($Recovery -or $Compatibility -or $LightTrace -or $PauseTrace -or $Order -cne 'VJJV' -or $Sample -ne '4K60FPS')) {
  throw 'Use -Order VJJV -Sample 4K60FPS for the production Host confirmation'
}
if ($LightTrace -and ($Recovery -or $Compatibility -or $PauseTrace -or $Order -cne 'JVVJ' -or $Sample -ne '4K60FPS')) {
  throw 'Use -Order JVVJ -Sample 4K60FPS for the lightweight study'
}
if (!$LightTrace -and !$MediaOnly -and !$GapReference -and $Order.Contains('V')) { throw 'Use a transfer study for V' }
if ($PauseTrace -and ($Recovery -or $Compatibility -or $Order -ne 'J' -or $Sample -ne '4K60FPS')) {
  throw 'Use -Order J -Sample 4K60FPS for one combined pause trace'
}
if (($Recovery -or $Compatibility) -and ($Order -notmatch '^[CDEPU]$' -or ($Recovery -and $Compatibility))) {
  throw 'Use a single C, D, E, P or U run for recovery or compatibility'
}
$env:WEBVFG_BENCH_STRICT_CSP = '1'
$env:WEBVFG_TEST_UPLOAD = 'registered'
$env:WEBVFG_BENCH_READBACK_SLOTS = '2'
$env:WEBVFG_MSE_TRACE = '1'
$fps = if ($Sample -match '60') { 60 } else { 30 }
$root = (Resolve-Path 'build/midpoint').Path
$hostName = 'com.webvfg.midpoint_study'
$key = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName"
if (Test-Path -LiteralPath $key) { throw "Test registration in use" }
$manifest = "$root\study.json"
@{
  name = $hostName
  type = 'stdio'
  description = 'Web VFG midpoint study'
  path = (Resolve-Path 'build/native-player/Release/webvfg-native-host.exe').Path
  allowed_origins = @('chrome-extension://npkapjjjgboihnekndkkchbfleohliea/')
} | ConvertTo-Json | Set-Content -LiteralPath $manifest -Encoding utf8NoBOM
New-Item -Path $key -Value $manifest | Out-Null
try {
  $i = 0
  foreach ($side in $Order.ToCharArray()) {
    $i++
    $config = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
    $binary = if ($side -eq 'A') { 'build/midpoint-base/build/native-player/Release/webvfg-native-host.exe' } else { 'build/native-player/Release/webvfg-native-host.exe' }
    if ($LightTrace) { $binary = 'build/midpoint/light-host/Release/webvfg-native-host.exe' }
    if ($GapReference) { $binary = 'build/midpoint/reference/build/native-player/Release/webvfg-native-host.exe' }
    if ($GapConfirm) { $binary = 'build/midpoint/reference/build/plain-host/Release/webvfg-native-host.exe' }
    $config.path = (Resolve-Path -LiteralPath $binary).Path
    $config | ConvertTo-Json | Set-Content -LiteralPath $manifest -Encoding utf8NoBOM
    $env:SIDE = if ($side -eq 'P') { 'U' } else { [string]$side }
    $env:MID_RECOVERY = if ($Recovery) { '1' } else { '0' }
    $dir = "$root/$Name-$i-$side"
    if (Test-Path -LiteralPath $dir) { throw "Run already exists" }
    $script = if ($Compatibility) { 'compat' } else { 'measure' }
    if ($side -in 'P','U','N') { $script = "unified-$script" }
    if ($side -in 'J','K') { $script = "pressure-$script" }
    if ($side -in 'M','F','T') { $script = "handoff-$script" }
    if ($PauseTrace) { $script = 'pause-measure' }
    if ($LightTrace) { $script = 'light-measure' }
    if ($MediaOnly) { $script = 'confirm-measure' }
    if ($GapReference) { $script = 'gap-measure' }
    if ($GapRecovery) { $script = 'gap-recovery-measure'; $env:MID_RECOVERY = '1' }
    $inputPath = if ($Compatibility) { "$root/bars/limited.mp4" } else { "build/$Sample.mp4" }
    node "$root/$script.mjs" $inputPath build/sdk-cache/PresentMon-2.6.0-x64.exe $dir $fps *> "$dir.log"
    if ($LASTEXITCODE -or !(Test-Path "$dir/restored.txt")) {
      Get-Content "$dir.log" -Tail 16
      throw "Failed $dir"
    }
    Write-Output "$dir OK"
  }
} finally {
  if ((Get-Item -LiteralPath $key).GetValue('') -eq $manifest) { Remove-Item -LiteralPath $key }
}
