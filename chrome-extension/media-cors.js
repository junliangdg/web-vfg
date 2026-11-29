(() => {
  if (globalThis.webVfgMediaCors) return;
  const keyPrefix = `mediaCors:${location.origin}:`;
  const learned = new Set();
  const owned = new WeakMap();
  const attempted = new WeakMap();
  let enabled = false, sites = [], repair;

  function sourceUrl(element) {
    const raw = element.getAttribute('src');
    return raw ? URL.parse(raw, element.baseURI) : null;
  }

  function supportedSource(video, source) {
    const mimeType = source.type.trim();
    return !/^[^\s/;]+\/[^\s/;]+/.test(mimeType) || !!video.canPlayType(mimeType);
  }

  function mediaAddress(video, selected) {
    if (video.srcObject || video.mediaKeys || 'webVfg' in video.dataset) return {};
    let address;
    let multiple = false;
    if (video.hasAttribute('src')) {
      address = sourceUrl(video);
    } else {
      const addresses = new Map();
      for (const source of video.children) {
        if (source.localName !== 'source' || !supportedSource(video, source)) continue;
        const url = sourceUrl(source);
        if (url) addresses.set(url.href, url);
      }
      multiple = addresses.size > 1;
      address = selected ? addresses.get(selected) : !multiple ? addresses.values().next().value : undefined;
    }
    if (!address || !/^https?:$/.test(address.protocol) || address.username || address.password) return {};
    if (selected && address.href !== selected) return {};
    return { address, multiple };
  }

  function rememberAttempt(video, address, reason) {
    if (!attempted.has(video)) attempted.set(video, new Map());
    attempted.get(video).set(address.href, reason);
  }

  function mediaError(event, video, address) {
    if (event?.type !== 'error') return false;
    if (event.target === video) return !!video.error && video.error.code !== 1;
    return event.target.localName === 'source' && video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA &&
      sourceUrl(event.target)?.href === address.href && supportedSource(video, event.target);
  }

  function stateOf(video, address) {
    return { video, address, time: video.currentTime, playing: !video.paused, rate: video.playbackRate };
  }

  function waitForMedia(state, condition, signal) {
    const { video, address } = state;
    return new Promise((resolve, reject) => {
      const listeners = new AbortController();
      const options = { signal: listeners.signal, capture: true };
      function finish(error) {
        listeners.abort();
        error ? reject(error) : resolve();
      }
      function changed(event) {
        if (signal.aborted) return finish(signal.reason);
        if (!video.isConnected || !mediaAddress(video, address.href).address || video.error ||
            mediaError(event, video, address)) return finish(Error('媒体加载失败。'));
        if (condition()) finish();
      }
      for (const event of ['loadedmetadata', 'loadeddata', 'canplay', 'progress', 'seeked', 'playing', 'error', 'emptied', 'encrypted']) {
        video.addEventListener(event, changed, options);
      }
      signal.addEventListener('abort', changed, options);
      changed();
    });
  }

  async function reload(state, signal) {
    const { video, address, time, playing, rate } = state;
    video.load();
    await waitForMedia(state, () => video.readyState >= HTMLMediaElement.HAVE_METADATA, signal);
    if (video.currentSrc !== address.href) throw Error('播放器更换了媒体。');
    video.playbackRate = rate;
    if (playing) void video.play().catch(() => {});
    if (Math.abs(video.currentTime - time) > 0.1) {
      video.currentTime = time;
      await waitForMedia(state, () => !video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA, signal);
      if (Math.abs(video.currentTime - time) > 0.5) throw Error('无法恢复媒体进度。');
    }
    if (playing) await waitForMedia(state, () => !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA, signal);
  }

  function clearCors(video, entry) {
    if (!entry.corsOwned) return false;
    entry.corsOwned = false;
    if (video.crossOrigin !== 'anonymous') return false;
    video.removeAttribute('crossorigin');
    return true;
  }

  function release(video, entry) {
    if (owned.get(video) !== entry) return;
    owned.delete(video);
    entry.listeners.abort();
    entry.sources.disconnect();
    entry.rollback?.abort();
    clearCors(video, entry);
    unpinSource(video, entry);
  }

  function pinSource(video, entry) {
    if (!entry.multiple || video.hasAttribute('src')) return;
    // Setting src keeps Chrome from falling through to another <source> during either reload.
    entry.pinned = true;
    video.setAttribute('src', entry.address.href);
  }

  function unpinSource(video, entry) {
    if (!entry.pinned) return;
    entry.pinned = false;
    if (video.getAttribute('src') === entry.address.href) video.removeAttribute('src');
  }

  async function restore(state, entry) {
    const { video, address } = state;
    if (owned.get(video) !== entry || entry.rollback) return;
    try {
      if (!clearCors(video, entry) || !video.isConnected || !mediaAddress(video, address.href).address) return;
      entry.rollback = new AbortController();
      entry.listeners.abort();
      pinSource(video, entry);
      await reload(state, AbortSignal.any([entry.rollback.signal, AbortSignal.timeout(8000)]));
    } catch {
      // A failed original request is left to the page's player.
    } finally {
      release(video, entry);
    }
  }

  function apply(video, address, multiple = false) {
    const usesSources = !video.hasAttribute('src');
    const sources = new MutationObserver(records => {
      const changedSources = usesSources && records.some(record =>
        record.target.localName === 'source' || (record.type === 'childList' && record.target === video &&
          [...record.addedNodes, ...record.removedNodes].some(node => node.localName === 'source')));
      if (!changedSources && mediaAddress(video, address.href).address) return;
      release(video, entry);
      if (repair?.video === video) repair.controller.abort();
    });
    const entry = { address, multiple, pinned: false, corsOwned: true, listeners: new AbortController(), sources };
    owned.set(video, entry);
    video.crossOrigin = 'anonymous';
    pinSource(video, entry);
    sources.observe(video, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'type', 'media'] });
    return entry;
  }

  function retryInfo(video) {
    const { address, multiple } = mediaAddress(video, video.currentSrc);
    if (!address || !video.currentSrc) return { reason: 'Chrome 拒绝读取画面，未找到可确认的当前视频地址。已保留原视频。' };
    const previous = attempted.get(video);
    if (previous?.has(address.href)) return { reason: previous.get(address.href) };
    if (video.crossOrigin !== null) return { reason: '播放器已设置 CORS 模式，Chrome 仍拒绝读取画面。已保留原视频。' };
    if (!repair && video.isConnected && Number.isFinite(video.currentTime)) return { address, multiple };
    return {};
  }

  async function retry(video) {
    const { address, multiple } = retryInfo(video);
    if (!address) return;
    const state = stateOf(video, address);
    const entry = apply(video, address, multiple);
    const controller = new AbortController();
    repair = { video, controller };
    try {
      await reload(state, AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]));
      if (controller.signal.aborted || video.crossOrigin !== 'anonymous') throw Error('媒体加载方式已改变。');
      new VideoFrame(video, { timestamp: 0 }).close();
      if (address.origin !== location.origin) {
        learned.add(address.origin);
        void chrome.storage.local.set({ [keyPrefix + address.origin]: true }).catch(() => {});
      }
      unpinSource(video, entry);
      watchFallback(video, entry);
    } catch (error) {
      if (!controller.signal.aborted) {
        const reason = error.name === 'SecurityError' ?
          '按 CORS 重载后，Chrome 仍拒绝读取画面。已恢复原加载方式。' :
          '用原地址尝试 CORS 时加载或续播失败。已恢复原加载方式。';
        rememberAttempt(video, address, reason);
      }
      await restore(state, entry);
    } finally {
      repair = undefined;
    }
  }

  function watchFallback(video, entry) {
    const { address } = entry;
    const { signal } = entry.listeners;
    const options = { signal, capture: true };
    let timer;
    let playing = !video.paused || video.autoplay;
    let opening = video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA;
    function disarm() { clearTimeout(timer); timer = undefined; }
    function fallback(reason = '按 CORS 加载时播放失败。已恢复原加载方式。') {
      if (video.currentSrc && video.currentSrc !== address.href) {
        release(video, entry);
        return;
      }
      rememberAttempt(video, address, reason);
      learned.delete(address.origin);
      void chrome.storage.local.remove(keyPrefix + address.origin).catch(() => {});
      void restore({ ...stateOf(video, address), playing }, entry);
    }
    function arm() {
      if (!timer && opening && playing && !video.seeking) {
        timer = setTimeout(() => {
          disarm();
          if (opening && playing && !video.seeking && video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) fallback();
        }, 8000);
      }
    }
    signal.addEventListener('abort', disarm, { once: true });
    video.addEventListener('play', () => { playing = true; arm(); }, options);
    video.addEventListener('pause', () => { if (!video.error) playing = false; disarm(); }, options);
    video.addEventListener('loadstart', () => {
      if (video.currentSrc && video.currentSrc !== address.href) release(video, entry);
      else arm();
    }, options);
    video.addEventListener('loadeddata', () => { opening = false; disarm(); }, options);
    video.addEventListener('error', event => {
      if (mediaError(event, video, address)) fallback();
    }, options);
    video.addEventListener('encrypted', () => fallback(), options);
    entry.unreadable = () => fallback('播放中 Chrome 拒绝读取后续画面。已恢复原加载方式。');
    arm();
  }

  function prepare(video) {
    if (video.crossOrigin !== null || video.currentSrc) return;
    const { address } = mediaAddress(video);
    if (address && learned.has(address.origin) && !attempted.get(video)?.has(address.href)) watchFallback(video, apply(video, address));
  }

  function prepareFrom(node) {
    if (node.localName === 'video') prepare(node);
    if (node.localName === 'source' && node.parentElement?.localName === 'video') prepare(node.parentElement);
  }

  new MutationObserver(records => {
    if (!enabled || !sites.includes(location.origin) || !learned.size) return;
    for (const record of records) {
      prepareFrom(record.target);
      for (const node of record.addedNodes) {
        prepareFrom(node);
        node.querySelectorAll?.('video').forEach(prepare);
      }
    }
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'type'] });

  function update(key, value) {
    if (key === 'enabled') {
      enabled = value === true;
      if (!enabled) repair?.controller.abort();
    } else if (key === 'enabledOrigins') sites = value ?? [];
    else if (key.startsWith(keyPrefix)) {
      const origin = key.slice(keyPrefix.length);
      if (value === true) learned.add(origin);
      else learned.delete(origin);
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [key, { newValue }] of Object.entries(changes)) update(key, newValue);
  });
  void chrome.storage.local.get(null).then(values => {
    for (const [key, value] of Object.entries(values)) update(key, value);
    if (enabled && sites.includes(location.origin) && learned.size) document.querySelectorAll('video').forEach(prepare);
  }).catch(() => {});

  globalThis.webVfgMediaCors = {
    inspect(video) {
      const { address, reason } = retryInfo(video);
      return { corsRetry: !!address, reason };
    },
    retry,
    pending: () => !!repair,
    unreadable(video) { owned.get(video)?.unreadable?.(); },
  };
})();
