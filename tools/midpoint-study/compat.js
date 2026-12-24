  // Runs only in a separate Chrome profile with generated, local colour bars.
  const checks = [];
  const checkPath = join(dir, 'colors.json');
  const samples = new Map();
  const integrated = process.env.SIDE === 'P';
  const unified = process.env.SIDE === 'U';
  for (const path of ['full.mp4', 'sd.mp4', 'odd.webm', 'limited.mp4', ...(integrated ? ['large.mp4'] : []),
    ...(unified ? ['even.webm','pal.mp4'] : [])]) {
    samples.set('/' + path, await readFile(join('build/midpoint/bars', path)));
  }
  const cross = createServer((req, res) => {
    const data = samples.get(req.url);
    if (!data) return res.writeHead(404).end();
    if (req.url !== '/limited.mp4') res.setHeader('Access-Control-Allow-Origin', new URL(url).origin);
    res.writeHead(200, { 'Content-Type': req.url.endsWith('webm') ? 'video/webm' : 'video/mp4', 'Content-Length': data.length });
    res.end(data);
  });
  await new Promise(ready => cross.listen(0, '127.0.0.1', ready));
  const other = 'http://127.0.0.1:' + cross.address().port;
  async function colours() {
    const video = document.querySelector('video[data-web-vfg]');
    const source = document.querySelector('video:not([data-web-vfg])');
    const canvas = new OffscreenCanvas(source.videoWidth, source.videoHeight);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    // The hint does not guarantee which backend Chrome will actually use.
    const alternate = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d', { willReadFrequently: false });
    function pixels(ctx, el) {
      ctx.drawImage(el, 0, 0);
      const rgb = [];
      for (let i = 0; i < 8; i++) {
        const x = Math.floor((i + .5) * canvas.width / 8);
        const sample = ctx.getImageData(x - 4, Math.floor(canvas.height / 2) - 4, 8, 8).data;
        for (let c = 0; c < 3; c++) {
          let total = 0;
          for (let j = c; j < sample.length; j += 4) total += sample[j];
          rgb.push(total / 64);
        }
      }
      return rgb;
    }
    function sample(el) {
      const frame = new VideoFrame(el);
      try {
        const rgb = pixels(context, el), accelerated = pixels(alternate, el);
        return { ts: frame.timestamp, width: frame.displayWidth, height: frame.displayHeight,
          format: frame.format, space: frame.colorSpace.toJSON(), rgb, accelerated };
      } finally { frame.close(); }
    }
    const original = sample(source), rows = [];
    return new Promise((resolve, reject) => {
      function take(now, metadata) {
        try {
          const row = sample(video);
          rows.push({ ...row, callback: Math.round(metadata.mediaTime * 1e6) });
          if (rows.length < 48) video.requestVideoFrameCallback(take);
          else resolve({ original, rows });
        } catch (e) { reject(e); }
      }
      video.requestVideoFrameCallback(take);
    });
  }
  async function inspect(label, width, height) {
    const track = !integrated || width === 2560;
    await until(async () => {
      const state = await snapshot();
      if (state.status) throw Error(state.status);
      return state.visible && state.report?.sourceWidth === width && state.report?.sourceHeight === height &&
        (track ? state.report.media?.midpoints >= 8 : state.report.settings?.pixelFormat === 'hevc-lossless');
    }, label, 6500);
    await evaluate(session, "document.querySelector('[data-web-vfg]').dispatchEvent(new Event('webvfg-profile'))");
    await wait(400);
    const { original, rows } = await evaluate(session, '(' + colours.toString() + ')()');
    const { report: r, controls, muted, visible, audio } = await snapshot();
    const writes = new Map(track ? r.profile.writes.filter(w => w.width === width && w.height === height).map(w => [w.ts, w]) :
      r.profile.mse.filter(w => w.generation === r.generation).map(w => [w.tick, w]));
    for (const row of rows) row.synthetic = writes.get(track ? row.ts : Math.round(row.ts * .09))?.synthetic;
    const anchors = rows.filter(row => row.synthetic === false), mids = rows.filter(row => row.synthetic === true);
    const diff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
    const originalError = Math.max(...anchors.map(row => diff(row.rgb, original.rgb)));
    const alternatingError = Math.max(...mids.map(row => diff(row.rgb, original.rgb)));
    const gpuError = Math.max(...rows.map(row => diff(row.accelerated, original.accelerated)));
    const comparePairs = key => Math.max(...mids.flatMap(mid => anchors.map(a => diff(a[key], mid[key]))));
    const pairError = comparePairs('rgb'), alternatePairError = comparePairs('accelerated');
    const gray = original.space.fullRange ? 128 : 130;
    const levels = [0,0,0,255,255,255,gray,gray,gray];
    const levelError = Math.max(...[original.rgb, original.accelerated].map(rgb => diff(levels, rgb)));
    const check = { label, original, rows, output: r.settings.pixelFormat, track, generation: r.generation, epoch: r.epoch, controls, muted, visible, audio,
      sourceCanvasDelta: diff(original.rgb, original.accelerated),
      format: r.profile.capture.at(-1)?.format, flags: r.profile.capture.at(-1)?.formatFlags,
      anchors: anchors.length, mids: mids.length, originalError, alternatingError, gpuError, pairError, alternatePairError, levelError,
      sizeMismatch: rows.filter(row => row.width !== width + (track ? 0 : width % 2) || row.height !== height + (track ? 0 : height % 2)).length,
      mismatched: rows.filter(row => row.ts !== row.callback).length };
    checks.push(check);
    await writeFile(checkPath, JSON.stringify(checks, null, 2));
    console.log(label, check.generation, check.format, check.flags, check.anchors, check.mids, originalError, alternatingError);
  }
  try {
    const [limitedWidth, limitedHeight] = integrated ? [2560, 1440] : [1024, 576];
    await inspect('limited', limitedWidth, limitedHeight);
    for (const [name, width, height] of [['full.mp4',1280,720], ['sd.mp4',960,540], ['odd.webm',961,541],
      ...(unified ? [['even.webm',854,480], ['pal.mp4',768,576]] : [])]) {
      await evaluate(session, '(' + (async src => {
        const video = document.querySelector('video:not([data-web-vfg])');
        video.crossOrigin = 'anonymous';
        video.src = src;
        await video.play();
      }).toString() + ')(' + JSON.stringify(other + '/' + name) + ')', true);
      await inspect(name, width, height);
    }
    const bytes = samples.get(integrated ? '/large.mp4' : '/limited.mp4');
    const avc = bytes.indexOf('avcC');
    assert.ok(avc > 0);
    const codec = 'video/mp4; codecs="avc1.' + bytes.subarray(avc + 5, avc + 8).toString('hex') + ',mp4a.40.2"';
    await evaluate(session, '(' + (async (data, codec) => {
      const video = document.querySelector('video:not([data-web-vfg])');
      const source = new MediaSource();
      video.removeAttribute('crossorigin');
      video.src = URL.createObjectURL(source);
      await new Promise(ready => source.addEventListener('sourceopen', ready, { once: true }));
      URL.revokeObjectURL(video.src);
      const buffer = source.addSourceBuffer(codec);
      const bytes = Uint8Array.from(atob(data), b => b.charCodeAt(0));
      buffer.appendBuffer(bytes);
      await new Promise(ready => buffer.addEventListener('updateend', ready, { once: true }));
      source.endOfStream();
      await video.play();
    }).toString() + ')(' + JSON.stringify(bytes.toString('base64')) + ',' + JSON.stringify(codec) + ')', true);
    await inspect('mse', limitedWidth, limitedHeight);
    await evaluate(session, '(' + (async src => {
      const video = document.querySelector('video:not([data-web-vfg])');
      video.src = src;
      await video.play();
    }).toString() + ')(' + JSON.stringify(other + '/limited.mp4') + ')', true);
    await wait(1300);
    const denied = await snapshot();
    const blocked = await evaluate(session, '(() => { try { new VideoFrame(' + selectSource + ').close(); return false; } catch(e) {return e.name === "SecurityError";} })()');
    await writeFile(join(dir, 'denied.json'), JSON.stringify({ blocked, visible: denied.visible, status: denied.status,
      audio: denied.audio, controls: denied.controls, muted: denied.muted, cleanup: await evaluate(session, 'document.documentElement.dataset.midCleanup') }));
    assert.ok(blocked && !denied.visible && denied.controls && !denied.muted && denied.audio > 0);
    if (!integrated && !unified) assert.equal(JSON.parse(await evaluate(session, 'document.documentElement.dataset.midCleanup')).retainedFrames, 0);
    const { checkBars } = await import('../../tools/midpoint-study/check-bars.mjs');
    await checkBars(dir, unified, integrated);
    await writeFile(join(dir, 'restored.txt'), 'Original video visible on denied source.');
  } finally { cross.closeAllConnections(); cross.close(); }
