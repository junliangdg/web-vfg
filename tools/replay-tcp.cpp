// Windows-only Node diagnostic for the loopback sockets in measure-frame-stages.mjs.
#include <winsock2.h>
#include <ws2tcpip.h>
#include <mstcpip.h>
#include <node_api.h>
#include <uv.h>
#include <thread>
#include <vector>

namespace {
struct Sample {
    double startMs, endMs, bytesIn, available, bytesOut, inFlight, retransmitted;
};

bool tcpInfo(SOCKET socket, TCP_INFO_v1& info) {
    DWORD version = 1, size{};
    return WSAIoctl(socket, SIO_TCP_INFO, &version, sizeof(version), &info, sizeof(info), &size, nullptr, nullptr) == 0;
}

struct Monitor {
    uint32_t upPort{}, downPort{};
    SOCKET up = INVALID_SOCKET, down = INVALID_SOCKET;
    std::vector<Sample> samples;
    std::jthread thread;

    void stop() {
        thread.request_stop();
        if (thread.joinable()) thread.join();
    }

    void collect(std::stop_token stop) {
        HANDLE timer = CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS);
        if (!timer) return;
        LARGE_INTEGER interval{};
        interval.QuadPart = -4000;
        while (samples.size() < 200000) {
            // Include a final sample after the last WebSocket message callback.
            const bool last = stop.stop_requested();
            const auto before = uv_hrtime();
            TCP_INFO_v1 sent{}, received{};
            u_long queued{};
            if (upPort && !tcpInfo(up, sent)) break;
            if (downPort && (!tcpInfo(down, received) || ioctlsocket(down, FIONREAD, &queued))) break;
            samples.push_back({before / 1e6, uv_hrtime() / 1e6, double(received.BytesIn), double(queued),
                               double(sent.BytesOut), double(sent.BytesInFlight), double(sent.BytesRetrans)});
            if (last || !SetWaitableTimer(timer, &interval, 0, nullptr, nullptr, FALSE)) break;
            if (WaitForSingleObject(timer, 100) != WAIT_OBJECT_0) break;
        }
        CloseHandle(timer);
    }
};

void findSocket(uv_handle_t* handle, void* arg) {
    if (handle->type != UV_TCP || uv_is_closing(handle)) return;
    auto& monitor = *static_cast<Monitor*>(arg);
    sockaddr_in peer{};
    int length = sizeof(peer);
    uv_os_fd_t fd{};
    if (uv_tcp_getpeername(reinterpret_cast<uv_tcp_t*>(handle), reinterpret_cast<sockaddr*>(&peer), &length) ||
        peer.sin_family != AF_INET || ntohl(peer.sin_addr.s_addr) != INADDR_LOOPBACK || uv_fileno(handle, &fd)) return;
    const auto port = ntohs(peer.sin_port);
    if (port == monitor.upPort) monitor.up = reinterpret_cast<SOCKET>(fd);
    if (port == monitor.downPort) monitor.down = reinterpret_cast<SOCKET>(fd);
}

napi_value start(napi_env env, napi_callback_info info) {
    napi_value args[3];
    size_t count = 3;
    void* context{};
    napi_get_cb_info(env, info, &count, args, nullptr, &context);
    auto& monitor = *static_cast<Monitor*>(context);
    uv_loop_t* loop{};
    if (count != 3 || monitor.thread.joinable() || napi_get_uv_event_loop(env, &loop) != napi_ok ||
        napi_get_value_uint32(env, args[0], &monitor.upPort) != napi_ok ||
        napi_get_value_uint32(env, args[1], &monitor.downPort) != napi_ok) {
        napi_throw_error(env, nullptr, "Expected two replay ports and an idle monitor");
        return nullptr;
    }
    monitor.up = monitor.down = INVALID_SOCKET;
    uv_walk(loop, findSocket, &monitor);
    TCP_INFO_v1 test{};
    // A separate receiver owns its own libuv loop. Port zero omits the other loop's socket.
    if ((!monitor.upPort && !monitor.downPort) || (monitor.upPort && !tcpInfo(monitor.up, test)) ||
        (monitor.downPort && !tcpInfo(monitor.down, test))) {
        napi_throw_error(env, nullptr, "TCP_INFO_v1 unavailable on the replay sockets");
        return nullptr;
    }
    bool largeWindow{};
    napi_get_value_bool(env, args[2], &largeWindow);
    int window = 8 * 1024 * 1024;
    if (largeWindow && setsockopt(monitor.down, SOL_SOCKET, SO_RCVBUF,
                                  reinterpret_cast<const char*>(&window), sizeof(window))) {
        napi_throw_error(env, nullptr, "Unable to set the replay receive buffer");
        return nullptr;
    }
    monitor.samples.clear();
    monitor.samples.reserve(200000);
    monitor.thread = std::jthread([&monitor](std::stop_token stop) { monitor.collect(stop); });
    return nullptr;
}

napi_value finish(napi_env env, napi_callback_info info) {
    void* context{};
    napi_get_cb_info(env, info, nullptr, nullptr, nullptr, &context);
    auto& monitor = *static_cast<Monitor*>(context);
    monitor.stop();
    napi_value buffer{};
    static_assert(sizeof(Sample) == 7 * sizeof(double));
    napi_create_buffer_copy(env, monitor.samples.size() * sizeof(Sample), monitor.samples.data(), nullptr, &buffer);
    return buffer;
}
}

NAPI_MODULE_INIT() {
    auto* monitor = new Monitor;
    napi_add_env_cleanup_hook(env, [](void* ptr) { delete static_cast<Monitor*>(ptr); }, monitor);
    napi_property_descriptor methods[]{
        {"start", nullptr, start, nullptr, nullptr, nullptr, napi_default, monitor},
        {"finish", nullptr, finish, nullptr, nullptr, nullptr, napi_default, monitor}
    };
    napi_define_properties(env, exports, 2, methods);
    return exports;
}
