(() => {
  if (globalThis.webVfgFramePlayerInstalled) return;
  const { t, sentences, LocalizedError, userMessage, hostError } = globalThis.webVfgI18n;
  globalThis.webVfgFramePlayerInstalled = true;
  const cadenceSampleCount = 10;
  const isFiniteNumber = Number.isFinite;
  const readbackTimeoutMs = 3000;
  const sourceCadences = new WeakMap();
  const sourceCaptures = new WeakMap();
  const enhancementFailures = new WeakMap();
  let lastHandshakeFailure;
  const cors = globalThis.webVfgMediaCors;
  const absoluteTime = () => performance.timeOrigin + performance.now();
  const protectUplinkReadback = true;
  const uplinkReadbackBacklog = 128 * 1024;
  const uplinkReadbackGraceMs = 5;
  const uplinkPackGraceMs = 8;
  const uplinkPackBacklogLimit = 2 * 1024 * 1024;
  const uplinkPackMaxWaitMs = 16;
  const rgbaCopy = { format: 'RGBA', colorSpace: 'srgb' };
  const nv12InputFlag = 2;
  const i420InputFlag = 8;

  // copyTo has settled and this slot is exclusive until send returns. V8's
  // shared-to-ordinary byte set is slower than copying eight words per loop.
  function packSharedPixels(packet, offset, pixels) {
    if (pixels.byteLength % 32 || pixels.byteOffset % 4 || offset % 4) {
      new Uint8Array(packet, offset).set(pixels);
      return;
    }
    const src = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4);
    const dst = new Uint32Array(packet, offset, src.length);
    for (let i = 0; i < src.length; i += 8) {
      dst[i] = src[i];
      dst[i + 1] = src[i + 1];
      dst[i + 2] = src[i + 2];
      dst[i + 3] = src[i + 3];
      dst[i + 4] = src[i + 4];
      dst[i + 5] = src[i + 5];
      dst[i + 6] = src[i + 6];
      dst[i + 7] = src[i + 7];
    }
  }

  // Mirrors frame_input.h. A reason string selects the existing sRGB RGBA conversion.
  function inputFormat(frame, rect, width, height, settings) {
    if (rect.width !== width || rect.height !== height || rect.x % 2 || rect.y % 2) return 'geometry';
    const layout = frame.format === 'NV12' ? nv12InputFlag : frame.format === 'I420' ? i420InputFlag : 0;
    if (!layout) return 'format';
    if ((layout === nv12InputFlag ? settings.nv12 : settings.i420Input) !== true) return 'hostLayout';
    const { matrix, transfer, primaries, fullRange } = frame.colorSpace;
    if (matrix === 'bt709' && transfer === 'bt709' && primaries === 'bt709' && fullRange === false) return layout;
    if (!matrix || !transfer || !primaries || typeof fullRange !== 'boolean') return 'missingColor';
    if (transfer !== 'bt709' && transfer !== 'smpte170m') return 'transfer';
    const bt601 = matrix === 'smpte170m' || matrix === 'bt470bg';
    if (!bt601 && matrix !== 'bt709') return 'matrix';
    const primary = primaries === 'smpte170m' ? 128 : primaries === 'bt470bg' ? 256 : 0;
    if (!primary && primaries !== 'bt709') return 'primaries';
    if (settings.yuvColorV1 !== true) return 'hostColor';
    return layout | (bt601 ? 32 : 0) | (fullRange ? 64 : 0) | primary;
  }

  let session;
  let status = '';
  let cadenceWatch;
  let preparationWatch;

  const even = extent => extent + extent % 2;
  function sourceCadence(video) {
    let samples = sourceCadences.get(video);
    if (samples) return samples;
    samples = [];
    sourceCadences.set(video, samples);
    let repeatedNumber;
    const reset = () => {
      samples.length = 0;
      repeatedNumber = undefined;
    };
    for (const type of ['emptied', 'loadedmetadata', 'resize', 'seeking', 'ratechange']) {
      video.addEventListener(type, reset);
    }
    function sample(now, metadata) {
      video.requestVideoFrameCallback(sample);
      const capture = sourceCaptures.get(video);
      if (capture) capture(now, metadata, update);
      else update(now, metadata);
    }
    function update(now, metadata) {
      if (video.paused || video.seeking || video.playbackRate !== 1 || video.mediaKeys || !video.videoWidth || !video.videoHeight) return;
      const { mediaTime, presentedFrames } = metadata;
      if (!isFiniteNumber(mediaTime) || !isFiniteNumber(presentedFrames)) return reset();
      const last = samples.at(-1);
      // Keep the last distinct timestamp and its original ordinal for the rate limit.
      if (last && mediaTime === last.mediaTime && repeatedNumber === undefined && presentedFrames >= last.presentedFrames) {
        repeatedNumber = presentedFrames;
        return true;
      }
      if (last && (mediaTime <= last.mediaTime || presentedFrames <= (repeatedNumber ?? last.presentedFrames))) reset();
      repeatedNumber = undefined;
      samples.push({ at: now, mediaTime, presentedFrames });
      if (samples.length > cadenceSampleCount) samples.shift();
      if (samples.length === cadenceSampleCount && cadenceWatch === video) {
        cadenceWatch = undefined;
        if (!document.hidden && video.isConnected) void chrome.runtime.sendMessage({ type: 'webvfg-source-cadence-ready' }).catch(() => {});
      }
    }
    video.requestVideoFrameCallback(sample);
    return samples;
  }

  function sourceEligibility(video, { longSide, shortSide, frameRate }, width = video.videoWidth, height = video.videoHeight, samples) {
    if (!width || !height) return { waiting: true, reason: t('sourceDimensionsPending') };
    if (Math.max(width, height) > longSide || Math.min(width, height) > shortSide) {
      return { reason: t('sourceResolutionExceeded', longSide, shortSide) };
    }
    samples ??= sourceCadence(video);
    if (samples.length < cadenceSampleCount) return { waiting: true, reason: t('sourceCadencePending'), cadenceVideo: video };
    const first = samples[0], last = samples.at(-1);
    const elapsed = last.mediaTime - first.mediaTime;
    const frames = last.presentedFrames - first.presentedFrames;
    // Compare at VideoFrame's microsecond timestamp precision.
    const elapsedUs = Math.round(elapsed * 1e6);
    const minimumElapsedUs = Math.floor(frames * 1e6 / frameRate);
    return elapsedUs < minimumElapsedUs ?
      { reason: t('sourceFrameRateExceeded', frameRate) } : {};
  }

  function watchPreparation(video) {
    if (preparationWatch?.video === video) return;
    preparationWatch?.listeners.abort();
    preparationWatch = undefined;
    if (!video) return;
    const listeners = new AbortController();
    preparationWatch = { video, listeners };
    const timer = setTimeout(() => watchPreparation(), 4000);
    listeners.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    const invalidate = () => {
      watchPreparation();
      void chrome.runtime.sendMessage({ type: 'webvfg-source-preparation-invalidated' }).catch(() => {});
    };
    for (const type of ['resize', 'pause', 'ended', 'emptied', 'seeking', 'ratechange', 'encrypted']) {
      video.addEventListener(type, invalidate, { signal: listeners.signal });
    }
  }

  const parentOf = element => element.parentElement || element.getRootNode().host;

  function viewportArea(element) {
    if (!element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return 0;
    const { defaultView: view, documentElement: root, body } = element.ownerDocument;
    const fullscreen = element.getRootNode().fullscreenElement || element.ownerDocument.fullscreenElement;
    const rect = element.getBoundingClientRect();
    let left = Math.max(0, rect.left), top = Math.max(0, rect.top);
    let right = Math.min(view.innerWidth, rect.right), bottom = Math.min(view.innerHeight, rect.bottom);
    for (let parent = element === fullscreen ? null : parentOf(element); parent && right > left && bottom > top;
      parent = parent === fullscreen ? null : parentOf(parent)) {
      if (parent === root) break;
      const style = view.getComputedStyle(parent);
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      if (parent === body && style.contain === 'none') {
        const rootStyle = view.getComputedStyle(root);
        // HTML propagates body overflow to the viewport when the root's overflow is visible.
        if (rootStyle.contain === 'none' && rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible') break;
      }
      const bounds = parent.getBoundingClientRect();
      if (style.overflowX !== 'visible') {
        left = Math.max(left, bounds.left);
        right = Math.min(right, bounds.right);
      }
      if (style.overflowY !== 'visible') {
        top = Math.max(top, bounds.top);
        bottom = Math.min(bottom, bounds.bottom);
      }
    }
    return Math.max(0, right - left) * Math.max(0, bottom - top);
  }

  function fullscreenElement(video) {
    return video.getRootNode().fullscreenElement || document.fullscreenElement;
  }

  function inside(element, ancestor) {
    for (let child = element; child; child = parentOf(child)) if (child === ancestor) return true;
    return false;
  }

  function candidates(root, matches) {
    return Array.from(root.querySelectorAll('*')).flatMap(element => {
      const found = matches(element) ? [element] : [];
      if (element.shadowRoot) found.push(...candidates(element.shadowRoot, matches));
      return found;
    });
  }

  function visibleEmbeds() {
    return candidates(document, element => element.localName === 'iframe').flatMap(frame => {
      const url = frame.hasAttribute('src') ? URL.parse(frame.src) : null;
      const bounds = frame.getBoundingClientRect();
      const area = viewportArea(frame);
      if (bounds.width < 240 || bounds.height < 135 || area < 240 * 135) return [];
      const fullscreen = frame.allowFullscreen || /\bfullscreen\b/.test(frame.allow);
      return [{ origin: url && /^https?:$/.test(url.protocol) ? url.origin : null, score: area * (fullscreen ? 2 : 1) }];
    });
  }

  function inspectVideos(limits, playingOnly = false, retryFailed = false) {
    let frameArea = Infinity;
    for (let view = window; view.frameElement; view = view.parent) {
      frameArea = Math.min(frameArea, viewportArea(view.frameElement));
    }
    const entries = candidates(document, element => element instanceof HTMLVideoElement && !('webVfg' in element.dataset)).map(video => {
      const fullscreen = fullscreenElement(video);
      const area = fullscreen && !inside(video, fullscreen) ? 0 : Math.min(frameArea, viewportArea(video));
      const score = area * (video.paused || video.ended ? 1 : 4);
      return { video, score };
    }).filter(entry => entry.score > 0).sort((first, second) => second.score - first.score);
    let unavailable, cadenceVideo;
    for (const entry of entries) {
      const { video } = entry;
      let blocked, waiting;
      if ((playingOnly && (video.paused || video.ended || video.playbackRate !== 1)) || video.error) {
        blocked = cors?.previousFailure?.(video) || (video.error ? t('sourceLoadFailed') : t('sourceWaitingPlayback'));
        waiting = true;
      } else if (video.mediaKeys) blocked = t('sourceProtected');
      else {
        const eligibility = sourceEligibility(video, limits);
        ({ reason: blocked, waiting } = eligibility);
        cadenceVideo ??= eligibility.cadenceVideo;
      }
      if (!blocked) {
        const issue = readabilityIssue(video, retryFailed);
        if (issue) {
          if (!unavailable || (issue.corsRetry && !unavailable.corsRetry)) {
            unavailable = { score: entry.score, ...issue, retryVideo: issue.corsRetry || issue.patchAddress ? video : undefined };
          }
          continue;
        }
        const failure = enhancementFailures.get(video);
        if (!retryFailed && failure && failure.source === (video.srcObject || video.currentSrc)) {
          unavailable ??= { score: entry.score, startFailed: true, reason: failure.reason };
          continue;
        }
      }
      if (!blocked) return entry;
      unavailable ??= { score: entry.score, reason: blocked, waiting };
    }
    return { ...(unavailable ?? { reason: t('sourceNoVisibleVideo') }), cadenceVideo };
  }

  const nativeHdr = frame => ['pq', 'hlg'].includes(frame.colorSpace.transfer);

  function frameReadError(error) {
    if (error instanceof LocalizedError) return error.message;
    if (error.name === 'SecurityError') return t('sourceCrossOriginBlocked');
    return userMessage(error, 'sourceReadFailed');
  }

  function readabilityIssue(video, retryFailed) {
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return { waiting: true, reason: t('sourceFramesPending') };
    try {
      const frame = new VideoFrame(video, { timestamp: 0 });
      const alreadyHdr = nativeHdr(frame);
      frame.close();
      if (alreadyHdr) return { reason: t('sourceAlreadyHdr') };
    } catch (error) {
      const compatibility = error.name === 'SecurityError' ? cors?.inspect(video, retryFailed) : undefined;
      return { ...compatibility, reason: compatibility?.reason || frameReadError(error) };
    }
  }

  async function loopbackPermission() {
    try {
      return await navigator.permissions.query({ name: 'loopback-network' });
    } catch {}
  }

  async function loopbackState() {
    if (!globalThis.isSecureContext) return 'insecure';
    const policy = document.featurePolicy;
    if (policy?.features().includes('loopback-network') && !policy.allowsFeature('loopback-network')) return 'policy-blocked';
    return (await loopbackPermission())?.state ?? 'unsupported';
  }

  async function probeLoopback({ port, ticket, proof }, signal) {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !ticket || !proof) return 'unavailable';
    const url = `http://127.0.0.1:${port}/permission?ticket=${encodeURIComponent(ticket)}`;
    const response = await fetch(url, { method: 'HEAD', cache: 'no-store', credentials: 'omit', redirect: 'error',
      targetAddressSpace: 'loopback', signal });
    return response.status === 204 && response.headers.get('X-Web-VFG-Probe') === proof ? 'reachable' : 'unexpected-response';
  }

  async function verifyLoopback(probe) {
    const permission = await loopbackPermission();
    if (permission?.state !== 'granted') return permission?.state;
    try {
      return await probeLoopback(probe, AbortSignal.timeout(2000));
    } catch (error) {
      return error.name === 'TimeoutError' ? 'timed-out' : 'failed';
    }
  }

  async function requestLoopback(probe) {
    if (document.visibilityState !== 'visible') return 'background';
    const permission = await loopbackPermission();
    if (permission?.state !== 'prompt') return permission?.state ?? 'unavailable';
    const controller = new AbortController();
    return new Promise(resolve => {
      const timer = setTimeout(() => finish('timed-out'), 60000);
      const changed = () => { if (permission.state !== 'prompt') finish(permission.state); };
      permission.addEventListener('change', changed, { signal: controller.signal });
      // Chrome applies the same site permission to this request and the media sockets.
      void probeLoopback(probe, controller.signal).then(finish, () => finish('failed'));
      function finish(result) {
        if (controller.signal.aborted) return;
        clearTimeout(timer);
        controller.abort();
        resolve(permission.state === 'prompt' ? result : permission.state);
      }
    });
  }

  function frameStream({ direct }) {
    if (!direct?.ticket || !direct.outputTicket || !Number.isInteger(direct.port) || !Number.isInteger(direct.outputPort)) {
      throw new LocalizedError(t('missingSockets'));
    }
    let uplink, downlink, connectionTimer, rejectConnection, profileId, serverProfiling = false;
    const upload = { path: '/frames', port: direct.port, label: t('uploadSocketLabel'), stage: 'upload' };
    const output = { path: '/output', port: direct.outputPort, label: t('outputSocketLabel'), stage: 'output' };
    const stream = {
      transport: 'direct',
      readyState: WebSocket.CONNECTING,
      get bufferedAmount() { return uplink?.bufferedAmount ?? 0; },
      connect() {
        return new Promise((resolve, reject) => {
          rejectConnection = reject;
          uplink = connectSocket(upload, direct.ticket, () => {
            downlink = connectSocket(output, direct.outputTicket, () => {
              clearTimeout(connectionTimer);
              stream.readyState = WebSocket.OPEN;
              stream.onopen?.();
              rejectConnection = undefined;
              resolve();
            });
          });
        });
      },
      send(data) {
        if (typeof data === 'string' || profileId === undefined) return uplink.send(data);
        const socketAt = absoluteTime();
        uplink.send(data);
        stream.ondiagnostic?.({ id: profileId++, socketAt, sendMs: absoluteTime() - socketAt });
      },
      enableProfiling(id, server) {
        profileId = id;
        profileServer(server === true);
      },
      disableProfiling() {
        profileId = undefined;
        profileServer(false);
      },
      close() {
        stream.readyState = WebSocket.CLOSED;
        clearTimeout(connectionTimer);
        rejectConnection?.(new LocalizedError(t('connectionStopped')));
        rejectConnection = undefined;
        for (const socket of [uplink, downlink]) {
          if (!socket) continue;
          socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
          socket.close();
        }
      },
    };
    function connectionFailed(endpoint, cause) {
      const { label, port, stage } = endpoint;
      const error = new LocalizedError(t('socketInitialFailure', label, cause, port));
      const reject = rejectConnection;
      if (reject) error.handshake = { stage, summary: t('socketFailure', label, cause, port) };
      rejectConnection = undefined;
      stream.close();
      reject?.(error);
      stream.onerror?.(error);
    }
    function connectSocket(endpoint, ticket, onopen) {
      const { port, path } = endpoint;
      clearTimeout(connectionTimer);
      connectionTimer = setTimeout(() => connectionFailed(endpoint, t('socketHandshakeTimeout')), 5000);
      try {
        const socket = new WebSocket(`ws://127.0.0.1:${port}${path}?ticket=${encodeURIComponent(ticket)}`);
        socket.binaryType = 'arraybuffer';
        socket.onopen = onopen;
        socket.onerror = () => connectionFailed(endpoint, rejectConnection ? t('socketHandshakeFailed') : t('socketConnectionError'));
        socket.onclose = ({ code }) => connectionFailed(endpoint,
          t(rejectConnection ? 'socketHandshakeClosed' : 'socketClosed', code));
        socket.onmessage = ({ data }) => {
          const socketAt = profileId === undefined || typeof data === 'string' ? undefined : absoluteTime();
          stream.onmessage?.({ data, socketAt });
        };
        return socket;
      } catch {
        connectionFailed(endpoint, t('socketCannotConnect'));
      }
    }
    function profileServer(enabled) {
      if (stream.readyState === WebSocket.OPEN && serverProfiling !== enabled) {
        uplink.send(JSON.stringify({ type: 'profile', enabled }));
        serverProfiling = enabled;
      }
    }
    return stream;
  }

  const asyncHevcTargetLeadMs = 43;
  const asyncHevcStartupMs = 19;
  const directQhdLeadMs = 100;
  const adaptive4kMaxLead = .15;
  const frameGroupLimit = 8;
  const readbackConcurrency = 2;

  // Keep only a sparse signature of the last eligible packet. The packet itself is recycled after send().
  function framePairing() {
    const columns = 16, rows = 9, stableIntervals = 5;
    const signature = new Uint8Array(columns * rows * 3);
    const offsets = new Uint32Array(signature.length);
    let sampleWidth, sampleHeight, sampleFlags;

    function setOffsets(width, height, flags) {
      const plane = width * height;
      let offset = 0;
      for (let row = 0; row < rows; row++) {
        const y = Math.floor((row + .5) * height / rows);
        for (let col = 0; col < columns; col++) {
          const x = Math.floor((col + .5) * width / columns);
          const p = y * width + x;
          const uv = (y >> 1) * (width >> 1) + (x >> 1);
          if (flags === 0) offsets.set([4 * p, 4 * p + 1, 4 * p + 2], offset);
          else if (flags & i420InputFlag) offsets.set([p, plane + uv, plane + plane / 4 + uv], offset);
          else offsets.set([p, plane + 2 * uv, plane + 2 * uv + 1], offset);
          offset += 3;
        }
      }
      sampleWidth = width;
      sampleHeight = height;
      sampleFlags = flags;
    }

    function similar(pixels) {
      let difference = 0, changed = 0;
      for (let i = 0; i < offsets.length; i += 3) {
        const delta = Math.max(Math.abs(pixels[offsets[i]] - signature[i]),
          Math.abs(pixels[offsets[i + 1]] - signature[i + 1]), Math.abs(pixels[offsets[i + 2]] - signature[i + 2]));
        difference += delta;
        if (delta > 40) changed++;
      }
      return difference <= 18 * columns * rows && changed <= .2 * columns * rows;
    }

    return (previous, input, interval, packet, prefix, flags, width, height) => {
      const { pts, presented, display } = input;
      const elapsed = pts - previous?.pts;
      const distance = presented - previous?.presented;
      const adjacent = previous && elapsed <= (interval ? interval * 1.75 : 250) &&
        (presented === undefined || previous.presented === undefined || distance === 1);
      const period = elapsed < 25 ? 1000 / 60 : 1000 / 30;
      const regular = adjacent && distance === 1 && Math.abs(elapsed - period) <= period * .02;
      const run = regular ? Math.min(stableIntervals, previous.period === period ? previous.run + 1 : 1) : 0;
      // After a fully qualified 60 fps gap, allow one shorter recovery. A gap
      // accepted this way must never qualify the next one for early recovery.
      const sameLayout = width === sampleWidth && height === sampleHeight && flags === sampleFlags;
      const recovering = regular && previous.recovering && period === previous.period && sameLayout;
      const mature = previous?.run === stableIntervals;
      const retry = previous?.recovering && previous.run >= 3 &&
        elapsed >= previous.period * 1.96 && elapsed <= previous.period * 2.04;
      const bridge = distance === 2 && sameLayout && (mature || retry) &&
        elapsed >= previous.period * 1.9 && elapsed <= previous.period * 2.1 &&
        similar(new Uint8Array(packet, prefix));
      if (run === stableIntervals || (recovering && run >= 3)) {
        if (width !== sampleWidth || height !== sampleHeight || flags !== sampleFlags) setOffsets(width, height, flags);
        const pixels = new Uint8Array(packet, prefix);
        for (let i = 0; i < signature.length; i++) signature[i] = pixels[offsets[i]];
      }
      input.previous = adjacent || bridge ? previous : undefined;
      input.bridged = bridge;
      const allowRecovery = bridge && mature && previous.period === 1000 / 60 &&
        Math.max(width, height) <= 1280 && Math.min(width, height) <= 720;
      return { pts, presented, display, period: bridge ? previous.period : period, run,
        recovering: recovering || allowRecovery, segment: input.segment };
    };
  }

  function hevcSyncSamples(bytes, count) {
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let start = 0, end = data.byteLength;
    for (const type of [0x6d6f6f66, 0x74726166, 0x7472756e]) { // moof, traf, trun
      let found = false;
      for (let at = start; at + 8 <= end;) {
        const size = data.getUint32(at);
        if (size < 8 || at + size > end) return 0;
        if (data.getUint32(at + 4) === type) {
          start = at + 8;
          end = at + size;
          found = true;
          break;
        }
        at += size;
      }
      if (!found) return 0;
    }
    // FrameMp4 writes a data offset followed by duration, size and flags for each sample.
    if (end - start < 12 + count * 12 || data.getUint32(start) !== 0x701 || data.getUint32(start + 4) !== count) return 0;
    let mask = 0;
    for (let i = 0; i < count; i++) if (data.getUint32(start + 20 + i * 12) === 0x02000000) mask |= 1 << i;
    return mask;
  }

  function mseOutput(element, settings, onFrame, onError, playbackMode, diagnostics, onCreditReleased) {
    if (!globalThis.MediaSource?.isTypeSupported(settings.mime)) throw new LocalizedError(t('mseUnsupported'));
    const source = new MediaSource();
    const url = URL.createObjectURL(source);
    const events = new AbortController();
    const options = { signal: events.signal };
    const segments = [{ bytes: Uint8Array.from(atob(settings.init), ch => ch.charCodeAt(0)), entries: [] }];
    const timestamps = new Map();
    let buffer, appending, ticket, anchor, starting = false, disposed = false, lastTrim = 0;
    const shortHistory = settings.inputWidth * settings.inputHeight >= 3840 * 2160;
    const syncTimes = [];
    let readyThrough = 0, frameDuration = 1 / 60, waits = 0, catchUps = 0, lowLead = 0;
    let startupLeadMs = 25;
    let lastAppendAt, sourceJitterMs = 0, jitterHoldUntil = 0;
    let useAdaptiveBuffer = false, supplyDeficit = 0, recoveryUntil = 0;
    let lastAppended, lastPresented;
    let pendingFragments = 0;
    const bufferLead = () => Math.max(0, readyThrough - element.currentTime);
    element.muted = true;
    element.playsInline = true;
    element.disablePictureInPicture = true;
    element.disableRemotePlayback = true;

    function pump() {
      if (!buffer || buffer.updating || disposed) return;
      try {
        const time = shortHistory || !segments.length ? element.currentTime : 0;
        // Lossless 4K fragments can fill Chrome's quota before the playback queue drains.
        if (shortHistory && time - lastTrim > .45 && trimHistory(time - .25)) return;
        if (segments.length) {
          appending = segments.shift();
          if (appending.entries[0]?.profileWindow) {
            const now = performance.now();
            for (const entry of appending.entries) entry.appendStart = now;
          }
          buffer.appendBuffer(appending.bytes);
        } else if (!shortHistory && time - lastTrim > 4) trimHistory(time - 2);
      } catch (error) {
        if (error.name === 'QuotaExceededError' && appending && !appending.retried) {
          try {
            if (trimHistory(element.currentTime - .12)) {
              appending.retried = true;
              segments.unshift(appending);
              appending = undefined;
              return;
            }
          } catch (trimError) {
            return onError(trimError);
          }
        }
        onError(error);
      }
    }

    function trimHistory(cutoff) {
      if (shortHistory) {
        // MSE removes through the next random access point. Keep the GOP containing the playhead.
        const sync = syncTimes.findLastIndex(time => time <= cutoff);
        if (sync < 0) return false;
        cutoff = syncTimes[sync] - .001;
        if (cutoff <= lastTrim) return false;
        if (sync) syncTimes.splice(0, sync);
      }
      if (!buffer.buffered.length || cutoff <= buffer.buffered.start(0)) return false;
      buffer.remove(0, cutoff);
      lastTrim = cutoff;
      return true;
    }

    function updateBuffer() {
      if (disposed) return;
      const completed = appending;
      try {
        const now = performance.now();
        const mode = playbackMode();
        useAdaptiveBuffer = mode === 'direct4k';
        const useLowLatency = (asyncHevcTargetLeadMs || asyncHevcStartupMs) && mode === 'lowLatency';
        const playbackReserveMs = mode === 'directQhd' ? directQhdLeadMs : 0;
        if (appending) {
          if (shortHistory) {
            const mask = hevcSyncSamples(appending.bytes, appending.entries.length);
            for (const [i, entry] of appending.entries.entries()) if (mask & (1 << i)) syncTimes.push(entry.tick / 90000);
          }
          if (appending.entries[0]?.profileWindow) for (const entry of appending.entries) entry.appendedAt = now;
          if (useAdaptiveBuffer && appending.entries.length && !appending.beforeReset) {
            const duration = appending.entries.length * appending.duration;
            const floor = Math.max(.030, 2 * appending.duration - .001);
            if (lastAppendAt === undefined) lowLead = Math.min(adaptive4kMaxLead, floor);
            else {
              // Closely spaced groups repay the deficit from a late append.
              const elapsed = Math.min(.2, (now - lastAppendAt) / 1000);
              supplyDeficit = Math.max(0, supplyDeficit * Math.exp(-elapsed / .25) + elapsed - duration);
              const decay = now < recoveryUntil ? 0 : elapsed * .018;
              lowLead = Math.min(adaptive4kMaxLead, Math.max(floor + supplyDeficit, lowLead - decay));
            }
            lastAppendAt = now;
          } else if (useLowLatency && appending.entries.length && !appending.beforeReset) {
            if (lastAppendAt !== undefined) {
              const gap = now - lastAppendAt - appending.entries.length * appending.duration * 1000;
              sourceJitterMs = Math.max(0, Math.min(20, gap - 8), sourceJitterMs * 0.97);
            }
            lastAppendAt = now;
          }
          appending = undefined;
        }
        const ranges = buffer.buffered;
        const tail = ranges.length - 1;
        readyThrough = tail >= 0 ? ranges.end(tail) : 0;
        const bufferStart = !starting && tail >= 0 ? ranges.start(tail) : 0;
        if (completed?.entries.length) {
          pendingFragments--;
          const first = completed.entries[0];
          const last = completed.entries.at(-1);
          if (!completed.beforeReset) lastAppended = last.tick;
          if (!completed.beforeReset && first.profileWindow) diagnostics('appends', { at: now, generation: first.generation,
            epoch: first.epoch, sourceId: first.sourceId, count: completed.entries.length, firstTick: first.tick, lastTick: last.tick,
            receivedAt: first.receivedAt, appendStart: first.appendStart, playTick: Math.round(element.currentTime * 90000),
            tailTick: Math.round(readyThrough * 90000), leadMs: bufferLead() * 1000, rate: element.playbackRate }, first.profileWindow);
        }
        const startupMs = useAdaptiveBuffer ? 31 : playbackReserveMs || (useLowLatency && asyncHevcStartupMs ? asyncHevcStartupMs : 25);
        const startupLead = Math.max(startupMs / 1000, frameDuration * 2 - 0.001);
        if (anchor !== undefined && !starting && tail >= 0 &&
            anchor + 0.00001 >= bufferStart && readyThrough - anchor >= startupLead) {
          starting = true;
          startupLeadMs = startupLead * 1000;
          element.currentTime = Math.max(anchor, bufferStart);
          element.play().catch(error => {
            if (error.name !== 'AbortError' && !disposed) onError(error);
          });
        } else if (useAdaptiveBuffer && !element.paused && !element.seeking) {
          const lead = bufferLead();
          const group = frameDuration * 2;
          if (lead > lowLead + group && now >= recoveryUntil) {
            if (element.playbackRate !== 1.02) catchUps++;
            element.playbackRate = 1.02;
          } else if (now < recoveryUntil && lead < lowLead - group / 2) {
            element.playbackRate = .98;
          } else if (element.playbackRate < 1 || lead <= lowLead + group / 2 || now < recoveryUntil) {
            element.playbackRate = 1;
          }
        } else if (!element.paused && !element.seeking) {
          const lead = bufferLead();
          lowLead = (playbackReserveMs || (useLowLatency ? asyncHevcTargetLeadMs : 0)) / 1000;
          const reserve = useLowLatency && lowLead ? (sourceJitterMs + (now < jitterHoldUntil ? 8 : 0)) / 1000 : 0;
          const catchUpAt = playbackReserveMs ? lowLead + 0.045 : lowLead ? lowLead + 0.010 + reserve : Math.max(0.080, frameDuration * 5);
          const stopAt = playbackReserveMs ? lowLead + 0.020 : lowLead ? lowLead + 0.004 + reserve : Math.max(0.047, frameDuration * 3);
          if (element.playbackRate === 1 && lead > catchUpAt) {
            element.playbackRate = lowLead ? 1.02 : 1.06;
            catchUps++;
          } else if (element.playbackRate !== 1 && lead <= stopAt) {
            element.playbackRate = 1;
          }
        }
      } catch (error) {
        return onError(error);
      }
      pump();
      if (completed?.entries.length) onCreditReleased(completed);
    }

    function presented(now, metadata) {
      ticket = element.requestVideoFrameCallback(presented);
      const tick = Math.round(metadata.mediaTime * 90000);
      const entry = timestamps.get(tick);
      if (entry) timestamps.delete(tick);
      if (!entry) return onFrame(now, metadata);
      if (element.paused) return onFrame(now, metadata, entry, true);
      lastPresented = tick;
      if (entry.profileWindow) {
        entry.bufferLeadMs = bufferLead() * 1000;
        entry.playbackRate = element.playbackRate;
        if (useAdaptiveBuffer) entry.targetLeadMs = lowLead * 1000;
      }
      onFrame(now, metadata, entry);
    }

    source.addEventListener('sourceopen', () => {
      if (buffer) return;
      try {
        buffer = source.addSourceBuffer(settings.mime);
        buffer.addEventListener('updateend', updateBuffer, options);
        buffer.addEventListener('error', () => onError(new LocalizedError(t('mseRejectedFragment'))), options);
        pump();
      } catch (error) {
        onError(error);
      }
    }, options);
    document.addEventListener('securitypolicyviolation', event => {
      if (source.readyState === 'closed' && event.disposition === 'enforce' && event.effectiveDirective === 'media-src' &&
          (event.blockedURI === url || (event.blockedURI === 'blob' && (!element.error || element.error.code === 4)))) {
        onError(new LocalizedError(t('mseCspBlocked')));
      }
    }, options);
    element.addEventListener('waiting', () => {
      waits++;
      diagnostics('waitEvents', () => ({ at: performance.now(), playTick: Math.round(element.currentTime * 90000),
        tailTick: Math.round(readyThrough * 90000), lastAppended, lastPresented, readyState: element.readyState,
        leadMs: bufferLead() * 1000, queuedSegments: segments.length, appending: appending?.entries[0]?.tick,
        seeking: element.seeking, paused: element.paused, rate: element.playbackRate }));
      if (lowLead && !element.paused && !element.seeking) {
        if (useAdaptiveBuffer && bufferLead() < frameDuration * 2) {
          const now = performance.now();
          if (now >= recoveryUntil) lowLead = Math.min(adaptive4kMaxLead, lowLead + frameDuration * 2);
          recoveryUntil = now + 1500;
        } else if (!useAdaptiveBuffer) jitterHoldUntil = performance.now() + 1500;
        element.playbackRate = 1;
      }
    }, options);
    element.addEventListener('error', () => {
      if (element.error) console.warn('Web VFG HEVC decoder error:', element.error.code, element.error.message);
      onError(new LocalizedError(t('mseDecodeFailed')));
    }, options);
    element.src = url;
    ticket = element.requestVideoFrameCallback(presented);
    return {
      configuration: { output: 'MSE', mime: settings.mime },
      get pendingFragments() { return pendingFragments; },
      get buffering() { return { waits, leadMs: lastAppended === undefined ? undefined : bufferLead() * 1000 }; },
      quality: () => {
        const quality = element.getVideoPlaybackQuality();
        return { waits, catchUps, total: quality.totalVideoFrames, dropped: quality.droppedVideoFrames,
          outputTime: element.currentTime, buffered: readyThrough, leadMs: bufferLead() * 1000, rate: element.playbackRate,
          targetLeadMs: lowLead * 1000, startupLeadMs };
      },
      append(bytes, entries, duration) {
        if (segments.length >= 30) return onError(new LocalizedError(t('mseBacklog')));
        anchor ??= entries[0].tick / 90000;
        frameDuration = duration;
        for (const entry of entries) timestamps.set(entry.tick, entry);
        while (timestamps.size > 180) timestamps.delete(timestamps.keys().next().value);
        segments.push({ bytes, entries, duration });
        pendingFragments++;
        if (pendingFragments === 1) pump();
      },
      reset() {
        element.pause();
        element.playbackRate = 1;
        // The next source group starts with an IDR. Keep the init and any active append.
        while (segments.at(-1)?.entries.length) {
          segments.pop();
          pendingFragments--;
        }
        if (appending) appending.beforeReset = true;
        timestamps.clear();
        anchor = undefined;
        starting = false;
        lastAppendAt = undefined;
        lastAppended = lastPresented = undefined;
        sourceJitterMs = jitterHoldUntil = lowLead = 0;
        supplyDeficit = recoveryUntil = 0;
      },
      dispose() {
        disposed = true;
        events.abort();
        segments.length = 0;
        timestamps.clear();
        appending = undefined;
        pendingFragments = 0;
        element.cancelVideoFrameCallback(ticket);
        element.pause();
        element.removeAttribute('src');
        element.load();
        URL.revokeObjectURL(url);
      },
    };
  }

  function start(video, connection) {
    let limits = connection.limits;
    const stream = frameStream(connection);
    const outputVideo = document.createElement('video');
    outputVideo.dataset.webVfg = '';
    outputVideo.setAttribute('aria-hidden', 'true');
    const overlayStyles = { position: 'fixed', display: 'block', visibility: 'hidden', 'pointer-events': 'none',
      top: '0px', left: '0px', right: 'auto', bottom: 'auto', margin: '0', border: '0', 'box-sizing': 'border-box',
      transform: 'none', translate: 'none', rotate: 'none', scale: 'none', zoom: '1', animation: 'none', transition: 'none' };
    let outputBox = { left: 0, top: 0, width: 256, height: 256 };
    for (const [name, value] of Object.entries({ ...overlayStyles,
      padding: '0', 'min-width': '0', 'min-height': '0', 'max-width': 'none', 'max-height': 'none',
      'object-fit': 'fill', 'object-position': 'center', contain: 'strict', 'will-change': 'transform', opacity: '1' })) {
      outputVideo.style.setProperty(name, value, 'important');
    }
    setOutputBox(outputBox);
    video.before(outputVideo);
    delete document.documentElement.dataset.webVfgLastStatus;
    const listeners = new AbortController();
    const pending = [];
    const pendingAdmissions = [];
    const pairFrame = framePairing();
    const samples = [];
    let profileWindow = 0;
    let statsMode = 'off';
    let profile, debugProfiling = false, nextDiagnosticId = 0, statsPanel, detailedStats, statsWindow, statsPosition, statsEpochAt = 0;
    let statsPictureReason = 'statsWaitingOutput', outputOrdinalIssue;
    const counters = { captured: 0, sent: 0, accepted: 0, received: 0, queueDrops: 0, lateDrops: 0, drawn: 0, resets: 0,
      sourceCallbacks: 0, sourceSubmitted: 0, sourceUnknownOrdinals: 0, sourceFiltered: 0, sourceGateFiltered: 0,
      sourceDuplicatePts: 0, sourcePtsGaps: 0, bridgedGaps: 0, rgbaInputs: 0,
      singleGroups: 0, doubleGroups: 0, appended: 0, appendedSynthetic: 0, drawnSynthetic: 0,
      outputCallbacks: 0, compositorSubmitted: 0, outputCallbackMisses: 0, outputUnmatched: 0, outputFiltered: 0,
      outputPtsGaps: 0, captureGaps: 0, outputVisibilityChanges: 0, originalVisibilityChanges: 0, nv12Inputs: 0,
      i420Inputs: 0, inputAllocations: 0, callbackMisses: 0, bufferedFrames: 0, drainedFrames: 0, sendBufferedFrames: 0,
      copyBusyDrops: 0, uplinkCreditDrops: 0, replyCreditDrops: 0, socketBackpressureDrops: 0, expiredDrops: 0,
      uplinkReadbackWaits: 0, asyncNv12Readbacks: 0, asyncNv12Fallbacks: 0, asyncNv12Probes: 0 };
    let active = true;
    const nv12Slots = Array.from({ length: readbackConcurrency }, () => ({ busy: false, pixels: undefined }));
    // Zero allows normal reads. A finite deadline allows one probe, Infinity disables sharing.
    let sharedRetryAt = 0, sharedProbe;
    function resetSharedReadback() {
      sharedRetryAt = 0;
      sharedProbe = undefined;
    }
    let waitingInput;
    const readbacks = [];
    let readbackRetry;
    let output, settings, animationTicket, epoch = 0, previous, lastDrawn;
    let outputClip, usable = false, checkGeometry = true, lastGeometryCheck = 0, lastDiscovery = 0;
    let presentation = 'window';
    let fullscreenTarget, pictureInPicture = false, controlsUntil = 0, pointerOverControls = false;
    let originalStyle, copiedStyle, outputVisible = false;
    let padding, videoListeners;
    let width, height, sourceWidth = video.videoWidth, sourceHeight = video.videoHeight;
    const inputPrefix = 12;
    const inputBuffers = new Map();
    function inputPacket(bytes) {
      const packet = inputBuffers.get(bytes)?.pop();
      if (packet) return packet;
      counters.inputAllocations++;
      return new ArrayBuffer(bytes);
    }
    const recycleInput = data => {
      const bytes = data.byteLength - inputPrefix;
      if (active && (bytes === width * height * 1.5 || bytes === width * height * 4)) {
        const pool = inputBuffers.get(data.byteLength) ?? [];
        if (pool.length < 4) pool.push(data);
        inputBuffers.set(data.byteLength, pool);
      }
    };
    let generation = 0, configuring = false, missingSince, setupTimer;
    let lastSourcePts, lastSourceNumber, lastOutputNumber, nextOutputTick, pairSegment = 0;
    let outputOrdinalBreaks = 0;
    const pipelineHistory = [];
    const intervals = [];
    const sortedIntervals = [];
    let pendingInterval;
    function clearIntervals() {
      intervals.length = sortedIntervals.length = 0;
      pendingInterval = undefined;
    }

    // Normally the first consumer is sendInput after copyTo settles. A blocked readback
    // still updates the median before the next gap check, without posting a task per frame.
    function frameInterval() {
      if (pendingInterval !== undefined) {
        const delta = pendingInterval;
        pendingInterval = undefined;
        if (intervals.length === 17) sortedIntervals.splice(sortedIntervals.indexOf(intervals.shift()), 1);
        intervals.push(delta);
        let position = sortedIntervals.length;
        while (position && sortedIntervals[position - 1] > delta) position--;
        sortedIntervals.splice(position, 0, delta);
      }
      return sortedIntervals[sortedIntervals.length >> 1];
    }

    function hideOriginal() {
      const styles = {
        'object-position': `left ${video.offsetWidth + 1}px top 0px`,
        overflow: 'clip',
        'background-color': 'transparent',
        'background-image': 'none',
        ...(getComputedStyle(video).position === 'static' ? { position: 'relative' } : {}),
      };
      originalStyle = Object.keys(styles).map(name => [name, video.style.getPropertyValue(name), video.style.getPropertyPriority(name)]);
      for (const [name, value] of Object.entries(styles)) video.style.setProperty(name, value, 'important');
      video.dataset.webVfgHidden = '';
      outputVideo.style.zIndex = getComputedStyle(video).zIndex;
      outputVideo.dataset.sourcePictureSuppressed = 'true';
      counters.originalVisibilityChanges++;
    }

    function restoreStyle(target, styles) {
      for (const [name, value, priority] of styles) {
        if (value) target.style.setProperty(name, value, priority);
        else target.style.removeProperty(name);
      }
      delete target.dataset.webVfgHidden;
    }

    function show(visible, reason = 'statsWaitingOutput') {
      if (!visible) statsPictureReason = reason;
      const showOriginal = !visible;
      if (!showOriginal && !originalStyle) {
        hideOriginal();
      } else if (showOriginal && originalStyle) {
        restoreStyle(video, originalStyle);
        originalStyle = undefined;
        delete outputVideo.dataset.sourcePictureSuppressed;
        counters.originalVisibilityChanges++;
      }
      if (outputVisible !== visible) {
        outputVisible = visible;
        outputVideo.style.setProperty('visibility', visible ? 'visible' : 'hidden', 'important');
        counters.outputVisibilityChanges++;
      }
    }

    function pipelineSnapshot(at) {
      return { at, values: { ...counters, sourceDroppedVideoFrames: video.getVideoPlaybackQuality().droppedVideoFrames,
        droppedVideoFrames: outputVideo.getVideoPlaybackQuality().droppedVideoFrames } };
    }

    function resetPipelineWindow() {
      pipelineHistory.length = 0;
      if (profile) {
        profile.blocking = {};
        pipelineHistory.push(pipelineSnapshot(performance.now()));
      }
    }

    function recentPipeline(at = performance.now()) {
      if (!profile) return;
      const end = pipelineSnapshot(at);
      const start = pipelineHistory.find(row => end.at - row.at <= 10500) ?? end;
      const counts = {};
      for (const [key, value] of Object.entries(end.values)) {
        const delta = value - start.values[key];
        if (Number.isFinite(delta) && delta >= 0) counts[key] = delta;
      }
      const sourceCallbackFps = end.at > start.at ? counts.sourceCallbacks * 1000 / (end.at - start.at) : null;
      const captureCoverage = counts.sourceSubmitted && !counts.sourceUnknownOrdinals ? counts.captured / counts.sourceSubmitted : null;
      return { generation, epoch, from: start.at, until: end.at, counts, sourceCallbackFps, captureCoverage,
        pendingAdmissions: pendingAdmissions.length, pendingReplies: pending.length, pendingFragments: output?.pendingFragments ?? 0 };
    }

    function report() {
      const interval = frameInterval();
      outputVideo.dataset.report = JSON.stringify({ settings, counters, generation, epoch, recent: recentPipeline(), transport: stream.transport, samples,
        sourceWidth, sourceHeight, presentation, nominalSourceFps: interval ? 1000 / interval : null,
        audioBytes: video.webkitAudioDecodedByteCount, controls: video.controls, paused: video.paused, profile, media: output?.quality?.() });
    }

    function record(series, row) {
      series.push(row);
      if (series.length > 1200) series.shift();
    }

    let taskObserver;
    function observeLongTasks(measure) {
      if (!globalThis.PerformanceObserver?.supportedEntryTypes?.includes('longtask')) return;
      try {
        const observer = new PerformanceObserver(list => {
          for (const entry of list.getEntries()) record(measure.longTasks, [entry.startTime, entry.duration]);
        });
        observer.observe({ type: 'longtask' });
        measure.longTasks = [];
        taskObserver = observer;
      } catch { /* Optional timing data may be unavailable. */ }
    }

    function updateProfiling() {
      const enabled = debugProfiling || statsMode === 'detailed';
      if (enabled && output && stream.enableProfiling && !profile) {
        profileWindow++;
        profile = { source: [], rgbaFallbacks: [], capture: [], transport: [], serverSends: [], ingress: [], mse: [], appends: [], waitEvents: [] };
        resetPipelineWindow();
        observeLongTasks(profile);
        stream.enableProfiling(nextDiagnosticId, settings?.returnDiagnostics === true);
      } else if (!enabled && profile) {
        taskObserver?.disconnect();
        taskObserver = undefined;
        profile = undefined;
        samples.length = 0;
        resetPipelineWindow();
        stream.disableProfiling();
      }
    }

    function outputStatsSnapshot(at) {
      return { at, drawn: counters.drawn, compositorSubmitted: counters.compositorSubmitted,
        outputVisibilityChanges: counters.outputVisibilityChanges, outputOrdinalBreaks,
        hasOrdinal: lastOutputNumber !== undefined };
    }

    function hasOutputOrdinals() {
      return statsWindow.hasOrdinal && statsWindow.outputOrdinalBreaks === outputOrdinalBreaks;
    }

    function statsSnapshot(at) {
      const buffering = output?.buffering;
      return { at, ...counters, outputOrdinalBreaks, hasOrdinal: lastOutputNumber !== undefined,
        sourceDrops: video.getVideoPlaybackQuality().droppedVideoFrames,
        outputDrops: outputVideo.getVideoPlaybackQuality().droppedVideoFrames,
        waits: buffering?.waits, leadMs: buffering?.leadMs };
    }

    function createDetailedStats() {
      const append = (parent, styles = {}) => {
        const node = document.createElement('div');
        for (const [name, value] of Object.entries({ display: 'block', margin: '0', padding: '0', font: 'inherit', ...styles })) {
          node.style.setProperty(name, value, 'important');
        }
        parent.append(node);
        return node;
      };
      const wrap = parent => append(parent, { display: 'flex', 'flex-wrap': 'wrap', gap: '0 10px' });
      const muted = { color: '#c5ced8' };
      const emphasis = { 'font-weight': 'bold' };
      const section = (parent, key) => {
        const node = append(parent, { 'margin-top': '4px' });
        append(node, emphasis).textContent = t(key);
        return node;
      };
      const header = wrap(statsPanel);
      const sourceSummary = append(header, emphasis);
      const outputSummary = append(header, emphasis);
      const pictureNote = append(statsPanel, muted);
      const windowLabel = append(statsPanel, muted);
      const details = append(statsPanel);
      const flow = append(details, { display: 'grid', gap: '4px 12px',
        'grid-template-columns': 'repeat(auto-fit, minmax(min(100%, 230px), 1fr))' });
      const inputStage = section(flow, 'statsInputStage');
      const sourceRow = wrap(inputStage);
      const uploadRates = append(inputStage);
      const rates = new Map();
      const outputStage = section(flow, 'statsOutputStage');
      const deliveryRow = wrap(outputStage);
      for (const [row, entries] of [[sourceRow, [['sourceSubmitted', 'statsSourceSubmitted'], ['sourceCallbacks', 'statsSourceCallbacks']]],
        [deliveryRow, [['received', 'statsReceived'], ['appended', 'statsAppended']]]]) {
        for (const [key, label] of entries) rates.set(key, { label, node: append(row) });
      }
      const dropsRow = wrap(inputStage);
      const drops = ['statsCallbackMisses', 'statsSourceDrops', 'statsCaptureDrops'].map(key => [key, append(dropsRow, muted)]);
      const coverage = append(inputStage, muted);
      const inputFallback = append(inputStage, muted);
      const outputRow = wrap(outputStage);
      const compositor = append(outputRow);
      const outputRate = append(outputRow);
      const outputCounts = wrap(outputStage);
      const outputDrops = append(outputCounts, muted);
      const outputMisses = append(outputCounts, muted);
      const mseRow = wrap(outputStage);
      const mseWaits = append(mseRow, muted);
      const mseLead = append(mseRow, muted);

      const latencyStage = section(details, 'statsLatencyHeading');
      const latencies = new Map();
      const latencyItem = (row, key) => {
        const item = append(row, { display: 'flex', gap: '4px', 'align-items': 'baseline' });
        append(item).textContent = t(key);
        latencies.set(key, { value: append(item, { 'white-space': 'nowrap' }),
          count: append(item, { ...muted, 'white-space': 'nowrap' }) });
      };
      latencyItem(latencyStage, 'statsDisplayLatency');
      for (const [title, keys] of [
        ['statsCaptureStage', ['statsReadback', 'statsUpload']],
        ['statsHostStage', ['statsHostInput', 'statsVfg', 'statsEncode', 'statsHostOutput']],
        ['statsDeliveryStage', ['statsDownload', 'statsAppend', 'statsAfterAppend']],
      ]) {
        const row = wrap(latencyStage);
        append(row, emphasis).textContent = t(title);
        for (const key of keys) latencyItem(row, key);
      }
      const sparseNote = append(latencyStage, muted);
      sparseNote.textContent = t('statsSparseNote');
      return { sourceSummary, outputSummary, pictureNote, windowLabel, rates, uploadRates, compositor, outputRate,
        outputDrops, outputMisses, mseWaits, mseLead, details, drops, coverage, inputFallback, latencies, sparseNote };
    }

    const sourcePlayingForStats = () => enabled() && video.isConnected && !video.ended && video.readyState >= 2;
    function updateDetailedPicture() {
      detailedStats.pictureChanges = counters.outputVisibilityChanges;
      detailedStats.pictureReason = statsPictureReason;
      detailedStats.outputSummary.textContent = t('statsOutputSummary', '—', '');
      detailedStats.pictureNote.textContent = outputVisible ? t('statsOutputSampling') :
        t('statsOriginalReason', t(statsPictureReason));
      detailedStats.compositor.textContent = t('statsCompositor', '—');
      detailedStats.outputRate.textContent = t('statsOutput', '—');
      detailedStats.outputMisses.textContent = t('statsOutputMisses', '—');
    }

    function restartStatsWindow() {
      if (!statsPanel) return;
      if (statsMode === 'compact') {
        statsWindow = undefined;
        statsPanel.textContent = '';
        statsPanel.style.setProperty('display', 'none', 'important');
        return;
      }
      statsPanel.style.setProperty('display', 'block', 'important');
      statsWindow = sourcePlayingForStats() ? statsSnapshot(performance.now()) : undefined;
      updateDetailedPicture();
      detailedStats.sourceSummary.textContent = t('statsSourceSummary', sourceWidth, sourceHeight, '—');
      detailedStats.windowLabel.textContent = t(statsWindow ? 'statsCollecting' : 'statsWaiting');
      detailedStats.details.style.setProperty('display', 'none', 'important');
    }

    function setStatsMode(mode) {
      if (mode !== 'compact' && mode !== 'detailed') mode = 'off';
      if (mode === statsMode) return;
      statsMode = mode;
      if (mode === 'off') {
        statsPanel.remove();
        statsPanel = detailedStats = statsWindow = statsPosition = undefined;
        updateProfiling();
        return;
      }
      if (!statsPanel) {
        statsPanel = document.createElement('div');
        statsPanel.dataset.webVfgStats = '';
        statsPanel.setAttribute('aria-hidden', 'true');
        const styles = { ...overlayStyles, 'z-index': '2147483647', 'user-select': 'none',
          width: 'max-content', 'max-width': 'calc(100vw - 16px)',
          'border-radius': '4px', contain: 'content',
          background: 'rgba(16, 19, 24, .86)', color: '#fff', 'overflow-wrap': 'anywhere', 'text-align': 'left', 'color-scheme': 'dark' };
        for (const [name, value] of Object.entries(styles)) statsPanel.style.setProperty(name, value, 'important');
        outputVideo.before(statsPanel);
        if (presentation === 'native-fullscreen') showInTopLayer(statsPanel);
        statsPosition = undefined;
        checkGeometry = true;
      }
      statsPanel.style.setProperty('padding', mode === 'compact' ? '3px 7px' : '7px 9px', 'important');
      statsPanel.style.setProperty('width', mode === 'compact' ? 'max-content' : '520px', 'important');
      statsPanel.style.setProperty('white-space', mode === 'compact' ? 'nowrap' : 'normal', 'important');
      statsPanel.style.setProperty('font', mode === 'compact' ? '12px/1.45 ui-monospace, Consolas, monospace' : '12px/1.45 system-ui, sans-serif', 'important');
      statsPanel.style.setProperty('font-variant-numeric', 'tabular-nums', 'important');
      statsPanel.dataset.webVfgStats = mode;
      statsPanel.textContent = '';
      detailedStats = mode === 'detailed' ? createDetailedStats() : undefined;
      statsPosition = undefined;
      checkGeometry = true;
      restartStatsWindow();
      updateProfiling();
    }

    function updateCompactStats(now) {
      if (!enabled() || video.ended || !video.isConnected) {
        if (statsWindow) restartStatsWindow();
        return;
      }
      const elapsed = now - statsWindow?.at;
      const samePicture = statsWindow?.outputVisibilityChanges === counters.outputVisibilityChanges;
      if (samePicture && elapsed < 1000) return;
      const cadence = sourceCadences.get(video);
      const first = cadence?.[0], last = cadence?.at(-1);
      const sourceFps = last?.mediaTime > first?.mediaTime ?
        Math.round((last.presentedFrames - first.presentedFrames) / (last.mediaTime - first.mediaTime)) : '—';
      let outputFps = '—';
      if (outputVisible && samePicture) {
        const submitted = hasOutputOrdinals();
        const counter = submitted ? 'compositorSubmitted' : 'drawn';
        outputFps = Math.round((counters[counter] - statsWindow[counter]) * 1000 / elapsed);
      }
      const label = t('statsCompactFps', sourceFps, outputFps);
      if (statsPanel.textContent !== label) statsPanel.textContent = label;
      if (!statsWindow) statsPanel.style.setProperty('display', 'block', 'important');
      statsWindow = outputStatsSnapshot(now);
    }

    function updateDetailedStats(now) {
      if (!sourcePlayingForStats()) {
        if (statsWindow) restartStatsWindow();
        return;
      }
      if (detailedStats.pictureChanges !== counters.outputVisibilityChanges ||
          (!outputVisible && detailedStats.pictureReason !== statsPictureReason)) updateDetailedPicture();
      if (!output || !profile) return;
      if (!statsWindow) return restartStatsWindow();
      if (now - statsWindow.at < 1000) return;
      const current = statsSnapshot(now);
      const elapsed = (current.at - statsWindow.at) / 1000;
      const change = key => current[key] - statsWindow[key];
      const fps = key => (change(key) / elapsed).toFixed(1);
      const since = now - 5000;
      const recent = (rows, time = 'at') => rows.filter(row => row.epoch === epoch && row[time] >= since);
      let sparse = false;
      const latency = (key, rows, sample, estimated = false) => {
        const values = rows.map(sample).filter(value => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
        const size = values.length;
        const p95 = values[Math.ceil(size * .95) - 1];
        const few = size > 0 && size < 20;
        const { value, count } = detailedStats.latencies.get(key);
        const milliseconds = !estimated && p95 > 0 && p95 < .1 ? '<0.1' : p95?.toFixed(1);
        value.textContent = size ? `${estimated ? '≈' : ''}${milliseconds}` : '—';
        count.textContent = size ? `(${size})${few ? '*' : ''}` : '';
        sparse ||= few;
      };
      const capture = recent(profile.capture, 'sentAt');
      const transport = recent(profile.transport).filter(row => row.first);
      const presented = recent(profile.mse);
      const ids = new Set(transport.map(row => row.packetId));
      const host = profile.serverSends.filter(([packetId]) => ids.has(packetId));
      const latest = capture.at(-1);
      const cadence = sourceCadences.get(video);
      const first = cadence?.find(row => row.at >= Math.max(statsEpochAt, since)), last = cadence?.at(-1);
      const sourceFps = last?.mediaTime > first?.mediaTime ?
        ((last.presentedFrames - first.presentedFrames) / (last.mediaTime - first.mediaTime)).toFixed(1) : '—';
      detailedStats.sourceSummary.textContent = t('statsSourceSummary', sourceWidth, sourceHeight, sourceFps);
      detailedStats.windowLabel.textContent = t('statsWindowDuration', elapsed.toFixed(1));
      for (const [key, { label, node }] of detailedStats.rates) {
        const unknown = key === 'sourceSubmitted' && (lastSourceNumber === undefined || change('sourceUnknownOrdinals'));
        node.textContent = t(label, unknown ? '—' : fps(key));
      }
      detailedStats.uploadRates.textContent = t('statsUploadRates', fps('sent'), fps('accepted'));
      const enhanced = outputVisible && !change('outputVisibilityChanges');
      const submitted = enhanced && hasOutputOrdinals();
      if (enhanced) {
        const basis = t(submitted ? 'statsCompositorBasis' : 'statsCallbackBasis');
        const reason = change('outputOrdinalBreaks') ? outputOrdinalIssue : 'statsOrdinalBaseline';
        detailedStats.outputSummary.textContent = t('statsOutputSummary', fps(submitted ? 'compositorSubmitted' : 'drawn'), basis);
        detailedStats.pictureNote.textContent = submitted ? '' : t(reason);
      }
      detailedStats.compositor.textContent = t('statsCompositor', submitted ? fps('compositorSubmitted') : '—');
      detailedStats.outputRate.textContent = t('statsOutput', enhanced ? fps('drawn') : '—');
      detailedStats.outputMisses.textContent = t('statsOutputMisses', submitted ? change('outputCallbackMisses') : '—');
      const outputDrops = change('outputDrops');
      detailedStats.outputDrops.textContent = t('statsOutputDrops', outputDrops >= 0 ? outputDrops : '—');
      const waits = change('waits');
      detailedStats.mseWaits.textContent = t('statsMseWaits', waits >= 0 ? waits : '—');
      detailedStats.mseLead.textContent = t('statsMseLead', Number.isFinite(current.leadMs) ? current.leadMs.toFixed(0) : '—');
      const sourceDrops = change('sourceDrops');
      const drops = [change('sourceUnknownOrdinals') ? '—' : change('callbackMisses'),
        sourceDrops >= 0 ? sourceDrops : '—', change('queueDrops')];
      const summary = recentPipeline(now);
      detailedStats.coverage.textContent = t('statsCaptureCoverage', ((summary.until - summary.from) / 1000).toFixed(1),
        summary.captureCoverage === null ? '—' : (summary.captureCoverage * 100).toFixed(1) + '%');
      detailedStats.drops.forEach(([key, node], index) => { node.textContent = t(key, drops[index]); });
      detailedStats.inputFallback.textContent = latest?.rgbaReason ? t('statsInputFallback', t('rgba_' + latest.rgbaReason)) : '';
      latency('statsDisplayLatency', presented, row => row.captureToDisplayMs);
      latency('statsReadback', capture, row => row.copyMs);
      latency('statsUpload', transport, row => row.hostReceivedAt - row.uploadSocketAt, true);
      latency('statsHostInput', host, row => row[3]);
      latency('statsVfg', transport, row => row.vfgMs);
      latency('statsEncode', transport, row => row.encodeMs.reduce((sum, time) => sum + time, 0));
      latency('statsHostOutput', transport, row => row.backendQueueMs);
      latency('statsDownload', transport, row => row.receiveSocketAt - row.hostSendAt, true);
      latency('statsAppend', recent(profile.appends), row => row.at - row.receivedAt);
      latency('statsAfterAppend', presented, row => row.appendToDisplayMs);
      detailedStats.sparseNote.style.setProperty('display', sparse ? 'block' : 'none', 'important');
      detailedStats.details.style.setProperty('display', 'block', 'important');
      statsWindow = current;
    }

    stream.ondiagnostic = ({ id, socketAt, sendMs }) => {
      const input = pending.find(entry => entry.id === id);
      if (input) {
        input.socketAt = socketAt;
        input.sendMs = sendMs;
      }
    };

    function stop(message = t('sourceRestored')) {
      if (!active) return;
      active = false;
      status = message;
      session = null;
      listeners.abort();
      taskObserver?.disconnect();
      statsPanel?.remove();
      videoListeners?.abort();
      resizeObserver.disconnect();
      clearTimeout(setupTimer);
      if (animationTicket !== undefined) cancelAnimationFrame(animationTicket);
      stream.close();
      inputBuffers.clear();
      for (const slot of nv12Slots) slot.pixels = undefined;
      clearWaitingInput();
      discardReadbacks();
      for (const readback of readbacks) clearTimeout(readback.timeout);
      pending.length = pendingAdmissions.length = 0;
      show(false);
      report();
      output?.dispose();
      document.documentElement.dataset.webVfgLastReport = outputVideo.dataset.report;
      document.documentElement.dataset.webVfgLastStatus = message;
      outputVideo.remove();
      cors?.stopPatched?.();
    }

    function failEnhancement(reason) {
      const failure = { source: video.srcObject || video.currentSrc, reason };
      enhancementFailures.set(video, failure);
      stop(reason);
      return failure;
    }

    function reset(reason) {
      epoch++;
      sharedProbe = undefined;
      clearWaitingInput();
      discardReadbacks();
      statsEpochAt = performance.now();
      counters.resets++;
      previous = lastDrawn = undefined;
      lastSourcePts = lastSourceNumber = lastOutputNumber = nextOutputTick = undefined;
      resetPipelineWindow();
      output?.reset();
      show(false, reason);
      restartStatsWindow();
    }

    function configure() {
      if (stream.readyState !== WebSocket.OPEN) return;
      if (!sourceAllowed()) return;
      sourceWidth = video.videoWidth;
      sourceHeight = video.videoHeight;
      width = even(sourceWidth);
      height = even(sourceHeight);
      inputBuffers.clear();
      for (const slot of nv12Slots) slot.pixels = undefined;
      generation++;
      resetSharedReadback();
      configuring = true;
      reset(generation > 1 ? 'statsOutputReconfiguring' : undefined);
      clearIntervals();
      checkGeometry = true;
      delete outputVideo.dataset.ready;
      const oldOutput = output;
      output = undefined;
      oldOutput?.dispose();
      clearTimeout(setupTimer);
      setupTimer = setTimeout(() => failEnhancement(t('resolutionSetupTimeout')), 18000);
      status = t('resolutionSetup', sourceWidth, sourceHeight);
      try {
        stream.send(JSON.stringify({ type: 'configure', width, height, generation }));
      } catch {
        failEnhancement(t('configureSendFailed'));
      }
    }

    function observeSource(pts, presented) {
      if (pts < lastSourcePts || presented < lastSourceNumber) {
        reset();
        clearIntervals();
      }
      const distance = presented - lastSourceNumber;
      const elapsed = pts - lastSourcePts;
      if (isFiniteNumber(presented)) {
        counters.sourceSubmitted += lastSourceNumber === undefined ? 1 : distance;
        if (distance > 1) counters.callbackMisses += distance - 1;
        lastSourceNumber = presented;
      } else {
        counters.sourceUnknownOrdinals++;
        lastSourceNumber = undefined;
      }
      if (elapsed === 0) counters.sourceDuplicatePts++;
      if (elapsed === 0 || distance === 0) pairSegment++;
      lastSourcePts = pts;
      const interval = frameInterval();
      if (interval && elapsed > 1.75 * interval) counters.sourcePtsGaps++;
      const delta = elapsed / (distance > 0 ? distance : 1);
      if (delta >= 4 && delta <= 250) pendingInterval = delta;
    }

    function enabled() {
      return !video.paused && !video.seeking && video.playbackRate === 1 && !document.hidden &&
        presentation !== 'original';
    }

    function showInTopLayer(element) {
      // Chrome paints a native fullscreen video above its DOM siblings.
      element.setAttribute('popover', 'manual');
      try {
        element.showPopover();
        if (element.matches(':popover-open')) return true;
      } catch {}
      element.removeAttribute('popover');
      return false;
    }

    function syncPresentation() {
      const fullscreen = fullscreenElement(video);
      const pip = document.pictureInPictureElement === video;
      const moved = outputVideo.parentNode !== video.parentNode || outputVideo.nextElementSibling !== video;
      if (fullscreenTarget === fullscreen && pictureInPicture === pip && !moved) {
        if (presentation === 'native-fullscreen' && !outputVideo.matches(':popover-open')) {
          presentation = outputVideo.dataset.presentation = 'original';
          outputVideo.removeAttribute('popover');
          statsPanel?.removeAttribute('popover');
          reset();
        }
        return;
      }
      fullscreenTarget = fullscreen;
      pictureInPicture = pip;
      outputVideo.removeAttribute('popover');
      statsPanel?.removeAttribute('popover');
      if (moved) {
        video.before(outputVideo);
        if (statsPanel) outputVideo.before(statsPanel);
      }
      let next = 'window';
      if (pip || (fullscreen && !inside(video, fullscreen))) next = 'original';
      else if (fullscreen === video) {
        next = showInTopLayer(outputVideo) ? 'native-fullscreen' : 'original';
        if (next === 'native-fullscreen') {
          if (statsPanel) showInTopLayer(statsPanel);
          controlsUntil = performance.now() + 3200;
          pointerOverControls = false;
        }
      } else if (fullscreen) next = 'fullscreen';
      if (moved || (presentation === 'original') !== (next === 'original')) reset();
      presentation = next;
      statsPanel?.style.setProperty('visibility', 'hidden', 'important');
      outputVideo.dataset.presentation = next;
      checkGeometry = true;
    }

    const nativeControlsHeight = 96;
    function keepNativeControlsVisible(event) {
      if (presentation !== 'native-fullscreen' || !video.controls) return;
      const now = performance.now();
      const wasVisible = pointerOverControls || now < controlsUntil;
      if (event.type.startsWith('pointer')) {
        pointerOverControls = event.clientY >= video.getBoundingClientRect().bottom - nativeControlsHeight;
      }
      controlsUntil = now + 3200;
      if (!wasVisible) checkGeometry = true;
    }

    function renderStatus() {
      if (presentation === 'original') return t('presentationOriginal');
      if (output && !outputVisible && !video.paused) return t('presentationWaiting');
      return status;
    }

    function capture(now, metadata, updateCadence) {
      const begin = profile && performance.now();
      const duplicate = updateCadence(now, metadata);
      const pts = metadata.mediaTime * 1000;
      observeSource(pts, metadata.presentedFrames);
      counters.sourceCallbacks++;
      if (!profile) return captureSource(now, metadata, pts, duplicate);
      const measure = profile, sourceEpoch = epoch, sourceGeneration = generation;
      captureSource(now, metadata, pts, duplicate);
      record(measure.source, { at: now, generation: sourceGeneration, epoch: sourceEpoch, pts, presented: metadata.presentedFrames,
        dispatchMs: begin - now, submissionToCallbackMs: begin - metadata.presentationTime, syncMs: performance.now() - begin });
    }

    function captureSource(now, metadata, pts, duplicate) {
      if (duplicate || !enabled() || video.readyState < 2) {
        counters.sourceFiltered++;
        return;
      }
      const w = video.videoWidth, h = video.videoHeight;
      if (!sourceAllowed(w, h)) {
        counters.sourceGateFiltered++;
        counters.sourceFiltered++;
        return;
      }
      if (!output) {
        counters.sourceFiltered++;
        if (!configuring && generation === 0) configure();
        return;
      }
      if (w !== sourceWidth || h !== sourceHeight) return configure();
      if (video.mediaKeys) return stop(t('sourceProtectedStop'));
      if (previous && pts <= previous.pts) {
        counters.sourceFiltered++;
        return;
      }

      // Pin the decoded image before a potentially large pending send.
      const begin = profile ? performance.now() : 0;
      let frame;
      try {
        frame = new VideoFrame(video, { timestamp: Math.round(pts * 1000) });
      } catch (error) {
        if (error.name === 'SecurityError') cors?.unreadable(video);
        return stop(frameReadError(error));
      }
      const wrapped = profile ? performance.now() - begin : undefined;
      counters.captured++;
      if (readbacks[0]?.complete) drainCapture(false);
      if (!active || !output || (previous && pts <= previous.pts)) return frame.close();
      submitFrame(now, metadata, frame, wrapped, false);
    }

    // A full window has a fresh last object after each distinct timestamp.
    // On seek or resize the window empties and cannot yield a cache hit.
    let boundCadence, allowedSample;
    function sourceAllowed(w = video.videoWidth, h = video.videoHeight) {
      const sample = boundCadence[cadenceSampleCount - 1];
      if (sample && sample === allowedSample && w === sourceWidth && h === sourceHeight) return true;
      const eligibility = sourceEligibility(video, limits, w, h, boundCadence);
      if (!eligibility.reason) {
        allowedSample = sample;
        return true;
      }
      if (eligibility.waiting) show(false, 'statsOutputSourceWaiting');
      else stop(eligibility.reason);
      return false;
    }

    function sendBlock() {
      if (pendingAdmissions.length >= 4) return 'uplinkCreditDrops';
      if (pending.length + output.pendingFragments >= frameGroupLimit) return 'replyCreditDrops';
      if (stream.bufferedAmount > width * height * 4) return 'socketBackpressureDrops';
    }

    function countCaptureDrop(reason) {
      counters[reason]++;
      counters.queueDrops++;
    }

    // Time only the first reason blocking a frame, including frames superseded or expired before send.
    function startBlock(item, reason) {
      if (!profile || item.block) return;
      item.block = { reason, at: performance.now(), totals: profile.blocking };
    }

    function finishBlock(item, expired = false) {
      if (!item?.block) return;
      const { reason, at, totals } = item.block;
      item.block = undefined;
      const elapsed = performance.now() - at;
      const stats = totals[reason] ??= { frames: 0, totalMs: 0, maxMs: 0, expired: 0 };
      stats.frames++;
      stats.totalMs += elapsed;
      stats.maxMs = Math.max(stats.maxMs, elapsed);
      if (expired) stats.expired++;
    }

    function clearWaitingInput() {
      finishBlock(waitingInput);
      clearTimeout(readbackRetry);
      readbackRetry = undefined;
      waitingInput?.frame.close();
      waitingInput = undefined;
    }

    function releaseReadback(ready, expired = false) {
      finishBlock(ready, expired);
      if (ready.packRetry !== undefined) clearTimeout(ready.packRetry);
      readbacks.splice(readbacks.indexOf(ready), 1);
      if (ready.slot) ready.slot.busy = false;
      if (ready.packet) recycleInput(ready.packet);
    }

    function copyFrame(frame, target, options, ready) {
      const started = ready.measure ? performance.now() : 0;
      let readback;
      try {
        readback = frame.copyTo(target, options);
      } finally {
        if (ready.measure) ready.copyCallMs = (ready.copyCallMs ?? 0) + (performance.now() - started);
      }
      ready.timeout ??= setTimeout(() => stop(t('frameReadbackTimeout')), readbackTimeoutMs);
      return readback;
    }

    function discardReadbacks() {
      for (const ready of [...readbacks]) if (ready.complete) releaseReadback(ready);
    }

    function remainingAge(now) {
      const limit = width * height >= 3840 * 2160 ? 90 : Math.min(40, (frameInterval() || 1000 / 60) * 1.5);
      return limit - (performance.now() - now);
    }

    function expired(now) {
      return remainingAge(now) < 0;
    }

    function deferReadback() {
      if (!protectUplinkReadback || width * height !== 2560 * 1440 ||
          stream.bufferedAmount < uplinkReadbackBacklog) return false;
      const interval = frameInterval();
      return interval >= 31 && interval <= 36;
    }

    function retryReadback(delay = 1) {
      if (readbackRetry !== undefined) return;
      readbackRetry = setTimeout(() => {
        readbackRetry = undefined;
        drainCapture();
      }, delay);
    }

    function waitForCredit(reason, remaining) {
      // ACK and updateend wake the queue. WebSocket has no bufferedAmount drain event.
      const expiry = Math.max(1, Math.floor(remaining) + 1);
      retryReadback(reason === 'socketBackpressureDrops' ? Math.min(4, expiry) : expiry);
    }

    function deferPack(ready, backlog) {
      if (backlog < uplinkReadbackBacklog) return false;
      const now = performance.now();
      const largeBacklog = backlog >= uplinkPackBacklogLimit;
      const budget = largeBacklog ? uplinkPackMaxWaitMs : uplinkPackGraceMs;
      if (!largeBacklog && expired(ready.input.now)) return false;
      ready.packWaitStarted ??= now;
      if (now - ready.packWaitStarted >= budget) return false;
      ready.packRetry ??= setTimeout(() => {
        ready.packRetry = undefined;
        drainCapture();
      }, 1);
      return true;
    }

    function drainCapture(readWaiting = true) {
      if (!active || (!readbacks[0]?.complete && !(readWaiting && waitingInput))) return;
      const w = video.videoWidth, h = video.videoHeight;
      if (!output || !enabled() || stream.readyState !== WebSocket.OPEN || !sourceAllowed(w, h)) {
        discardReadbacks();
        clearWaitingInput();
        return;
      }
      if (w !== sourceWidth || h !== sourceHeight) return configure();
      while (readbacks[0]?.complete) {
        const ready = readbacks[0];
        if (previous && ready.input.pts <= previous.pts) {
          releaseReadback(ready);
          continue;
        }
        const blocked = sendBlock();
        if (blocked) startBlock(ready, blocked);
        if ((ready.blocked || blocked) && expired(ready.input.now)) {
          releaseReadback(ready, true);
          countCaptureDrop('expiredDrops');
        } else if (blocked) {
          if (!ready.blocked) counters.sendBufferedFrames++;
          ready.blocked = blocked;
          if (readbacks[1]?.complete) {
            releaseReadback(ready);
            countCaptureDrop(blocked);
            continue;
          }
          break;
        } else {
          const backlog = ready.pixels?.byteLength >= 3840 * 2160 * 1.5 ? stream.bufferedAmount : 0;
          if (backlog >= uplinkPackBacklogLimit && ready.packWaitStarted !== undefined && expired(ready.input.now)) {
            releaseReadback(ready, true);
            countCaptureDrop('expiredDrops');
            continue;
          }
          if (deferPack(ready, backlog)) {
            startBlock(ready, 'packBacklog');
            break;
          }
          finishBlock(ready);
          try {
            sendInput(ready);
          } catch (error) {
            return stop(frameReadError(error));
          }
        }
      }
      if (!active || !readWaiting || !waitingInput || readbacks.length >= readbackConcurrency) return;
      clearTimeout(readbackRetry);
      readbackRetry = undefined;
      const { frame, now, metadata, wrapped, segment } = waitingInput;
      const remaining = remainingAge(now);
      const tooOld = remaining < 0;
      if (!tooOld) {
        const blocked = sendBlock();
        if (blocked) return waitForCredit(blocked, remaining);
        if (waitingInput.readbackUntil > performance.now() && deferReadback()) return retryReadback();
      }
      finishBlock(waitingInput, tooOld);
      waitingInput = undefined;
      if (tooOld) {
        frame.close();
        countCaptureDrop('expiredDrops');
        return;
      }
      if (submitFrame(now, metadata, frame, wrapped, true, segment)) counters.drainedFrames++;
    }

    function sendInput(ready) {
      const { input, formatFlags, copiedAt, measure, timings, pixels } = ready;
      try {
        if (measure && ready.packWaitStarted !== undefined) timings.uplinkPackWaitMs = performance.now() - ready.packWaitStarted;
        const packet = ready.packet ??= inputPacket(inputPrefix + pixels.byteLength);
        if (pixels) {
          const started = measure ? performance.now() : 0;
          packSharedPixels(packet, inputPrefix, pixels);
          if (measure) {
            timings.packMs = performance.now() - started;
            input.copyMs += timings.packMs;
          }
        }
        const prior = previous?.segment === input.segment ? previous : undefined;
        const next = pairFrame(prior, input, frameInterval(), packet, inputPrefix, formatFlags, width, height);
        if (previous && (!input.previous || input.bridged)) counters.captureGaps++;
        if (input.bridged) counters.bridgedGaps++;
        const header = new DataView(packet);
        header.setUint32(0, formatFlags | (input.previous ? 0 : 1), true);
        header.setFloat64(4, input.pts / 1000, true);
        pending.push(input);
        pendingAdmissions.push(input);
        previous = next;
        if (profile) {
          input.id = nextDiagnosticId++;
          input.inputPayloadBytes = packet.byteLength - inputPrefix;
          input.postedAt = absoluteTime();
        }
        stream.send(packet);
        if (measure && profile === measure) {
          const sentAt = performance.now();
          input.trace = { at: input.now, generation, epoch: input.epoch, sentAt, sourceId: input.id, pts: input.pts,
            bridged: input.bridged, reset: !input.previous,
            presented: input.presented, captureMs: input.copyMs, sendWaitMs: input.postedAt - (performance.timeOrigin + copiedAt) - (timings.packMs ?? 0),
            portSendMs: performance.timeOrigin + sentAt - input.postedAt, copiedAt, ...timings };
          record(measure.capture, input.trace);
        }
        if (formatFlags === 0) counters.rgbaInputs++;
        if (formatFlags & nv12InputFlag) counters.nv12Inputs++;
        if (formatFlags & i420InputFlag) counters.i420Inputs++;
        counters.sent++;
      } finally {
        releaseReadback(ready);
      }
    }

    function submitFrame(now, metadata, decoded, wrapMs, retained, segment = pairSegment) {
      const pts = metadata.mediaTime * 1000;
      if (retained && (video.mediaKeys || (previous && pts <= previous.pts))) {
        decoded.close();
        if (video.mediaKeys) stop(t('sourceProtectedStop'));
        return;
      }
      const blocked = readbacks.length >= readbackConcurrency ? 'copyBusyDrops' : sendBlock();
      const waitToRead = !blocked && !retained && deferReadback();
      if (waitingInput) {
        countCaptureDrop(waitingInput.blocked);
        clearWaitingInput();
      }
      if (blocked || waitToRead) {
        waitingInput = { frame: decoded, now, metadata, segment, blocked: blocked ?? 'socketBackpressureDrops',
          readbackUntil: waitToRead ? performance.now() + uplinkReadbackGraceMs : 0, wrapped: wrapMs };
        startBlock(waitingInput, blocked ?? 'readbackBacklog');
        if (waitToRead) {
          counters.uplinkReadbackWaits++;
          retryReadback();
        } else if (blocked !== 'copyBusyDrops') {
          waitForCredit(blocked, remainingAge(now));
        }
        counters.bufferedFrames++;
        return;
      }
      const input = { epoch, segment, pts, now, presented: metadata.presentedFrames, display: metadata.expectedDisplayTime };
      const ready = { input, measure: profile };
      readbacks.push(ready);
      const inputWidth = width, inputHeight = height;
      const { measure } = ready;
      let frame = decoded;
      (async () => {
        const begin = measure && retained ? performance.now() : 0;
        if (nativeHdr(frame)) throw new LocalizedError(t('sourceAlreadyHdr'));
        let rect = frame.visibleRect;
        if (rect.width !== inputWidth || rect.height !== inputHeight) {
          if (!padding) padding = new OffscreenCanvas(inputWidth, inputHeight);
          if (padding.width !== inputWidth) padding.width = inputWidth;
          if (padding.height !== inputHeight) padding.height = inputHeight;
          const context = padding.getContext('2d', { alpha: false });
          context.drawImage(decoded, 0, 0, sourceWidth, sourceHeight);
          if (sourceWidth < inputWidth) context.drawImage(padding, sourceWidth - 1, 0, 1, sourceHeight, sourceWidth, 0, 1, sourceHeight);
          if (sourceHeight < inputHeight) context.drawImage(padding, 0, sourceHeight - 1, inputWidth, 1, 0, sourceHeight, inputWidth, 1);
          frame = new VideoFrame(padding, { timestamp: decoded.timestamp });
          rect = frame.visibleRect;
        }
        const choice = inputFormat(frame, rect, inputWidth, inputHeight, settings);
        const flags = typeof choice === 'number' ? choice : 0;
        let fallback;
        if (measure && !flags) {
          const { matrix, primaries, transfer, fullRange } = decoded.colorSpace;
          const { x, y, width, height } = decoded.visibleRect;
          fallback = { at: now, generation, epoch, pts, reason: decoded !== frame ? 'geometry' : choice,
            sourceFormat: decoded.format, matrix, primaries, transfer, fullRange, x, y, width, height };
          record(measure.rgbaFallbacks, fallback);
        }
        const nv12 = (flags & nv12InputFlag) !== 0;
        const i420 = (flags & i420InputFlag) !== 0;
        const pixelBytes = inputWidth * inputHeight * (nv12 || i420 ? 1.5 : 4);
        const copyOptions = nv12 || i420 ? undefined : rgbaCopy;
        const copyingAt = measure ? performance.now() : 0;
        let copiedAsync = false;
        const slot = nv12 && !sharedProbe && (!sharedRetryAt || performance.now() >= sharedRetryAt) &&
          nv12Slots.find(candidate => !candidate.busy);
        if (slot) {
          if (sharedRetryAt) {
            sharedProbe = ready;
            counters.asyncNv12Probes++;
          }
          slot.busy = true;
          try {
            // A shared destination lets Chrome complete GPU-backed NV12 readback asynchronously.
            if (!slot.pixels || slot.pixels.byteLength < pixelBytes) {
              const pages = Math.ceil(pixelBytes / 65536);
              slot.pixels = new Uint8Array(new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true }).buffer);
            }
            const target = slot.pixels.subarray(0, pixelBytes);
            await copyFrame(frame, target, undefined, ready);
            if (!active || input.epoch !== epoch) return;
            if (sharedProbe === ready) resetSharedReadback();
            ready.slot = slot;
            ready.pixels = target;
            copiedAsync = true;
            counters.asyncNv12Readbacks++;
          } catch {
            if (!active || input.epoch !== epoch) return;
            if (sharedProbe === ready) {
              sharedProbe = undefined;
              sharedRetryAt = Infinity;
            } else if (!sharedRetryAt) {
              sharedRetryAt = performance.now() + 2000;
            }
            slot.pixels = undefined;
            counters.asyncNv12Fallbacks++;
          } finally {
            if (!copiedAsync) slot.busy = false;
          }
        }
        if (!copiedAsync) {
          ready.packet = inputPacket(inputPrefix + pixelBytes);
          await copyFrame(frame, new Uint8Array(ready.packet, inputPrefix), copyOptions, ready);
        }
        const copiedAt = performance.now();
        if (fallback) fallback.copyCallMs = ready.copyCallMs;
        input.copyMs = copiedAt - now;
        if (!active || input.epoch !== epoch) return;
        ready.copiedAt = copiedAt;
        ready.formatFlags = flags;
        if (measure) ready.timings = { wrapMs, captureWaitMs: retained ? begin - now : 0,
          copyStartedAt: copyingAt, copyMs: copiedAt - copyingAt, copyCallMs: ready.copyCallMs, sharedReadback: copiedAsync,
          format: nv12 ? 'NV12' : i420 ? 'I420' : 'RGBA', formatFlags: flags,
          sourceFormat: decoded.format, rgbaReason: fallback?.reason };
      })().catch(error => {
        if (input.epoch !== epoch) return;
        stop(frameReadError(error));
      }).finally(() => {
        clearTimeout(ready.timeout);
        if (frame !== decoded) frame?.close();
        decoded.close();
        ready.complete = active && input.epoch === epoch && ready.copiedAt !== undefined;
        if (!ready.complete) releaseReadback(ready);
        drainCapture();
      });
      return true;
    }

    function updateGeometry(now) {
      checkGeometry = false;
      lastGeometryCheck = now;
      usable = viewportArea(video) > 0 && alignOutput(now);
      statsPanel?.style.setProperty('visibility', usable ? 'visible' : 'hidden', 'important');
    }

    function alignOutput(now) {
      const rect = video.getBoundingClientRect();
      const fit = getComputedStyle(video).objectFit;
      const contain = Math.min(rect.width / sourceWidth, rect.height / sourceHeight);
      const scale = fit === 'cover' ? Math.max(rect.width / sourceWidth, rect.height / sourceHeight) :
        fit === 'none' ? 1 : fit === 'scale-down' ? Math.min(1, contain) : contain;
      const videoWidth = fit === 'fill' ? rect.width : sourceWidth * scale;
      const videoHeight = fit === 'fill' ? rect.height : sourceHeight * scale;
      const x = rect.left + (rect.width - videoWidth) / 2;
      const y = rect.top + (rect.height - videoHeight) / 2;
      const displayed = outputVideo.getBoundingClientRect();
      if (!(displayed.width > 0 && displayed.height > 0 && videoWidth > 0 && videoHeight > 0)) return false;

      // Chrome's rendered rectangle includes CSS zoom and the actual scroll and transform offsets.
      const scaleX = displayed.width / outputBox.width;
      const scaleY = displayed.height / outputBox.height;
      const originX = displayed.left - outputBox.left * scaleX;
      const originY = displayed.top - outputBox.top * scaleY;
      const aligned = box => Math.max(Math.abs(box.left - x), Math.abs(box.top - y),
        Math.abs(box.width - videoWidth), Math.abs(box.height - videoHeight)) <= .5;
      if (!aligned(displayed)) {
        const nextBox = { left: (x - originX) / scaleX, top: (y - originY) / scaleY,
          width: videoWidth / scaleX, height: videoHeight / scaleY };
        setOutputBox(nextBox);
        if (!aligned(outputVideo.getBoundingClientRect())) {
          setOutputBox(outputBox);
          return false;
        }
        outputBox = nextBox;
      }
      if (statsPanel) {
        const left = (Math.max(x, rect.left, 0) - originX) / scaleX + 8;
        const top = (Math.max(y, rect.top, 0) - originY) / scaleY + 8;
        const right = Math.min(x + videoWidth, rect.right, document.defaultView.innerWidth);
        const maxWidth = Math.max(0, (right - originX) / scaleX - left - 8);
        const key = `${left}/${top}/${maxWidth}`;
        if (statsPosition !== key) {
          statsPanel.style.setProperty('left', `${left}px`, 'important');
          statsPanel.style.setProperty('top', `${top}px`, 'important');
          if (detailedStats) statsPanel.style.setProperty('max-width', `${maxWidth}px`, 'important');
          else statsPanel.style.setProperty('max-width', 'calc(100vw - 16px)', 'important');
          statsPosition = key;
        }
      }
      const nativeControls = presentation === 'native-fullscreen' && video.controls && (pointerOverControls || now < controlsUntil);
      const cropX = Math.max(0, (videoWidth - rect.width) / 2) / scaleX;
      const cropY = Math.max(0, (videoHeight - rect.height) / 2) / scaleY;
      const controlsCrop = nativeControls ? Math.max(0, y + videoHeight - (rect.bottom - nativeControlsHeight)) / scaleY : 0;
      const clip = `inset(${cropY}px ${cropX}px ${Math.max(cropY, controlsCrop)}px ${cropX}px)`;
      if (outputClip !== clip) {
        outputVideo.style.setProperty('clip-path', clip, 'important');
        outputClip = clip;
      }
      if (originalStyle) {
        const hiddenPosition = `left ${video.offsetWidth + 1}px top 0px`;
        if (video.style.getPropertyValue('object-position') !== hiddenPosition) video.style.setProperty('object-position', hiddenPosition, 'important');
      }
      return true;
    }

    function setOutputBox(box) {
      for (const [name, value] of Object.entries(box)) outputVideo.style.setProperty(name, `${value}px`, 'important');
    }

    function render(now) {
      animationTicket = requestAnimationFrame(render);
      renderVideo(now);
      if (!active) return;
      if (profile && now - pipelineHistory.at(-1).at >= 1000) {
        pipelineHistory.push(pipelineSnapshot(now));
        if (pipelineHistory.length > 11) pipelineHistory.shift();
      }
      if (statsMode === 'compact') updateCompactStats(now);
      else if (statsMode === 'detailed') updateDetailedStats(now);
    }

    function renderVideo(now) {
      const discover = now - lastDiscovery > 500;
      if (discover) {
        lastDiscovery = now;
        if (video.isConnected && !document.hidden && presentation !== 'original') {
          const area = viewportArea(video);
          if (video.paused || video.ended || !area) {
            const replacement = inspectVideos(limits, true).video;
            if (replacement && replacement !== video && viewportArea(replacement) >= area / 2) replaceVideo(replacement);
          }
        }
      }
      if (!video.isConnected || missingSince !== undefined) {
        if (missingSince === undefined) {
          missingSince = now;
          statsPanel?.style.setProperty('visibility', 'hidden', 'important');
          detachVideo();
        }
        if (now - missingSince > 10000) return stop(t('sourceReplacementMissing'));
        if (discover) {
          const replacement = inspectVideos(limits, true).video;
          if (replacement) replaceVideo(replacement);
        }
        return;
      }
      syncPresentation();
      if (!configuring) {
        const w = video.videoWidth, h = video.videoHeight;
        if (w && h && (sourceWidth !== w || sourceHeight !== h)) configure();
      }
      if ((!output && !statsPanel) || presentation === 'original' ||
          (!enabled() && !(outputVisible && video.paused && !document.hidden))) return;
      if (checkGeometry || now - lastGeometryCheck > 250) updateGeometry(now);
      if (!usable) return show(false);
      if (outputVisible && lastDrawn !== undefined && now - lastDrawn > 120) show(false, 'statsOutputStalled');
    }

    stream.onopen = configure;
    stream.onmessage = ({ data, socketAt }) => {
      if (!active) return;
      if (typeof data === 'string') {
        try {
          const configuration = JSON.parse(data);
          if ('accepted' in configuration) {
            const input = pendingAdmissions.shift();
            if (!input || !Number.isFinite(configuration.accepted) || Math.abs(input.pts - configuration.accepted * 1000) > .001) {
              throw new LocalizedError(t('admissionOrderInvalid'));
            }
            if (input.epoch === epoch) {
              counters.accepted++;
              if (input.trace) input.trace.acceptedAt = performance.now();
            }
            drainCapture();
            return;
          }
          if (Array.isArray(configuration.sendTrace)) {
            if (profile) {
              for (const row of configuration.sendTrace) record(profile.serverSends, row);
              for (const row of configuration.ingress ?? []) record(profile.ingress, row);
            }
            return;
          }
          if (configuration.errorCode || configuration.error) throw hostError(configuration);
          if (configuration.generation !== generation || configuration.inputWidth !== width || configuration.inputHeight !== height) return;
          if (configuration.pixelFormat !== 'hevc-lossless' || configuration.asyncUplink !== true) {
            throw new LocalizedError(t('frameProtocolMismatch'));
          }
          settings = configuration;
          outputVideo.width = sourceWidth;
          outputVideo.height = sourceHeight;
          if (video.isConnected) syncPresentation();
          output = mseOutput(outputVideo, configuration, (now, metadata, entry, paused) => {
            counters.outputCallbacks++;
            // Anchor each epoch on a matched tick. Count ordinal advances even when the callback is filtered.
            const ordinal = metadata.presentedFrames;
            const valid = Number.isSafeInteger(ordinal) && ordinal > 0;
            if (!valid || (lastOutputNumber !== undefined && ordinal <= lastOutputNumber)) {
              // Do not bridge an unknown interval or count a reset as a missed callback.
              outputOrdinalBreaks++;
              outputOrdinalIssue = valid ? 'statsOrdinalReset' : 'statsOrdinalInvalid';
              lastOutputNumber = undefined;
            } else if (entry || lastOutputNumber !== undefined) {
              const distance = lastOutputNumber === undefined ? 1 : ordinal - lastOutputNumber;
              counters.compositorSubmitted += distance;
              if (distance > 1) counters.outputCallbackMisses += distance - 1;
              lastOutputNumber = ordinal;
            }
            if (!entry) {
              counters.outputUnmatched++;
              return;
            }
            if (entry.tick > nextOutputTick) counters.outputPtsGaps++;
            nextOutputTick = entry.tick + entry.duration;
            if (paused || !enabled() || entry.epoch !== epoch || !usable || !sourceAllowed()) {
              counters.outputFiltered++;
              return;
            }
            if (entry.synthetic) counters.drawnSynthetic++;
            show(true);
            lastDrawn = now;
            counters.drawn++;
            if (!profile || entry.profileWindow !== profileWindow) return;
            const display = metadata.expectedDisplayTime;
            const audioTime = video.currentTime * 1000 + display - performance.now();
            samples.push([now, entry.pts, +entry.synthetic, entry.rtt, entry.worker, display - entry.display,
              audioTime - entry.pts, 0, metadata.processingDuration * 1000, entry.copyMs]);
            if (samples.length > 2400) samples.shift();
            record(profile.mse, { at: now, generation, epoch: entry.epoch, mediaTime: metadata.mediaTime,
              tick: entry.tick, sourceId: entry.sourceId, synthetic: entry.synthetic, pts: entry.pts,
              capturedAt: entry.capturedAt, receivedAt: entry.receivedAt, appendStart: entry.appendStart, appendedAt: entry.appendedAt,
              presentationTime: metadata.presentationTime, expectedDisplayTime: display, playbackRate: entry.playbackRate,
              targetLeadMs: entry.targetLeadMs,
              decodeMs: metadata.processingDuration * 1000, receiveToAppendMs: entry.appendedAt - entry.receivedAt,
              appendToDisplayMs: display - entry.appendedAt, bufferLeadMs: entry.bufferLeadMs, receiveToDisplayMs: display - entry.receivedAt,
              captureToDisplayMs: display - entry.capturedAt, presentedFrames: metadata.presentedFrames });
          }, error => failEnhancement(error instanceof LocalizedError ? t('msePlaybackFailedWithReason', error.message) :
            userMessage(error, 'msePlaybackFailed')), () => {
            if (width * height >= 3840 * 2160) return 'direct4k';
            const interval = frameInterval();
            if (interval <= 20) return 'lowLatency';
            if (width * height === 2560 * 1440 && interval >= 31 && interval <= 36) return 'directQhd';
          }, (series, row, measured = profileWindow) => {
            if (profile && measured === profileWindow) record(profile[series], typeof row === 'function' ? row() : row);
          }, completed => {
            if (!completed.beforeReset && completed.entries[0].epoch === epoch) {
              counters.appended += completed.entries.length;
              if (completed.entries.length === 2) counters.appendedSynthetic++;
            }
            drainCapture();
          });
          resetPipelineWindow();
          updateProfiling();
          restartStatsWindow();
          status = t('framePlaybackReady');
          configuring = false;
          clearTimeout(setupTimer);
          outputVideo.dataset.ready = 'true';
          report();
        } catch (error) {
          failEnhancement(sentences(userMessage(error, 'frameReplyFailed'), t('videoRetained')));
        }
        return;
      }
      const input = pending[0];
      if (!input) return;
      const expected = input.previous ? 2 : 1;
      const prefixSize = 32;
      if (data.byteLength <= prefixSize + 24) return stop(t('hevcFragmentInvalid'));
      const header = new DataView(data);
      const count = header.getUint32(prefixSize, true);
      if (count !== expected) return stop(t('frameCountUnexpected'));
      pending.shift();
      if (input.epoch !== epoch || configuring || !output) return drainCapture();
      const measure = profile;
      const receivedAt = measure && performance.now();
      const worker = measure && header.getFloat32(0, true);
      if (measure && input.socketAt !== undefined && socketAt !== undefined) {
        const backendReady = header.getFloat64(4, true);
        const stages = { at: receivedAt, generation, epoch: input.epoch, sourceId: input.id, pts: input.pts,
          count, first: true, uploadPortMs: input.socketAt - input.postedAt,
          capturedAt: input.now, uploadSocketAt: input.socketAt - performance.timeOrigin, receiveSocketAt: socketAt - performance.timeOrigin,
          socketSendMs: input.sendMs, nativeMs: worker, socketOutsideNativeMs: socketAt - input.socketAt - worker,
          returnPortMs: 0, materializeMs: 0,
          deliveryWaitMs: performance.timeOrigin + receivedAt - socketAt, payloadBytes: data.byteLength - prefixSize,
          backendToPageMs: Math.max(0, performance.timeOrigin + receivedAt - backendReady), rttMs: receivedAt - input.now };
        const backendReceived = header.getFloat64(20, true);
        stages.hostReceivedAt = backendReceived - performance.timeOrigin;
        stages.uploadToBackendMs = Math.max(0, backendReceived - input.postedAt);
        stages.socketToBackendMs = Math.max(0, backendReceived - input.socketAt);
        stages.captureToBackendMs = Math.max(0, backendReceived - (performance.timeOrigin + input.now));
        stages.inputPayloadBytes = input.inputPayloadBytes;
        const sendAt = header.getFloat64(12, true);
        if (sendAt) {
          stages.hostSendAt = sendAt - performance.timeOrigin;
          stages.packetId = header.getUint32(28, true);
          stages.backendQueueMs = sendAt - backendReady;
          stages.wsToChromeMs = socketAt - sendAt;
        }
        stages.vfgMs = header.getFloat32(prefixSize + 4, true);
        stages.encodeMs = Array.from({ length: count }, (_, i) => header.getFloat32(prefixSize + 8 + i * 4, true));
        record(measure.transport, { ...stages, backendToUsableMs: stages.backendToPageMs });
      }
      const hevcEntries = [];
      const hevcDuration = header.getUint32(prefixSize + 20, true);
      const firstTick = header.getUint32(prefixSize + 16, true);
      for (let index = 0; index < count; index++) {
        const synthetic = count === 2 && index === 0;
        const tick = firstTick + index * hevcDuration;
        if (!measure) {
          hevcEntries.push({ synthetic, tick, duration: hevcDuration, epoch: input.epoch });
          continue;
        }
        const pts = synthetic ? (input.previous.pts + input.pts) / 2 : input.pts;
        const display = synthetic ? (input.previous.display + input.display) / 2 : input.display;
        hevcEntries.push({ pts, display, synthetic, rtt: receivedAt - input.now, worker, receivedAt, copyMs: input.copyMs,
          sourceId: input.id, capturedAt: input.now, tick, duration: hevcDuration, generation, epoch, profileWindow });
      }
      if (count === 1) counters.singleGroups++;
      else counters.doubleGroups++;
      counters.received += count;
      output.append(new Uint8Array(data, prefixSize + 24), hevcEntries, hevcDuration / 90000);
      drainCapture();
    };
    stream.onerror = error => {
      const failure = failEnhancement(error.message);
      if (error.handshake) lastHandshakeFailure = { sessionId: connection.sessionId, failure };
    };
    setupTimer = setTimeout(() => failEnhancement(t('hostStartupTimeout')), 18000);
    const events = { signal: listeners.signal };
    const invalidateGeometry = () => { checkGeometry = true; };
    const resizeObserver = new ResizeObserver(invalidateGeometry);
    const playbackResetReasons = { seeking: 'statsOutputSeeking', seeked: 'statsOutputSeeking', waiting: 'statsOutputSourceWaiting' };
    function bindVideo() {
      allowedSample = undefined;
      resetSharedReadback();
      videoListeners = new AbortController();
      const scoped = { signal: videoListeners.signal };
      for (const event of ['playing', 'pause', 'ended', 'seeking', 'seeked', 'emptied', 'waiting', 'ratechange', 'enterpictureinpicture', 'leavepictureinpicture']) {
        video.addEventListener(event, () => reset(playbackResetReasons[event]), scoped);
      }
      video.addEventListener('emptied', resetSharedReadback, scoped);
      video.addEventListener('encrypted', () => stop(t('sourceProtectedStop')), scoped);
      resizeObserver.observe(video);
      boundCadence = sourceCadence(video);
      sourceCaptures.set(video, capture);
      const bound = video;
      scoped.signal.addEventListener('abort', () => {
        if (sourceCaptures.get(bound) === capture) sourceCaptures.delete(bound);
      }, { once: true });
    }
    function detachVideo() {
      copiedStyle = originalStyle?.map(([name, value, priority]) =>
        [name, value, priority, video.style.getPropertyValue(name), video.style.getPropertyPriority(name)]);
      reset();
      clearIntervals();
      checkGeometry = true;
      usable = false;
      videoListeners.abort();
      resizeObserver.unobserve(video);
    }
    function replaceVideo(replacement) {
      if (missingSince === undefined) detachVideo();
      video = replacement;
      if ('webVfgHidden' in video.dataset) restoreStyle(video, (copiedStyle ?? []).filter(([name, , , applied, priority]) =>
        video.style.getPropertyValue(name) === applied && video.style.getPropertyPriority(name) === priority));
      copiedStyle = undefined;
      missingSince = undefined;
      bindVideo();
      // The replacement has independent browser drop counters, even at the same size.
      resetPipelineWindow();
      restartStatsWindow();
      syncPresentation();
      if (stream.readyState === WebSocket.OPEN && output && !configuring &&
          sourceWidth === video.videoWidth && sourceHeight === video.videoHeight) return;
      configure();
    }
    bindVideo();
    window.addEventListener('scroll', invalidateGeometry, { ...events, capture: true, passive: true });
    window.addEventListener('resize', invalidateGeometry, events);
    for (const event of ['pointermove', 'pointerdown', 'keydown', 'focusin']) {
      document.addEventListener(event, keepNativeControlsVisible, { ...events, capture: true, passive: true });
    }
    outputVideo.addEventListener('webvfg-measure', report, events);
    outputVideo.addEventListener('webvfg-profile', () => { debugProfiling = true; updateProfiling(); }, events);
    outputVideo.addEventListener('webvfg-profile-stop', () => { debugProfiling = false; updateProfiling(); }, events);
    document.addEventListener('fullscreenchange', syncPresentation, events);
    document.addEventListener('visibilitychange', () => reset(), events);
    window.addEventListener('pagehide', () => stop(), events);
    setStatsMode(connection.statsMode);
    animationTicket = requestAnimationFrame(render);
    function setLimits(updated) {
      allowedSample = undefined;
      limits = updated;
      sourceAllowed();
    }
    return { connect: stream.connect, stop, setStatsMode, setLimits, renderStatus, playing: () => video.isConnected &&
      (presentation === 'original' || (!video.paused && !video.ended && viewportArea(video) > 0)) };
  }

  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message.type === 'webvfg-frame-embeds') return reply(visibleEmbeds());
    if (message.type === 'webvfg-frame-inspect') {
      if (session) return reply({ canStart: false, canStop: true, status: session.renderStatus() });
      if (cors?.pending()) return reply({ canStart: false, canStop: false, status: t('sourceCorsChecking') });
      const { video, score, reason, corsRetry, corsFailed, patchAddress, patchVideo, autoPatch, startFailed, waiting, cadenceVideo } =
        inspectVideos(message.limits, message.playingOnly, message.retryFailed);
      if (message.watchCadence) cadenceWatch = cadenceVideo;
      const playing = !!video && !video.paused && !video.ended && video.playbackRate === 1 && !document.hidden;
      if (message.watchPreparation) watchPreparation(playing ? video : undefined);
      return reply({ canStart: !!video && !reason, canStop: false,
        score, corsRetry, corsFailed, patchAddress, patchVideo, autoPatch, startFailed, waiting,
        playing,
        width: video && even(video.videoWidth), height: video && even(video.videoHeight),
        status: reason || t('sourceVideoFound', video.videoWidth, video.videoHeight) });
    }
    if (message.type === 'webvfg-frame-loopback') {
      void loopbackState().then(reply);
      return true;
    }
    if (message.type === 'webvfg-frame-request-loopback') {
      void requestLoopback(message).then(reply, () => reply('failed'));
      return true;
    }
    if (message.type === 'webvfg-frame-verify-loopback') {
      void verifyLoopback(message).then(reply, () => reply('failed'));
      return true;
    }
    if (message.type === 'webvfg-frame-cors') {
      if (session || cors?.pending()) return reply({ started: false });
      const { retryVideo, reason } = inspectVideos(message.limits, true, message.retryFailed);
      return reply({ started: !!retryVideo && cors.retry(retryVideo, message.retryFailed), status: reason });
    }
    if (message.type === 'webvfg-frame-patch-cors') {
      if (session || cors?.pending()) return reply(false);
      const { retryVideo } = inspectVideos(message.limits, true);
      return reply(!!retryVideo && cors.retryPatched(retryVideo, message.address, message.ruleToken));
    }
    if (message.type === 'webvfg-frame-unpatch-cors') {
      cors?.stopPatched(message.ruleToken);
      return reply(true);
    }
    if (message.type === 'webvfg-frame-following') return reply(session?.playing() ?? false);
    if (message.type === 'webvfg-frame-handshake-status') {
      if (lastHandshakeFailure?.sessionId === message.sessionId) {
        lastHandshakeFailure.failure.reason = message.status;
        document.documentElement.dataset.webVfgLastStatus = message.status;
      }
      return reply({});
    }
    if (message.type === 'webvfg-frame-stats') {
      session?.setStatsMode(message.mode);
      return reply({});
    }
    if (message.type === 'webvfg-frame-limits') {
      session?.setLimits(message.limits);
      return reply({});
    }
    if (message.type === 'webvfg-frame-stop' && session) session.stop();
    if (message.type === 'webvfg-frame-start' && !session) {
      watchPreparation();
      const { video, reason } = inspectVideos(message.limits, message.playingOnly, message.retryFailed);
      if (!video || reason) return reply({ error: reason });
      try {
        lastHandshakeFailure = undefined;
        session = start(video, message);
        enhancementFailures.delete(video);
        status = t('hostInitializing');
        void session.connect().then(() => reply({ status }), error =>
          reply({ error: userMessage(error, 'playerStartFailed'), handshake: error.handshake }));
        return true;
      } catch (error) {
        return reply({ error: userMessage(error, 'playerStartFailed') });
      }
    }
    if (message.type === 'webvfg-frame-start') return reply({ error: t('sourceAlreadyEnhancing') });
    if (message.type === 'webvfg-frame-stop') reply({ status });
  });
})();
