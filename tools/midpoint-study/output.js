  // Injected only in the isolated copy. Keep one producer and one ordered writer.
  function midpointOutput(element, settings, onFrame, onError, diagnostics, onCreditReleased) {
    const codec = /codecs="([^"]+)"/.exec(settings.mime)[1];
    const config = { codec, codedWidth: settings.width, codedHeight: settings.height,
      hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true };
    const generator = new MediaStreamTrackGenerator({ kind: 'video' });
    const writer = generator.writable.getWriter();
    const groups = [], decoding = new Map(), sent = new Map();
    const adaptive = false; // Replaced only for the C extension.
    const completionClock = false;
    const arrivals = [], recent = new Map(), misses = [], unmatched = [], startup = [];
    let delay = 125, base, firstCapture, firstMid, lastPresented, decodeCount = 0, repeats = 0;
    let staleCallbacks = 0, staleUntilWrite = false;
    let clock, wake, ticket, decoder, writing, disposed = false, lastWrite = -Infinity;
    let held = 0, peak = 0, produced = 0, missed = 0, decoded = 0, anchors = 0, midpoints = 0;
    let acquired = 0, released = 0, decodePeak = 0, nextTick = 0, queuePeak = 0;
    const fail = e => { if (!disposed) onError(e); };
    // Chrome can retain the backing frame's media timestamp on the generated track.
    const stamp = entry => Math.round(entry.pts * 1000);
    function release(group) {
      if (group.original) {
        group.original.close();
        group.original = undefined;
        held--;
        released++;
      }
      group.mid?.close();
      group.mid = undefined;
    }
    function discard() {
      clearTimeout(wake);
      wake = clock = undefined;
      lastWrite = -Infinity;
      for (const group of groups) release(group);
      groups.length = 0;
      sent.clear();
      recent.clear();
      arrivals.length = decodeCount = 0;
      lastPresented = base = firstCapture = firstMid = undefined;
      staleUntilWrite = true;
      delay = 125;
      decoding.clear();
      if (decoder && decoder.state !== 'closed') decoder.close();
      decoder = undefined;
    }
    function sampleCompletion(group, ready) {
      const first = group.entries[0];
      // Count late decoder outputs too. Otherwise a stall would lower the
      // estimated budget just when more slack is needed.
      arrivals.push(ready - first.pts - base);
      if (arrivals.length > 48) arrivals.shift();
      if (arrivals.length < 8) return;
      const sorted = arrivals.slice().sort((a, b) => a - b);
      const tail = sorted[Math.ceil(sorted.length * .95) - 1];
      const highRate = group.fast && settings.width * settings.height >= 3840 * 2160;
      const target = Math.max(highRate ? 125 : 65, Math.min(highRate ? 150 : 135, tail + 6));
      const change = Math.max(-.5, Math.min(1, target - delay));
      // Stop extending the hold when the ordered output queue is full.
      delay += groups.length >= frameGroupLimit - 1 ? Math.min(0, change) : change;
      clock = base + delay;
    }
    function startDecoder() {
      const current = new VideoDecoder({
        output(frame) {
          const group = decoding.get(frame.timestamp);
          if (current !== decoder || !group) return frame.close();
          decoding.delete(frame.timestamp);
          decoded++;
          decodeCount++;
          const ready = performance.now();
          if (completionClock && decodeCount > 1) sampleCompletion(group, ready);
          const entry = group.entries[0];
          if (completionClock && entry.profileWindow) diagnostics('decodes', { ts: frame.timestamp,
            anchor: group.entries[1].pts, submitted: group.submitted, ready, delay }, entry.profileWindow);
          if (group.log) group.log.ready = ready;
          if (group.timeout) group.timeout.ready = ready;
          if (group.skip || !group.original) return frame.close();
          group.mid = frame;
          group.entries[0].appendedAt = ready;
          pump();
        },
        error(e) { if (current === decoder) fail(e); }
      });
      decoder = current;
      decoder.configure(config);
    }
    function pump() {
      if (disposed || writing) return;
      clearTimeout(wake);
      const g = groups[0];
      if (!g) return;
      const now = performance.now();
      const synthetic = !g.skip && g.entries.length === 2;
      const entry = g.entries[synthetic ? 0 : g.entries.length - 1];
      const due = clock + entry.pts;
      // For 30 Hz sources allow cold-start catch-up over several frames. At
      // 60 Hz a 10 ms floor would itself prevent a 120 Hz output cadence.
      const spacing = g.spacing;
      const wait = Math.max(due - now, lastWrite + spacing - now);
      if (wait > (completionClock ? .5 : 1)) {
        wake = setTimeout(pump, Math.max(1, wait));
        return;
      }
      if (synthetic && !g.mid) {
        // A reply may itself arrive after the nominal deadline. Give WebCodecs
        // a turn, bounded by a fraction of a frame, with extra time for setup.
        const half = g.entries[1].pts - entry.pts;
        const budget = completionClock ? (g.cold ? 90 : Math.min(12, half)) : (decodeCount ? Math.min(12, half) : 90);
        const limit = adaptive ? Math.max(due + Math.min(9, half * .75), g.submitted + budget) : due + 4;
        if (now < limit) {
          wake = setTimeout(pump, adaptive ? Math.max(1, limit - now) : 1);
          return;
        }
        missed++;
        g.timeout = { pts: entry.pts, anchor: g.entries[1].pts, due, submitted: g.submitted, limit, at: now, decodeCount };
        if (misses.length < 256) misses.push(g.timeout);
        g.skip = true;
        pump();
        return;
      }
      try {
        const ts = stamp(entry);
        const anchor = g.original.frame;
        const crop = adaptive && synthetic && (anchor.displayWidth !== g.mid.displayWidth || anchor.displayHeight !== g.mid.displayHeight);
        const frame = new VideoFrame(synthetic ? g.mid : anchor, { timestamp: ts,
          ...(crop && { visibleRect: { x: 0, y: 0, width: anchor.displayWidth, height: anchor.displayHeight },
            displayWidth: anchor.displayWidth, displayHeight: anchor.displayHeight }) });
        if (synthetic) {
          g.mid.close();
          g.mid = undefined;
          g.skip = true;
          midpoints++;
          firstMid ??= now - firstCapture;
        } else {
          release(g);
          anchors++;
        }
        lastWrite = now;
        staleUntilWrite = false;
        if (g.log) g.log[synthetic ? 'mid' : 'anchor'] = now;
        sent.set(ts, entry);
        if (sent.size > 48) sent.delete(sent.keys().next().value);
        if (entry.profileWindow) diagnostics('writes', { at: now, due, ts, tick: entry.tick, sourceId: entry.sourceId,
          synthetic, pts: entry.pts, capturedAt: entry.capturedAt, readyAt: entry.appendedAt, held,
          width: frame.displayWidth, height: frame.displayHeight, fullRange: frame.colorSpace.fullRange }, entry.profileWindow);
        produced++;
        let pending;
        try { pending = writing = writer.write(frame); }
        catch (e) { frame.close(); throw e; }
        const watchdog = setTimeout(() => fail(Error('Track write timeout')), 1000);
        pending.finally(() => { clearTimeout(watchdog); frame.close(); }).catch(() => {});
        pending.then(() => {
          writing = undefined;
          if (disposed) return;
          if (groups[0] === g && !synthetic) {
            groups.shift();
            onCreditReleased(g);
          }
          pump();
        }, fail);
      } catch (e) { fail(e); }
    }
    function present(now, metadata) {
      if (disposed) return;
      ticket = element.requestVideoFrameCallback(present);
      const ts = Math.round(metadata.mediaTime * 1e6);
      // No output in this epoch can exist until its first write. Do not
      // advance the new epoch's presentation ordinal for a stale callback.
      if (adaptive && staleUntilWrite) {
        staleCallbacks++;
        return;
      }
      const entry = sent.get(ts);
      if (!entry) {
        const repeat = recent.has(ts);
        if (repeat) repeats++;
        if (unmatched.length < 32) unmatched.push({ ts, now, ordinal: metadata.presentedFrames, repeat,
          prior: lastPresented, pending: [...sent.keys()].slice(-5) });
        // A duplicate callback must not count another presentation of the same entry.
        if (adaptive && repeat) return;
      }
      sent.delete(ts);
      if (entry) {
        lastPresented = ts;
        recent.set(ts, true);
        if (recent.size > 48) recent.delete(recent.keys().next().value);
        entry.targetLeadMs = delay;
        entry.playbackRate = 1;
      }
      onFrame(now, metadata, entry, element.paused);
    }
    element.muted = element.playsInline = element.disablePictureInPicture = true;
    element.srcObject = new MediaStream([generator]);
    ticket = element.requestVideoFrameCallback(present);
    element.play().catch(fail);
    const quality = () => ({ held, peak, acquired, released, produced, missed, decoded, anchors, midpoints, decodePeak,
      pendingDecode: decoding.size, queued: groups.length, queuePeak, targetLeadMs: delay, rate: 1,
      adaptive, completionClock, firstMid, startup, misses, unmatched, repeats, staleCallbacks,
      total: element.getVideoPlaybackQuality().totalVideoFrames, dropped: element.getVideoPlaybackQuality().droppedVideoFrames });
    return {
      configuration: { output: 'Generator', mime: settings.mime },
      get pendingFragments() { return groups.length; },
      get decodeStarted() { return decoding.values().next().value?.submitted; },
      get buffering() { return { waits: missed }; },
      quality,
      append(bytes, entries, original, input) {
        // A 60 Hz discontinuity or bridged gap can also carry 1500 ticks.
        const slowPair = entries.length === 2 && !input.bridged && entries[0].duration >= 1350;
        const fast = input.bridged ? input.previous?.period < 22 : entries[0].duration < 990;
        const spacing = completionClock ? (slowPair ? 12 : 7) : adaptive && slowPair ? 10 : 5;
        const group = { entries, original, fast, spacing };
        groups.push(group);
        queuePeak = Math.max(queuePeak, groups.length);
        acquired++;
        peak = Math.max(peak, ++held);
        try {
          const first = entries[0];
          nextTick ??= first.tick;
          if (first.tick !== nextTick || groups.length > frameGroupLimit) throw Error('Output order or capacity');
          const now = performance.now();
          firstCapture ??= input.now;
          base ??= input.now - input.pts;
          if (adaptive && !completionClock && entries.length === 2) {
            // Measure in the segment's PTS clock. The first callback's phase can
            // differ by a refresh interval from subsequent callbacks.
            const half = input.pts - first.pts;
            arrivals.push(now - first.pts - base);
            if (arrivals.length > 48) arrivals.shift();
            if (arrivals.length >= 8) {
              const sorted = arrivals.slice().sort((a, b) => a - b);
              const tail = sorted[Math.floor((sorted.length - 1) * .96)];
              const target = Math.max(65, Math.min(half < 11 ? 125 : 135, tail + 19));
              delay += Math.max(-.5, Math.min(1, target - delay));
            }
          }
          clock = base + delay;
          if (startup.length < 12) {
            group.log = { pts: first.pts, input: input.now, reply: now, due: clock + first.pts, count: entries.length };
            startup.push(group.log);
          }
          nextTick = (nextTick + first.duration * entries.length) >>> 0;
          for (const e of entries) e.appendStart = e.appendedAt = now;
          if (entries.length === 2) {
            group.cold = !decoder;
            if (group.cold) startDecoder();
            const timestamp = stamp(first);
            const start = bytes[2] === 1 ? 3 : 4;
            const kind = (bytes[start] >> 1) & 63;
            const key = kind === 32 || kind === 19 || kind === 20;
            if (decoding.size >= frameGroupLimit) throw Error('Decoder backlog');
            decoding.set(timestamp, group);
            decodePeak = Math.max(decodePeak, decoding.size);
            group.submitted = performance.now();
            decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data: bytes }));
          }
          pump();
        } catch (error) { fail(error); }
      },
      reset() { discard(); nextTick = undefined; },
      dispose() {
        disposed = true;
        discard();
        element.cancelVideoFrameCallback(ticket);
        writer.abort().catch(() => {});
        generator.stop();
        element.pause();
        element.srcObject = null;
      }
    };
  }
