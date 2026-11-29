(() => {
  if (globalThis.webVfgFramePlayerInstalled) return;
  globalThis.webVfgFramePlayerInstalled = true;
  const legacyWidth = 1280, legacyHeight = 720;
  const maxDimension = 4096, maxPixels = 4096 * 2304;
  const vfgDelay = 79;
  const enhancedDelay = 85;
  const fixture = location.origin === 'http://127.0.0.1:8770';
  const absoluteTime = () => performance.timeOrigin + performance.now();
  const rgbaCopy = { format: 'RGBA', colorSpace: 'srgb' };
  const i420InputFlag = 8;
  let session;
  let status = '';

  const even = extent => extent + extent % 2;
  const supported = (width, height) => width > 0 && height > 0 && even(width) <= maxDimension &&
    even(height) <= maxDimension && even(width) * even(height) <= maxPixels;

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

  function inspectVideos(legacy = false, playingOnly = false) {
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
    const candidate = entries.find(({ video }) => (!playingOnly || (!video.paused && !video.ended && video.playbackRate === 1)) &&
      !video.mediaKeys && (legacy ?
      video.videoWidth === legacyWidth && video.videoHeight === legacyHeight : supported(video.videoWidth, video.videoHeight)));
    if (candidate) return candidate;
    const visible = entries[0]?.video;
    if (!visible) return { reason: '此页面没有可访问的可见 HTML 视频。' };
    if (playingOnly && (visible.paused || visible.ended || visible.playbackRate !== 1)) return { reason: '正在等待视频以 1× 播放。' };
    if (visible.mediaKeys) return { reason: '当前视频受保护，无法读取画面。' };
    if (!visible.videoWidth || !visible.videoHeight) return { reason: '请先播放视频，等待解码尺寸就绪。' };
    return { reason: legacy ? '实验 VSR/HDR 仍需 720p 视频。' : '当前视频尺寸超出 VFG 上限。' };
  }

  const chooseVideo = legacy => inspectVideos(legacy).video;
  const nativeHdr = frame => ['pq', 'hlg'].includes(frame.colorSpace.transfer);
  const hdrDisplay = () => matchMedia('(dynamic-range: high)').matches;

  function frameReadError(error) {
    if (error.name === 'SecurityError') return '此视频的画面受浏览器跨域限制，已保留原视频。';
    return `无法读取解码帧：${error.message}`;
  }

  async function renderer(canvas, settings) {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('此页面无法使用 WebGPU。');
    if (settings.hdr && !hdrDisplay()) throw new Error('HDR 回显需要已启用 Windows HDR 的显示器。');
    const testLimit = Math.max(settings.width, Math.ceil(settings.height * (settings.hdr ? 1 : 1.5)));
    const device = await adapter.requestDevice({ requiredLimits: { maxTextureDimension2D: Math.max(8192, testLimit) } });
    const context = canvas.getContext('webgpu');
    const format = settings.hdr ? 'rgba16float' : settings.vsr ? 'rgba8unorm' : navigator.gpu.getPreferredCanvasFormat();
    try {
      context.configure({ device, format, alphaMode: 'opaque', colorSpace: settings.hdr ? 'srgb-linear' : 'srgb',
        toneMapping: { mode: settings.hdr ? 'extended' : 'standard' } });
      if (settings.hdr && context.getConfiguration()?.toneMapping.mode !== 'extended') {
        throw new Error('当前 Chrome 不支持 HDR WebGPU 画布。');
      }
      const rows = settings.hdr ? settings.height : settings.height * 1.5;
      const stride = settings.width * (settings.hdr ? 4 : 1);
      const inputFormat = settings.hdr ? 'rgb10a2unorm' : 'r8unorm';
      const texture = device.createTexture({ size: [settings.width, rows], format: inputFormat,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      const shader = device.createShaderModule({ code: `
        @group(0) @binding(0) var pixels: texture_2d<f32>;
        @vertex fn vertex(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
          return vec4f(f32((index << 1u) & 2u) * 2 - 1, 1 - f32(index & 2u) * 2, 0, 1);
        }
        @fragment fn fragment(@builtin(position) position: vec4f) -> @location(0) vec4f {
          let pixel = vec2i(position.xy);
          ${settings.hdr ? `
            let pq = textureLoad(pixels, pixel, 0).rgb;
            let power = pow(pq, vec3f(32.0 / 2523.0));
            let linear = 125.0 * pow(max(power - 3424.0 / 4096.0, vec3f(0)) /
              (2413.0 / 128.0 - 2392.0 / 128.0 * power), vec3f(16384.0 / 2610.0));
            let toScRgb = mat3x3f(vec3f(1.660491, -0.124550, -0.018151),
                vec3f(-0.587641, 1.132900, -0.100579), vec3f(-0.072850, -0.008349, 1.118730));
            return vec4f(toScRgb * linear, 1);` : `
            let chroma = vec2i(pixel.x & ~1, pixel.y / 2 + ${settings.height});
            let luma = textureLoad(pixels, pixel, 0).r;
            let cb = textureLoad(pixels, chroma, 0).r - 128.0 / 255.0;
            let cr = textureLoad(pixels, chroma + vec2i(1, 0), 0).r - 128.0 / 255.0;
            return vec4f(luma + 1.5748 * cr, luma - 0.1873 * cb - 0.4681 * cr, luma + 1.8556 * cb, 1);`}
        }` });
      const pipeline = await device.createRenderPipelineAsync({ layout: 'auto', vertex: { module: shader, entryPoint: 'vertex' },
        fragment: { module: shader, entryPoint: 'fragment', targets: [{ format }] } });
      const layout = pipeline.getBindGroupLayout(0);
      const bindGroup = device.createBindGroup({ layout, entries: [{ binding: 0, resource: texture.createView() }] });
      return {
        lost: device.lost,
        configuration: { format, inputFormat, colorSpace: context.getConfiguration()?.colorSpace, toneMapping: context.getConfiguration()?.toneMapping.mode },
        dispose: () => { if (context.getConfiguration()?.device === device) context.unconfigure(); device.destroy(); },
        draw(frame, measure = false) {
          const begin = measure ? performance.now() : 0;
          device.queue.writeTexture({ texture }, frame, { bytesPerRow: stride }, [settings.width, rows]);
          const written = measure ? performance.now() : 0;
          const commands = device.createCommandEncoder();
          const pass = commands.beginRenderPass({ colorAttachments: [{ view: context.getCurrentTexture().createView(),
            loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, bindGroup);
          pass.draw(3);
          pass.end();
          device.queue.submit([commands.finish()]);
          if (measure) return { uploadMs: written - begin, submitMs: performance.now() - written };
        },
        queueDone: () => device.queue.onSubmittedWorkDone(),
      };
    } catch (error) {
      device.destroy();
      throw error;
    }
  }

  function frameStream({ sessionId, ticket }) {
    if (!sessionId && fixture && typeof ticket === 'string') {
      const socket = new WebSocket(`ws://127.0.0.1:8770/frames?ticket=${encodeURIComponent(ticket)}`);
      socket.binaryType = 'arraybuffer';
      return socket;
    }
    if (typeof sessionId !== 'string') throw Error('本机帧会话无效。');
    let channel, bridge, relayFrame, connectionTimer;
    let delivery = Promise.resolve();
    const stream = {
      readyState: WebSocket.CONNECTING,
      bufferedAmount: 0,
      send(data) {
        if (bridge) {
          if (data instanceof ArrayBuffer) return bridge.postMessage(data, [data]);
          return bridge.postMessage(data);
        }
        channel.postMessage(data);
      },
      enableProfiling(id, server) {
        (bridge ?? channel)?.postMessage({ type: 'diagnostic-start', id, server });
      },
      disableProfiling() {
        (bridge ?? channel)?.postMessage({ type: 'diagnostic-stop' });
      },
      close() {
        stream.readyState = WebSocket.CLOSED;
        clearTimeout(connectionTimer);
        channel?.disconnect();
        closeBridge();
      },
    };
    function open(transport) {
      clearTimeout(connectionTimer);
      stream.transport = transport;
      stream.readyState = WebSocket.OPEN;
      stream.onopen?.();
    }
    function closeBridge() {
      bridge?.postMessage({ type: 'stop' });
      bridge?.close();
      bridge = undefined;
      relayFrame?.remove();
      relayFrame = undefined;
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
          if (message.type === 'open') open('transferable');
          else if (message.type === 'unavailable' || (message.type === 'close' && stream.readyState === WebSocket.CONNECTING)) connectRelay();
          else if (message.type === 'frame') {
            const now = message.socketAt === undefined ? undefined : absoluteTime();
            stream.onmessage?.({ data: message.data, socketAt: message.socketAt, arrivedAt: now, bufferedAt: now });
          } else if (message.type === 'recycle') {
            stream.onrecycle?.(message.data);
            if (message.socketAt !== undefined) stream.ondiagnostic?.(message);
          } else onRelayMessage(message);
        };
        frame.contentWindow.postMessage({ type: 'webvfg-relay', sessionId }, new URL(relayUrl).origin, [pair.port2]);
      }, { once: true });
      connectionTimer = setTimeout(connectRelay, 900);
      document.documentElement.append(frame);
    }
    connectBridge();
    return stream;
  }

  function mseOutput(element, settings, onFrame, onError) {
    if (!globalThis.MediaSource?.isTypeSupported(settings.mime)) throw Error('Chrome 不支持无损 HEVC Main MSE 回显。');
    const source = new MediaSource();
    const url = URL.createObjectURL(source);
    const events = new AbortController();
    const options = { signal: events.signal };
    const segments = [{ bytes: Uint8Array.from(atob(settings.init), ch => ch.charCodeAt(0)), entries: [] }];
    const timestamps = new Map();
    let buffer, appending, ticket, anchor, starting = false, disposed = false, lastTrim = 0;
    let readyThrough = 0, frameDuration = 1 / 60, waits = 0, catchUps = 0;
    const bufferLead = () => Math.max(0, readyThrough - element.currentTime);
    element.muted = true;
    element.playsInline = true;
    element.disablePictureInPicture = true;
    element.disableRemotePlayback = true;

    function pump() {
      if (!buffer || buffer.updating || disposed) return;
      try {
        if (segments.length) {
          appending = segments.shift();
          buffer.appendBuffer(appending.bytes);
        } else if (element.currentTime - lastTrim > 4 && buffer.buffered.length) {
          lastTrim = element.currentTime - 2;
          buffer.remove(0, lastTrim);
        }
      } catch (error) {
        onError(error);
      }
    }

    function updateBuffer() {
      if (disposed) return;
      try {
        const now = performance.now();
        if (appending) {
          for (const entry of appending.entries) entry.appendedAt = now;
          appending = undefined;
        }
        const ranges = buffer.buffered;
        const tail = ranges.length - 1;
        readyThrough = tail >= 0 ? ranges.end(tail) : 0;
        const bufferStart = tail >= 0 ? ranges.start(tail) : 0;
        const startupLead = Math.max(0.025, frameDuration * 2 - 0.001);
        if (anchor !== undefined && !starting && tail >= 0 &&
            anchor + 0.00001 >= bufferStart && readyThrough - anchor >= startupLead) {
          starting = true;
          element.currentTime = Math.max(anchor, bufferStart);
          element.play().catch(error => {
            if (error.name !== 'AbortError' && !disposed) onError(error);
          });
        } else if (!element.paused) {
          // Only recover buffered time after a delay. Leave a normal stream at its native cadence.
          const lead = bufferLead();
          if (element.playbackRate === 1 && lead > Math.max(0.080, frameDuration * 5)) {
            element.playbackRate = 1.06;
            catchUps++;
          } else if (element.playbackRate !== 1 && lead <= Math.max(0.047, frameDuration * 3)) {
            element.playbackRate = 1;
          }
        }
      } catch (error) {
        return onError(error);
      }
      pump();
    }

    function presented(now, metadata) {
      ticket = element.requestVideoFrameCallback(presented);
      const tick = Math.round(metadata.mediaTime * 90000);
      const entry = timestamps.get(tick);
      if (!entry) return;
      timestamps.delete(tick);
      if (element.paused) return;
      entry.bufferLeadMs = bufferLead() * 1000;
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
    element.addEventListener('waiting', () => waits++, options);
    element.addEventListener('error', () => onError(Error(element.error?.message || 'Chrome HEVC 解码失败。')), options);
    element.src = url;
    ticket = element.requestVideoFrameCallback(presented);
    return {
      configuration: { output: 'MSE', mime: settings.mime },
      quality: () => {
        const quality = element.getVideoPlaybackQuality();
        return { waits, catchUps, total: quality.totalVideoFrames, dropped: quality.droppedVideoFrames,
          outputTime: element.currentTime, buffered: readyThrough, leadMs: bufferLead() * 1000, rate: element.playbackRate };
      },
      append(bytes, entries, duration) {
        if (segments.length >= 30) return onError(Error('MSE 回显积压。'));
        anchor ??= entries[0].tick / 90000;
        frameDuration = duration;
        for (const entry of entries) timestamps.set(entry.tick, entry);
        while (timestamps.size > 180) timestamps.delete(timestamps.keys().next().value);
        segments.push({ bytes, entries });
        pump();
      },
      reset() {
        element.pause();
        element.playbackRate = 1;
        timestamps.clear();
        anchor = undefined;
        starting = false;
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

  function start(video, connection, dynamic = false) {
    const stream = frameStream(connection);
    const hevc = dynamic && connection.losslessHevc === true;
    const canvas = document.createElement(hevc ? 'video' : 'canvas');
    canvas.dataset.webVfg = '';
    canvas.setAttribute('aria-hidden', 'true');
    for (const [name, value] of Object.entries({ position: 'fixed', display: 'block', visibility: 'hidden',
      'pointer-events': 'none', margin: '0', padding: '0', border: '0', 'max-width': 'none', 'max-height': 'none',
      contain: 'strict', 'will-change': 'transform', 'box-sizing': 'border-box', opacity: '1' })) {
      canvas.style.setProperty(name, value, 'important');
    }
    video.before(canvas);
    delete document.documentElement.dataset.webVfgLastStatus;
    const listeners = new AbortController();
    const pending = [];
    const ready = [];
    const samples = [];
    let profile, debugProfiling = false, nextDiagnosticId = 0, statsPanel, statsWindow, statsPosition, statsEpochAt = 0;
    const counters = { captured: 0, sent: 0, received: 0, queueDrops: 0, lateDrops: 0, drawn: 0, resets: 0,
      captureGaps: 0, canvasVisibilityChanges: 0, originalVisibilityChanges: 0, nv12Inputs: 0,
      i420Inputs: 0, inputAllocations: 0 };
    let active = true, copying = false, hover = video.matches(':hover');
    let gpu, settings, frameTicket, animationTicket, epoch = 0, previous, clock, lastDrawn, playingSince, audioClock;
    let geometry = '', usable = false, checkGeometry = true, lastGeometryCheck = 0, lastDiscovery = 0;
    let presentation = 'window';
    let originalStyle, copiedStyle, canvasVisible = false;
    let stillNeeded = false, padding, videoListeners;
    let width = legacyWidth, height = legacyHeight, sourceWidth = video.videoWidth, sourceHeight = video.videoHeight;
    const inputPrefix = hevc ? 12 : 4;
    const inputBuffers = new Map();
    // The transferable bridge returns ownership of the packet after queuing it on the socket.
    const recycleInput = data => {
      const bytes = data.byteLength - inputPrefix;
      if (active && (bytes === width * height * 1.5 || bytes === width * height * 4)) {
        inputBuffers.set(data.byteLength, data);
      }
    };
    stream.onrecycle = recycleInput;
    let generation = 0, configuring = false, missingSince, setupTimer;
    let lastInputPts, lastInputNumber;
    const intervals = [];
    const frameInterval = () => intervals.length ? [...intervals].sort((first, second) => first - second)[Math.floor(intervals.length / 2)] : undefined;

    const revealControls = () => hover || document.activeElement === video;

    function hideOriginal() {
      const styles = settings.nv12 ? {
        'object-position': `left ${video.offsetWidth + 1}px top 0px`,
        overflow: 'clip',
        'background-color': 'transparent',
        'background-image': 'none',
        ...(getComputedStyle(video).position === 'static' ? { position: 'relative' } : {}),
      } : { opacity: '0' };
      originalStyle = Object.keys(styles).map(name => [name, video.style.getPropertyValue(name), video.style.getPropertyPriority(name)]);
      for (const [name, value] of Object.entries(styles)) video.style.setProperty(name, value, 'important');
      if (dynamic) video.dataset.webVfgHidden = '';
      if (settings.nv12) {
        canvas.style.zIndex = getComputedStyle(video).zIndex;
        canvas.dataset.sourcePictureSuppressed = 'true';
      }
      counters.originalVisibilityChanges++;
    }

    function restoreStyle(target, styles) {
      for (const [name, value, priority] of styles) {
        if (value) target.style.setProperty(name, value, priority);
        else target.style.removeProperty(name);
      }
      if (dynamic) delete target.dataset.webVfgHidden;
    }

    function show(visible) {
      const showOriginal = !visible || (!settings?.nv12 && revealControls());
      if (!showOriginal && !originalStyle) {
        hideOriginal();
      } else if (showOriginal && originalStyle) {
        restoreStyle(video, originalStyle);
        originalStyle = undefined;
        delete canvas.dataset.sourcePictureSuppressed;
        counters.originalVisibilityChanges++;
      }
      if (canvasVisible !== visible) {
        canvasVisible = visible;
        canvas.style.setProperty('visibility', visible ? 'visible' : 'hidden', 'important');
        counters.canvasVisibilityChanges++;
      }
    }

    function report() {
      const interval = frameInterval();
      canvas.dataset.report = JSON.stringify({ settings, counters, renderer: gpu?.configuration, transport: stream.transport, samples,
        sourceWidth, sourceHeight, presentation, nominalSourceFps: interval ? 1000 / interval : null,
        audioBytes: video.webkitAudioDecodedByteCount, controls: video.controls, paused: video.paused, profile, media: gpu?.quality?.() });
    }

    function record(series, row) {
      series.push(row);
      if (series.length > 1200) series.shift();
    }

    function updateProfiling() {
      const enabled = debugProfiling || !!statsPanel;
      if (enabled && gpu && stream.enableProfiling && !profile) {
        profile = { capture: [], transport: [], serverSends: [], webgpu: [], gpuDone: [], mse: [] };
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
        canvas.before(statsPanel);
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
      const render = recent(hevc ? profile.mse : profile.webgpu);
      const ids = new Set(transport.map(row => row.packetId));
      const vfgTimes = [], inferenceTimes = [], mappingTimes = [];
      for (const [packetId, , vfgMs, , , , inferenceMs, , mappingCopyMs] of profile.serverSends) {
        if (!ids.has(packetId)) continue;
        vfgTimes.push(vfgMs);
        inferenceTimes.push(inferenceMs);
        mappingTimes.push(mappingCopyMs);
      }
      const drops = counters.queueDrops + counters.lateDrops;
      statsPanel.textContent = [
        `${sourceWidth}×${sourceHeight}  VFG  ${hevc ? 'HEVC' : 'WebGPU'}`,
        `输入 ${fps(counters.captured, statsWindow.captured)} FPS  ${hevc ? '帧回调' : '提交'} ${fps(counters.drawn, statsWindow.drawn)} FPS  队列丢帧 ${drops - statsWindow.dropped}`,
        '近 5 秒 P95 (ms)',
        `取帧 ${p95(capture.map(row => row.captureMs))}  像素读回 ${p95(capture.map(row => row.copyMs))}`,
        `页面线程读回调用 ${p95(capture.map(row => row.copyCallMs))}  后台写共享内存 ${p95(mappingTimes)}`,
        `页面→中继 ${p95(transport.map(row => row.uploadPortMs))}  中继→后台 ${p95(transport.map(row => row.socketToBackendMs))}`,
        `取帧→后台 ${p95(transport.map(row => row.captureToBackendMs))}  后台→网页 ${p95(transport.map(row => row.backendToPageMs))}`,
        `入帧→VFG 就绪 ${p95(hevc ? transport.map(row => row.vfgMs) : vfgTimes)}  CUDA 模型 ${p95(inferenceTimes)}`,
        `${hevc ? '收包→预期呈现' : 'WebGPU 上传'} ${p95(render.map(row => hevc ? row.receiveToDisplayMs : row.uploadMs))}  ${hevc ? '取帧→预期呈现' : '取帧→提交'} ${p95(render.map(row => hevc ? row.captureToDisplayMs : row.captureToSubmitMs))}`,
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
      clearReady();
      show(false);
      report();
      gpu?.dispose();
      document.documentElement.dataset.webVfgLastReport = canvas.dataset.report;
      document.documentElement.dataset.webVfgLastStatus = message;
      canvas.remove();
    }

    function clearReady() {
      ready.length = 0;
    }

    function enqueue(entry) {
      ready.push(entry);
      counters.received++;
      if (ready.length > 8) {
        ready.shift();
        counters.lateDrops++;
      }
    }

    function reset(event) {
      epoch++;
      statsEpochAt = performance.now();
      counters.resets++;
      previous = clock = lastDrawn = playingSince = audioClock = undefined;
      lastInputPts = lastInputNumber = undefined;
      clearReady();
      if (hevc) {
        gpu?.reset();
        return show(false);
      }
      stillNeeded = settings?.nv12 && canvasVisible && video.paused && event.type === 'seeked';
      if (!settings?.nv12 || (dynamic && event.type === 'waiting') ||
          !['playing', 'pause', 'seeking', 'seeked', 'waiting'].includes(event.type)) show(false);
    }

    function configure() {
      if (stream.readyState !== WebSocket.OPEN) return;
      if (!supported(video.videoWidth, video.videoHeight)) return stop('当前解码尺寸超出 VFG 上限，已恢复原视频。');
      sourceWidth = video.videoWidth;
      sourceHeight = video.videoHeight;
      width = even(sourceWidth);
      height = even(sourceHeight);
      inputBuffers.clear();
      generation++;
      configuring = true;
      reset({ type: 'configure' });
      intervals.length = 0;
      geometry = '';
      checkGeometry = true;
      delete canvas.dataset.ready;
      const oldGpu = gpu;
      gpu = undefined;
      oldGpu?.dispose();
      clearTimeout(setupTimer);
      setupTimer = setTimeout(() => stop('VFG 分辨率初始化超时，已恢复原视频。'), 18000);
      status = `正在初始化 ${sourceWidth}×${sourceHeight} VFG…`;
      stream.send(JSON.stringify({ type: 'configure', width, height, generation, timedPackets: true, uploadTiming: true,
        losslessHevc: hevc, detailTiming: true }));
    }

    function observeCadence(pts, presented) {
      const distance = presented - lastInputNumber;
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
      const moved = canvas.parentNode !== video.parentNode || canvas.nextElementSibling !== video;
      if (presentation === next && !moved) return;
      presentation = next;
      statsPanel?.style.setProperty('visibility', 'hidden', 'important');
      canvas.dataset.presentation = next;
      reset({ type: 'presentation' });
      geometry = '';
      checkGeometry = true;
      if (next !== 'original' && moved) {
        video.before(canvas);
        if (statsPanel) canvas.before(statsPanel);
      }
    }

    function renderStatus() {
      if (presentation === 'original') return '原生视频全屏或画中画正在使用原画面，退出后继续增强。';
      if (gpu && !canvasVisible && !video.paused) return '正在等待首个增强画面或播放器恢复…';
      return status;
    }

    function capture(now, metadata) {
      frameTicket = video.requestVideoFrameCallback(capture);
      if (!gpu || !enabled() || video.readyState < 2) return;
      if (dynamic) observeCadence(metadata.mediaTime * 1000, metadata.presentedFrames);
      submitFrame(now, metadata);
    }

    function submitFrame(now, metadata, still = false) {
      if (video.videoWidth !== sourceWidth || video.videoHeight !== sourceHeight) {
        return dynamic ? configure() : stop('视频尺寸已改变，已恢复原始画面。');
      }
      if (video.mediaKeys) return stop('受保护视频不支持读取画面。');
      const pts = metadata.mediaTime * 1000;
      if (!audioClock || video.currentTime * 1000 !== audioClock.pts) audioClock = { pts: video.currentTime * 1000, now };
      counters.captured++;
      const inFlightLimit = settings.hdr && settings.width * settings.height <= 1920 * 1080 ? 3 : 2;
      if (copying || pending.length >= inFlightLimit || stream.bufferedAmount > width * height * 4) {
        counters.queueDrops++;
        return;
      }
      if (previous && pts <= previous.pts) return;
      const interval = dynamic ? frameInterval() : 1000 / 30;
      const adjacent = previous && (interval ? pts - previous.pts <= interval * 1.75 : pts - previous.pts <= 250) &&
        (!dynamic || metadata.presentedFrames === undefined || previous.presented === undefined || metadata.presentedFrames - previous.presented === 1);
      if (previous && !adjacent) counters.captureGaps++;
      if (!clock) clock = { pts, display: Math.max(now, metadata.expectedDisplayTime) };
      if (!audioClock) audioClock = { pts: video.currentTime * 1000, now };
      const input = { epoch, pts, now, still, presented: metadata.presentedFrames, display: metadata.expectedDisplayTime,
        previous: adjacent ? previous : undefined, read: 0, outputBytes: settings.width * settings.height * (settings.hdr ? 4 : 1.5) };
      copying = true;
      const inputWidth = width, inputHeight = height;
      const measure = profile;
      let frame, decoded, packet;
      (async () => {
        const begin = measure ? performance.now() : 0;
        decoded = frame = new VideoFrame(video, { timestamp: Math.round(pts * 1000) });
        const wrapped = measure ? performance.now() : 0;
        if ((settings.hdr || hevc) && nativeHdr(frame)) throw Error('源视频已是 HDR，已保留原视频。');
        let rect = frame.visibleRect;
        if (rect.width !== inputWidth || rect.height !== inputHeight) {
          if (!dynamic) throw Error('解码尺寸与视频显示尺寸不同。');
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
        const nv12 = nativeYuv && settings.nv12 && frame.format === 'NV12';
        const i420 = nativeYuv && settings.i420Input && frame.format === 'I420';
        const resetFlag = input.previous ? 0 : 1;
        const bytes = inputPrefix + inputWidth * inputHeight * (nv12 || i420 ? 1.5 : 4);
        packet = inputBuffers.get(bytes);
        if (packet) inputBuffers.delete(bytes);
        else {
          packet = new ArrayBuffer(bytes);
          counters.inputAllocations++;
        }
        const header = new DataView(packet);
        header.setUint32(0, resetFlag | (nv12 ? 2 : i420 ? i420InputFlag : 0), true);
        if (hevc) header.setFloat64(4, pts / 1000, true);
        const destination = new Uint8Array(packet, inputPrefix);
        const copyingAt = measure ? performance.now() : 0;
        const readback = frame.copyTo(destination, nv12 || i420 ? undefined : rgbaCopy);
        const copyCallMs = measure ? performance.now() - copyingAt : undefined;
        await readback;
        const copiedAt = performance.now();
        input.copyMs = copiedAt - now;
        if (!active || input.epoch !== epoch || stream.readyState !== WebSocket.OPEN) return;
        pending.push(input);
        previous = { pts: input.pts, presented: input.presented, display: input.display };
        if (profile) {
          input.id = nextDiagnosticId++;
          input.inputPayloadBytes = packet.byteLength - inputPrefix;
          input.postedAt = absoluteTime();
          stream.send(packet);
          if (measure) record(measure.capture, { at: now, sourceId: input.id, captureMs: copiedAt - now, wrapMs: wrapped - begin,
            copyMs: copiedAt - copyingAt, copyCallMs, portSendMs: absoluteTime() - input.postedAt,
            format: nv12 ? 'NV12' : i420 ? 'I420' : 'RGBA' });
        } else stream.send(packet);
        if (nv12) counters.nv12Inputs++;
        if (i420) counters.i420Inputs++;
        counters.sent++;
      })().catch(error => { if (input.epoch === epoch) stop(frameReadError(error)); }).finally(() => {
        if (packet?.byteLength) recycleInput(packet);
        if (frame !== decoded) frame?.close();
        decoded?.close();
        copying = false;
      });
      return true;
    }

    function updateGeometry(now) {
      checkGeometry = false;
      lastGeometryCheck = now;
      const rect = video.getBoundingClientRect();
      const fit = dynamic ? getComputedStyle(video).objectFit : 'contain';
      const contain = Math.min(rect.width / sourceWidth, rect.height / sourceHeight);
      const scale = fit === 'cover' ? Math.max(rect.width / sourceWidth, rect.height / sourceHeight) :
        fit === 'none' ? 1 : fit === 'scale-down' ? Math.min(1, contain) : contain;
      usable = scale > 0 && viewportArea(video) > 0;
      statsPanel?.style.setProperty('visibility', usable ? 'visible' : 'hidden', 'important');
      if (!usable) return;
      const videoWidth = fit === 'fill' ? rect.width : sourceWidth * scale;
      const videoHeight = fit === 'fill' ? rect.height : sourceHeight * scale;
      const position = [rect.left + (rect.width - videoWidth) / 2, rect.top + (rect.height - videoHeight) / 2, videoWidth, videoHeight];
      const clipBottom = !settings.nv12 && video.controls && revealControls() ? Math.max(0, 68 - (rect.height - videoHeight) / 2) : 0;
      const parent = canvas.offsetParent;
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
      const nextGeometry = `${cssPosition}/${clipBottom}`;
      if (geometry !== nextGeometry) {
        const [left, top, width, height] = cssPosition.map(value => `${value}px`);
        const cropX = Math.max(0, (videoWidth - rect.width) / 2) / scaleX;
        const cropY = Math.max(0, (videoHeight - rect.height) / 2) / scaleY;
        for (const [name, value] of Object.entries({ left, top, width, height, right: 'auto', bottom: 'auto',
          'clip-path': `inset(${cropY}px ${cropX}px ${Math.max(cropY, clipBottom / scaleY)}px ${cropX}px)` })) {
          canvas.style.setProperty(name, value, 'important');
        }
        if (settings.nv12 && originalStyle) video.style.setProperty('object-position', `left ${video.offsetWidth + 1}px top 0px`, 'important');
        geometry = nextGeometry;
      }
    }

    function render(now) {
      animationTicket = requestAnimationFrame(render);
      updateStats(now);
      const discover = now - lastDiscovery > 500;
      if (discover) {
        lastDiscovery = now;
        if (video.isConnected && dynamic && !document.hidden && presentation !== 'original') {
          const area = viewportArea(video);
          if (video.paused || video.ended || !area) {
            const replacement = inspectVideos(false, true).video;
            if (replacement && replacement !== video && viewportArea(replacement) >= area / 2) replaceVideo(replacement);
          }
        }
      }
      if (!video.isConnected || missingSince !== undefined) {
        if (!dynamic) return stop('目标播放器已移除。');
        if (missingSince === undefined) {
          missingSince = now;
          statsPanel?.style.setProperty('visibility', 'hidden', 'important');
          detachVideo();
        }
        if (now - missingSince > 10000) return stop('未找到重建后的可读播放器，已停止增强。');
        if (discover) {
          const replacement = chooseVideo();
          if (replacement) replaceVideo(replacement);
        }
        return;
      }
      syncPresentation();
      if (dynamic && !configuring && video.videoWidth && video.videoHeight &&
          (sourceWidth !== video.videoWidth || sourceHeight !== video.videoHeight)) configure();
      if (!gpu || presentation === 'original' || (!enabled() && !(settings.nv12 && canvasVisible && video.paused && !document.hidden))) return;
      if (checkGeometry || now - lastGeometryCheck > 250) updateGeometry(now);
      if (!usable) return show(false);
      if (hevc) {
        if (canvasVisible && lastDrawn !== undefined && now - lastDrawn > 120) show(false);
        return;
      }
      if (video.paused && stillNeeded && !copying && !pending.length && video.readyState >= 2) {
        if (submitFrame(now, { mediaTime: video.currentTime, expectedDisplayTime: now }, true)) stillNeeded = false;
      }
      if (video.paused && !ready[0]?.still) return;
      if (settings.nv12 && !video.paused) {
        if (dynamic && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
          playingSince = undefined;
          if (lastDrawn !== undefined && now - lastDrawn > 1000) reset({ type: 'waiting' });
        } else {
          playingSince ??= now;
          if (dynamic && canvasVisible && lastDrawn !== undefined && now - lastDrawn > 1000) {
            reset({ type: 'stalled' });
            playingSince = now;
          } else if (video.readyState >= 3 && now - (lastDrawn ?? playingSince) > (dynamic ? 10000 : canvasVisible ? 1000 : 2500)) {
            return stop('增强画面已中断，已恢复原始画面。');
          }
        }
      }
      if (!settings.nv12 && lastDrawn !== undefined && now - lastDrawn > 140) show(false);
      while (ready.length > 1 && ready[0].due < now - 22 && ready[1].due <= now + 8) {
        ready.shift();
        counters.lateDrops++;
      }
      if (!ready.length || ready[0].due > now + 8) return;
      const next = ready.shift();
      const submittedFrom = performance.now();
      try {
        const measure = profile;
        const timing = gpu.draw(next.pixels, !!measure);
        if (measure) {
          record(measure.webgpu, { at: now, sourceId: next.sourceId, ...timing, readyMs: submittedFrom - next.receivedAt,
            captureToSubmitMs: performance.now() - next.capturedAt });
          if (counters.drawn % 30 === 0) {
            gpu.queueDone().then(() => record(measure.gpuDone, { at: now, ms: performance.now() - submittedFrom })).catch(() => {});
          }
        }
      } catch (error) {
        return stop(`WebGPU 回显失败：${error.message}`);
      }
      show(true);
      lastDrawn = now;
      counters.drawn++;
      if (audioClock && !next.still) {
        const current = video.currentTime * 1000;
        const audioTime = current === audioClock.pts ? current + Math.max(0, now - audioClock.now) : current;
        const offset = 70 * settings.width + 70;
        const patch = fixture ? (settings.hdr ? 0 : next.pixels[offset]) : 0;
        samples.push([now, next.pts, next.synthetic ? 1 : 0, next.rtt, next.worker, now - next.display, audioTime - next.pts, patch,
          performance.now() - submittedFrom, next.copyMs]);
        if (samples.length > 2400) samples.shift();
      }
    }

    if (dynamic) stream.onopen = configure;
    stream.onmessage = async ({ data, socketAt, arrivedAt, bufferedAt }) => {
      if (!active) return;
      if (typeof data === 'string') {
        try {
          const configuration = JSON.parse(data);
          if (Array.isArray(configuration.sendTrace)) {
            if (profile) for (const row of configuration.sendTrace) record(profile.serverSends, row);
            return;
          }
          if (configuration.error) throw new Error(configuration.error);
          if (dynamic && (configuration.generation !== generation || configuration.inputWidth !== width || configuration.inputHeight !== height)) return;
          if (configuration.hdr && configuration.pixelFormat !== 'rgb10a2-pq-bt2020') {
            throw Error('本机 HDR 帧协议不匹配，请重新构建后台。');
          }
          if (hevc && configuration.pixelFormat !== 'hevc-lossless') throw Error('请重新构建支持无损 HEVC 的本机后台。');
          const configuredGeneration = generation;
          settings = configuration;
          canvas.width = dynamic ? Math.round(settings.width * sourceWidth / width) : settings.width;
          canvas.height = dynamic ? Math.round(settings.height * sourceHeight / height) : settings.height;
          if (video.isConnected) syncPresentation();
          const initialized = hevc ? mseOutput(canvas, configuration, (now, metadata, entry) => {
            if (!enabled() || entry.epoch !== epoch || !usable) return;
            show(true);
            lastDrawn = now;
            counters.drawn++;
            const display = metadata.expectedDisplayTime;
            const audioTime = video.currentTime * 1000 + display - performance.now();
            samples.push([now, entry.pts, +entry.synthetic, entry.rtt, entry.worker, display - entry.display,
              audioTime - entry.pts, 0, metadata.processingDuration * 1000, entry.copyMs]);
            if (samples.length > 2400) samples.shift();
            if (profile) record(profile.mse, { at: now, mediaTime: metadata.mediaTime, sourceId: entry.sourceId,
              decodeMs: metadata.processingDuration * 1000, receiveToAppendMs: entry.appendedAt - entry.receivedAt,
              appendToDisplayMs: display - entry.appendedAt, bufferLeadMs: entry.bufferLeadMs, receiveToDisplayMs: display - entry.receivedAt,
              captureToDisplayMs: display - entry.capturedAt, presentedFrames: metadata.presentedFrames });
          }, error => stop(`HEVC 回显失败：${error.message}`)) : await renderer(canvas, configuration);
          if (!active || configuredGeneration !== generation || !video.isConnected) return initialized.dispose();
          gpu = initialized;
          updateProfiling();
          gpu.lost?.then(() => { if (gpu === initialized) stop('WebGPU 设备已丢失。'); });
          status = hevc ? '实时 VFG 无损 HEVC 回显已就绪。' :
            `实时增强已就绪：VFG${settings.vsr ? ' + VSR' : ''}${settings.hdr ? ' + HDR' : ''}。`;
          configuring = false;
          clearTimeout(setupTimer);
          canvas.dataset.ready = 'true';
          report();
        } catch (error) {
          stop(error.message);
        }
        return;
      }
      const input = pending[0];
      if (!input) return;
      const size = input.outputBytes;
      const expected = input.previous ? 2 : 1;
      const prefixSize = settings.uploadTiming ? 32 : settings.timedPackets ? 20 : 4;
      const header = new DataView(data);
      if (hevc && data.byteLength <= prefixSize + 24) return stop('本机 HEVC 片段格式异常。');
      const count = hevc ? header.getUint32(prefixSize, true) : (data.byteLength - prefixSize) / size;
      const first = input.read;
      if (!Number.isInteger(count) || count < 1 || first + count > expected) return stop('本机帧回复大小异常。');
      input.read += count;
      if (input.read === expected) pending.shift();
      if (input.epoch !== epoch || configuring) return;
      const receivedAt = performance.now();
      const rtt = receivedAt - input.now;
      const worker = header.getFloat32(0, true);
      const backendReady = settings.timedPackets ? header.getFloat64(4, true) : undefined;
      const measure = profile;
      if (measure && input.socketAt !== undefined && socketAt !== undefined) {
        const stages = { at: receivedAt, sourceId: input.id, first: first === 0, uploadPortMs: input.socketAt - input.postedAt,
          socketSendMs: input.sendMs, nativeMs: worker, socketOutsideNativeMs: socketAt - input.socketAt - worker,
          returnPortMs: arrivedAt - socketAt, materializeMs: bufferedAt - arrivedAt,
          deliveryWaitMs: performance.timeOrigin + receivedAt - bufferedAt, payloadBytes: data.byteLength - prefixSize,
          backendToPageMs: backendReady === undefined ? undefined : Math.max(0, performance.timeOrigin + receivedAt - backendReady), rttMs: rtt };
        if (settings.uploadTiming) {
          const backendReceived = header.getFloat64(20, true);
          stages.uploadToBackendMs = Math.max(0, backendReceived - input.postedAt);
          stages.socketToBackendMs = Math.max(0, backendReceived - input.socketAt);
          stages.captureToBackendMs = Math.max(0, backendReceived - (performance.timeOrigin + input.now));
          stages.inputPayloadBytes = input.inputPayloadBytes;
          const sendAt = header.getFloat64(12, true);
          if (sendAt) {
            stages.packetId = header.getUint32(28, true);
            stages.backendQueueMs = sendAt - backendReady;
            stages.wsToChromeMs = socketAt - sendAt;
          }
        }
        if (hevc) {
          stages.vfgMs = header.getFloat32(prefixSize + 4, true);
          stages.encodeMs = Array.from({ length: count }, (_, i) => header.getFloat32(prefixSize + 8 + i * 4, true));
        }
        record(measure.transport, { ...stages, backendToUsableMs: stages.backendToPageMs });
      }
      const hevcEntries = [];
      const hevcDuration = hevc ? header.getUint32(prefixSize + 20, true) : 0;
      for (let index = 0; index < count; index++) {
        const synthetic = expected === 2 && first + index === 0;
        const pts = synthetic ? (input.previous.pts + input.pts) / 2 : input.pts;
        const display = synthetic ? (input.previous.display + input.display) / 2 : input.display;
        const entry = { pts, display, synthetic, rtt, worker, receivedAt, copyMs: input.copyMs, still: input.still,
          sourceId: input.id, capturedAt: input.now,
          due: input.still ? display : clock.display + pts - clock.pts + (settings.vsr || settings.hdr ? enhancedDelay : vfgDelay) };
        if (hevc) {
          const tick = header.getUint32(prefixSize + 16, true) + index * hevcDuration;
          hevcEntries.push({ ...entry, tick, epoch });
        } else enqueue({ ...entry, pixels: new Uint8Array(data, prefixSize + size * index, size) });
      }
      if (hevc && gpu) {
        counters.received += count;
        gpu.append(new Uint8Array(data, prefixSize + 24), hevcEntries, hevcDuration / 90000);
      }
    };
    stream.onerror = () => stop('扩展无法连接本机帧后台，已恢复原始画面。');
    stream.onclose = event => stop(event.code === 4001 ? '增强已停止，已恢复原始画面。' : '本机帧后台连接已关闭。');
    setupTimer = setTimeout(() => stop('本机帧后台或 WebGPU 启动超时。'), 18000);
    const events = { signal: listeners.signal };
    const invalidateGeometry = () => { checkGeometry = true; };
    const resizeObserver = new ResizeObserver(invalidateGeometry);
    function bindVideo() {
      videoListeners = new AbortController();
      const scoped = { signal: videoListeners.signal };
      hover = video.matches(':hover');
      for (const event of ['playing', 'pause', 'ended', 'seeking', 'seeked', 'emptied', 'waiting', 'ratechange', 'enterpictureinpicture', 'leavepictureinpicture']) {
        video.addEventListener(event, reset, scoped);
      }
      video.addEventListener('encrypted', () => stop('受保护视频不支持读取画面。'), scoped);
      resizeObserver.observe(video);
      video.addEventListener('pointerenter', () => { hover = true; invalidateGeometry(); }, scoped);
      video.addEventListener('pointerleave', () => { hover = false; invalidateGeometry(); }, scoped);
      video.addEventListener('focusin', invalidateGeometry, scoped);
      video.addEventListener('focusout', invalidateGeometry, scoped);
      frameTicket = video.requestVideoFrameCallback(capture);
    }
    function detachVideo() {
      copiedStyle = originalStyle?.map(([name, value, priority]) =>
        [name, value, priority, video.style.getPropertyValue(name), video.style.getPropertyPriority(name)]);
      reset({ type: 'replacement' });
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
    canvas.addEventListener('webvfg-measure', report, events);
    canvas.addEventListener('webvfg-profile', () => { debugProfiling = true; updateProfiling(); }, events);
    canvas.addEventListener('webvfg-profile-stop', () => { debugProfiling = false; updateProfiling(); }, events);
    document.addEventListener('fullscreenchange', syncPresentation, events);
    document.addEventListener('visibilitychange', reset, events);
    window.addEventListener('pagehide', () => stop(), events);
    setStats(connection.stats === true);
    animationTicket = requestAnimationFrame(render);
    return { stop, setStats, renderStatus, playing: () => video.isConnected &&
      (presentation === 'original' || (!video.paused && !video.ended && viewportArea(video) > 0)) };
  }

  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message.type === 'webvfg-frame-inspect') {
      const { video, score, reason } = inspectVideos(false, message.playingOnly);
      if (!session && message.hdr && !hdrDisplay()) {
        return reply({ canStart: false, status: '请在当前显示器开启 Windows HDR 后再使用 RTX Video HDR。' });
      }
      if (video && message.checkReadability) {
        if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
          return reply({ canStart: false, status: '请先播放视频，等待解码画面就绪。' });
        }
        try {
          const frame = new VideoFrame(video, { timestamp: 0 });
          const alreadyHdr = message.hdr && nativeHdr(frame);
          frame.close();
          if (alreadyHdr) return reply({ canStart: false, status: '源视频已是 HDR，已保留原视频。' });
        } catch (error) {
          return reply({ canStart: false, status: frameReadError(error) });
        }
      }
      return reply({ canStart: !session && !!video, canStop: !!session, origin: location.origin,
        score, status: session ? session.renderStatus() : video ?
          `找到 ${video.videoWidth}×${video.videoHeight} 视频。${status ? ` ${status}` : ''}` : reason });
    }
    if (message.type === 'webvfg-frame-following') return reply(session?.playing() ?? false);
    if (message.type === 'webvfg-frame-stats') {
      session?.setStats(message.enabled === true);
      return reply({});
    }
    if (message.type === 'webvfg-frame-stop' && session) session.stop();
    if (message.type === 'webvfg-frame-start' && !session) {
      const { video, reason } = inspectVideos(!message.dynamic, message.playingOnly);
      if (!video) return reply({ error: reason });
      try {
        session = start(video, message, message.dynamic === true);
        status = `正在初始化本机 VFG 和 ${message.losslessHevc ? 'HEVC' : 'WebGPU'}…`;
        return reply({ status });
      } catch (error) {
        return reply({ error: error.message });
      }
    }
    if (message.type === 'webvfg-frame-start') return reply({ error: '该播放器已经在增强。' });
    if (message.type === 'webvfg-frame-stop') reply({ status });
  });
})();
