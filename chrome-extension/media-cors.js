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
    attempted.get(video).set(address.href, { reason, mode: video.crossOrigin });
  }

  function previousFailure(video) {
    if (owned.has(video)) return;
    const selected = video.currentSrc || sourceUrl(video)?.href;
    const failure = attempted.get(video)?.get(selected);
    if (failure && failure.mode === video.crossOrigin && mediaAddress(video, selected).address) return failure.reason;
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
    if (video.duration !== Infinity && Math.abs(video.currentTime - time) > 0.1) {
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
    if (entry.originalCors === null) video.removeAttribute('crossorigin');
    return true;
  }

  function release(video, entry) {
    if (owned.get(video) !== entry) return;
    owned.delete(video);
    entry.listeners.abort();
    entry.sources.disconnect();
    entry.rollback?.abort();
    clearCors(video, entry);
    clearRoute(video, entry);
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

  function clearRoute(video, entry) {
    if (!entry.routed) return true;
    entry.routed = false;
    if (video.getAttribute('src') !== entry.address.href) return false;
    if (entry.originalSrc === null) video.removeAttribute('src');
    else video.setAttribute('src', entry.originalSrc);
    entry.address = entry.sourceAddress;
    return true;
  }

  async function restore(state, entry) {
    const { video } = state;
    const address = entry.sourceAddress;
    if (owned.get(video) !== entry || entry.rollback) return '';
    try {
      if (!clearCors(video, entry) || !video.isConnected) return '';
      entry.listeners.abort();
      if (entry.routed) entry.sources.disconnect();
      if (!clearRoute(video, entry) || !mediaAddress(video, address.href).address) return '';
      entry.rollback = new AbortController();
      pinSource(video, entry);
      // A page may have set crossorigin after starting a no-CORS load.
      const resetMode = entry.originalCors !== null && !entry.failedHls;
      if (resetMode) video.removeAttribute('crossorigin');
      try {
        await reload({ ...state, address }, AbortSignal.any([entry.rollback.signal, AbortSignal.timeout(8000)]));
      } finally {
        if (resetMode && video.crossOrigin === null && mediaAddress(video, address.href).address) {
          video.setAttribute('crossorigin', entry.originalCors);
        }
      }
      return t('corsPlaybackRestored');
    } catch (error) {
      if (owned.get(video) !== entry) return '';
      return error.name === 'NotAllowedError' ? t('corsPlayManually') : t('corsRestoreFailed');
    } finally {
      release(video, entry);
    }
  }

  function apply(video, sourceAddress, address, multiple, mode, ruleToken, failedHls) {
    const usesSources = !video.hasAttribute('src');
    const sources = new MutationObserver(records => {
      const changedSources = usesSources && records.some(record =>
        record.target.localName === 'source' || (record.type === 'childList' && record.target === video &&
          [...record.addedNodes, ...record.removedNodes].some(node => node.localName === 'source')));
      if (!changedSources && mediaAddress(video, address.href).address) return;
      release(video, entry);
      if (repair?.video === video) repair.controller.abort();
    });
    const originalCors = video.crossOrigin === null ? null : video.getAttribute('crossorigin');
    const entry = { address, sourceAddress, multiple, mode, ruleToken, failedHls, originalCors, pinned: false,
      originalSrc: video.getAttribute('src'), routed: address.href !== sourceAddress.href,
      corsOwned: true, listeners: new AbortController(), sources };
    owned.set(video, entry);
    if (ruleToken) patched = { video, entry };
    if (originalCors === null) video.crossOrigin = mode;
    if (entry.routed) video.setAttribute('src', address.href);
    else pinSource(video, entry);
    sources.observe(video, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'type', 'media'] });
    return entry;
  }

  function retryInfo(video, allowRetry) {
    if (video.srcObject || video.currentSrc?.startsWith('blob:')) {
      return { reason: t('corsSourceCannotReload') };
    }
    const { address, multiple } = mediaAddress(video, video.currentSrc);
    if (!address || !video.currentSrc) return { reason: t('corsSourceMissing') };
    if (owned.has(video) || (video.crossOrigin === 'use-credentials' && address.protocol !== 'https:')) {
      return { reason: t('corsModeAlreadySet') };
    }
    const scoped = address.protocol === 'https:' && !address.hostname.includes('*') &&
      globalThis.origin === location.origin;
    const knownMedia = /\.m3u8?$/i.test(address.pathname) || (video.crossOrigin && /\.(?:mp4|m4v|webm|mov|ogv)$/i.test(address.pathname));
    const failedHls = video.error?.code === 4 && scoped && !!knownMedia &&
      video.readyState === 0 && video.isConnected;
    if (video.error && !failedHls) return {};
    const previous = previousFailure(video);
    if ((previous || failedHls) && !allowRetry) {
      const canPatch = scoped && (failedHls || previous === corsProbesFailed || previous.startsWith(patchedProbeFailed));
      let patch;
      if (canPatch) {
        patch = patchVideos.get(video);
        if (patch?.address !== address.href || patch.failedHls !== failedHls || patch.mode !== video.crossOrigin) {
          patch = { address: address.href, id: crypto.randomUUID(), failedHls, mode: video.crossOrigin };
          patchVideos.set(video, patch);
        }
      }
      return { reason: previous || t('hlsOriginalFailed'), corsFailed: true, patchAddress: patch?.address, patchVideo: patch?.id,
        patchMode: patch?.mode, failedHls, hlsPermission: patch?.hlsPermission, autoPatch: !failedHls && !!patch && previous === corsProbesFailed };
    }
    if (!repair && video.isConnected && Number.isFinite(video.currentTime)) return { address, multiple };
    return {};
  }

  async function checkDecodedFrame(video, address, signal, current) {
    // Native HLS can signal loadeddata before the first decoded frame is available.
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      if (!current() || video.error || video.mediaKeys) throw Error(t('corsMediaChanged'));
      try {
        new VideoFrame(video, { timestamp: 0 }).close();
        return;
      } catch (error) {
        if (error.name !== 'InvalidStateError' || attempt >= 10) throw error;
        const time = video.currentTime;
        if (!attempt && video.paused && !video.seeking && time <= 0.1) {
          // At the start of a paused stream, waiting alone may never produce a frame.
          video.currentTime = time;
          await waitForMedia(video, address, () => !video.seeking &&
            video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA, signal, current);
          continue;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
  }

  async function probe(address, time, mode, signal, current) {
    const probeVideo = document.createElement('video');
    probeVideo.preload = 'auto';
    probeVideo.muted = true;
    probeVideo.crossOrigin = mode;
    probeVideo.src = address.href;
    let stage = 'load';
    try {
      const wait = condition => waitForMedia(probeVideo, address, condition, signal, current);
      await wait(() => probeVideo.readyState >= HTMLMediaElement.HAVE_METADATA);
      stage = 'seek';
      const live = probeVideo.duration === Infinity;
      // A paused live element may have buffered data but no decoded frame or seekable start.
      if (live) void probeVideo.play().catch(() => {});
      if (!live && time > 0.1) probeVideo.currentTime = time;
      await wait(() => !probeVideo.seeking && probeVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);
      if (!live && Math.abs(probeVideo.currentTime - time) > 0.5) return { stage };
      stage = 'frame';
      await checkDecodedFrame(probeVideo, address, signal, current);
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

  async function runRetry(video, address, multiple, ruleToken, failedHls = false) {
    const controller = new AbortController();
    repair = { video, controller, ruleToken };
    const originalMode = video.crossOrigin;
    const current = () => video.isConnected && video.currentSrc === address.href && video.crossOrigin === originalMode &&
      (!failedHls || (video.error?.code === 4 && video.readyState === 0 && !document.hidden)) &&
      !!mediaAddress(video, address.href).address;
    let state, entry, detail, hlsPermission;
    const patch = patchVideos.get(video);
    if (patch) delete patch.hlsPermission;
    try {
      for (const mode of originalMode ? [originalMode] : ['anonymous', 'use-credentials']) {
        let result, diagnosis;
        let playbackAddress = address;
        do {
          if (controller.signal.aborted || !current()) return;
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]);
          result = await probe(playbackAddress, video.currentTime, mode, signal, current);
          if (controller.signal.aborted || !current()) return;
          if (ruleToken) {
            diagnosis = await chrome.runtime.sendMessage({ type: 'webvfg-media-probe-result', ruleToken, mode, ...result }).catch(() => null);
            if (diagnosis?.route) {
              if (mode !== (originalMode || 'anonymous') ||
                  !/^\/\.well-known\/web-vfg\/[a-f0-9-]{36}$/.test(diagnosis.route)) return;
              playbackAddress = new URL(diagnosis.route, globalThis.origin);
            }
          }
        } while (diagnosis?.retryWithPlaylist);
        if (ruleToken) {
          detail = diagnosis?.detail || (!diagnosis?.confirmed && !diagnosis?.retryWithCredentials ? t('corsProbeUnconfirmed') : '');
          hlsPermission = diagnosis?.hlsPermission;
          if (result.stage !== 'ok' && !diagnosis?.retryWithCredentials) break;
        }
        if (result.stage !== 'ok') continue;
        if (ruleToken && !diagnosis?.confirmed) break;
        if (controller.signal.aborted || !current()) return;
        state = stateOf(video, address);
        entry = apply(video, address, playbackAddress, multiple, mode, ruleToken, failedHls);
        const reloadSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]);
        try {
          await reload({ ...state, address: playbackAddress, playing: failedHls || state.playing }, reloadSignal);
        } catch (error) {
          if (!failedHls || error.name !== 'NotAllowedError' || reloadSignal.aborted ||
              owned.get(video) !== entry || video.currentSrc !== playbackAddress.href || video.crossOrigin !== mode || video.error) throw error;
          // The probe was readable. Keep the repaired source for a real page gesture.
          entry.manualPlay = true;
        }
        if (video.crossOrigin !== mode) throw Error(t('corsModeChanged'));
        if (!entry.manualPlay) {
          await checkDecodedFrame(video, playbackAddress, reloadSignal, () => video.isConnected && video.currentSrc === playbackAddress.href &&
            video.crossOrigin === mode && owned.get(video) === entry);
        }
        attempted.get(video)?.delete(address.href);
        unpinSource(video, entry);
        watchFallback(video, entry);
        return;
      }
      if (!controller.signal.aborted && current()) {
        if (hlsPermission && patch?.address === address.href) patch.hlsPermission = hlsPermission;
        rememberAttempt(video, address, ruleToken ?
          sentences(patchedProbeFailed, detail, t(failedHls ? 'hlsStillUnavailable' : 'videoContinues')) : corsProbesFailed);
      }
    } catch (error) {
      if (!entry) {
        if (!controller.signal.aborted && current()) rememberAttempt(video, address, t(failedHls ? 'hlsStillUnavailable' : 'corsCheckFailed'));
      } else if (!controller.signal.aborted && owned.get(video) === entry) {
        const reason = error.name === 'SecurityError' ? t('corsReloadUnreadable') :
          error.name === 'NotAllowedError' ? t('corsAutoplayBlocked') : t('corsReloadFailed');
        const outcome = await restore(state, entry);
        if (outcome) rememberAttempt(video, entry.sourceAddress, sentences(reason, outcome));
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
    let playing = !video.paused || (video.autoplay && !entry.manualPlay);
    let opening = video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA;
    function disarm() { clearTimeout(timer); timer = undefined; }
    function fallback(reason = t('corsPlaybackFailed')) {
      if (video.currentSrc && video.currentSrc !== address.href) {
        release(video, entry);
        return;
      }
      void restore({ ...stateOf(video, address), playing }, entry).then(outcome => {
        if (outcome) rememberAttempt(video, entry.sourceAddress, sentences(reason, outcome));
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
    video.addEventListener('play', () => { entry.manualPlay = false; playing = true; arm(); }, options);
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
      const { address, reason, corsFailed, patchAddress, patchVideo, patchMode, failedHls, hlsPermission, autoPatch } = retryInfo(video, allowRetry);
      return { corsRetry: !!address, corsFailed, reason, patchAddress, patchVideo, patchMode, failedHls, hlsPermission, autoPatch };
    },
    retry(video, allowRetry) {
      if (video.error) return false;
      const { address, multiple } = retryInfo(video, allowRetry);
      if (!address) return false;
      void runRetry(video, address, multiple);
      return true;
    },
    retryPatched(video, expected, ruleToken) {
      const patch = retryInfo(video, false);
      if (patch.patchAddress !== expected || !ruleToken) return false;
      const { address, multiple } = retryInfo(video, true);
      if (!address) return false;
      void runRetry(video, address, multiple, ruleToken, patch.failedHls);
      return true;
    },
    stopPatched(ruleToken, failure) {
      if (repair?.ruleToken && (!ruleToken || repair.ruleToken === ruleToken)) {
        repair.controller.abort();
        return;
      }
      if (patched && (!ruleToken || patched.entry.ruleToken === ruleToken)) {
        const { video: current, entry } = patched;
        if (!current.isConnected) release(current, entry);
        else void restore(stateOf(current, entry.address), entry).then(outcome => {
          if (failure && outcome) rememberAttempt(current, entry.sourceAddress, sentences(failure, outcome));
        });
      }
    },
    previousFailure,
    needsPlay: video => !!owned.get(video)?.manualPlay,
    pending: () => !!repair,
    unreadable(video) { owned.get(video)?.unreadable?.(); },
  };
})();
