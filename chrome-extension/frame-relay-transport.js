export function openFrameRelay(channel, { port, ticket }, worker = false, uplinkReady) {
  const split = uplinkReady ? '&split=1' : '';
  const socket = new WebSocket(`ws://127.0.0.1:${port}/frames?ticket=${encodeURIComponent(ticket)}${split}`);
  socket.binaryType = 'arraybuffer';
  let profileId;
  let serverProfiling = false;
  socket.onopen = uplinkReady ?? (() => channel.postMessage({ type: 'open', worker }));
  socket.onmessage = ({ data }) => {
    if (typeof data === 'string') return channel.postMessage({ type: 'frame', data });
    const socketAt = profileId === undefined ? undefined : performance.timeOrigin + performance.now();
    channel.postMessage({ type: 'frame', data, socketAt }, [data]);
  };
  socket.onerror = () => channel.postMessage({ type: 'close', code: 1006 });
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
  return () => socket.close();
}
