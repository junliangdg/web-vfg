  if (process.env.MID_RECOVERY === '1') {
    const trigger = type => evaluate(session, "document.querySelector('[data-web-vfg]').dispatchEvent(new Event('" + type + "'))");
    const progress = {};
    async function check(label, test) {
      await until(async () => {
        const state = await snapshot();
        const r = state.report;
        progress[label] = { status: state.status, visible: state.visible, pts: state.pts, retained: r?.retainedFrames,
          generation: r?.generation, epoch: r?.epoch, media: r?.media, format: r?.settings.pixelFormat, counters: r?.counters };
        await writeFile(join(dir, 'recovery.json'), JSON.stringify(progress, null, 2));
        if (state.status && label !== 'disconnect') throw Error(state.status);
        return test(state, r);
      }, label, 4000);
    }
    await trigger('study-stall');
    // A retained input can expire before it is superseded. Both outcomes are
    // valid under pressure. Capture the peak even if the sampling poll is late.
    await check('backpressure', (s, r) => r?.media?.queuePeak === 8 &&
      (r.counters.replyCreditDrops > finish.report.counters.replyCreditDrops ||
       r.counters.expiredDrops > finish.report.counters.expiredDrops));
    await check('resumed', (s, r) => s.visible && r?.media?.queued < 5 && r?.media?.midpoints > progress.backpressure.media.midpoints + 4);
    await evaluate(session, selectSource + '.pause()');
    await check('pause', (s, r) => !s.visible && r?.paused && !r.retainedFrames && !r.media.queued && !r.media.pendingDecode);
    await evaluate(session, selectSource + '.currentTime = 5');
    await evaluate(session, selectSource + '.play()', true);
    await check('seek', (s, r) => s.visible && s.pts < 9 && r.epoch > progress.pause.epoch &&
      r.media.midpoints > progress.pause.media.midpoints + 5 && r.counters.drawnSynthetic > progress.pause.counters.drawnSynthetic);
    assert.equal(progress.seek.counters.outputUnmatched, progress.pause.counters.outputUnmatched);
    await trigger('study-configure');
    await check('reconfigure', (s, r) => s.visible && r.generation > progress.seek.generation && r.media.midpoints > 5);
    if (['P','U'].includes(process.env.SIDE)) {
      await trigger('study-fallback');
      await check('restart', (s, r) => s.visible && r?.generation === progress.reconfigure.generation + 1 &&
        r.settings.pixelFormat === 'hevc-midpoint-v1' && r.media.midpoints > 5 &&
        r.counters.drawnSynthetic > progress.reconfigure.counters.drawnSynthetic + 5);
    }
    await trigger('study-disconnect');
    await check('disconnect', (s, r) => !r && !!s.status && s.src === start.src && s.controls && !s.muted && s.audio > finish.audio);
  }
