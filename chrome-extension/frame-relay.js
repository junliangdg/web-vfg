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
  const socket = new WebSocket(`ws://127.0.0.1:${connection.port}/frames?ticket=${encodeURIComponent(connection.ticket)}`);
  socket.binaryType = 'arraybuffer';
  window.addEventListener('pagehide', () => socket.close(), { once: true });
  let profileId;
  let serverProfiling = false;
  socket.onopen = () => channel.postMessage({ type: 'open' });
  socket.onmessage = ({ data }) => {
    if (typeof data === 'string') return channel.postMessage({ type: 'frame', data });
    const socketAt = profileId === undefined ? undefined : performance.timeOrigin + performance.now();
    channel.postMessage({ type: 'frame', data, socketAt }, [data]);
  };
  socket.onclose = event => channel.postMessage({ type: 'close', code: event.code });
  channel.onmessage = ({ data }) => {
    if (data?.type === 'stop') return socket.close();
    if (data?.type === 'diagnostic-start' || data?.type === 'diagnostic-stop') {
      profileId = data.type === 'diagnostic-start' ? data.id : undefined;
      const enabled = profileId !== undefined && data.server === true;
      if (socket.readyState === WebSocket.OPEN && enabled !== serverProfiling) {
        socket.send(JSON.stringify({ type: 'profile', enabled }));
        serverProfiling = enabled;
      }
    }
    else if (socket.readyState === WebSocket.OPEN && typeof data === 'string') socket.send(data);
    else if (socket.readyState === WebSocket.OPEN && data instanceof ArrayBuffer) {
      const socketAt = profileId === undefined ? undefined : performance.timeOrigin + performance.now();
      socket.send(data);
      const recycle = { type: 'recycle', data };
      if (socketAt !== undefined) {
        recycle.id = profileId++;
        recycle.socketAt = socketAt;
        recycle.sendMs = performance.timeOrigin + performance.now() - socketAt;
      }
      channel.postMessage(recycle, [data]);
    }
  };
});
