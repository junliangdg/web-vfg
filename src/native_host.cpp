#include <boost/beast.hpp>
#include <boost/json/src.hpp>
#include <boost/asio/thread_pool.hpp>

#include "frame_limits.h"
#include "frame_worker.h"

#include <bcrypt.h>
#include <wincrypt.h>

#include <cmath>
#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <fstream>
#include <future>
#include <io.h>
#include <optional>
#include <queue>
#include <stdexcept>
#include <thread>

namespace {
namespace asio = boost::asio;
namespace beast = boost::beast;
namespace http = beast::http;
namespace ws = beast::websocket;
namespace json = boost::json;
using asio::ip::tcp;
using Clock = std::chrono::steady_clock;
using namespace std::chrono_literals;

constexpr std::size_t maxPacket = maxRgbaFrameBytes + 16;
constexpr std::size_t socketReadChunk = 256 * 1024;
constexpr std::size_t inputHeaderSize = 12;
constexpr std::size_t outputHeaderSize = 56;

double since(Clock::time_point time) {
    return std::chrono::duration<double, std::milli>(Clock::now() - time).count();
}

double epoch() {
    return std::chrono::duration<double, std::milli>(std::chrono::system_clock::now().time_since_epoch()).count();
}

template<typename T>
T load(std::span<const std::uint8_t> bytes, std::size_t offset) {
    T result;
    std::memcpy(&result, bytes.data() + offset, sizeof(T));
    return result;
}

template<typename T>
void store(FrameBytes& bytes, std::size_t offset, T value) {
    std::memcpy(bytes.data() + offset, &value, sizeof(T));
}

json::object parseObject(std::string_view text) {
    auto data = json::parse(text, {}, {.max_depth = 8});
    if (!data.is_object()) throw std::runtime_error("Expected a JSON object.");
    return std::move(data.as_object());
}

std::string_view string(const json::object& object, std::string_view key) {
    const auto value = object.if_contains(key);
    return value && value->is_string() ? std::string_view(value->as_string()) : std::string_view{};
}

std::int64_t integer(const json::object& object, std::string_view key) {
    const auto value = object.if_contains(key);
    return value && value->is_int64() ? value->as_int64() : 0;
}

bool pageOrigin(std::string_view origin) {
    if (origin.starts_with("https://")) origin.remove_prefix(8);
    else if (origin.starts_with("http://")) origin.remove_prefix(7);
    else return false;
    if (origin.empty() || origin.size() > 512) return false;
    return origin.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-:[]_") ==
        std::string_view::npos && origin.front() != ':';
}

bool sameTicket(std::string_view first, std::string_view second) {
    if (first.size() != second.size()) return false;
    volatile unsigned difference = 0;
    for (std::size_t index = 0; index < first.size(); ++index)
        difference = difference | (first[index] ^ second[index]);
    return difference == 0;
}

std::string base64(const FrameBytes& bytes) {
    const DWORD flags = CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF;
    DWORD length{};
    if (!CryptBinaryToStringA(bytes.data(), static_cast<DWORD>(bytes.size()), flags, nullptr, &length))
        throw std::runtime_error("Unable to encode the HEVC initialization segment.");
    std::string result(length, '\0');
    if (!CryptBinaryToStringA(bytes.data(), static_cast<DWORD>(bytes.size()), flags, result.data(), &length))
        throw std::runtime_error("Unable to encode the HEVC initialization segment.");
    result.resize(length);
    return result;
}

std::string pixelDigest(std::span<const std::uint8_t> pixels) {
    BCRYPT_ALG_HANDLE algorithm{};
    if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0)
        throw std::runtime_error("Unable to initialize the NV12 diagnostic hash.");
    std::array<unsigned char, 32> digest;
    const auto status = BCryptHash(algorithm, nullptr, 0,
        const_cast<PUCHAR>(pixels.data()), static_cast<ULONG>(pixels.size()),
        digest.data(), static_cast<ULONG>(digest.size()));
    BCryptCloseAlgorithmProvider(algorithm, 0);
    if (status < 0) throw std::runtime_error("Unable to hash the NV12 diagnostic frame.");
    constexpr std::string_view hex = "0123456789abcdef";
    std::string result;
    result.reserve(digest.size() * 2);
    for (const auto byte : digest) {
        result.push_back(hex[byte >> 4]);
        result.push_back(hex[byte & 15]);
    }
    return result;
}

struct Input {
    beast::flat_buffer buffer{maxPacket};
    bool text{};
    double arrived{};
    Clock::time_point received;
    Clock::time_point readArmed, firstChunk, lastChunk;
    std::size_t readChunks{};
    double longestReadGap{};
    json::array readGaps;
};

struct Output {
    std::string text;
    FrameBytes bytes;
    bool profile{};
    json::array stages;
    json::array ingress;
};

class FrameProcessor {
public:
    explicit FrameProcessor(const std::filesystem::path& root) : root_(root) {
        wchar_t* trace{};
        if (_wdupenv_s(&trace, nullptr, L"WEBVFG_INGRESS_TRACE") == 0 && trace) {
            trace_ = std::filesystem::path(trace) / ("ingress-" + randomHex() + ".json");
            std::free(trace);
            wchar_t* hash{};
            _wdupenv_s(&hash, nullptr, L"WEBVFG_INGRESS_HASH");
            hashPixels_ = hash && *hash;
            std::free(hash);
        }
    }

    ~FrameProcessor() {
        if (trace_.empty()) return;
        try {
            std::ofstream output(trace_);
            output << json::serialize(json::object{{"hashes", std::move(hashes_)}});
        } catch (...) {}
    }

    void cancel() { worker_.cancel(); }

    template<typename Acknowledge>
    Output process(const Input& input, Acknowledge acknowledge) {
        const auto buffer = input.buffer.data();
        const auto data = static_cast<const std::uint8_t*>(buffer.data());
        if (input.text) {
            if (buffer.size() > 256) throw std::runtime_error("Invalid frame configuration.");
            return configure({reinterpret_cast<const char*>(data), buffer.size()});
        }
        if (!muxer_ || buffer.size() < inputHeaderSize)
            throw std::runtime_error("Expected a configured video frame.");
        const std::span packet{data, buffer.size()};
        const auto flags = load<std::uint32_t>(packet, 0);
        const auto pts = load<double>(packet, 4);
        const bool nv12 = (flags & 2) != 0;
        const bool i420 = (flags & 8) != 0;
        const auto pixels = packet.subspan(inputHeaderSize);
        if ((flags & ~11U) || (nv12 && i420) || !std::isfinite(pts) || std::abs(pts) > 1e9 ||
            pixels.size() != pixelCount_ * (nv12 || i420 ? 3 : 8) / 2)
            throw std::runtime_error("Invalid video frame format or size.");

        const auto start = Clock::now();
        worker_.copyPixels(pixels);
        const auto copied = since(start);
        const auto admitted = epoch();
        acknowledge(pts);
        if (hashPixels_ && nv12 && hashes_.size() < 24)
            hashes_.push_back(json::array{std::llround(pts * 1e6), pixelDigest(worker_.pixels(pixels.size()))});

        const auto result = worker_.enhance(flags | (profiling_ ? 16U : 0U));
        const auto count = static_cast<std::uint32_t>(result.frames.size());
        const auto delta = previousPts_ ? pts - *previousPts_ : 0;
        previousPts_ = pts;
        const auto duration = count == 2 && delta >= .010 && delta <= .080 ?
            static_cast<std::uint32_t>(std::lround(delta * FrameMp4::timescale / 2)) : FrameMp4::timescale / 60;
        const auto tick = static_cast<std::uint32_t>(muxer_->time());
        Output output;
        output.bytes = muxer_->fragment(result.frames, duration, outputHeaderSize);
        store(output.bytes, 0, static_cast<float>(since(start)));
        store(output.bytes, 4, epoch());
        store(output.bytes, 20, input.arrived);
        store(output.bytes, 32, count);
        store(output.bytes, 36, result.timings[0]);
        store(output.bytes, 40, result.encode[0]);
        store(output.bytes, 44, result.encode[1]);
        store(output.bytes, 48, tick);
        store(output.bytes, 52, duration);
        output.profile = profiling_;
        if (profiling_) {
            output.stages = {0, 0, result.timings[0],
                std::chrono::duration<double, std::milli>(start - input.received).count()};
            for (std::size_t index = 1; index < result.timings.size(); ++index) {
                const auto value = result.timings[index];
                output.stages.push_back(value >= 0 ? json::value(value) : json::value(nullptr));
            }
            output.stages.push_back(copied);
            if (input.readChunks) {
                const auto readSpan = std::chrono::duration<double, std::milli>(input.received - input.firstChunk).count();
                const auto armedBeforeLast = std::chrono::duration<double, std::milli>(input.received - input.readArmed).count();
                output.stages.push_back(json::object{{"readChunks", input.readChunks}, {"readSpanMs", readSpan},
                    {"armedBeforeLastMs", armedBeforeLast}, {"maxChunkGapMs", input.longestReadGap},
                    {"gaps", input.readGaps}});
            }
            output.ingress = {pts, input.arrived, admitted};
        }
        return output;
    }

private:
    Output configure(std::string_view message) {
        const auto config = parseObject(message);
        if (string(config, "type") == "profile") {
            const auto enabled = config.if_contains("enabled");
            if (!enabled || !enabled->is_bool()) throw std::runtime_error("Invalid profiling configuration.");
            profiling_ = enabled->as_bool();
            return {};
        }
        const auto width = integer(config, "width");
        const auto height = integer(config, "height");
        const auto generation = integer(config, "generation");
        if (string(config, "type") != "configure" || width < 2 || height < 2 ||
            std::max(width, height) > maxLongEdge || std::min(width, height) > maxShortEdge ||
            width % 2 || height % 2 || generation < 1 || generation > INT32_MAX)
            throw std::runtime_error("Unsupported VFG frame dimensions.");
        auto sequence = worker_.start(root_, static_cast<unsigned>(width), static_cast<unsigned>(height));
        muxer_.emplace(static_cast<unsigned>(width), static_cast<unsigned>(height), sequence);
        pixelCount_ = static_cast<std::size_t>(width * height);
        previousPts_.reset();
        Output output;
        output.text = json::serialize(json::object{
            {"inputWidth", width}, {"inputHeight", height}, {"width", width}, {"height", height},
            {"generation", generation}, {"pixelFormat", "hevc-lossless"}, {"nv12", true},
            {"i420Input", true}, {"timedPackets", true}, {"uploadTiming", true},
            {"returnDiagnostics", true}, {"asyncUplink", true},
            {"mime", muxer_->mime}, {"init", base64(muxer_->initialization)}
        });
        return output;
    }

    const std::filesystem::path root_;
    std::filesystem::path trace_;
    FrameWorker worker_;
    std::optional<FrameMp4> muxer_;
    std::optional<double> previousPts_;
    std::size_t pixelCount_{};
    bool profiling_{};
    bool hashPixels_{};
    json::array hashes_;
};

class Connection : public std::enable_shared_from_this<Connection> {
public:
    Connection(beast::tcp_stream stream, asio::thread_pool& workers,
               const std::filesystem::path& root, std::function<void(bool)> closed)
        : socket_(std::move(stream)), deadline_(socket_.get_executor()), workers_(workers),
          processor_(root), closed_(std::move(closed)) {}

    void start(http::request<http::empty_body> request) {
        beast::get_lowest_layer(socket_).expires_never();
        auto& tcpSocket = beast::get_lowest_layer(socket_).socket();
        beast::error_code ignored;
        tcpSocket.set_option(tcp::no_delay(true), ignored);
        tcpSocket.set_option(asio::socket_base::receive_buffer_size(4 * 1024 * 1024), ignored);
        tcpSocket.set_option(asio::socket_base::send_buffer_size(2 * 1024 * 1024), ignored);
        socket_.set_option(ws::stream_base::timeout{4s, 30s, true});
        socket_.read_message_max(maxPacket);
        socket_.auto_fragment(false);
        socket_.async_accept(request, [self = shared_from_this()](beast::error_code error) {
            if (error) self->close();
            else self->read();
        });
    }

    void close() {
        if (closedFlag_) return;
        const auto self = shared_from_this();
        closedFlag_ = true;
        deadline_.cancel();
        beast::error_code ignored;
        beast::get_lowest_layer(socket_).socket().close(ignored);
        processor_.cancel();
        closed_(claimed_);
    }

    bool claimed() const { return claimed_; }

private:
    void read() {
        if (closedFlag_ || failing_ || reading_ || pending_) return;
        auto input = std::move(spare_);
        if (!input) input = std::make_shared<Input>();
        if (traceSocketReads_) {
            input->readArmed = Clock::now();
            input->readChunks = 0;
            input->longestReadGap = 0;
            input->readGaps.clear();
        }
        reading_ = true;
        readChunk(input);
    }

    void readChunk(const std::shared_ptr<Input>& input) {
        if (input->buffer.size() == maxPacket) return close();
        const auto chunk = input->buffer.prepare(std::min(socketReadChunk, maxPacket - input->buffer.size()));
        socket_.async_read_some(chunk, [self = shared_from_this(), input](beast::error_code error, std::size_t size) {
            if (self->closedFlag_ || self->failing_) return;
            if (error) return self->close();
            input->buffer.commit(size);
            if (self->traceSocketReads_ && size) {
                const auto completed = Clock::now();
                if (input->readChunks++ == 0) input->firstChunk = completed;
                else {
                    const auto gap = std::chrono::duration<double, std::milli>(completed - input->lastChunk).count();
                    input->longestReadGap = std::max(input->longestReadGap, gap);
                    if (gap >= 2 && input->readGaps.size() < 32) {
                        const auto offset = std::chrono::duration<double, std::milli>(completed - input->firstChunk).count();
                        input->readGaps.emplace_back(json::array{offset, gap, input->buffer.size() - size, input->buffer.size()});
                    }
                }
                input->lastChunk = completed;
            }
            if (!self->socket_.is_message_done()) return self->readChunk(input);
            self->reading_ = false;
            self->claimed_ = true;
            input->received = Clock::now();
            input->arrived = epoch();
            input->text = self->socket_.got_text();
            self->pending_ = input;
            self->dispatch();
        });
    }

    void dispatch() {
        // Keep at most one complete waiting input and one frame group in the worker.
        if (closedFlag_ || failing_ || processing_ || !pending_ || outgoing_.size() >= 2) return;
        auto input = std::move(pending_);
        processing_ = true;
        deadline_.expires_after(input->text ? 18s : 3s);
        const auto self = shared_from_this();
        deadline_.async_wait([self](beast::error_code error) {
            if (!error) self->fail("The NVIDIA frame worker timed out.");
        });
        asio::post(workers_, [self, input] {
            Output output;
            std::string error;
            try {
                output = self->processor_.process(*input, [self](double pts) {
                    // Admission releases Chrome's upload credit before waiting for the VFG result.
                    asio::post(self->socket_.get_executor(), [self, pts] {
                        if (!self->closedFlag_ && !self->failing_) self->sendJson({{"accepted", pts}});
                    });
                });
            } catch (const std::exception& failure) {
                error = failure.what();
            }
            input->buffer.consume(input->buffer.size());
            asio::post(self->socket_.get_executor(),
                [self, input, output = std::move(output), error = std::move(error)]() mutable {
                    if (self->closedFlag_ || self->failing_) return;
                    self->deadline_.cancel();
                    self->processing_ = false;
                    if (!error.empty()) return self->fail(error);
                    self->spare_ = input;
                    if (!output.text.empty() || !output.bytes.empty()) self->send(std::move(output));
                    self->dispatch();
                    self->read();
                });
        });
        read();
    }

    void sendJson(json::object message) {
        Output output;
        output.text = json::serialize(message);
        send(std::move(output));
    }

    void send(Output output) {
        outgoing_.push(std::make_shared<Output>(std::move(output)));
        if (!writing_) write();
    }

    void write() {
        if (closedFlag_ || writing_ || outgoing_.empty()) return;
        const auto output = outgoing_.front();
        const bool binary = !output->bytes.empty();
        socket_.binary(binary);
        if (output->profile) {
            if (++packetId_ == 0) ++packetId_;
            store(output->bytes, 12, epoch());
            store(output->bytes, 28, packetId_);
            output->stages[0] = packetId_;
        }
        const auto start = Clock::now();
        writing_ = true;
        const auto data = binary ? asio::buffer(output->bytes) : asio::buffer(output->text);
        socket_.async_write(data, [self = shared_from_this(), output, start](beast::error_code error, std::size_t) {
            self->writing_ = false;
            if (self->closedFlag_) return;
            if (error) return self->close();
            self->outgoing_.pop();
            if (output->profile) {
                output->stages[1] = since(start);
                self->sendTrace_.push_back(std::move(output->stages));
                self->ingress_.push_back(std::move(output->ingress));
                if (self->sendTrace_.size() == 12 && !self->failing_) {
                    self->sendJson({{"sendTrace", std::move(self->sendTrace_)},
                                    {"ingress", std::move(self->ingress_)}});
                    self->sendTrace_.clear();
                    self->ingress_.clear();
                }
            }
            if (self->outgoing_.empty() && self->failing_) return self->close();
            self->write();
            self->dispatch();
        });
    }

    void fail(std::string_view error) {
        if (closedFlag_ || failing_) return;
        failing_ = true;
        processor_.cancel();
        // Bound shutdown even if Chrome has stopped reading the socket.
        deadline_.expires_after(2s);
        deadline_.async_wait([self = shared_from_this()](beast::error_code waitError) {
            if (!waitError) self->close();
        });
        sendJson({{"error", error}});
    }

    ws::stream<beast::tcp_stream, false> socket_;
    asio::steady_timer deadline_;
    asio::thread_pool& workers_;
    FrameProcessor processor_;
    std::function<void(bool)> closed_;
    std::shared_ptr<Input> pending_;
    std::shared_ptr<Input> spare_;
    std::queue<std::shared_ptr<Output>> outgoing_;
    json::array sendTrace_;
    json::array ingress_;
    std::uint32_t packetId_{};
    bool closedFlag_{};
    bool claimed_{};
    bool failing_{};
    bool processing_{};
    bool reading_{};
    bool writing_{};
    const bool traceSocketReads_ = GetEnvironmentVariableW(L"WEBVFG_UPLINK_TRACE_SOCKET_READS", nullptr, 0) != 0;
};

class Host {
public:
    Host(std::filesystem::path root, std::string extension)
        : root_(std::move(root)), extension_(std::move(extension)),
          listener_(io_, {asio::ip::address_v4::loopback(), 0}), port_(listener_.local_endpoint().port()) {
        accept();
        thread_ = std::thread([this] { io_.run(); });
    }

    ~Host() {
        onNetwork([this] {
            listener_.close();
            stopSession();
        });
        workers_.join();
        io_.stop();
        thread_.join();
    }

    json::object command(const json::object& message) {
        return onNetwork([this, &message] {
            json::object reply;
            try {
                reply = control(message);
            } catch (const std::exception& error) {
                reply = {{"error", error.what()}};
            }
            const auto requestId = message.if_contains("requestId");
            reply["requestId"] = requestId ? *requestId : json::value(nullptr);
            reply["port"] = port_;
            return reply;
        });
    }

private:
    template<typename F>
    std::invoke_result_t<F> onNetwork(F operation) {
        std::packaged_task<std::invoke_result_t<F>()> task(std::move(operation));
        auto result = task.get_future();
        asio::post(io_, std::move(task));
        return result.get();
    }

    struct Session {
        std::string id, ticket, directTicket, owner, origin;
        Clock::time_point expiry;
        std::shared_ptr<Connection> connection;
    };

    void expire() {
        if (session_ && !session_->connection && Clock::now() >= session_->expiry) session_.reset();
    }

    void stopSession() {
        if (!session_) return;
        auto connection = std::move(session_->connection);
        session_.reset();
        if (connection) connection->close();
    }

    json::object status() const {
        if (!session_) return {{"state", "idle"}};
        return {{"state", session_->connection ? "running" : "starting"},
                {"sessionId", session_->id}, {"owner", session_->owner}};
    }

    json::object connectionDetails() const {
        auto reply = status();
        reply["ticket"] = session_->ticket;
        reply["directTicket"] = session_->directTicket;
        return reply;
    }

    json::object control(const json::object& message) {
        expire();
        const auto action = string(message, "action");
        if (action == "status") return status();
        if (action == "stop") {
            if (session_ && session_->id == string(message, "sessionId")) stopSession();
            return status();
        }
        if (action != "start") throw std::runtime_error("Invalid native command.");
        const auto origin = string(message, "origin");
        const auto owner = string(message, "owner");
        if (!pageOrigin(origin) || owner.empty() || owner.size() > 128)
            throw std::runtime_error("Invalid video document.");
        if (session_) {
            if (!session_->connection && session_->owner == owner && session_->origin == origin)
                return connectionDetails();
            if (session_->id != string(message, "replaceSessionId")) {
                auto reply = status();
                reply["busy"] = true;
                return reply;
            }
            stopSession();
        }
        session_ = Session{randomHex(), randomHex(), randomHex(), std::string(owner), std::string(origin),
                           Clock::now() + 12s, {}};
        return connectionDetails();
    }

    struct Upgrade {
        explicit Upgrade(tcp::socket socket) : stream(std::move(socket)) { parser.header_limit(4096); }
        beast::tcp_stream stream;
        beast::flat_buffer buffer{4096};
        http::request_parser<http::empty_body> parser;
    };

    void accept() {
        listener_.async_accept([this](beast::error_code error, tcp::socket socket) {
            if (!listener_.is_open()) return;
            if (!error && handshakes_ < 16) {
                ++handshakes_;
                auto upgrade = std::make_shared<Upgrade>(std::move(socket));
                upgrade->stream.expires_after(4s);
                http::async_read(upgrade->stream, upgrade->buffer, upgrade->parser,
                    [this, upgrade](beast::error_code readError, std::size_t) {
                        --handshakes_;
                        if (!readError && listener_.is_open()) upgradeSocket(upgrade);
                    });
            }
            accept();
        });
    }

    void upgradeSocket(const std::shared_ptr<Upgrade>& upgrade) {
        expire();
        auto request = upgrade->parser.release();
        auto target = std::string_view(request.target());
        constexpr std::string_view prefix = "/frames?ticket=";
        if (session_ && Clock::now() < session_->expiry && ws::is_upgrade(request) && target.starts_with(prefix)) {
            const auto ticket = target.substr(prefix.size());
            const auto origin = request[http::field::origin];
            const auto relay = origin == extension_ && sameTicket(ticket, session_->ticket);
            const auto direct = !session_->connection && origin == session_->origin && !session_->directTicket.empty() &&
                sameTicket(ticket, session_->directTicket);
            if (direct || (relay && (!session_->connection || !session_->connection->claimed()))) {
                if (auto idle = std::move(session_->connection)) idle->close();
                session_->directTicket.clear();
                const auto id = session_->id;
                session_->connection = std::make_shared<Connection>(std::move(upgrade->stream), workers_, root_,
                    [this, id](bool claimed) {
                        if (session_ && session_->id == id && session_->connection) {
                            if (claimed) session_.reset();
                            else session_->connection.reset();
                        }
                    });
                session_->connection->start(std::move(request));
                return;
            }
        }
        auto reply = std::make_shared<http::response<http::empty_body>>(http::status::forbidden, request.version());
        reply->keep_alive(false);
        reply->prepare_payload();
        http::async_write(upgrade->stream, *reply,
            [upgrade, reply](beast::error_code, std::size_t) {});
    }

    const std::filesystem::path root_;
    const std::string extension_;
    asio::io_context io_{1};
    asio::executor_work_guard<asio::io_context::executor_type> work_{asio::make_work_guard(io_)};
    asio::thread_pool workers_{1};
    tcp::acceptor listener_;
    const unsigned port_;
    std::optional<Session> session_;
    unsigned handshakes_{};
    std::thread thread_;
};

std::optional<json::object> readNative() {
    std::uint32_t length{};
    const auto count = std::fread(&length, 1, sizeof(length), stdin);
    if (count == 0 && std::feof(stdin)) return std::nullopt;
    if (count != sizeof(length) || length < 1 || length > 4096)
        throw std::runtime_error("Invalid native message length.");
    std::string data(length, '\0');
    if (std::fread(data.data(), 1, length, stdin) != length)
        throw std::runtime_error("Incomplete native message.");
    return parseObject(data);
}

bool writeNative(const json::object& message) {
    const auto data = json::serialize(message);
    const auto length = static_cast<std::uint32_t>(data.size());
    return std::fwrite(&length, sizeof(length), 1, stdout) == 1 &&
        std::fwrite(data.data(), 1, length, stdout) == length && std::fflush(stdout) == 0;
}
}

int wmain(int argc, wchar_t** argv) {
    try {
        if (argc < 2) return 1;
        std::vector<wchar_t> executable(32768);
        const auto length = GetModuleFileNameW(nullptr, executable.data(), static_cast<DWORD>(executable.size()));
        if (!length || length >= executable.size()) return 1;
        auto config = std::filesystem::path(executable.data());
        config.replace_extension(L".txt");
        std::ifstream file(config);
        std::string directory, origin;
        if (!std::getline(file, directory) || !std::getline(file, origin) ||
            !origin.starts_with("chrome-extension://") || origin.size() != 51 ||
            origin.substr(19).find_first_not_of("abcdefghijklmnop") != std::string::npos ||
            std::wstring(origin.begin(), origin.end()) + L"/" != argv[1]) return 1;
        const std::filesystem::path root(std::u8string(directory.begin(), directory.end()));

        _setmode(_fileno(stdin), _O_BINARY);
        _setmode(_fileno(stdout), _O_BINARY);
        if (!std::filesystem::is_regular_file(root / L"build/native-player/Release/vfg-frames.exe") ||
            !std::filesystem::is_regular_file(root / L"build/sdk-cache/nvvfx/libs/nvVFXVideoFrameGeneration.dll")) {
            if (const auto message = readNative()) {
                const auto id = message->if_contains("requestId");
                writeNative({{"requestId", id ? *id : json::value(nullptr)},
                             {"error", "缺少 vfg-frames 或 NVIDIA VFG 运行库，请检查本机安装。"}});
            }
            return 1;
        }
        Host host(root, origin);
        while (const auto message = readNative()) {
            if (!writeNative(host.command(*message))) break;
        }
        return 0;
    } catch (const std::exception& error) {
        std::fprintf(stderr, "Web VFG: %s\n", error.what());
        return 1;
    }
}
