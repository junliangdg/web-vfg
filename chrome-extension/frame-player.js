(() => {
  if (globalThis.webVfgFramePlayerInstalled) return;
  globalThis.webVfgFramePlayerInstalled = true;
  const cadenceSampleCount = 10;
  const sourceCadences = new WeakMap();
  const cors = globalThis.webVfgMediaCors;
  const absoluteTime = () => performance.timeOrigin + performance.now();
  const protectUplinkReadback = true;
  const uplinkReadbackBacklog = 128 * 1024;
  const uplinkReadbackGraceMs = 5;
  const rgbaCopy = { format: 'RGBA', colorSpace: 'srgb' };
  const i420InputFlag = 8;
  let session;
  let status = '';

  const even = extent => extent + extent % 2;
  function sourceCadence(video) {
    let samples = sourceCadences.get(video);
    if (samples) return samples;
    samples = [];
    sourceCadences.set(video, samples);
    const reset = () => { samples.length = 0; };
    for (const type of ['emptied', 'loadedmetadata', 'resize', 'seeking', 'ratechange']) {
      video.addEventListener(type, reset);
    }
    function sample(_now, metadata) {
      video.requestVideoFrameCallback(sample);
      if (video.paused || video.seeking || video.playbackRate !== 1 || video.mediaKeys || !video.videoWidth || !video.videoHeight) return;
      const { mediaTime, presentedFrames } = metadata;
      const last = samples.at(-1);
      if (last && (mediaTime <= last.mediaTime || presentedFrames <= last.presentedFrames)) reset();
      samples.push({ mediaTime, presentedFrames });
      if (samples.length > cadenceSampleCount) samples.shift();
    }
    video.requestVideoFrameCallback(sample);
    return samples;
  }

  function sourceEligibility(video, { longSide, shortSide, frameRate }) {
    const { videoWidth: width, videoHeight: height } = video;
    if (!width || !height) return { waiting: true, reason: '请先播放视频，等待解码尺寸就绪。' };
    if (Math.max(width, height) > longSide || Math.min(width, height) > shortSide) {
      return { reason: `当前视频超过 ${longSide}×${shortSide}，播放原画面。` };
    }
    const samples = sourceCadence(video);
    if (samples.length < cadenceSampleCount) return { waiting: true, reason: '正在检测源视频帧率，请以 1× 播放。' };
    const first = samples[0], last = samples.at(-1);
    const elapsed = last.mediaTime - first.mediaTime;
    const frames = last.presentedFrames - first.presentedFrames;
    // Compare at VideoFrame's microsecond timestamp precision.
    const elapsedUs = Math.round(elapsed * 1e6);
    const minimumElapsedUs = Math.floor(frames * 1e6 / frameRate);
    return elapsedUs < minimumElapsedUs ?
      { reason: `当前源视频超过 ${frameRate} FPS，播放原画面。` } : {};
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

  function candidates(root) {
    return Array.from(root.querySelectorAll('*')).flatMap(element => {
      if (element instanceof HTMLVideoElement) return 'webVfg' in element.dataset ? [] : [element];
      return element.shadowRoot ? candidates(element.shadowRoot) : [];
    });
  }

  function visibleEmbeds() {
    return Array.from(document.querySelectorAll('iframe[src]')).flatMap(frame => {
      const url = URL.parse(frame.src);
      if (!url || !/^https?:$/.test(url.protocol)) return [];
      const bounds = frame.getBoundingClientRect();
      const area = viewportArea(frame);
      if (bounds.width < 240 || bounds.height < 135 || area < 240 * 135) return [];
      const fullscreen = frame.allowFullscreen || /\bfullscreen\b/.test(frame.allow);
      return [{ origin: url.origin, score: area * (fullscreen ? 2 : 1) }];
    });
  }

  function inspectVideos(limits, playingOnly = false) {
    let frameArea = Infinity;
    for (let view = window; view.frameElement; view = view.parent) {
      frameArea = Math.min(frameArea, viewportArea(view.frameElement));
    }
    const entries = candidates(document).map(video => {
      const fullscreen = fullscreenElement(video);
      const area = fullscreen && !inside(video, fullscreen) ? 0 : Math.min(frameArea, viewportArea(video));
      const score = area * (video.paused || video.ended ? 1 : 4);
      return { video, score };
    }).filter(entry => entry.score > 0).sort((first, second) => second.score - first.score);
    let unavailable;
    for (const entry of entries) {
      const { video } = entry;
      let blocked;
      if (playingOnly && (video.paused || video.ended || video.playbackRate !== 1)) blocked = '正在等待视频以 1× 播放。';
      else if (video.mediaKeys) blocked = '当前视频受保护，无法读取画面。';
      else blocked = sourceEligibility(video, limits).reason;
      if (!blocked) {
        const issue = readabilityIssue(video);
        if (issue) {
          if (!unavailable || (issue.corsRetry && !unavailable.corsRetry)) {
            unavailable = { score: entry.score, ...issue, retryVideo: issue.corsRetry ? video : undefined };
          }
          continue;
        }
      }
      if (!blocked) return entry;
      unavailable ??= { score: entry.score, reason: blocked };
    }
    return unavailable ?? { reason: '此页面没有可访问的可见 HTML 视频。' };
  }

  const nativeHdr = frame => ['pq', 'hlg'].includes(frame.colorSpace.transfer);

  function frameReadError(error) {
    if (error.name === 'SecurityError') return 'Chrome 不允许读取此视频的跨域画面，已保留原视频。';
    return `无法读取解码帧：${error.message}`;
  }

  function readabilityIssue(video) {
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return { reason: '请先播放视频，等待解码画面就绪。' };
    try {
      const frame = new VideoFrame(video, { timestamp: 0 });
      const alreadyHdr = nativeHdr(frame);
      frame.close();
      if (alreadyHdr) return { reason: '源视频已是 HDR，已保留原视频。' };
    } catch (error) {
      const compatibility = error.name === 'SecurityError' ? cors?.inspect(video) : undefined;
      return { reason: compatibility?.reason || frameReadError(error), corsRetry: compatibility?.corsRetry };
    }
  }

  function copyFramesOnWorker() {
    self.onmessage = async ({ data: { frame, packet, offset, options } }) => {
      let copyCallMs, failed = false;
      try {
        const destination = new Uint8Array(packet, offset);
        const started = performance.now();
        const copy = frame.copyTo(destination, options);
        copyCallMs = performance.now() - started;
        await copy;
      } catch {
        failed = true;
      } finally {
        frame.close();
      }
      self.postMessage({ packet, copyCallMs, failed }, [packet]);
    };
    self.postMessage('ready');
  }

  function runSocketWorker() {
    const now = () => performance.timeOrigin + performance.now();
    self.onmessage = ({ data: { port, path, upload } }) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      socket.binaryType = 'arraybuffer';
      let diagnosticId, serverProfiling = false;
      socket.onopen = () => self.postMessage({ type: 'open' });
      socket.onerror = () => self.postMessage({ type: 'close', code: 1006 });
      socket.onclose = ({ code }) => self.postMessage({ type: 'close', code });
      socket.onmessage = ({ data }) => {
        if (typeof data === 'string') self.postMessage({ type: 'frame', data });
        else self.postMessage({ type: 'frame', data, socketAt: now() }, [data]);
      };
      if (!upload) return;
      self.onmessage = ({ data }) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (typeof data === 'string') return socket.send(data);
        if (data instanceof ArrayBuffer) {
          const socketAt = diagnosticId === undefined ? undefined : now();
          socket.send(data);
          const timing = socketAt === undefined ? {} : { id: diagnosticId++, socketAt, sendMs: now() - socketAt };
          self.postMessage({ type: 'recycle', data, ...timing }, [data]);
          return;
        }
        diagnosticId = data.type === 'diagnostic-start' ? data.id : undefined;
        const enabled = diagnosticId !== undefined && data.server === true;
        if (enabled !== serverProfiling) {
          socket.send(JSON.stringify({ type: 'profile', enabled }));
          serverProfiling = enabled;
        }
      };
    };
  }

  function pageWorker(run, name) {
    const script = URL.createObjectURL(new Blob([`(${run})();`], { type: 'text/javascript' }));
    try {
      return new Worker(script, { name });
    } finally {
      URL.revokeObjectURL(script);
    }
  }

  function frameStream({ sessionId, direct }) {
    if (typeof sessionId !== 'string') throw Error('本机帧会话无效。');
    let socket, channel, bridge, relayFrame, connectionTimer, downlink, uploadWorker, receiveWorker;
    const readbacks = [];
    let profileId, serverProfiling = false;
    let delivery = Promise.resolve();
    const stream = {
      readyState: WebSocket.CONNECTING,
      get bufferedAmount() { return socket?.bufferedAmount ?? 0; },
      get readbackConcurrency() { return readbacks.filter(slot => slot.ready).length || 1; },
      send(data) {
        if (socket) {
          if (typeof data === 'string' || profileId === undefined) return socket.send(data);
          const socketAt = absoluteTime();
          socket.send(data);
          stream.ondiagnostic?.({ id: profileId++, socketAt, sendMs: absoluteTime() - socketAt });
          return;
        }
        const endpoint = uploadWorker ?? bridge;
        if (endpoint) {
          if (data instanceof ArrayBuffer) return endpoint.postMessage(data, [data]);
          return endpoint.postMessage(data);
        }
        channel.postMessage(data);
      },
      enableProfiling(id, server) {
        if (socket) {
          profileId = id;
          return profileServer(server === true);
        }
        (uploadWorker ?? bridge ?? channel)?.postMessage({ type: 'diagnostic-start', id, server });
      },
      disableProfiling() {
        if (socket) {
          profileId = undefined;
          return profileServer(false);
        }
        (uploadWorker ?? bridge ?? channel)?.postMessage({ type: 'diagnostic-stop' });
      },
      copyFrame(frame, packet, offset, options) {
        const slot = readbacks.find(slot => slot.ready && !slot.reply);
        if (!slot) return;
        return new Promise((resolve, reject) => {
          const timeout = setTimeout(() => closeReadback(slot), 200);
          slot.reply = result => {
            clearTimeout(timeout);
            slot.reply = undefined;
            if (result) resolve(result);
            else reject(Error('Frame readback worker unavailable.'));
          };
          let copy;
          try {
            copy = frame.clone();
            slot.worker.postMessage({ frame: copy, packet, offset, options }, [copy, packet]);
          } catch {
            copy?.close();
            closeReadback(slot);
          }
        });
      },
      close() {
        stream.readyState = WebSocket.CLOSED;
        clearTimeout(connectionTimer);
        closeDirect();
        channel?.disconnect();
        closeBridge();
      },
    };
    function profileServer(enabled) {
      if (socket.readyState === WebSocket.OPEN && serverProfiling !== enabled) {
        socket.send(JSON.stringify({ type: 'profile', enabled }));
        serverProfiling = enabled;
      }
    }
    function open(transport) {
      clearTimeout(connectionTimer);
      stream.transport = transport;
      stream.readyState = WebSocket.OPEN;
      stream.onopen?.();
    }
    function closeDirect() {
      uploadWorker?.terminate();
      receiveWorker?.terminate();
      uploadWorker = receiveWorker = undefined;
      if (!socket) return;
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      socket.close();
      socket = undefined;
    }
    async function directAllowed() {
      const host = location.hostname.replace(/\.$/, '');
      if (host === '[::1]' || host === 'localhost' || host.endsWith('.localhost') || /^127(?:\.\d{1,3}){3}$/.test(host)) return true;
      try {
        return (await navigator.permissions.query({ name: 'loopback-network' })).state === 'granted';
      } catch {
        return false;
      }
    }
    function fallbackFromDirect() {
      if (stream.readyState !== WebSocket.CONNECTING) return;
      clearTimeout(connectionTimer);
      closeDirect();
      connectBridge();
    }
    async function connectDirect() {
      connectionTimer = setTimeout(fallbackFromDirect, 900);
      const allowed = await directAllowed();
      if (stream.readyState !== WebSocket.CONNECTING || relayFrame || channel) return;
      if (!allowed) return fallbackFromDirect();
      if (direct.outputTicket) return connectPageWorkers();
      try {
        socket = new WebSocket(`ws://127.0.0.1:${direct.port}/frames?ticket=${encodeURIComponent(direct.ticket)}`);
      } catch {
        return fallbackFromDirect();
      }
      socket.binaryType = 'arraybuffer';
      socket.onopen = () => open('direct');
      socket.onmessage = ({ data }) => {
        const socketAt = profileId === undefined || typeof data === 'string' ? undefined : absoluteTime();
        stream.onmessage?.({ data, socketAt, arrivedAt: socketAt, bufferedAt: socketAt });
      };
      socket.onerror = () => {
        if (stream.readyState === WebSocket.CONNECTING) fallbackFromDirect();
        else stream.onerror?.();
      };
      socket.onclose = event => {
        if (stream.readyState === WebSocket.CONNECTING) fallbackFromDirect();
        else stream.onclose?.(event);
      };
    }
    function connectPageWorkers() {
      const failed = event => {
        event?.preventDefault?.();
        if (stream.readyState === WebSocket.CONNECTING) fallbackFromDirect();
        else if (stream.readyState === WebSocket.OPEN) stream.onclose?.({ code: event?.code ?? 1006 });
      };
      try {
        uploadWorker = pageWorker(runSocketWorker, 'Web VFG NV12 sender');
        receiveWorker = pageWorker(runSocketWorker, 'Web VFG HEVC receiver');
        const uploader = uploadWorker, receiver = receiveWorker;
        uploader.onerror = uploader.onmessageerror = receiver.onerror = receiver.onmessageerror = failed;
        uploader.onmessage = ({ data }) => {
          if (uploadWorker !== uploader) return;
          if (data.type === 'open') {
            receiver.postMessage({ port: direct.outputPort, path: `/output?ticket=${encodeURIComponent(direct.outputTicket)}` });
          } else if (data.type === 'close') failed(data);
          else if (data.type === 'recycle') receiveRecycled(data);
          else onRelayMessage(data);
        };
        receiver.onmessage = ({ data }) => {
          if (receiveWorker !== receiver) return;
          if (data.type === 'close') return failed(data);
          if (data.type !== 'open') return receiveBridgeFrame(data);
          stream.usesDedicatedWorker = stream.splitSockets = true;
          stream.bufferedPipeline = direct.bufferedPipeline === true;
          startReadback();
          if (stream.bufferedPipeline) startReadback();
          open('page-workers');
        };
        uploader.postMessage({ port: direct.port, path: `/frames?ticket=${encodeURIComponent(direct.ticket)}&split=1`, upload: true });
      } catch {
        fallbackFromDirect();
      }
    }
    function closeBridge() {
      bridge?.postMessage({ type: 'stop' });
      bridge?.close();
      bridge = undefined;
      downlink?.close();
      downlink = undefined;
      for (const slot of readbacks.splice(0)) closeReadback(slot);
      relayFrame?.remove();
      relayFrame = undefined;
    }
    function closeReadback(slot) {
      slot.ready = false;
      slot.worker.terminate();
      slot.reply?.();
    }
    function startReadback() {
      // VideoFrame transfer requires a Worker in the video's agent cluster.
      try {
        const worker = pageWorker(copyFramesOnWorker, 'Web VFG frame readback');
        const slot = { worker, ready: false };
        readbacks.push(slot);
        worker.onmessage = ({ data }) => {
          if (data === 'ready') slot.ready = true;
          else slot.reply?.(data);
        };
        worker.onmessageerror = () => closeReadback(slot);
        worker.onerror = event => {
          event.preventDefault();
          closeReadback(slot);
        };
      } catch {}
    }
    function connectRelay() {
      clearTimeout(connectionTimer);
      if (stream.readyState !== WebSocket.CONNECTING || channel) return;
      closeBridge();
      channel = chrome.runtime.connect({ name: 'webvfg-frames:' + sessionId });
      channel.onMessage.addListener(onRelayMessage);
      channel.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        stream.onclose?.({ code: 1006 });
      });
    }
    function onRelayMessage(message) {
      if (message.type === 'open') {
        open('relay');
      } else if (message.type === 'frame') {
        const arrivedAt = message.socketAt === undefined ? undefined : absoluteTime();
        let bufferedAt;
        const bytes = message.data instanceof Blob ? message.data.arrayBuffer().catch(() => {
          if (stream.readyState === WebSocket.OPEN) stream.onerror?.();
        }) : message.data;
        const measured = arrivedAt === undefined ? bytes : Promise.resolve(bytes).then(data => {
          bufferedAt = absoluteTime();
          return data;
        });
        delivery = delivery.then(async () => {
          const data = await measured;
          if (data !== undefined && stream.readyState === WebSocket.OPEN) stream.onmessage?.({ data,
            socketAt: message.socketAt, arrivedAt, bufferedAt });
        }).catch(() => stream.onerror?.());
      }
      else if (message.type === 'diagnostic-input') stream.ondiagnostic?.(message);
      else if (message.type === 'error') stream.onerror?.();
      else if (message.type === 'close') stream.onclose?.(message);
    }
    function connectBridge() {
      const relayUrl = chrome.runtime.getURL('frame-relay.html');
      const frame = relayFrame = document.createElement('iframe');
      frame.hidden = true;
      frame.setAttribute('aria-hidden', 'true');
      frame.style.setProperty('display', 'none', 'important');
      frame.src = relayUrl;
      frame.addEventListener('load', () => {
        if (relayFrame !== frame || !frame.contentWindow) return;
        const pair = new MessageChannel();
        bridge = pair.port1;
        bridge.onmessage = ({ data: message }) => {
          if (message.type === 'open') {
            stream.usesDedicatedWorker = message.worker === true;
            downlink = message.downlink;
            stream.splitSockets = !!downlink;
            stream.bufferedPipeline = !!downlink && message.bufferedPipeline === true;
            if (downlink) {
              downlink.onmessage = ({ data }) => receiveBridgeFrame(data);
              startReadback();
            }
            open('transferable');
          } else if (message.type === 'unavailable' || (message.type === 'close' && stream.readyState === WebSocket.CONNECTING)) connectRelay();
          else if (message.type === 'frame') receiveBridgeFrame(message);
          else if (message.type === 'recycle') receiveRecycled(message);
          else onRelayMessage(message);
        };
        frame.contentWindow.postMessage({ type: 'webvfg-relay', sessionId }, new URL(relayUrl).origin, [pair.port2]);
      }, { once: true });
      connectionTimer = setTimeout(connectRelay, 900);
      document.documentElement.append(frame);
    }
    function receiveBridgeFrame(message) {
      if (message.type !== 'frame') return onRelayMessage(message);
      const now = message.socketAt === undefined ? undefined : absoluteTime();
      stream.onmessage?.({ data: message.data, socketAt: message.socketAt, arrivedAt: now, bufferedAt: now });
    }
    function receiveRecycled(message) {
      stream.onrecycle?.(message.data);
      if (message.socketAt !== undefined) stream.ondiagnostic?.(message);
    }
    if (direct) void connectDirect();
    else connectBridge();
    return stream;
  }

  const asyncHevcTargetLeadMs = 43;
  const asyncHevcStartupMs = 19;
  const directQhdLeadMs = 100;
  const workerFrameGroupLimit = 4;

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
    if (!globalThis.MediaSource?.isTypeSupported(settings.mime)) throw Error('Chrome 不支持无损 HEVC Main MSE 回显。');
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
        const time = element.currentTime;
        // Lossless 4K fragments can fill Chrome's quota before the playback queue drains.
        if (shortHistory && time - lastTrim > .45 && trimHistory(time - .25)) return;
        if (segments.length) {
          appending = segments.shift();
          if (appending.entries[0]?.measured) {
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
        const useLowLatency = (asyncHevcTargetLeadMs || asyncHevcStartupMs) && mode === 'lowLatency';
        const usePlaybackReserve = mode === 'directQhd' || mode === 'buffered';
        if (appending) {
          if (shortHistory) {
            const mask = hevcSyncSamples(appending.bytes, appending.entries.length);
            for (const [i, entry] of appending.entries.entries()) if (mask & (1 << i)) syncTimes.push(entry.tick / 90000);
          }
          if (appending.entries[0]?.measured) for (const entry of appending.entries) entry.appendedAt = now;
          if (useLowLatency && appending.entries.length) {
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
        const bufferStart = tail >= 0 ? ranges.start(tail) : 0;
        if (completed?.entries.length) {
          pendingFragments--;
          const first = completed.entries[0];
          const last = completed.entries.at(-1);
          lastAppended = last.tick;
          if (first.measured) diagnostics('appends', { at: now, sourceId: first.sourceId, firstTick: first.tick, lastTick: last.tick,
            receivedAt: first.receivedAt, appendStart: first.appendStart, playTick: Math.round(element.currentTime * 90000),
            tailTick: Math.round(readyThrough * 90000), leadMs: bufferLead() * 1000, rate: element.playbackRate });
        }
        const startupMs = usePlaybackReserve ? directQhdLeadMs : useLowLatency && asyncHevcStartupMs ? asyncHevcStartupMs : 25;
        const startupLead = Math.max(startupMs / 1000, frameDuration * 2 - 0.001);
        if (anchor !== undefined && !starting && tail >= 0 &&
            anchor + 0.00001 >= bufferStart && readyThrough - anchor >= startupLead) {
          starting = true;
          startupLeadMs = startupLead * 1000;
          element.currentTime = Math.max(anchor, bufferStart);
          element.play().catch(error => {
            if (error.name !== 'AbortError' && !disposed) onError(error);
          });
        } else if (!element.paused && !element.seeking) {
          const lead = bufferLead();
          lowLead = (usePlaybackReserve ? directQhdLeadMs : useLowLatency ? asyncHevcTargetLeadMs : 0) / 1000;
          const reserve = useLowLatency && lowLead ? (sourceJitterMs + (now < jitterHoldUntil ? 8 : 0)) / 1000 : 0;
          const catchUpAt = usePlaybackReserve ? lowLead + 0.045 : lowLead ? lowLead + 0.010 + reserve : Math.max(0.080, frameDuration * 5);
          const stopAt = usePlaybackReserve ? lowLead + 0.020 : lowLead ? lowLead + 0.004 + reserve : Math.max(0.047, frameDuration * 3);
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
      if (completed?.entries.length) onCreditReleased();
    }

    function presented(now, metadata) {
      ticket = element.requestVideoFrameCallback(presented);
      const tick = Math.round(metadata.mediaTime * 90000);
      const entry = timestamps.get(tick);
      if (!entry) return;
      timestamps.delete(tick);
      if (element.paused) return;
      lastPresented = tick;
      if (entry.measured) {
        entry.bufferLeadMs = bufferLead() * 1000;
        entry.playbackRate = element.playbackRate;
      }
      onFrame(now, metadata, entry);
    }

    source.addEventListener('sourceopen', () => {
      if (buffer) return;
      try {
        buffer = source.addSourceBuffer(settings.mime);
        buffer.addEventListener('updateend', updateBuffer, options);
        buffer.addEventListener('error', () => onError(Error('MSE 拒绝 HEVC 片段。')), options);
        pump();
      } catch (error) {
        onError(error);
      }
    }, options);
    element.addEventListener('waiting', () => {
      waits++;
      diagnostics('waitEvents', () => ({ at: performance.now(), playTick: Math.round(element.currentTime * 90000),
        tailTick: Math.round(readyThrough * 90000), lastAppended, lastPresented, readyState: element.readyState,
        leadMs: bufferLead() * 1000, queuedSegments: segments.length, appending: appending?.entries[0]?.tick,
        seeking: element.seeking, paused: element.paused, rate: element.playbackRate }));
      if (lowLead && !element.paused && !element.seeking) {
        jitterHoldUntil = performance.now() + 1500;
        element.playbackRate = 1;
      }
    }, options);
    element.addEventListener('error', () => onError(Error(element.error?.message || 'Chrome HEVC 解码失败。')), options);
    element.src = url;
    ticket = element.requestVideoFrameCallback(presented);
    return {
      configuration: { output: 'MSE', mime: settings.mime },
      get pendingFragments() { return pendingFragments; },
      quality: () => {
        const quality = element.getVideoPlaybackQuality();
        return { waits, catchUps, total: quality.totalVideoFrames, dropped: quality.droppedVideoFrames,
          outputTime: element.currentTime, buffered: readyThrough, leadMs: bufferLead() * 1000, rate: element.playbackRate,
          targetLeadMs: lowLead * 1000, startupLeadMs };
      },
      append(bytes, entries, duration) {
        if (segments.length >= 30) return onError(Error('MSE 回显积压。'));
        anchor ??= entries[0].tick / 90000;
        frameDuration = duration;
        for (const entry of entries) timestamps.set(entry.tick, entry);
        while (timestamps.size > 180) timestamps.delete(timestamps.keys().next().value);
        segments.push({ bytes, entries, duration });
        pendingFragments++;
        pump();
      },
      reset() {
        element.pause();
        element.playbackRate = 1;
        timestamps.clear();
        anchor = undefined;
        starting = false;
        lastAppendAt = undefined;
        lastAppended = lastPresented = undefined;
        sourceJitterMs = jitterHoldUntil = lowLead = 0;
      },
      dispose() {
        disposed = true;
        events.abort();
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
    for (const [name, value] of Object.entries({ position: 'fixed', display: 'block', visibility: 'hidden',
      'pointer-events': 'none', margin: '0', padding: '0', border: '0', 'max-width': 'none', 'max-height': 'none',
      contain: 'strict', 'will-change': 'transform', 'box-sizing': 'border-box', opacity: '1' })) {
      outputVideo.style.setProperty(name, value, 'important');
    }
    video.before(outputVideo);
    delete document.documentElement.dataset.webVfgLastStatus;
    const listeners = new AbortController();
    const pending = [];
    const pendingAdmissions = [];
    const samples = [];
    let profile, debugProfiling = false, nextDiagnosticId = 0, statsPanel, statsWindow, statsPosition, statsEpochAt = 0;
    const counters = { captured: 0, sent: 0, received: 0, queueDrops: 0, lateDrops: 0, drawn: 0, resets: 0,
      captureGaps: 0, outputVisibilityChanges: 0, originalVisibilityChanges: 0, nv12Inputs: 0,
      i420Inputs: 0, inputAllocations: 0, callbackMisses: 0, bufferedFrames: 0, drainedFrames: 0, sendBufferedFrames: 0,
      copyBusyDrops: 0, uplinkCreditDrops: 0, replyCreditDrops: 0, socketBackpressureDrops: 0, expiredDrops: 0,
      uplinkReadbackWaits: 0, workerReadbacks: 0, workerReadbackFallbacks: 0, asyncNv12Readbacks: 0, asyncNv12Fallbacks: 0 };
    let active = true, copying = 0, copyDelivery = Promise.resolve();
    let nv12Scratch, asyncNv12Unavailable = false;
    let waitingInput;
    const readyInputs = [];
    let readbackRetry;
    let output, settings, frameTicket, animationTicket, epoch = 0, previous, lastDrawn;
    let geometry = '', usable = false, checkGeometry = true, lastGeometryCheck = 0, lastDiscovery = 0;
    let presentation = 'window';
    let originalStyle, copiedStyle, outputVisible = false;
    let padding, videoListeners;
    let width, height, sourceWidth = video.videoWidth, sourceHeight = video.videoHeight;
    const inputPrefix = 12;
    const inputBuffers = new Map();
    // The transferable bridge returns ownership of the packet after queuing it on the socket.
    const recycleInput = data => {
      const bytes = data.byteLength - inputPrefix;
      if (active && (bytes === width * height * 1.5 || bytes === width * height * 4)) {
        const pool = inputBuffers.get(data.byteLength) ?? [];
        if (pool.length < (stream.splitSockets ? 4 : 1)) pool.push(data);
        inputBuffers.set(data.byteLength, pool);
      }
    };
    stream.onrecycle = recycleInput;
    let generation = 0, configuring = false, missingSince, setupTimer;
    let lastInputPts, lastInputNumber;
    const intervals = [];
    const frameInterval = () => intervals.length ? [...intervals].sort((first, second) => first - second)[Math.floor(intervals.length / 2)] : undefined;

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

    function show(visible) {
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

    function report() {
      const interval = frameInterval();
      outputVideo.dataset.report = JSON.stringify({ settings, counters, transport: stream.transport, samples,
        sourceWidth, sourceHeight, presentation, nominalSourceFps: interval ? 1000 / interval : null,
        audioBytes: video.webkitAudioDecodedByteCount, controls: video.controls, paused: video.paused, profile, media: output?.quality?.() });
    }

    function record(series, row) {
      series.push(row);
      if (series.length > 1200) series.shift();
    }

    function updateProfiling() {
      const enabled = debugProfiling || !!statsPanel;
      if (enabled && output && stream.enableProfiling && !profile) {
        profile = { capture: [], transport: [], serverSends: [], ingress: [], mse: [], appends: [], waitEvents: [] };
        stream.enableProfiling(nextDiagnosticId, settings?.returnDiagnostics === true);
      } else if (!enabled && profile) {
        profile = undefined;
        stream.disableProfiling();
      }
    }

    function setStats(enabled) {
      if (enabled === !!statsPanel) return;
      if (enabled) {
        statsPanel = document.createElement('pre');
        statsPanel.dataset.webVfgStats = '';
        statsPanel.setAttribute('aria-hidden', 'true');
        statsPanel.textContent = '正在收集帧率与延迟…';
        const styles = { position: 'fixed', display: 'block', visibility: 'hidden', 'z-index': '2147483647',
          'pointer-events': 'none', 'user-select': 'none', margin: '0', padding: '7px 9px', border: '0',
          width: 'max-content', 'max-width': 'none', 'border-radius': '4px', contain: 'content',
          background: 'rgba(16, 19, 24, .86)', color: '#fff', 'white-space': 'pre',
          font: '12px/1.45 ui-monospace, Consolas, monospace', 'text-align': 'left', 'color-scheme': 'dark' };
        for (const [name, value] of Object.entries(styles)) statsPanel.style.setProperty(name, value, 'important');
        outputVideo.before(statsPanel);
        statsWindow = { at: performance.now(), captured: counters.captured, drawn: counters.drawn,
          dropped: counters.queueDrops + counters.lateDrops };
        statsPosition = undefined;
        checkGeometry = true;
      } else {
        statsPanel.remove();
        statsPanel = statsWindow = statsPosition = undefined;
      }
      updateProfiling();
    }

    function updateStats(now) {
      if (!statsPanel || !profile || now - statsWindow.at < 1000) return;
      const elapsed = now - statsWindow.at;
      const fps = (count, previousCount) => ((count - previousCount) * 1000 / elapsed).toFixed(1);
      const since = Math.max(statsEpochAt, now - 5000);
      const recent = rows => rows.filter(row => row.at >= since);
      const p95 = values => {
        const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
        return sorted.length ? sorted[Math.floor((sorted.length - 1) * 0.95)].toFixed(1) : '—';
      };
      const capture = recent(profile.capture);
      const transport = recent(profile.transport).filter(row => row.first);
      const render = recent(profile.mse);
      const ids = new Set(transport.map(row => row.packetId));
      const inferenceTimes = [], mappingTimes = [];
      for (const [packetId, , , , , , inferenceMs, , mappingCopyMs] of profile.serverSends) {
        if (!ids.has(packetId)) continue;
        inferenceTimes.push(inferenceMs);
        mappingTimes.push(mappingCopyMs);
      }
      const drops = counters.queueDrops + counters.lateDrops;
      statsPanel.textContent = [
        `${sourceWidth}×${sourceHeight}  VFG  HEVC`,
        `输入 ${fps(counters.captured, statsWindow.captured)} FPS  帧回调 ${fps(counters.drawn, statsWindow.drawn)} FPS  队列丢帧 ${drops - statsWindow.dropped}`,
        '近 5 秒 P95 (ms)',
        `取帧 ${p95(capture.map(row => row.captureMs))}  像素读回 ${p95(capture.map(row => row.copyMs))}`,
        `copyTo 调用 ${p95(capture.map(row => row.copyCallMs))}  后台写共享内存 ${p95(mappingTimes)}`,
        `页面→上传 ${p95(transport.map(row => row.uploadPortMs))}  上传→后台收齐 ${p95(transport.map(row => row.socketToBackendMs))}`,
        `后台下行排队 ${p95(transport.map(row => row.backendQueueMs))}  发出→网页 ${p95(transport.map(row => row.wsToChromeMs + row.returnPortMs + row.materializeMs + row.deliveryWaitMs))}`,
        `取帧→后台收齐 ${p95(transport.map(row => row.captureToBackendMs))}  HEVC 就绪→网页 ${p95(transport.map(row => row.backendToPageMs))}`,
        `入帧→VFG 就绪 ${p95(transport.map(row => row.vfgMs))}  CUDA 模型 ${p95(inferenceTimes)}`,
        `收包→预期呈现 ${p95(render.map(row => row.receiveToDisplayMs))}  取帧→预期呈现 ${p95(render.map(row => row.captureToDisplayMs))}`,
      ].join('\n');
      statsWindow = { at: now, captured: counters.captured, drawn: counters.drawn, dropped: drops };
    }

    stream.ondiagnostic = ({ id, socketAt, sendMs }) => {
      const input = pending.find(entry => entry.id === id);
      if (input) {
        input.socketAt = socketAt;
        input.sendMs = sendMs;
      }
    };

    function stop(message = '已恢复原始画面。') {
      if (!active) return;
      active = false;
      status = message;
      session = null;
      listeners.abort();
      statsPanel?.remove();
      videoListeners?.abort();
      resizeObserver.disconnect();
      clearTimeout(setupTimer);
      if (frameTicket !== undefined) video.cancelVideoFrameCallback(frameTicket);
      if (animationTicket !== undefined) cancelAnimationFrame(animationTicket);
      stream.close();
      inputBuffers.clear();
      nv12Scratch = undefined;
      clearWaitingInput();
      clearReadyInput();
      show(false);
      report();
      output?.dispose();
      document.documentElement.dataset.webVfgLastReport = outputVideo.dataset.report;
      document.documentElement.dataset.webVfgLastStatus = message;
      outputVideo.remove();
    }

    function reset() {
      epoch++;
      clearWaitingInput();
      clearReadyInput();
      statsEpochAt = performance.now();
      counters.resets++;
      previous = lastDrawn = undefined;
      lastInputPts = lastInputNumber = undefined;
      output?.reset();
      show(false);
    }

    function configure() {
      if (stream.readyState !== WebSocket.OPEN) return;
      if (!sourceAllowed()) return;
      sourceWidth = video.videoWidth;
      sourceHeight = video.videoHeight;
      width = even(sourceWidth);
      height = even(sourceHeight);
      inputBuffers.clear();
      nv12Scratch = undefined;
      generation++;
      configuring = true;
      reset();
      intervals.length = 0;
      geometry = '';
      checkGeometry = true;
      delete outputVideo.dataset.ready;
      const oldOutput = output;
      output = undefined;
      oldOutput?.dispose();
      clearTimeout(setupTimer);
      setupTimer = setTimeout(() => stop('VFG 分辨率初始化超时，已恢复原视频。'), 18000);
      status = `正在初始化 ${sourceWidth}×${sourceHeight} VFG…`;
      stream.send(JSON.stringify({ type: 'configure', width, height, generation }));
    }

    function observeCadence(pts, presented) {
      const distance = presented - lastInputNumber;
      if (distance > 1) counters.callbackMisses += distance - 1;
      const delta = (pts - lastInputPts) / (distance > 0 ? distance : 1);
      if (Number.isFinite(delta) && delta >= 4 && delta <= 250) {
        intervals.push(delta);
        if (intervals.length > 17) intervals.shift();
      }
      lastInputPts = pts;
      lastInputNumber = presented;
    }

    function enabled() {
      return !video.paused && !video.seeking && video.playbackRate === 1 && !document.hidden &&
        presentation !== 'original';
    }

    function syncPresentation() {
      const fullscreen = fullscreenElement(video);
      const next = document.pictureInPictureElement === video || (fullscreen && (fullscreen === video || !inside(video, fullscreen))) ?
        'original' : fullscreen ? 'fullscreen' : 'window';
      const moved = outputVideo.parentNode !== video.parentNode || outputVideo.nextElementSibling !== video;
      if (presentation === next && !moved) return;
      presentation = next;
      statsPanel?.style.setProperty('visibility', 'hidden', 'important');
      outputVideo.dataset.presentation = next;
      reset();
      geometry = '';
      checkGeometry = true;
      if (next !== 'original' && moved) {
        video.before(outputVideo);
        if (statsPanel) outputVideo.before(statsPanel);
      }
    }

    function renderStatus() {
      if (presentation === 'original') return '原生视频全屏或画中画正在使用原画面，退出后继续增强。';
      if (output && !outputVisible && !video.paused) return '正在等待首个增强画面或播放器恢复…';
      return status;
    }

    function capture(now, metadata) {
      frameTicket = video.requestVideoFrameCallback(capture);
      if (!enabled() || video.readyState < 2 || !sourceAllowed()) return;
      if (!output) {
        if (!configuring && generation === 0) configure();
        return;
      }
      observeCadence(metadata.mediaTime * 1000, metadata.presentedFrames);
      drainCapture(false);
      if (active && output) submitFrame(now, metadata);
    }

    function sourceAllowed() {
      const eligibility = sourceEligibility(video, limits);
      if (!eligibility.reason) return true;
      if (eligibility.waiting) show(false);
      else stop(eligibility.reason);
      return false;
    }

    function sendBlock() {
      const unadmitted = stream.splitSockets ? pendingAdmissions.length : pending.filter(input => !input.admitted).length;
      const buffered = stream.bufferedPipeline;
      if (unadmitted >= (buffered ? 4 : 2)) return 'uplinkCreditDrops';
      // A Worker group keeps its slot from upload through the MSE updateend for its fragment.
      const groupLimit = buffered ? 8 : workerFrameGroupLimit;
      if (stream.usesDedicatedWorker && pending.length + output.pendingFragments >= groupLimit) return 'replyCreditDrops';
      if (pending.length >= (buffered ? groupLimit : 6)) return 'replyCreditDrops';
      if (stream.bufferedAmount > width * height * 4) return 'socketBackpressureDrops';
    }

    function countCaptureDrop(reason) {
      counters[reason]++;
      counters.queueDrops++;
    }

    function clearWaitingInput() {
      clearTimeout(readbackRetry);
      readbackRetry = undefined;
      waitingInput?.frame.close();
      waitingInput = undefined;
    }

    function clearReadyInput() {
      for (const ready of readyInputs.splice(0)) recycleInput(ready.packet);
    }

    function expired(now) {
      const limit = stream.bufferedPipeline ? 120 : Math.min(40, (frameInterval() || 1000 / 60) * 1.5);
      return performance.now() - now > limit;
    }

    function deferReadback() {
      if (!protectUplinkReadback || stream.transport !== 'direct' || width * height !== 2560 * 1440 ||
          stream.bufferedAmount < uplinkReadbackBacklog) return false;
      const interval = frameInterval();
      return interval >= 31 && interval <= 36;
    }

    function retryReadback() {
      if (readbackRetry !== undefined) return;
      readbackRetry = setTimeout(() => {
        readbackRetry = undefined;
        drainCapture();
      }, 1);
    }

    function drainCapture(readWaiting = true) {
      if (!active || (!readyInputs.length && !(readWaiting && waitingInput))) return;
      if (!output || !enabled() || stream.readyState !== WebSocket.OPEN || !sourceAllowed()) {
        clearReadyInput();
        clearWaitingInput();
        return;
      }
      if (video.videoWidth !== sourceWidth || video.videoHeight !== sourceHeight) return configure();
      while (readyInputs.length) {
        const ready = readyInputs[0];
        if (previous && ready.input.pts <= previous.pts) {
          recycleInput(readyInputs.shift().packet);
          continue;
        }
        const blocked = sendBlock();
        if ((ready.blocked || blocked) && expired(ready.input.now)) {
          recycleInput(readyInputs.shift().packet);
          countCaptureDrop('expiredDrops');
        } else if (blocked) {
          if (!ready.blocked) counters.sendBufferedFrames++;
          ready.blocked = blocked;
          break;
        } else {
          sendInput(readyInputs.shift());
          if (!active) return;
        }
      }
      if (!active || !readWaiting || !waitingInput || copying >= stream.readbackConcurrency || readyInputs.length) return;
      if (waitingInput.readbackUntil > performance.now() && deferReadback()) return retryReadback();
      clearTimeout(readbackRetry);
      readbackRetry = undefined;
      const { frame, now, metadata, wrapped } = waitingInput;
      waitingInput = undefined;
      if (expired(now)) {
        frame.close();
        countCaptureDrop('expiredDrops');
        return;
      }
      if (submitFrame(now, metadata, frame, wrapped)) counters.drainedFrames++;
    }

    function sendInput({ input, packet, formatFlags, copiedAt, measure, timings }) {
      try {
        const interval = frameInterval();
        const adjacent = previous && (interval ? input.pts - previous.pts <= interval * 1.75 : input.pts - previous.pts <= 250) &&
          (input.presented === undefined || previous.presented === undefined || input.presented - previous.presented === 1);
        if (previous && !adjacent) counters.captureGaps++;
        input.previous = adjacent ? previous : undefined;
        const header = new DataView(packet);
        header.setUint32(0, formatFlags | (adjacent ? 0 : 1), true);
        header.setFloat64(4, input.pts / 1000, true);
        pending.push(input);
        if (stream.splitSockets) pendingAdmissions.push(input);
        previous = { pts: input.pts, presented: input.presented, display: input.display };
        if (profile) {
          input.id = nextDiagnosticId++;
          input.inputPayloadBytes = packet.byteLength - inputPrefix;
          input.postedAt = absoluteTime();
        }
        stream.send(packet);
        if (measure && profile === measure) record(measure.capture, { at: input.now, sourceId: input.id, pts: input.pts,
          presented: input.presented, captureMs: input.copyMs, sendWaitMs: input.postedAt - (performance.timeOrigin + copiedAt),
          portSendMs: absoluteTime() - input.postedAt, copiedAt, ...timings });
        if (formatFlags === 2) counters.nv12Inputs++;
        if (formatFlags === i420InputFlag) counters.i420Inputs++;
        counters.sent++;
      } catch (error) {
        stop(frameReadError(error));
      } finally {
        if (packet.byteLength) recycleInput(packet);
      }
    }

    function submitFrame(now, metadata, retained, retainedWrapMs) {
      if (video.videoWidth !== sourceWidth || video.videoHeight !== sourceHeight) {
        retained?.close();
        return configure();
      }
      if (video.mediaKeys) {
        retained?.close();
        return stop('受保护视频不支持读取画面。');
      }
      const pts = metadata.mediaTime * 1000;
      if (!retained) counters.captured++;
      if (previous && pts <= previous.pts) {
        retained?.close();
        return;
      }
      const blocked = copying >= stream.readbackConcurrency ? 'copyBusyDrops' : readyInputs[0]?.blocked;
      const waitToRead = !blocked && !retained && deferReadback();
      if (blocked || waitToRead) {
        if (retained) {
          retained.close();
          countCaptureDrop(blocked);
          return;
        }
        if (waitingInput) {
          countCaptureDrop(waitingInput.blocked);
          clearWaitingInput();
        }
        const begin = profile ? performance.now() : 0;
        try {
          const frame = new VideoFrame(video, { timestamp: Math.round(pts * 1000) });
          waitingInput = { frame, now, metadata, blocked: blocked ?? 'socketBackpressureDrops',
            readbackUntil: waitToRead ? performance.now() + uplinkReadbackGraceMs : 0,
            wrapped: profile ? performance.now() - begin : undefined };
          if (waitToRead) {
            counters.uplinkReadbackWaits++;
            retryReadback();
          }
          counters.bufferedFrames++;
        } catch (error) {
          if (error.name === 'SecurityError') cors?.unreadable(video);
          stop(frameReadError(error));
        }
        return;
      }
      if (waitingInput) {
        countCaptureDrop(waitingInput.blocked);
        clearWaitingInput();
      }
      const input = { epoch, pts, now, presented: metadata.presentedFrames, display: metadata.expectedDisplayTime };
      copying++;
      let previousCopy, releaseCopy;
      if (stream.bufferedPipeline && stream.transport === 'page-workers') {
        previousCopy = copyDelivery;
        copyDelivery = new Promise(resolve => { releaseCopy = resolve; });
      }
      const inputWidth = width, inputHeight = height;
      const measure = profile;
      let frame, decoded, packet;
      (async () => {
        const begin = measure ? performance.now() : 0;
        decoded = frame = retained ?? new VideoFrame(video, { timestamp: Math.round(pts * 1000) });
        const wrapped = measure ? performance.now() : 0;
        if (nativeHdr(frame)) throw Error('源视频已是 HDR，已保留原视频。');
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
        const color = frame.colorSpace;
        const nativeYuv = color.matrix === 'bt709' && color.transfer === 'bt709' && color.primaries === 'bt709' &&
          color.fullRange === false && rect.width === inputWidth && rect.height === inputHeight && !(rect.x % 2 || rect.y % 2);
        const nv12 = nativeYuv && frame.format === 'NV12';
        const i420 = nativeYuv && frame.format === 'I420';
        const bytes = inputPrefix + inputWidth * inputHeight * (nv12 || i420 ? 1.5 : 4);
        packet = inputBuffers.get(bytes)?.pop();
        if (!packet) {
          packet = new ArrayBuffer(bytes);
          counters.inputAllocations++;
        }
        const copyOptions = nv12 || i420 ? undefined : rgbaCopy;
        const copyingAt = measure ? performance.now() : 0;
        let copyCallMs, workerCopy;
        const offThread = stream.copyFrame(frame, packet, inputPrefix, copyOptions);
        if (offThread) {
          const result = await offThread.catch(() => undefined);
          if (!active || input.epoch !== epoch) return;
          if (result) packet = result.packet;
          if (result && !result.failed) {
            workerCopy = true;
            copyCallMs = result.copyCallMs;
            counters.workerReadbacks++;
          } else {
            counters.workerReadbackFallbacks++;
            if (!packet.byteLength) {
              packet = new ArrayBuffer(bytes);
              counters.inputAllocations++;
            }
          }
        }
        if (!workerCopy) {
          const pixels = new Uint8Array(packet, inputPrefix);
          let scratch;
          // The ordinary split pipeline allows one readback in flight. A shared destination
          // lets Chrome complete GPU-backed NV12 readback asynchronously on supported paths.
          if (nv12 && stream.splitSockets && stream.usesDedicatedWorker && !stream.bufferedPipeline && !asyncNv12Unavailable) {
            try {
              if (!nv12Scratch) {
                const pages = Math.ceil(pixels.byteLength / 65536);
                nv12Scratch = new Uint8Array(new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true }).buffer);
              }
              scratch = nv12Scratch.subarray(0, pixels.byteLength);
              const started = measure ? performance.now() : 0;
              const readback = frame.copyTo(scratch);
              copyCallMs = measure ? performance.now() - started : undefined;
              await readback;
            } catch {
              if (!active || input.epoch !== epoch) return;
              asyncNv12Unavailable = true;
              nv12Scratch = undefined;
              scratch = undefined;
              counters.asyncNv12Fallbacks++;
            }
          }
          if (scratch) {
            if (!active || input.epoch !== epoch) return;
            pixels.set(scratch);
            counters.asyncNv12Readbacks++;
          } else {
            const started = measure ? performance.now() : 0;
            const readback = frame.copyTo(pixels, copyOptions);
            copyCallMs = measure ? performance.now() - started : undefined;
            await readback;
          }
        }
        const copiedAt = performance.now();
        input.copyMs = copiedAt - now;
        if (previousCopy) await previousCopy;
        if (!active || input.epoch !== epoch) return;
        readyInputs.push({ input, packet, copiedAt, measure, formatFlags: nv12 ? 2 : i420 ? i420InputFlag : 0,
          timings: measure ? { wrapMs: retainedWrapMs ?? wrapped - begin, captureWaitMs: retained ? begin - now : 0,
            copyStartedAt: copyingAt, copyMs: copiedAt - copyingAt, copyCallMs, format: nv12 ? 'NV12' : i420 ? 'I420' : 'RGBA' } : undefined });
        packet = undefined;
      })().catch(error => {
        if (input.epoch !== epoch) return;
        if (!decoded && error.name === 'SecurityError') cors?.unreadable(video);
        stop(frameReadError(error));
      }).finally(() => {
        if (packet?.byteLength) recycleInput(packet);
        if (frame !== decoded) frame?.close();
        decoded?.close();
        copying--;
        releaseCopy?.();
        drainCapture();
      });
      return true;
    }

    function updateGeometry(now) {
      checkGeometry = false;
      lastGeometryCheck = now;
      const rect = video.getBoundingClientRect();
      const fit = getComputedStyle(video).objectFit;
      const contain = Math.min(rect.width / sourceWidth, rect.height / sourceHeight);
      const scale = fit === 'cover' ? Math.max(rect.width / sourceWidth, rect.height / sourceHeight) :
        fit === 'none' ? 1 : fit === 'scale-down' ? Math.min(1, contain) : contain;
      usable = scale > 0 && viewportArea(video) > 0;
      statsPanel?.style.setProperty('visibility', usable ? 'visible' : 'hidden', 'important');
      if (!usable) return;
      const videoWidth = fit === 'fill' ? rect.width : sourceWidth * scale;
      const videoHeight = fit === 'fill' ? rect.height : sourceHeight * scale;
      const position = [rect.left + (rect.width - videoWidth) / 2, rect.top + (rect.height - videoHeight) / 2, videoWidth, videoHeight];
      const parent = outputVideo.offsetParent;
      const bounds = parent?.getBoundingClientRect();
      const scaleX = (bounds?.width / parent?.offsetWidth) || 1;
      const scaleY = (bounds?.height / parent?.offsetHeight) || 1;
      const originX = parent ? bounds.left + (parent.clientLeft - parent.scrollLeft) * scaleX : 0;
      const originY = parent ? bounds.top + (parent.clientTop - parent.scrollTop) * scaleY : 0;
      const cssPosition = [(position[0] - originX) / scaleX, (position[1] - originY) / scaleY,
        position[2] / scaleX, position[3] / scaleY];
      if (statsPanel) {
        const left = (Math.max(position[0], rect.left, 0) - originX) / scaleX + 8;
        const top = (Math.max(position[1], rect.top, 0) - originY) / scaleY + 8;
        const key = `${left}/${top}`;
        if (statsPosition !== key) {
          statsPanel.style.setProperty('left', `${left}px`, 'important');
          statsPanel.style.setProperty('top', `${top}px`, 'important');
          statsPosition = key;
        }
      }
      const nextGeometry = cssPosition.join();
      if (geometry !== nextGeometry) {
        const [left, top, width, height] = cssPosition.map(value => `${value}px`);
        const cropX = Math.max(0, (videoWidth - rect.width) / 2) / scaleX;
        const cropY = Math.max(0, (videoHeight - rect.height) / 2) / scaleY;
        for (const [name, value] of Object.entries({ left, top, width, height, right: 'auto', bottom: 'auto',
          'clip-path': `inset(${cropY}px ${cropX}px ${cropY}px ${cropX}px)` })) {
          outputVideo.style.setProperty(name, value, 'important');
        }
        if (originalStyle) video.style.setProperty('object-position', `left ${video.offsetWidth + 1}px top 0px`, 'important');
        geometry = nextGeometry;
      }
    }

    function render(now) {
      animationTicket = requestAnimationFrame(render);
      updateStats(now);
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
        if (now - missingSince > 10000) return stop('未找到重建后的可读播放器，已停止增强。');
        if (discover) {
          const replacement = inspectVideos(limits, true).video;
          if (replacement) replaceVideo(replacement);
        }
        return;
      }
      syncPresentation();
      if (!configuring && video.videoWidth && video.videoHeight &&
          (sourceWidth !== video.videoWidth || sourceHeight !== video.videoHeight)) configure();
      if (!output || presentation === 'original' || (!enabled() && !(outputVisible && video.paused && !document.hidden))) return;
      if (checkGeometry || now - lastGeometryCheck > 250) updateGeometry(now);
      if (!usable) return show(false);
      if (outputVisible && lastDrawn !== undefined && now - lastDrawn > 120) show(false);
    }

    stream.onopen = configure;
    stream.onmessage = ({ data, socketAt, arrivedAt, bufferedAt }) => {
      if (!active) return;
      if (typeof data === 'string') {
        try {
          const configuration = JSON.parse(data);
          if ('accepted' in configuration) {
            const input = stream.splitSockets ? pendingAdmissions.shift() : pending.find(entry => !entry.admitted);
            if (!input || !Number.isFinite(configuration.accepted) || Math.abs(input.pts - configuration.accepted * 1000) > .001) {
              throw Error('本机帧后台的上行确认顺序异常。');
            }
            input.admitted = true;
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
          if (configuration.error) throw new Error(configuration.error);
          if (configuration.generation !== generation || configuration.inputWidth !== width || configuration.inputHeight !== height) return;
          if (configuration.pixelFormat !== 'hevc-lossless' || configuration.asyncUplink !== true) {
            throw Error('本机帧协议不匹配，请更新后台。');
          }
          settings = configuration;
          outputVideo.width = sourceWidth;
          outputVideo.height = sourceHeight;
          if (video.isConnected) syncPresentation();
          output = mseOutput(outputVideo, configuration, (now, metadata, entry) => {
            if (!enabled() || entry.epoch !== epoch || !usable || !sourceAllowed()) return;
            show(true);
            lastDrawn = now;
            counters.drawn++;
            const display = metadata.expectedDisplayTime;
            const audioTime = video.currentTime * 1000 + display - performance.now();
            samples.push([now, entry.pts, +entry.synthetic, entry.rtt, entry.worker, display - entry.display,
              audioTime - entry.pts, 0, metadata.processingDuration * 1000, entry.copyMs]);
            if (samples.length > 2400) samples.shift();
            if (profile) record(profile.mse, { at: now, mediaTime: metadata.mediaTime, tick: entry.tick, sourceId: entry.sourceId,
              capturedAt: entry.capturedAt, receivedAt: entry.receivedAt, appendStart: entry.appendStart, appendedAt: entry.appendedAt,
              presentationTime: metadata.presentationTime, expectedDisplayTime: display, playbackRate: entry.playbackRate,
              decodeMs: metadata.processingDuration * 1000, receiveToAppendMs: entry.appendedAt - entry.receivedAt,
              appendToDisplayMs: display - entry.appendedAt, bufferLeadMs: entry.bufferLeadMs, receiveToDisplayMs: display - entry.receivedAt,
              captureToDisplayMs: display - entry.capturedAt, presentedFrames: metadata.presentedFrames });
          }, error => stop(`HEVC 回显失败：${error.message}`), () => {
            if (stream.bufferedPipeline) return 'buffered';
            const interval = frameInterval();
            if (interval <= 20) return 'lowLatency';
            if (stream.transport === 'direct' && width * height === 2560 * 1440 && interval >= 31 && interval <= 36) return 'directQhd';
          }, (series, row) => {
            if (profile) record(profile[series], typeof row === 'function' ? row() : row);
          }, () => {
            if (stream.usesDedicatedWorker) drainCapture();
          });
          updateProfiling();
          status = '实时 VFG 无损 HEVC 回显已就绪。';
          configuring = false;
          clearTimeout(setupTimer);
          outputVideo.dataset.ready = 'true';
          report();
        } catch (error) {
          stop(error.message);
        }
        return;
      }
      const input = pending[0];
      if (!input) return;
      const expected = input.previous ? 2 : 1;
      const prefixSize = 32;
      if (data.byteLength <= prefixSize + 24) return stop('本机 HEVC 片段格式异常。');
      const header = new DataView(data);
      const count = header.getUint32(prefixSize, true);
      if (count !== expected) return stop('本机帧回复数量异常。');
      pending.shift();
      if (input.epoch !== epoch || configuring || !output) return drainCapture();
      const receivedAt = performance.now();
      const rtt = receivedAt - input.now;
      const worker = header.getFloat32(0, true);
      const backendReady = header.getFloat64(4, true);
      const measure = profile;
      if (measure && input.socketAt !== undefined && socketAt !== undefined) {
        const stages = { at: receivedAt, sourceId: input.id, pts: input.pts, first: true, uploadPortMs: input.socketAt - input.postedAt,
          uploadSocketAt: input.socketAt - performance.timeOrigin, receiveSocketAt: socketAt - performance.timeOrigin,
          socketSendMs: input.sendMs, nativeMs: worker, socketOutsideNativeMs: socketAt - input.socketAt - worker,
          returnPortMs: arrivedAt - socketAt, materializeMs: bufferedAt - arrivedAt,
          deliveryWaitMs: performance.timeOrigin + receivedAt - bufferedAt, payloadBytes: data.byteLength - prefixSize,
          backendToPageMs: Math.max(0, performance.timeOrigin + receivedAt - backendReady), rttMs: rtt };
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
      for (let index = 0; index < count; index++) {
        const synthetic = count === 2 && index === 0;
        const pts = synthetic ? (input.previous.pts + input.pts) / 2 : input.pts;
        const display = synthetic ? (input.previous.display + input.display) / 2 : input.display;
        const tick = header.getUint32(prefixSize + 16, true) + index * hevcDuration;
        hevcEntries.push({ pts, display, synthetic, rtt, worker, receivedAt, copyMs: input.copyMs,
          sourceId: input.id, capturedAt: input.now, tick, epoch, measured: !!measure });
      }
      counters.received += count;
      output.append(new Uint8Array(data, prefixSize + 24), hevcEntries, hevcDuration / 90000);
      drainCapture();
    };
    stream.onerror = () => stop('扩展无法连接本机帧后台，已恢复原始画面。');
    stream.onclose = event => stop(event.code === 4001 ? '增强已停止，已恢复原始画面。' : '本机帧后台连接已关闭。');
    setupTimer = setTimeout(() => stop('本机帧后台启动超时。'), 18000);
    const events = { signal: listeners.signal };
    const invalidateGeometry = () => { checkGeometry = true; };
    const resizeObserver = new ResizeObserver(invalidateGeometry);
    function bindVideo() {
      videoListeners = new AbortController();
      const scoped = { signal: videoListeners.signal };
      for (const event of ['playing', 'pause', 'ended', 'seeking', 'seeked', 'emptied', 'waiting', 'ratechange', 'enterpictureinpicture', 'leavepictureinpicture']) {
        video.addEventListener(event, reset, scoped);
      }
      video.addEventListener('encrypted', () => stop('受保护视频不支持读取画面。'), scoped);
      resizeObserver.observe(video);
      frameTicket = video.requestVideoFrameCallback(capture);
    }
    function detachVideo() {
      copiedStyle = originalStyle?.map(([name, value, priority]) =>
        [name, value, priority, video.style.getPropertyValue(name), video.style.getPropertyPriority(name)]);
      reset();
      videoListeners.abort();
      resizeObserver.unobserve(video);
      video.cancelVideoFrameCallback(frameTicket);
    }
    function replaceVideo(replacement) {
      if (missingSince === undefined) detachVideo();
      video = replacement;
      if ('webVfgHidden' in video.dataset) restoreStyle(video, (copiedStyle ?? []).filter(([name, , , applied, priority]) =>
        video.style.getPropertyValue(name) === applied && video.style.getPropertyPriority(name) === priority));
      copiedStyle = undefined;
      missingSince = undefined;
      bindVideo();
      syncPresentation();
      configure();
    }
    bindVideo();
    window.addEventListener('scroll', invalidateGeometry, { ...events, capture: true, passive: true });
    window.addEventListener('resize', invalidateGeometry, events);
    outputVideo.addEventListener('webvfg-measure', report, events);
    outputVideo.addEventListener('webvfg-profile', () => { debugProfiling = true; updateProfiling(); }, events);
    outputVideo.addEventListener('webvfg-profile-stop', () => { debugProfiling = false; updateProfiling(); }, events);
    document.addEventListener('fullscreenchange', syncPresentation, events);
    document.addEventListener('visibilitychange', reset, events);
    window.addEventListener('pagehide', () => stop(), events);
    setStats(connection.stats === true);
    animationTicket = requestAnimationFrame(render);
    function setLimits(updated) {
      limits = updated;
      sourceAllowed();
    }
    return { stop, setStats, setLimits, renderStatus, playing: () => video.isConnected &&
      (presentation === 'original' || (!video.paused && !video.ended && viewportArea(video) > 0)) };
  }

  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message.type === 'webvfg-frame-embeds') return reply(visibleEmbeds());
    if (message.type === 'webvfg-frame-inspect') {
      if (session) return reply({ canStart: false, canStop: true, status: session.renderStatus() });
      if (cors?.pending()) return reply({ canStart: false, canStop: false, status: '正在用原地址尝试 CORS 兼容并恢复进度…' });
      const { video, score, reason, corsRetry } = inspectVideos(message.limits, message.playingOnly);
      const fpsInterval = video ? sourceCadence(video) : [];
      const first = fpsInterval[0], last = fpsInterval.at(-1);
      const sourceFps = first && last !== first ? (last.presentedFrames - first.presentedFrames) / (last.mediaTime - first.mediaTime) : 0;
      return reply({ canStart: !!video && !reason, canStop: false, origin: location.origin,
        preferParallel: !!video && video.videoWidth * video.videoHeight >= 3840 * 2160 && sourceFps > 0 && sourceFps <= 31,
        score, corsRetry, status: reason || `找到 ${video.videoWidth}×${video.videoHeight} 视频。` });
    }
    if (message.type === 'webvfg-frame-cors' && !session && !cors?.pending()) {
      const { retryVideo } = inspectVideos(message.limits, true);
      if (retryVideo) void cors.retry(retryVideo);
      return reply({});
    }
    if (message.type === 'webvfg-frame-following') return reply(session?.playing() ?? false);
    if (message.type === 'webvfg-frame-stats') {
      session?.setStats(message.enabled === true);
      return reply({});
    }
    if (message.type === 'webvfg-frame-limits') {
      session?.setLimits(message.limits);
      return reply({});
    }
    if (message.type === 'webvfg-frame-stop' && session) session.stop();
    if (message.type === 'webvfg-frame-start' && !session) {
      const { video, reason } = inspectVideos(message.limits, message.playingOnly);
      if (!video || reason) return reply({ error: reason });
      try {
        session = start(video, message);
        status = '正在初始化本机 VFG 和 HEVC…';
        return reply({ status });
      } catch (error) {
        return reply({ error: error.message });
      }
    }
    if (message.type === 'webvfg-frame-start') return reply({ error: '该播放器已经在增强。' });
    if (message.type === 'webvfg-frame-stop') reply({ status });
  });
})();
