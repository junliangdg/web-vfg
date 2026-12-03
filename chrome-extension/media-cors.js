(() => {
  if (globalThis.webVfgMediaCors) return;
  const { t, sentences } = globalThis.webVfgI18n;
  const owned = new WeakMap();
  const attempted = new WeakMap();
  const patchVideos = new WeakMap();
  const encryptedProbe = Symbol();
  const corsProbesFailed = t('corsProbesFailed');
  const patchedProbeFailed = t('patchedProbeFailed');
  let repair;
  let patched;

  function sourceUrl(element) {
    const raw = element.getAttribute('src');
    return raw ? URL.parse(raw, element.baseURI) : null;
  }

  function supportedSource(video, source) {
    const mimeType = source.type.trim();
    return !/^[^\s/;]+\/[^\s/;]+/.test(mimeType) || !!video.canPlayType(mimeType);
  }

  function mediaAddress(video, selected) {
    if (!selected || video.srcObject || video.mediaKeys || 'webVfg' in video.dataset) return {};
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
      address = addresses.get(selected);
    }
    if (!address || !/^https?:$/.test(address.protocol) || address.username || address.password) return {};
    if (address.href !== selected) return {};
    return { address, multiple };
  }

  function rememberAttempt(video, address, reason) {
    if (!attempted.has(video)) attempted.set(video, new Map());
    attempted.get(video).set(address.href, reason);
  }

  function previousFailure(video) {
    if (video.crossOrigin !== null) return;
    const selected = video.currentSrc || sourceUrl(video)?.href;
    if (selected && mediaAddress(video, selected).address) return attempted.get(video)?.get(selected);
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

  function waitForMedia(video, address, condition, signal, stillCurrent) {
    return new Promise((resolve, reject) => {
      const listeners = new AbortController();
      const options = { signal: listeners.signal, capture: true };
      function finish(error) {
        listeners.abort();
        error ? reject(error) : resolve();
      }
      function changed(event) {
        if (signal.aborted) return finish(signal.reason);
        if (!stillCurrent()) return finish(Error(t('corsMediaChanged')));
        if (event?.type === 'encrypted') return finish(encryptedProbe);
        if (video.error || mediaError(event, video, address)) {
          return finish(Error(t('corsMediaLoadFailed')));
        }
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
    const current = () => video.isConnected && !!mediaAddress(video, address.href).address;
    const wait = condition => waitForMedia(video, address, condition, signal, current);
    video.load();
    await wait(() => video.readyState >= HTMLMediaElement.HAVE_METADATA);
    if (video.currentSrc !== address.href) throw Error(t('corsMediaChanged'));
    video.playbackRate = rate;
    if (Math.abs(video.currentTime - time) > 0.1) {
      video.currentTime = time;
      await wait(() => !video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);
      if (Math.abs(video.currentTime - time) > 0.5) throw Error(t('corsResumeFailed'));
    }
    if (playing) {
      const resume = video.play();
      await Promise.all([resume, wait(() => !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA)]);
    }
  }

  function clearCors(video, entry) {
    if (!entry.corsOwned) return false;
    entry.corsOwned = false;
    if (video.crossOrigin !== entry.mode) return false;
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
    if (patched?.entry === entry) patched = undefined;
    if (entry.ruleToken) releaseRule(entry.ruleToken);
  }

  function releaseRule(ruleToken) {
    void chrome.runtime.sendMessage({ type: 'webvfg-release-media-rule', ruleToken }).catch(() => {});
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
    if (owned.get(video) !== entry || entry.rollback) return '';
    try {
      if (!clearCors(video, entry) || !video.isConnected || !mediaAddress(video, address.href).address) return '';
      entry.rollback = new AbortController();
      entry.listeners.abort();
      pinSource(video, entry);
      await reload(state, AbortSignal.any([entry.rollback.signal, AbortSignal.timeout(8000)]));
      return t('corsPlaybackRestored');
    } catch (error) {
      if (owned.get(video) !== entry) return '';
      return error.name === 'NotAllowedError' ? t('corsPlayManually') : t('corsRestoreFailed');
    } finally {
      release(video, entry);
    }
  }

  function apply(video, address, multiple, mode, ruleToken) {
    const usesSources = !video.hasAttribute('src');
    const sources = new MutationObserver(records => {
      const changedSources = usesSources && records.some(record =>
        record.target.localName === 'source' || (record.type === 'childList' && record.target === video &&
          [...record.addedNodes, ...record.removedNodes].some(node => node.localName === 'source')));
      if (!changedSources && mediaAddress(video, address.href).address) return;
      release(video, entry);
      if (repair?.video === video) repair.controller.abort();
    });
    const entry = { address, multiple, mode, ruleToken, pinned: false, corsOwned: true, listeners: new AbortController(), sources };
    owned.set(video, entry);
    if (ruleToken) patched = { video, entry };
    video.crossOrigin = mode;
    pinSource(video, entry);
    sources.observe(video, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'type', 'media'] });
    return entry;
  }

  function retryInfo(video, allowRetry) {
    if (video.srcObject || video.currentSrc?.startsWith('blob:')) {
      return { reason: t('corsSourceCannotReload') };
    }
    const { address, multiple } = mediaAddress(video, video.currentSrc);
    if (!address || !video.currentSrc) return { reason: t('corsSourceMissing') };
    if (video.crossOrigin !== null) return { reason: t('corsModeAlreadySet') };
    const previous = previousFailure(video);
    if (previous && !allowRetry) {
      const canPatch = (previous === corsProbesFailed || previous.startsWith(patchedProbeFailed)) && address.protocol === 'https:' && !address.hash &&
        globalThis.origin === location.origin && address.origin !== location.origin;
      let patch;
      if (canPatch) {
        patch = patchVideos.get(video);
        if (patch?.address !== address.href) {
          patch = { address: address.href, id: crypto.randomUUID() };
          patchVideos.set(video, patch);
        }
      }
      return { reason: previous, corsFailed: true, patchAddress: patch?.address, patchVideo: patch?.id,
        autoPatch: !!patch && previous === corsProbesFailed };
    }
    if (!repair && !owned.get(video)?.rollback && video.isConnected && Number.isFinite(video.currentTime)) return { address, multiple };
    return {};
  }

  async function probe(address, time, mode, signal, current) {
    const probeVideo = document.createElement('video');
    probeVideo.preload = 'auto';
    probeVideo.crossOrigin = mode;
    probeVideo.src = address.href;
    let stage = 'load';
    try {
      const wait = condition => waitForMedia(probeVideo, address, condition, signal, current);
      await wait(() => probeVideo.readyState >= HTMLMediaElement.HAVE_METADATA);
      stage = 'seek';
      if (time > 0.1) probeVideo.currentTime = time;
      await wait(() => !probeVideo.seeking && probeVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);
      if (Math.abs(probeVideo.currentTime - time) > 0.5) return { stage };
      stage = 'frame';
      new VideoFrame(probeVideo, { timestamp: 0 }).close();
      return { stage: 'ok' };
    } catch (error) {
      if (error.name === 'TimeoutError') stage = 'timeout';
      else if (error === encryptedProbe) stage = 'encrypted';
      return { stage, mediaError: probeVideo.error?.code };
    } finally {
      probeVideo.removeAttribute('src');
      probeVideo.load();
    }
  }

  async function runRetry(video, address, multiple, ruleToken) {
    const controller = new AbortController();
    repair = { video, controller, ruleToken };
    const current = () => video.isConnected && video.currentSrc === address.href && video.crossOrigin === null &&
      !!mediaAddress(video, address.href).address;
    let state, entry, detail;
    try {
      for (const mode of ['anonymous', 'use-credentials']) {
        let result, diagnosis;
        do {
          if (controller.signal.aborted || !current()) return;
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]);
          result = await probe(address, video.currentTime, mode, signal, current);
          if (controller.signal.aborted || !current()) return;
          if (ruleToken) {
            diagnosis = await chrome.runtime.sendMessage({ type: 'webvfg-media-probe-result', ruleToken, mode, ...result }).catch(() => null);
          }
        } while (diagnosis?.retryWithPlaylist);
        if (ruleToken) {
          detail = diagnosis?.detail;
          if (result.stage !== 'ok' && !diagnosis?.retryWithCredentials) break;
        }
        if (result.stage !== 'ok') continue;
        if (controller.signal.aborted || !current()) return;
        state = stateOf(video, address);
        entry = apply(video, address, multiple, mode, ruleToken);
        await reload(state, AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]));
        if (controller.signal.aborted || video.crossOrigin !== mode) throw Error(t('corsModeChanged'));
        new VideoFrame(video, { timestamp: 0 }).close();
        attempted.get(video)?.delete(address.href);
        unpinSource(video, entry);
        watchFallback(video, entry);
        return;
      }
      if (!controller.signal.aborted && current()) {
        rememberAttempt(video, address, ruleToken ? sentences(patchedProbeFailed, detail, t('videoContinues')) : corsProbesFailed);
      }
    } catch (error) {
      if (!entry) {
        if (!controller.signal.aborted && current()) rememberAttempt(video, address, t('corsCheckFailed'));
      } else if (!controller.signal.aborted && owned.get(video) === entry) {
        const reason = error.name === 'SecurityError' ? t('corsReloadUnreadable') :
          error.name === 'NotAllowedError' ? t('corsAutoplayBlocked') : t('corsReloadFailed');
        const outcome = await restore(state, entry);
        if (outcome) rememberAttempt(video, address, sentences(reason, outcome));
        return;
      }
      if (entry) await restore(state, entry);
    } finally {
      repair = undefined;
      if (ruleToken && !entry) releaseRule(ruleToken);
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
    function fallback(reason = t('corsPlaybackFailed')) {
      if (video.currentSrc && video.currentSrc !== address.href) {
        release(video, entry);
        return;
      }
      void restore({ ...stateOf(video, address), playing }, entry).then(outcome => {
        if (outcome) rememberAttempt(video, address, sentences(reason, outcome));
      });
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
      else { opening = true; arm(); }
    }, options);
    video.addEventListener('loadeddata', () => { opening = false; disarm(); }, options);
    video.addEventListener('error', event => {
      if (mediaError(event, video, address)) fallback();
    }, options);
    video.addEventListener('encrypted', () => fallback(), options);
    entry.unreadable = () => fallback(t('corsLaterFramesBlocked'));
    if (entry.ruleToken) {
      const checkSource = setInterval(() => {
        if (!video.isConnected || !mediaAddress(video, address.href).address ||
            (video.currentSrc && video.currentSrc !== address.href)) release(video, entry);
      }, 1000);
      signal.addEventListener('abort', () => clearInterval(checkSource), { once: true });
    }
    arm();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || changes.enabled?.newValue !== false) return;
    repair?.controller.abort();
    if (patched) void restore(stateOf(patched.video, patched.entry.address), patched.entry);
  });

  globalThis.webVfgMediaCors = {
    inspect(video, allowRetry) {
      const { address, reason, corsFailed, patchAddress, patchVideo, autoPatch } = retryInfo(video, allowRetry);
      return { corsRetry: !!address, corsFailed, reason, patchAddress, patchVideo, autoPatch };
    },
    retry(video, allowRetry) {
      const { address, multiple } = retryInfo(video, allowRetry);
      if (!address) return false;
      void runRetry(video, address, multiple);
      return true;
    },
    retryPatched(video, expected, ruleToken) {
      if (retryInfo(video, false).patchAddress !== expected) return false;
      const { address, multiple } = retryInfo(video, true);
      if (!address) return false;
      void runRetry(video, address, multiple, ruleToken);
      return true;
    },
    stopPatched(ruleToken) {
      if (repair?.ruleToken && (!ruleToken || repair.ruleToken === ruleToken)) {
        repair.controller.abort();
        return;
      }
      if (patched && (!ruleToken || patched.entry.ruleToken === ruleToken)) {
        const { video: current, entry } = patched;
        if (!current.isConnected) release(current, entry);
        else void restore(stateOf(current, entry.address), entry);
      }
    },
    previousFailure,
    pending: () => !!repair,
    unreadable(video) { owned.get(video)?.unreadable?.(); },
  };
})();
