param([string]$Ffmpeg = 'ffmpeg')

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$null = New-Item -Path (Join-Path $root 'build') -ItemType Directory -Force
$output = Join-Path $root 'build/webgpu-720p30-sdr.mp4'
$video = "testsrc2=size=1280x720:rate=30,drawbox=x=0:y=0:w=160:h=160:color=white:t=fill:enable='lt(mod(n,60),3)'"
$audio = "aevalsrc=0.18*sin(2*PI*1000*t)*lt(mod(t+0.000001\,2)\,0.1):s=48000"
& $Ffmpeg -hide_banner -loglevel error -y -f lavfi -i $video -f lavfi -i $audio -t 32 `
    -c:v libx264 -preset fast -pix_fmt yuv420p -colorspace bt709 -color_trc bt709 `
    -color_primaries bt709 -color_range tv -c:a aac -movflags +faststart $output
if ($LASTEXITCODE) { throw "FFmpeg fixture generation failed ($LASTEXITCODE)." }
