import aiohttp
from aiohttp import web


FrameWebSocketResponse = web.WebSocketResponse
if aiohttp.__version__.split(".")[:2] == ["3", "13"]:
    from aiohttp._websocket import reader_py as ws

    SMALL_FRAGMENT_BYTES = 4096

    class FrameWebSocketResponse(web.WebSocketResponse):
        def _post_start(self, request, protocol, writer):
            has_buffered_data = bool(request.protocol._message_tail)
            super()._post_start(request, protocol, writer)
            if not has_buffered_data and not self.compress:
                request.protocol._payload_parser = FragmentReader(self._reader, self._max_msg_size, compress=False)

    class FragmentReader(ws.WebSocketReader):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self.fragments = []
            self.fragment_bytes = 0

        def _handle_frame(self, fin, opcode, payload, compressed):
            if opcode == ws.OP_CODE_BINARY and not fin:
                if self._opcode != ws.OP_CODE_NOT_SET:
                    raise ws.WebSocketError(ws.WSCloseCode.PROTOCOL_ERROR, "Expected a continuation frame")
                self._opcode = opcode
            elif self._opcode != ws.OP_CODE_BINARY or opcode >= ws.OP_CODE_CLOSE:
                return super()._handle_frame(fin, opcode, payload, compressed)
            elif opcode != ws.OP_CODE_CONTINUATION:
                raise ws.WebSocketError(ws.WSCloseCode.PROTOCOL_ERROR, "Expected a continuation frame")

            self.fragment_bytes += len(payload)
            if self._max_msg_size and self.fragment_bytes >= self._max_msg_size:
                raise ws.WebSocketError(ws.WSCloseCode.MESSAGE_TOO_BIG, "Frame upload exceeds the configured limit")
            if len(payload) >= SMALL_FRAGMENT_BYTES:
                self.flush_small_fragments()
                self.fragments.append(payload)
            else:
                if len(self._partial) + len(payload) > SMALL_FRAGMENT_BYTES:
                    self.flush_small_fragments()
                self._partial.extend(payload)
            if fin:
                self.flush_small_fragments()
                data = b"".join(self.fragments)
                self.fragments.clear()
                self.fragment_bytes = 0
                self._opcode = ws.OP_CODE_NOT_SET
                self.queue.feed_data(ws.WSMessage(ws.WSMsgType.BINARY, data, ""), len(data))

        def flush_small_fragments(self):
            if self._partial:
                self.fragments.append(bytes(self._partial))
                self._partial.clear()
