import { openFrameRelay } from './frame-relay-transport.js';

function relayFrames(channel, connection) {
  let worker, closeSocket, startupTimer, downlink;
  function stopWorker() {
    clearTimeout(startupTimer);
    downlink?.terminate();
    if (!worker) return;
    worker.onmessage = worker.onerror = null;
    worker.terminate();
    worker = undefined;
  }
  function relayInFrame() {
    stopWorker();
    closeSocket = openFrameRelay(channel, connection);
  }
  function attachOutput() {
    const pair = new MessageChannel();
    try {
      downlink = new Worker(new URL('./frame-relay-worker.js', import.meta.url), {
        type: 'module', name: 'Web VFG HEVC receiver',
      });
    } catch {
      worker.postMessage({});
      return;
    }
    downlink.onerror = event => {
      event.preventDefault();
      worker.postMessage({});
    };
    downlink.onmessage = ({ data }) => {
      if (data === 'ready') downlink.postMessage({ channel: pair.port1, connection, receive: true }, [pair.port1]);
      else if (data === 'output-ready') worker.postMessage({ downlink: pair.port2 }, [pair.port2]);
      else if (data === 'output-failed') worker.postMessage({});
    };
  }
  window.addEventListener('pagehide', () => {
    stopWorker();
    closeSocket?.();
  }, { once: true });

  try {
    worker = new Worker(new URL('./frame-relay-worker.js', import.meta.url), {
      type: 'module', name: 'Web VFG frame transport',
    });
  } catch {
    relayInFrame();
    return;
  }
  // Wait for the packaged script to load before handing over the only copy of the port.
  startupTimer = setTimeout(relayInFrame, 300);
  worker.onerror = event => {
    event.preventDefault();
    relayInFrame();
  };
  worker.onmessage = () => {
    clearTimeout(startupTimer);
    worker.onmessage = worker.onerror = null;
    if (connection.splitFrames) worker.onmessage = ({ data }) => {
      if (data === 'uplink-ready') attachOutput();
    };
    worker.postMessage({ channel, connection }, [channel]);
  };
}

if (window !== parent) window.addEventListener('message', async function connect(event) {
  if (!event.isTrusted || event.source !== parent || event.data?.type !== 'webvfg-relay' || event.ports.length !== 1 ||
      typeof event.data.sessionId !== 'string') return;
  const channel = event.ports[0];
  const connection = await chrome.runtime.sendMessage({
    type: 'frame-relay', sessionId: event.data.sessionId, parentOrigin: event.origin,
  }).catch(() => null);
  if (!connection) {
    channel.postMessage({ type: 'unavailable' });
    channel.close();
    return;
  }
  window.removeEventListener('message', connect);
  relayFrames(channel, connection);
});
