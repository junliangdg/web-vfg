import argparse
import asyncio
import base64
import contextlib
import hashlib
import json
import mmap
import os
import secrets
import socket as socket_api
import struct
import subprocess
import sys
import time
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from hevc_mp4 import HevcMp4, TIMESCALE

ROOT = Path(__file__).resolve().parents[1]
if (ROOT / "build/webgpu-deps").is_dir():
    sys.path.append(str(ROOT / "build/webgpu-deps"))
from aiohttp import WSMsgType, web
from frame_ingress import FrameWebSocketResponse


MAX_PIXELS = 4096 * 2304
MAX_DIMENSION = 4096
LARGE_FRAME_UPLOAD = 2 * 1024 * 1024
FRAME_RECEIVE_BUFFER = 4 * 1024 * 1024
I420_INPUT = 8
WORKER_PROFILE_FRAME = 16
EXTENSION = "chrome-extension://"
WORD = struct.Struct("<I")
SIZE = struct.Struct("<II")
TIMING = struct.Struct("<f")
# Keep the timestamp offsets used by running diagnostic clients.
TIMED_PACKET = struct.Struct("<fd8x")
UPLOAD_TIMED_PACKET = struct.Struct("<fdddI")
HEVC_INPUT = struct.Struct("<Id")
HEVC_FRAME = struct.Struct("<If")
WORKER_TIMINGS = struct.Struct("<5f")
HEVC_REPLY = struct.Struct("<IfffII")


class WebSocketIngressTrace:
    def __init__(self, request):
        self.protocol = request.protocol
        self.peer = request.transport.get_extra_info("peername")
        self.local = request.transport.get_extra_info("sockname")
        self.parser = self.protocol._payload_parser
        self.protocol._payload_parser = self
        self.offset = 0
        self.chunks = deque(maxlen=80000)
        self.messages = deque(maxlen=2000)
        self.hashes = [] if os.environ.get("WEBVFG_INGRESS_HASH") else None

    def feed_data(self, data):
        started = time.perf_counter_ns()
        self.offset += len(data)
        result = self.parser.feed_data(data)
        self.chunks.append((self.offset, len(data), started, time.perf_counter_ns()))
        return result

    def feed_eof(self):
        self.parser.feed_eof()

    def save(self, directory):
        profile = {"peer": self.peer, "local": self.local, "chunks": list(self.chunks), "messages": list(self.messages),
                   "hashes": self.hashes}
        path = Path(directory) / f"ingress-{self.local[1]}-{self.peer[1]}.json"
        path.write_text(json.dumps(profile, separators=(",", ":")), encoding="utf-8")


def extension_origin():
    manifest = json.loads((ROOT / "chrome-extension/manifest.json").read_text(encoding="utf-8"))
    digest = hashlib.sha256(base64.b64decode(manifest["key"])).hexdigest()[:32]
    return EXTENSION + digest.translate(str.maketrans("0123456789abcdef", "abcdefghijklmnop"))


def read_exact(stream, count):
    data = stream.read(count)
    if len(data) != count:
        raise EOFError("The NVIDIA frame worker closed its output. Check build/webgpu-worker.log.")
    return data


def exchange(worker, request, stages, hevc, detailed):
    worker.stdin.write(request)
    worker.stdin.flush()
    count = WORD.unpack(read_exact(worker.stdout, WORD.size))[0]
    if count not in (1, 2):
        raise ValueError("Unexpected NVIDIA frame worker response.")
    frames, encode = [], []
    native_stages = ()
    if hevc or detailed:
        vfg_ms, *native_stages = WORKER_TIMINGS.unpack(read_exact(worker.stdout, WORKER_TIMINGS.size))
    else:
        vfg_ms = TIMING.unpack(read_exact(worker.stdout, TIMING.size))[0] if stages else None
    if hevc:
        for _ in range(count):
            size, elapsed = HEVC_FRAME.unpack(read_exact(worker.stdout, HEVC_FRAME.size))
            if not 0 < size <= MAX_PIXELS * 4:
                raise ValueError("Invalid NVENC bitstream size.")
            frames.append(read_exact(worker.stdout, size))
            encode.append(elapsed)
    return count, vfg_ms, frames, encode, native_stages


async def terminate(worker):
    if worker is None:
        return
    with contextlib.suppress(OSError):
        worker.kill()
    await asyncio.to_thread(worker.wait)
    worker.stdin.close()
    worker.stdout.close()


@dataclass
class Session:
    id: str
    owner: str
    origin: str
    ticket: str
    expires: float
    vsr: bool
    hdr: bool
    dynamic: bool
    task: asyncio.Task = None
    stopping: bool = False


class Backend:
    def __init__(self, args):
        self.args = args
        self.token = None if args.native else os.getenv("WEBVFG_FRAME_TOKEN") or secrets.token_urlsafe(24)
        self.extension = extension_origin()
        self.session = None
        self.lock = asyncio.Lock()

    def current(self):
        session = self.session
        if session and not session.task and session.expires <= time.monotonic():
            self.session = session = None
        return session

    def status(self):
        session = self.current()
        if not session:
            return {"state": "idle"}
        state = "stopping" if session.stopping else "running" if session.task else "starting"
        return {"state": state, "sessionId": session.id, "owner": session.owner}

    async def stop(self, session):
        session.stopping = True
        if session.task:
            session.task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await session.task
        if self.session is session:
            self.session = None

    async def control(self, settings):
        action = settings.get("action")
        if action == "status":
            return self.status()
        if action not in ("stop", "start"):
            raise ValueError("Invalid native command.")
        async with self.lock:
            session = self.current()
            if action == "stop":
                if session and session.id == settings.get("sessionId"):
                    await self.stop(session)
                return self.status()
            origin, owner = settings.get("origin"), settings.get("owner")
            parsed = urlsplit(origin) if isinstance(origin, str) else None
            if (not parsed or parsed.scheme not in ("http", "https") or not parsed.hostname
                    or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment
                    or not isinstance(owner, str) or not 0 < len(owner) <= 128):
                raise ValueError("Invalid video document.")
            vsr, hdr = settings.get("vsr") is True, settings.get("hdr") is True
            dynamic = settings.get("dynamic") is True
            if session:
                if (not session.task and session.owner == owner and session.origin == origin
                        and (session.vsr, session.hdr, session.dynamic) == (vsr, hdr, dynamic)):
                    return {**self.status(), "ticket": session.ticket}
                if session.id != settings.get("replaceSessionId"):
                    return {**self.status(), "busy": True}
                await self.stop(session)
            self.session = Session(secrets.token_urlsafe(16), owner, origin, secrets.token_urlsafe(24),
                                   time.monotonic() + 12, vsr, hdr, dynamic)
            return {**self.status(), "ticket": self.session.ticket}

    async def authorize(self, request):
        if not secrets.compare_digest(request.headers.get("Authorization", ""), f"Bearer {self.token}"):
            raise web.HTTPForbidden(text="Invalid local backend token.")
        try:
            settings = await request.json()
        except ValueError as error:
            raise web.HTTPBadRequest(text="Expected JSON settings.") from error
        if not isinstance(settings, dict):
            raise web.HTTPBadRequest(text="Expected JSON settings.")
        try:
            result = await self.control({**settings, "action": "start", "owner": "fixture", "replaceSessionId": None})
        except ValueError as error:
            raise web.HTTPBadRequest(text=str(error)) from error
        if result.get("busy"):
            raise web.HTTPConflict(text="Another video is being enhanced.")
        return web.json_response(result, headers={"Cache-Control": "no-store"})

    async def stream(self, request):
        session = self.current()
        if not session or session.task or not secrets.compare_digest(request.query.get("ticket", ""), session.ticket):
            raise web.HTTPForbidden()
        actual_origin = request.headers.get("Origin", "")
        if actual_origin != self.extension and (self.args.native or actual_origin != session.origin):
            raise web.HTTPForbidden()
        session.task = asyncio.current_task()
        vsr, hdr, dynamic = session.vsr, session.hdr, session.dynamic
        use_stock_reader = not dynamic or os.environ.get("WEBVFG_STOCK_WS_READER")
        response = web.WebSocketResponse if use_stock_reader else FrameWebSocketResponse
        socket = response(max_msg_size=MAX_PIXELS * 4 + 16, compress=False, heartbeat=15, timeout=2)
        trace_dir = os.environ.get("WEBVFG_INGRESS_TRACE")
        ingress_trace = None
        worker = pixels = None
        sending = reading = None
        slot = 0
        slot_bytes = 0
        input_capacity = 0
        width, height = 1280, 720
        out_width, out_height = 0, 0
        transport = upload = False
        profiling = False
        packet_id = 0
        send_trace = []
        muxer = previous_pts = None
        stages = detailed = False

        def packet_prefix():
            if upload:
                return UPLOAD_TIMED_PACKET
            return TIMED_PACKET if transport else TIMING

        async def describe(generation):
            pixel_format = "hevc-lossless" if muxer else "rgb10a2-pq-bt2020" if hdr else "yuv420"
            description = {"inputWidth": width, "inputHeight": height,
                                    "width": out_width, "height": out_height, "hdr": hdr,
                                    "vsr": vsr and (width, height) != (out_width, out_height),
                                    "nv12": True, "i420Input": detailed, "generation": generation,
                                    "pixelFormat": pixel_format,
                                    "timedPackets": transport, "uploadTiming": upload,
                                    "returnDiagnostics": upload}
            if muxer:
                description.update(mime=muxer.mime, init=base64.b64encode(muxer.init).decode("ascii"))
            await socket.send_json(description)

        async def send_packet(offset, size, elapsed, ready_at, arrived_at, vfg_ms, input_stages, native_stages):
            nonlocal packet_id
            trace = upload and profiling
            if trace:
                packet_id = packet_id % 0xffffffff + 1
                started = time.perf_counter()
                send_at = time.time_ns() / 1e6
            prefix = packet_prefix()
            if upload:
                prefix.pack_into(pixels, offset, elapsed, ready_at, send_at if trace else 0, arrived_at, packet_id if trace else 0)
            elif transport:
                prefix.pack_into(pixels, offset, elapsed, ready_at)
            else:
                prefix.pack_into(pixels, offset, elapsed)
            with memoryview(pixels)[offset:offset + prefix.size + size] as packet:
                await socket.send_bytes(packet)
            if trace:
                await trace_send(started, vfg_ms, input_stages, native_stages)

        async def trace_send(started, vfg_ms, input_stages, native_stages):
            ingress_queue_ms, mapping_copy_ms = input_stages
            d3d_stages = tuple(ms if ms >= 0 else None for ms in native_stages) if native_stages else (None,) * 4
            send_trace.append((packet_id, (time.perf_counter() - started) * 1000, vfg_ms, ingress_queue_ms,
                               *d3d_stages, mapping_copy_ms))
            if len(send_trace) >= 12:
                await flush_send_trace()

        async def flush_send_trace():
            if send_trace:
                await socket.send_json({"sendTrace": send_trace})
                send_trace.clear()

        async def send_frames(offset, frame_bytes, count, elapsed, ready_at, arrived_at, vfg_ms, input_stages, native_stages):
            # SDR pairs fit in one extension message. Send each HDR frame separately.
            payload = frame_bytes if hdr else count * frame_bytes
            packet_bytes = packet_prefix().size + payload
            for _ in range(count if hdr else 1):
                await send_packet(offset, payload, elapsed, ready_at, arrived_at, vfg_ms, input_stages, native_stages)
                offset += packet_bytes

        async def send_hevc(fragment, timings, elapsed, ready_at, arrived_at, input_stages, native_stages):
            nonlocal packet_id
            trace = profiling
            if trace:
                packet_id = packet_id % 0xffffffff + 1
                started = time.perf_counter()
            send_at = time.time_ns() / 1e6 if trace else 0
            header = UPLOAD_TIMED_PACKET.pack(elapsed, ready_at, send_at, arrived_at, packet_id if trace else 0)
            await socket.send_bytes(header + HEVC_REPLY.pack(*timings) + fragment)
            if trace:
                await trace_send(started, timings[1], input_stages, native_stages)

        async def cancel_send():
            if sending is not None:
                sending.cancel()
                await asyncio.gather(sending, return_exceptions=True)

        async def receive():
            message = await socket.receive(timeout=5)
            arrived_at, received = time.time_ns() / 1e6, time.perf_counter()
            if ingress_trace is not None and message.type == WSMsgType.BINARY:
                pts = HEVC_INPUT.unpack_from(message.data)[1] if muxer and len(message.data) >= HEVC_INPUT.size else None
                ingress_trace.messages.append((len(message.data), pts, ingress_trace.offset, round(received * 1e9)))
            return message, arrived_at, received

        async def configure(frame_width, frame_height, generation=None, timed=False, upload_timing=False, hevc=False,
                            detail_timing=False):
            nonlocal worker, pixels, width, height, out_width, out_height, slot, slot_bytes, transport, upload
            nonlocal input_capacity, muxer, previous_pts, stages, detailed
            await terminate(worker)
            worker = None
            if pixels is not None:
                pixels.close()
                pixels = None
            transport = timed
            upload = timed and upload_timing
            stages = upload
            detailed = upload and detail_timing
            muxer = previous_pts = None
            if hevc and (vsr or hdr or not upload):
                raise ValueError("Lossless HEVC requires VFG-only and an updated Chrome extension.")
            if upload and frame_width * frame_height * 3 // 2 >= LARGE_FRAME_UPLOAD and request.transport:
                network_socket = request.transport.get_extra_info("socket")
                if network_socket is not None:
                    # Allow a 1080p NV12 frame to arrive without a small loopback socket window.
                    with contextlib.suppress(OSError):
                        current_buffer = network_socket.getsockopt(socket_api.SOL_SOCKET, socket_api.SO_RCVBUF)
                        if current_buffer < FRAME_RECEIVE_BUFFER:
                            network_socket.setsockopt(socket_api.SOL_SOCKET, socket_api.SO_RCVBUF, FRAME_RECEIVE_BUFFER)
            mapping = "Local\\WebVfgFrames-" + secrets.token_hex(16)
            args = [self.args.worker, self.args.sdk, str(int(vsr)), str(int(hdr)), str(frame_width), str(frame_height), mapping]
            if transport:
                args.append("timed")
            if upload:
                args.append("upload-timing")
                if hevc:
                    args.append("hevc-v3" if detailed else "hevc-v2")
                else:
                    args.append("stages-v2" if detailed else "stages")
            with (ROOT / "build/webgpu-worker.log").open("ab") as log:
                worker = subprocess.Popen(args, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log,
                                          creationflags=subprocess.CREATE_NO_WINDOW)
            data = await asyncio.wait_for(asyncio.to_thread(read_exact, worker.stdout, SIZE.size), timeout=15)
            out_width, out_height = SIZE.unpack(data)
            if hevc:
                def sequence():
                    length = WORD.unpack(read_exact(worker.stdout, WORD.size))[0]
                    if not 0 < length <= 4096:
                        raise ValueError("Unexpected NVENC HEVC sequence header size.")
                    return read_exact(worker.stdout, length)
                muxer = HevcMp4(out_width, out_height,
                                await asyncio.wait_for(asyncio.to_thread(sequence), timeout=3))
            if (not frame_width <= out_width <= MAX_DIMENSION or not frame_height <= out_height <= MAX_DIMENSION
                    or (out_width | out_height) & 1 or out_width * out_height > MAX_PIXELS):
                raise ValueError("Unexpected NVIDIA frame worker dimensions. Rebuild vfg-frames and retry.")
            width, height = frame_width, frame_height
            frame_bytes = out_width * out_height * (8 if hdr else 3) // 2
            slot = 0
            prefix_size = packet_prefix().size
            slot_bytes = 0 if hevc else frame_bytes * 2 + prefix_size * (2 if hdr else 1)
            input_capacity = width * height * 4
            pixels = mmap.mmap(-1, input_capacity + slot_bytes * 2, tagname=mapping)
            await describe(generation)
            return frame_bytes

        try:
            await socket.prepare(request)
            if trace_dir:
                ingress_trace = WebSocketIngressTrace(request)
            frame_bytes = None if dynamic else await configure(width, height)
            configured_size = None
            reading = asyncio.create_task(receive())
            while reading is not None:
                try:
                    message, arrived_at, received = await reading
                except TimeoutError:
                    if sending is not None and sending.done():
                        await sending
                    if worker and worker.poll() is not None:
                        raise EOFError("The NVIDIA frame worker exited.")
                    reading = asyncio.create_task(receive()) if not socket.closed else None
                    continue
                if message.type in (WSMsgType.CLOSE, WSMsgType.CLOSING, WSMsgType.CLOSED, WSMsgType.ERROR):
                    break
                # Timestamp one complete input while the previous native frame group is in flight.
                reading = asyncio.create_task(receive())
                if dynamic and message.type == WSMsgType.TEXT and len(message.data) <= 256:
                    config = json.loads(message.data)
                    if not isinstance(config, dict):
                        raise ValueError("Invalid frame configuration.")
                    if config.get("type") == "profile" and type(config.get("enabled")) is bool:
                        profiling = config["enabled"]
                        continue
                    if sending is not None:
                        await sending
                        sending = None
                    new_width, new_height, generation = (config.get(key) for key in ("width", "height", "generation"))
                    if (config.get("type") != "configure" or type(generation) is not int or not 0 < generation < 2**31
                            or any(type(side) is not int or not 0 < side <= MAX_DIMENSION or side % 2
                                   for side in (new_width, new_height)) or new_width * new_height > MAX_PIXELS):
                        raise ValueError("Unsupported VFG frame dimensions.")
                    timed = config.get("timedPackets") is True
                    upload_timing = config.get("uploadTiming") is True
                    hevc = config.get("losslessHevc") is True
                    detail_timing = config.get("detailTiming") is True
                    config_key = (new_width, new_height, timed, upload_timing, hevc, detail_timing)
                    if configured_size == config_key and not hevc:
                        await describe(generation)
                    else:
                        frame_bytes = await configure(new_width, new_height, generation, timed, upload_timing, hevc,
                                                      detail_timing)
                        configured_size = config_key
                    continue
                input_prefix = HEVC_INPUT.size if muxer else WORD.size
                if message.type != WSMsgType.BINARY or len(message.data) < input_prefix:
                    await socket.close(code=1003, message=b"Expected a video frame.")
                    break
                flags = WORD.unpack_from(message.data)[0]
                nv12 = bool(flags & 2)
                i420 = bool(flags & I420_INPUT)
                input_bytes = len(message.data) - input_prefix
                allowed = 3 | (I420_INPUT if detailed else 0)
                valid = not (flags & ~allowed) and not (nv12 and i420) and input_bytes == width * height * (3 if nv12 or i420 else 8) // 2
                if frame_bytes is None or not valid:
                    await socket.close(code=1003, message=b"Invalid frame configuration, format or size.")
                    break
                start = time.perf_counter()
                ingress_queue_ms = (start - received) * 1000
                with memoryview(message.data) as packet:
                    pixels[:input_bytes] = packet[input_prefix:]
                mapping_copy_ms = (time.perf_counter() - start) * 1000 if profiling else None
                if ingress_trace is not None and ingress_trace.hashes is not None and len(ingress_trace.hashes) < 24 and muxer and nv12:
                    input_pts = round(HEVC_INPUT.unpack_from(message.data)[1] * 1e6)
                    with memoryview(pixels)[:input_bytes] as mapped:
                        ingress_trace.hashes.append((input_pts, hashlib.sha256(mapped).hexdigest()))
                profile_flag = WORKER_PROFILE_FRAME if profiling and detailed else 0
                worker_request = WORD.pack(flags | (slot << 2) | profile_flag)
                count, vfg_ms, frames, encode, native_stages = await asyncio.wait_for(
                    asyncio.to_thread(exchange, worker, worker_request, stages, muxer is not None, detailed), timeout=3)
                if muxer:
                    _, pts = HEVC_INPUT.unpack_from(message.data)
                    delta = pts - previous_pts if previous_pts is not None else 0
                    previous_pts = pts
                    duration = round(delta * TIMESCALE / 2) if 0.010 <= delta <= 0.080 and count == 2 else TIMESCALE // 60
                    first_tick = muxer.time
                    fragment = muxer.fragment(frames, duration)
                    timings = (count, vfg_ms, encode[0], encode[1] if count == 2 else 0, first_tick, duration)
                ready_at = time.time_ns() / 1e6
                elapsed = (time.perf_counter() - start) * 1000
                offset = input_capacity + slot * slot_bytes
                # The other slot can be sent while the worker fills this one.
                if sending is not None:
                    await sending
                input_stages = ingress_queue_ms, mapping_copy_ms
                if muxer:
                    sending = asyncio.create_task(
                        send_hevc(fragment, timings, elapsed, ready_at, arrived_at, input_stages, native_stages))
                else:
                    sending = asyncio.create_task(
                        send_frames(offset, frame_bytes, count, elapsed, ready_at, arrived_at, vfg_ms, input_stages, native_stages))
                slot ^= 1
        except asyncio.CancelledError:
            await cancel_send()
            if not session.stopping:
                raise
            if socket.prepared and not socket.closed:
                with contextlib.suppress(ConnectionError):
                    await socket.close(code=4001, drain=False)
        except (EOFError, OSError, ValueError, TimeoutError) as error:
            await cancel_send()
            if socket.prepared and not socket.closed:
                with contextlib.suppress(ConnectionError):
                    await socket.send_json({"error": str(error) or "The NVIDIA frame worker timed out."})
        finally:
            try:
                if reading is not None:
                    reading.cancel()
                    await asyncio.gather(reading, return_exceptions=True)
                await cancel_send()
                await terminate(worker)
            finally:
                if pixels is not None:
                    pixels.close()
                if self.session is session:
                    self.session = None
                if ingress_trace is not None:
                    with contextlib.suppress(OSError):
                        ingress_trace.save(trace_dir)
        return socket


def read_native():
    header = sys.stdin.buffer.read(WORD.size)
    if not header:
        return None
    length = WORD.unpack(header)[0]
    if not 0 < length <= 4096:
        raise ValueError("Invalid native message length.")
    message = json.loads(read_exact(sys.stdin.buffer, length))
    if not isinstance(message, dict):
        raise ValueError("Invalid native message.")
    return message


def write_native(message):
    data = json.dumps(message).encode("utf-8")
    sys.stdout.buffer.write(WORD.pack(len(data)) + data)
    sys.stdout.buffer.flush()


async def native_host(backend, app):
    runner = web.AppRunner(app, access_log=None, shutdown_timeout=2)
    await runner.setup()
    try:
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = runner.addresses[0][1]
        while (message := await asyncio.to_thread(read_native)) is not None:
            try:
                result = await backend.control(message)
            except (ValueError, OSError) as error:
                result = {"error": str(error)}
            write_native({"requestId": message.get("requestId"), "port": port, **result})
    finally:
        if backend.session:
            await backend.stop(backend.session)
        await runner.cleanup()


def main():
    parser = argparse.ArgumentParser(description="Run the decoded-frame/WebGPU prototype on loopback only.")
    parser.add_argument("--worker", type=Path, default=ROOT / "build/native-player/Release/vfg-frames.exe")
    parser.add_argument("--sdk", type=Path, default=ROOT / "build/sdk-cache/nvvfx/libs")
    parser.add_argument("--native", metavar="EXTENSION_ORIGIN")
    args = parser.parse_args()
    if args.native and args.native != extension_origin() + "/":
        parser.error("Unrecognized Chrome extension origin.")
    args.worker = args.worker.resolve()
    args.sdk = args.sdk.resolve()
    if not args.worker.is_file() or not (args.sdk / "nvVFXVideoFrameGeneration.dll").is_file():
        message = "缺少 vfg-frames 或 NVIDIA VFG 运行库，请检查本机安装。"
        if args.native:
            request = read_native()
            if request:
                write_native({"requestId": request.get("requestId"), "error": message})
            return
        parser.error(message)
    backend = Backend(args)
    app = web.Application(client_max_size=4096)
    app.router.add_get("/frames", backend.stream)
    if args.native:
        asyncio.run(native_host(backend, app))
        return
    app.router.add_post("/ticket", backend.authorize)
    app.router.add_get("/", lambda _request: web.FileResponse(ROOT / "tools/webgpu-video.html"))
    app.router.add_get("/fixture.mp4", lambda _request: web.FileResponse(ROOT / "build/webgpu-720p30-sdr.mp4"))
    print(f"Page: http://127.0.0.1:8770/\nToken: {backend.token}", flush=True)
    web.run_app(app, host="127.0.0.1", port=8770, access_log=None, print=None)


if __name__ == "__main__":
    main()
