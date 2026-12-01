import { openFrameRelay } from './frame-relay-transport.js';

self.addEventListener('message', ({ data: { channel, connection, receive } }) => {
  if (receive) {
    const { outputPort, ticket } = connection;
    const socket = new WebSocket(`ws://127.0.0.1:${outputPort}/output?ticket=${encodeURIComponent(ticket)}`);
    socket.binaryType = 'arraybuffer';
    socket.onmessage = ({ data }) => {
      if (typeof data === 'string') channel.postMessage({ type: 'frame', data });
      else channel.postMessage({ type: 'frame', data, socketAt: performance.timeOrigin + performance.now() }, [data]);
    };
    let ready = false;
    socket.onopen = () => {
      ready = true;
      self.postMessage('output-ready');
    };
    socket.onclose = ({ code }) => {
      if (ready) channel.postMessage({ type: 'close', code });
      else self.postMessage('output-failed');
    };
    return;
  }
  if (!connection.splitFrames) return openFrameRelay(channel, connection, true);
  const close = openFrameRelay(channel, connection, true, () => self.postMessage('uplink-ready'));
  self.addEventListener('message', ({ data: { downlink } }) => {
    if (!downlink) return close();
    channel.postMessage({ type: 'open', worker: true, downlink, bufferedPipeline: connection.bufferedPipeline }, [downlink]);
  }, { once: true });
}, { once: true });
self.postMessage('ready');
