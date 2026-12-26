(() => {
  if (globalThis.webVfgI18n) return;

  function t(key, ...values) {
    return chrome.i18n.getMessage(key, values.map(String));
  }

  function sentences(...messages) {
    return messages.filter(Boolean).reduce((combined, message) => combined ? t('sentencePair', combined, message) : message, '');
  }

  function hlsPermissionMessage({ kind, site }) {
    const key = { key: 'hlsKeyPermission', playlist: 'hlsPlaylistPermission', segment: 'hlsSegmentPermission',
      redirect: 'mediaRedirectPermission', credentialedRedirect: 'credentialedRedirectPermission' }[kind];
    return t(key, new URL(site).hostname);
  }

  class LocalizedError extends Error {}

  function userMessage(error, fallbackKey) {
    if (error instanceof LocalizedError) return error.message;
    console.warn('Web VFG extension error:', error);
    return t(fallbackKey);
  }

  const hostErrors = new Map([
    ['runtime_missing', 'hostRuntimeMissing'],
    ['invalid_request', 'hostInvalidRequest'],
    ['native_request_failed', 'hostRequestFailed'],
    ['invalid_configuration', 'hostInvalidConfiguration'],
    ['invalid_frame', 'hostInvalidFrame'],
    ['initialization_failed', 'hostInitializationFailed'],
    ['frame_processing_failed', 'hostFrameProcessingFailed'],
    ['worker_timeout', 'hostWorkerTimeout'],
  ]);

  function hostError({ errorCode, error }) {
    console.warn('Web VFG Host error:', errorCode ?? 'legacy', error);
    return new LocalizedError(t(hostErrors.get(errorCode) ?? 'hostUnknownError'));
  }

  globalThis.webVfgI18n = { t, sentences, hlsPermissionMessage, LocalizedError, userMessage, hostError };
})();
