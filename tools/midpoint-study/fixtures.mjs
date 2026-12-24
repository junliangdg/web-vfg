import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';
const root = 'build/midpoint/bars';
mkdirSync(root, { recursive: true });
for (const [name, width, height, matrix, range] of [
  ['large', 2560, 1440, 'bt709', 'tv'], ['limited', 1024, 576, 'bt709', 'tv'], ['full', 1280, 720, 'bt709', 'pc'],
  ['sd', 960, 540, 'smpte170m', 'tv'], ['odd', 961, 541, 'bt709', 'tv'],
  ['even', 854, 480, 'bt709', 'tv'], ['pal', 768, 576, 'bt470bg', 'tv']
]) {
  if (process.argv.length > 2 && !process.argv.slice(2).includes(name)) continue;
  const full = range === 'pc';
  const bars = [[full ? 0 : 16,128,128],[full ? 255 : 235,128,128],[128,128,128],[81,103,190],
    [152,85,58],[125,193,100],[170,145,175],[68,170,110]];
  const planes = [0,1,2].map(index => {
    const w = index ? Math.ceil(width/2) : width, h = index ? Math.ceil(height/2) : height;
    const line = Buffer.from(Array.from({length:w}, (_, x) => bars[Math.floor(x*8/w)][index]));
    return Buffer.alloc(w*h, line);
  });
  const vp9 = name === 'odd' || name === 'even';
  const transfer = name === 'pal' ? 'bt709' : matrix;
  const encoder = vp9 ? ['-c:v','libvpx-vp9','-deadline','realtime','-cpu-used','8','-lossless','1'] :
    ['-c:v','libx264','-preset','ultrafast','-crf','8','-movflags','frag_keyframe+empty_moov+default_base_moof+write_colr',
      '-x264-params','colorprim='+matrix+':transfer='+transfer+':colormatrix='+matrix+':fullrange='+(full?'on':'off')];
  const result = spawnSync('build/sdk-cache/ffmpeg/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe',
    ['-hide_banner','-loglevel','error','-y','-f','rawvideo','-pix_fmt','yuv420p','-s',width+'x'+height,'-r','30','-i','pipe:0',
     '-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-vf','loop=loop=-1:size=1:start=0,setpts=N/(30*TB)',
     '-t','18',...encoder,'-g','30','-threads','3','-color_range',range,'-colorspace',matrix,'-color_primaries',matrix,'-color_trc',transfer,
     '-c:a',vp9?'libopus':'aac',root+'/'+name+(vp9?'.webm':'.mp4')], {input:Buffer.concat(planes),windowsHide:true});
  assert.equal(result.status, 0, result.stderr?.toString());
}
