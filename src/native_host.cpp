#include <boost/beast.hpp>
#include <boost/json/src.hpp>
#include <boost/asio/thread_pool.hpp>

#include "frame_limits.h"
#include "frame_worker.h"

#include <bcrypt.h>
#include <wincrypt.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <fstream>
#include <functional>
#include <future>
#include <io.h>
#include <optional>
#include <queue>
#include <stdexcept>
#include <thread>
#include <vector>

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
constexpr std::size_t inputQueueLimit = 4;
constexpr std::size_t inputHeaderSize = 12;
constexpr std::size_t outputHeaderSize = 56;
constexpr std::size_t handshakeHeaderLimit = 64 * 1024;
constexpr std::string_view uploadPrefix = "/frames?ticket=";
constexpr std::string_view outputPrefix = "/output?ticket=";

class HostError : public std::runtime_error {
public:
    HostError(std::string_view code, const char* diagnostic) : std::runtime_error(diagnostic), code(code) {}
    const std::string_view code;
};

json::object errorReply(std::string_view code, std::string_view diagnostic) {
    return {{"errorCode", code}, {"error", diagnostic}};
}

double milliseconds(Clock::duration duration) {
    return std::chrono::duration<double, std::milli>(duration).count();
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

struct FrameSize {
    unsigned width{}, height{};
    bool operator==(const FrameSize&) const = default;
};

std::optional<FrameSize> frameSize(const json::object& message) {
    const auto width = integer(message, "width"), height = integer(message, "height");
    if (width < 2 || height < 2 || width % 2 || height % 2 ||
        std::max(width, height) > maxLongEdge || std::min(width, height) > maxShortEdge) return {};
    return FrameSize{static_cast<unsigned>(width), static_cast<unsigned>(height)};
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

tcp::acceptor listenForChrome(asio::io_context& context) {
    // Chromium's default restricted ports in the Windows dynamic TCP range (1024 and up).
    constexpr std::array restrictedPorts{1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566,
        6665, 6666, 6667, 6668, 6669, 6697, 10080};
    std::vector<tcp::acceptor> restrictedListeners;
    for (std::size_t attempt = 0; attempt <= restrictedPorts.size(); ++attempt) {
        tcp::acceptor candidate(context, {asio::ip::address_v4::loopback(), 0});
        if (!std::binary_search(restrictedPorts.begin(), restrictedPorts.end(), candidate.local_endpoint().port()))
            return candidate;
        // Keep rejected ports reserved until bind selects a different one.
        restrictedListeners.push_back(std::move(candidate));
    }
    throw std::runtime_error("Unable to allocate a Chrome-compatible loopback port.");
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
        throw std::runtime_error("Unable to initialize the YUV diagnostic hash.");
    std::array<unsigned char, 32> digest;
    const auto status = BCryptHash(algorithm, nullptr, 0,
        const_cast<PUCHAR>(pixels.data()), static_cast<ULONG>(pixels.size()),
        digest.data(), static_cast<ULONG>(digest.size()));
    BCryptCloseAlgorithmProvider(algorithm, 0);
    if (status < 0) throw std::runtime_error("Unable to hash the YUV diagnostic frame.");
    constexpr std::string_view hex = "0123456789abcdef";
    std::string result;
    result.reserve(digest.size() * 2);
    for (const auto byte : digest) {
        result.push_back(hex[byte >> 4]);
        result.push_back(hex[byte & 15]);
    }
    return result;
}

struct AdmittedFrame {
    std::uint32_t slot, flags;
    double pts;
    std::size_t pixelBytes;
    Clock::time_point copyStart, copiedAt;
    double admitted;
};

struct Input {
    beast::flat_buffer buffer{maxPacket};
    bool text{};
    std::optional<AdmittedFrame> frame;
    double arrived{};
    Clock::time_point received;
    Clock::time_point readArmed, firstChunk, lastChunk;
    std::size_t readChunks{}, queueDepth{};
    double longestReadGap{};
    json::array readGaps;
    json::array previousRead, readStalls;
};

struct EncodedFrame {
    FrameWorker::Result result;
    Clock::time_point ready;
    std::uint32_t outputSlot;
};

struct Output {
    std::string text;
    FrameBytes bytes;
    bool profile{};
    Clock::time_point queued;
    std::size_t queueDepth{};
    json::array stages;
    json::array ingress;
};

struct PreparedWorker {
    explicit PreparedWorker(FrameSize dimensions = {}) : size(dimensions) {}

    FrameSize size;
    FrameWorker worker;
    // Initialization and later configuration both run on the same worker executor.
    FrameBytes sequence;
};

class FrameProcessor {
public:
    FrameProcessor(const std::filesystem::path& root, std::shared_ptr<PreparedWorker> prepared)
        : root_(root), startup_(prepared ? std::move(prepared) : std::make_shared<PreparedWorker>()), worker_(startup_->worker) {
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

    AdmittedFrame admit(const Input& input, std::uint32_t slot) {
        const auto buffer = input.buffer.data();
        const auto data = static_cast<const std::uint8_t*>(buffer.data());
        if (!pixelCount_ || buffer.size() < inputHeaderSize)
            throw HostError("invalid_frame", "Expected a configured video frame.");
        const std::span packet{data, buffer.size()};
        const auto flags = load<std::uint32_t>(packet, 0);
        const auto pts = load<double>(packet, 4);
        const bool nv12 = (flags & nv12Input) != 0;
        const bool i420 = (flags & i420Input) != 0;
        const auto pixels = packet.subspan(inputHeaderSize);
        if (!validInputFlags(flags) || !std::isfinite(pts) || std::abs(pts) > 1e9 ||
            pixels.size() != pixelCount_ * (nv12 || i420 ? 3 : 8) / 2)
            throw HostError("invalid_frame", "Invalid video frame format or size.");

        const auto copyStart = Clock::now();
        worker_.copyPixels(slot, pixels);
        return {slot, flags, pts, pixels.size(), copyStart, Clock::now(), epoch()};
    }

    EncodedFrame encode(const Input& input, std::uint32_t outputSlot, std::uint32_t group,
                        const std::function<void()>& inputConsumed) {
        const auto& frame = *input.frame;
        if (hashPixels_ && (frame.flags & (nv12Input | i420Input)) && hashes_.size() < 24)
            hashes_.push_back(json::array{std::llround(frame.pts * 1e6),
                pixelDigest(worker_.pixels(frame.slot, frame.pixelBytes))});
        const FrameRequest request{group, frame.slot, frame.flags | (profiling_ ? frameProfileFlag : 0), outputSlot};
        return {worker_.enhance(request, inputConsumed), Clock::now(), outputSlot};
    }

    Output mux(const Input& input, const EncodedFrame& encoded) {
        const auto muxStart = Clock::now();
        const auto& frame = *input.frame;
        const auto copyMs = milliseconds(frame.copiedAt - frame.copyStart);
        const auto& result = encoded.result;
        const auto started = Clock::time_point(Clock::duration(result.startedAt));
        const auto count = result.count;
        const auto delta = previousPts_ ? frame.pts - *previousPts_ : 0;
        previousPts_ = frame.pts;
        const auto duration = count == 2 && delta >= .010 && delta <= .080 ?
            static_cast<std::uint32_t>(std::lround(delta * FrameMp4::timescale / 2)) : FrameMp4::timescale / 60;
        const auto tick = static_cast<std::uint32_t>(muxer_->time());
        Output output;
        output.bytes = muxer_->fragment(std::span(result.frames).first(count), duration, outputHeaderSize);
        const auto muxDone = Clock::now();
        const auto muxMs = milliseconds(muxDone - muxStart);
        store(output.bytes, 0, static_cast<float>(copyMs + milliseconds(encoded.ready - started) + muxMs));
        store(output.bytes, 4, epoch());
        store(output.bytes, 20, input.arrived);
        store(output.bytes, 32, count);
        store(output.bytes, 36, result.timings[0]);
        store(output.bytes, 40, result.encode[0]);
        store(output.bytes, 44, result.encode[1]);
        store(output.bytes, 48, tick);
        store(output.bytes, 52, duration);
        output.profile = profiling_;
        if (output.profile) {
            output.stages = {0, 0, result.timings[0],
                milliseconds(frame.copyStart - input.received)};
            for (std::size_t index = 1; index < result.timings.size(); ++index) {
                const auto value = result.timings[index];
                output.stages.push_back(value >= 0 ? json::value(value) : json::value(nullptr));
            }
            output.stages.push_back(copyMs);
            if (input.readChunks) {
                const auto readSpan = milliseconds(input.received - input.firstChunk);
                const auto armedBeforeLast = milliseconds(input.received - input.readArmed);
                output.stages.push_back(json::object{{"readChunks", input.readChunks}, {"readSpanMs", readSpan},
                    {"armedBeforeLastMs", armedBeforeLast}, {"maxChunkGapMs", input.longestReadGap},
                    {"queueDepth", input.queueDepth},
                    {"gaps", input.readGaps}, {"previousRead", input.previousRead}, {"readStalls", input.readStalls}});
            } else {
                output.stages.emplace_back(nullptr);
            }
            output.stages.push_back(json::object{{"muxQueueMs", milliseconds(muxStart - encoded.ready)},
                {"muxMs", muxMs},
                {"bitstreamRecoveryMs", result.bitstreamRecoveryMs}, {"bitstreamDeliveryMs", result.bitstreamDeliveryMs},
                {"encodeWaitMs", result.encodeWaitMs}});
            auto& details = output.stages.back().as_object();
            if (result.runMs >= 0) {
                details["vfgRunMs"] = result.runMs;
                details["vfgBoostRequested"] = result.boostRequested;
            }
            if (result.syncMs >= 0) details["vfgSyncMs"] = result.syncMs;
            output.ingress = {frame.pts, input.arrived, frame.admitted, milliseconds(started - frame.copiedAt)};
        }
        return output;
    }

    Output configure(const Input& input) {
        const auto buffer = input.buffer.data();
        if (buffer.size() > 256) throw HostError("invalid_configuration", "Frame configuration is too large.");
        const std::string_view message(static_cast<const char*>(buffer.data()), buffer.size());
        boost::system::error_code parseError;
        const auto data = json::parse(message, parseError, {}, {.max_depth = 8});
        if (parseError || !data.is_object())
            throw HostError("invalid_configuration", "Expected a JSON frame configuration object.");
        const auto& config = data.as_object();
        if (string(config, "type") == "profile") {
            const auto enabled = config.if_contains("enabled");
            if (!enabled || !enabled->is_bool())
                throw HostError("invalid_configuration", "Invalid profiling configuration.");
            profiling_ = enabled->as_bool();
            return {};
        }
        const auto size = frameSize(config);
        const auto generation = integer(config, "generation");
        if (string(config, "type") != "configure" || !size || generation < 1 || generation > INT32_MAX)
            throw HostError("invalid_configuration", "Invalid VFG frame configuration or unsupported dimensions.");
        const auto [width, height] = *size;
        auto sequence = std::exchange(startup_->sequence, {});
        const bool prewarmed = !sequence.empty() && startup_->size == *size && worker_.running();
        if (!prewarmed) sequence = worker_.start(root_, width, height);
        muxer_.emplace(width, height, sequence);
        pixelCount_ = static_cast<std::size_t>(width * height);
        previousPts_.reset();
        Output output;
        output.text = json::serialize(json::object{
            {"inputWidth", width}, {"inputHeight", height}, {"width", width}, {"height", height},
            {"generation", generation}, {"pixelFormat", "hevc-lossless"}, {"nv12", true},
            {"i420Input", true}, {"yuvColorV1", true}, {"timedPackets", true}, {"uploadTiming", true},
            {"returnDiagnostics", true}, {"asyncUplink", true}, {"prewarmed", prewarmed},
            {"mime", muxer_->mime}, {"init", base64(muxer_->initialization)}
        });
        return output;
    }

private:
    const std::filesystem::path root_;
    std::filesystem::path trace_;
    const std::shared_ptr<PreparedWorker> startup_;
    FrameWorker& worker_;
    std::optional<FrameMp4> muxer_;
    std::optional<double> previousPts_;
    std::size_t pixelCount_{};
    bool profiling_{};
    bool hashPixels_{};
    json::array hashes_;
};

class Connection : public std::enable_shared_from_this<Connection> {
public:
    Connection(beast::tcp_stream stream, asio::thread_pool& workers, asio::thread_pool& muxers,
               const std::filesystem::path& root, std::shared_ptr<PreparedWorker> prepared, std::function<void()> closed)
        : socket_(std::move(stream)), network_(socket_.get_executor()), deadline_(network_), muxDeadline_(network_),
          workers_(workers), muxers_(muxers),
          processor_(root, std::move(prepared)), closed_(std::move(closed)) {}

    void start(http::request<http::empty_body> request) {
        setup(socket_, maxPacket);
        socket_.async_accept(request, [self = shared_from_this()](beast::error_code error) {
            if (self->closedFlag_) return;
            if (error) self->close();
            else {
                self->uplinkReady_ = true;
                if (!self->downlinkReady_) {
                    self->deadline_.expires_after(4s);
                    self->deadline_.async_wait([self](beast::error_code waitError) {
                        if (!waitError) self->close();
                    });
                }
                self->read();
            }
        });
    }

    void setGpuBoost(bool enabled) { gpuBoost_ = enabled; }

    bool canAttachOutput() const { return !closedFlag_ && !downlink_; }

    void attachOutput(beast::tcp_stream stream, http::request<http::empty_body> request) {
        downlink_.emplace(std::move(stream));
        outputNetwork_ = downlink_->get_executor();
        asio::post(outputNetwork_, [self = shared_from_this(), request = std::move(request)] {
            setup(*self->downlink_, 1, true);
            self->downlink_->async_accept(request, [self](beast::error_code error) {
                asio::post(self->network_, [self, error] {
                    if (self->closedFlag_) return;
                    if (error) return self->close();
                    self->downlinkReady_ = true;
                    if (self->uplinkReady_) self->deadline_.cancel();
                    self->read();
                });
                if (error) return;
                // Read WebSocket control frames. Application data on this socket closes the session.
                self->downlink_->async_read_some(asio::buffer(self->unexpectedDownlink_),
                    [self](beast::error_code, std::size_t) {
                        asio::post(self->network_, [self] { self->close(); });
                    });
            });
        });
    }

    void close() {
        if (closedFlag_) return;
        const auto self = shared_from_this();
        closedFlag_ = true;
        deadline_.cancel();
        muxDeadline_.cancel();
        beast::error_code ignored;
        beast::get_lowest_layer(socket_).socket().close(ignored);
        if (downlink_) asio::post(outputNetwork_, [self] {
            self->outputClosed_ = true;
            beast::error_code error;
            beast::get_lowest_layer(*self->downlink_).socket().close(error);
        });
        processor_.cancel();
        discardQueuedWork();
        closed_();
    }

private:
    using FrameSocket = ws::stream<beast::tcp_stream, false>;

    static void setup(FrameSocket& socket, std::size_t messageLimit, bool separateOutput = false) {
        beast::get_lowest_layer(socket).expires_never();
        auto& tcpSocket = beast::get_lowest_layer(socket).socket();
        beast::error_code ignored;
        tcpSocket.set_option(tcp::no_delay(true), ignored);
        tcpSocket.set_option(asio::socket_base::receive_buffer_size(4 * 1024 * 1024), ignored);
        // The Windows default avoids a large pending send backlog on the HEVC socket.
        if (!separateOutput) {
            tcpSocket.set_option(asio::socket_base::send_buffer_size(2 * 1024 * 1024), ignored);
        }
        socket.set_option(ws::stream_base::timeout{4s, 30s, true});
        socket.read_message_max(messageLimit);
        socket.auto_fragment(false);
    }

    struct ReadStall {
        Clock::time_point start, end;
        unsigned blockers;
    };
    enum ReadBlocker : unsigned { frameWorker = 1, hevcDownlink = 2, controlDownlink = 4, muxQueue = 8 };

    std::size_t reservedOutputs() const {
        return std::ranges::count(outputSlots_, true);
    }

    bool outputFull(std::size_t reserved) const {
        // Include reserved results so mux completion can always hand off to the output queue.
        return outgoingVideo_ + reserved >= 4 || outgoingCount_ + reserved >= 12;
    }

    bool inputFull() const {
        // Keep receiving while VFG processes earlier frames or HEVC output drains.
        return pending_.size() >= inputQueueLimit;
    }

    void updateReadStall(Clock::time_point now) {
        if (reading_ || !previousReadEnd_) return;
        unsigned blockers = 0;
        if (inputFull()) {
            const auto reserved = reservedOutputs();
            const bool full = outputFull(reserved);
            if (processingControl_ || processingFrame_) blockers |= frameWorker;
            if (reserved == outputSlots_.size() || (reserved && full)) blockers |= muxQueue;
            if (full && outgoingCount_) blockers |= outgoingVideo_ ? hevcDownlink : controlDownlink;
        }
        if (blockers == readBlockers_) return;
        if (readBlockers_) readStalls_.push_back({readStallStart_, now, readBlockers_});
        readStallStart_ = now;
        readBlockers_ = blockers;
    }

    void schedule() {
        dispatch();
        admit();
        read();
    }

    void admit() {
        while (!closedFlag_ && !failing_ && !processingControl_ && !pending_.empty() && !pending_.front()->text) {
            const auto slot = std::ranges::find(inputSlots_, false);
            if (slot == inputSlots_.end()) return;
            auto input = std::move(pending_.front());
            pending_.pop();
            try {
                input->frame = processor_.admit(*input, static_cast<std::uint32_t>(slot - inputSlots_.begin()));
            } catch (const HostError& error) {
                return fail(error.code, error.what());
            }
            *slot = true;
            recycleInput(*input);
            ready_.push(input);
            acknowledge(input->frame->pts);
            dispatch();
        }
    }

    void recycleInput(Input& input) {
        input.buffer.consume(input.buffer.size());
        spare_.push_back(std::move(input.buffer));
    }

    void discardQueuedWork() {
        pending_ = {};
        ready_ = {};
        encoded_ = {};
        spare_.clear();
    }

    void read() {
        if (closedFlag_ || failing_ || reading_ || !uplinkReady_ || !downlinkReady_) return;
        if (traceSocketReads_) updateReadStall(Clock::now());
        if (inputFull()) return;
        auto input = std::make_shared<Input>();
        if (!spare_.empty()) {
            input->buffer = std::move(spare_.back());
            spare_.pop_back();
        }
        if (traceSocketReads_) {
            input->readArmed = Clock::now();
            if (previousReadEnd_) {
                // Offsets use this read's arm time so the client can clip them to its send time.
                input->previousRead = {milliseconds(previousReadArmed_ - input->readArmed),
                    milliseconds(previousReadFirstChunk_ - input->readArmed), milliseconds(*previousReadEnd_ - input->readArmed)};
                for (const auto& stall : readStalls_) {
                    input->readStalls.emplace_back(json::array{milliseconds(stall.start - input->readArmed),
                        milliseconds(stall.end - input->readArmed), stall.blockers});
                }
                readStalls_.clear();
            }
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
            input->received = Clock::now();
            input->arrived = epoch();
            input->text = self->socket_.got_text();
            if (self->traceSocketReads_) {
                self->previousReadArmed_ = input->readArmed;
                self->previousReadFirstChunk_ = input->readChunks ? input->firstChunk : input->received;
                self->previousReadEnd_ = input->received;
            }
            self->pending_.push(input);
            input->queueDepth = self->pending_.size();
            self->schedule();
        });
    }

    void dispatch() {
        if (closedFlag_ || failing_ || processingControl_ || processingFrame_) return;
        const auto reserved = reservedOutputs();
        if (outputFull(reserved)) return;
        if (!ready_.empty()) {
            const auto slot = std::ranges::find(outputSlots_, false);
            if (slot != outputSlots_.end()) startFrame(static_cast<std::uint32_t>(slot - outputSlots_.begin()));
            return;
        }
        if (reserved || pending_.empty() || !pending_.front()->text) return;
        // Reconfiguration may replace mappings and the muxer only after all prior groups finish.
        auto input = std::move(pending_.front());
        pending_.pop();
        processingControl_ = true;
        workerDeadline(Clock::now() + 18s);
        const auto self = shared_from_this();
        asio::post(workers_, [self, input] {
            Output output;
            std::string_view errorCode;
            std::string error;
            try {
                output = self->processor_.configure(*input);
            } catch (const HostError& failure) {
                errorCode = failure.code;
                error = failure.what();
            } catch (const std::exception& failure) {
                errorCode = "initialization_failed";
                error = failure.what();
            }
            asio::post(self->network_, [self, input, output = std::move(output), errorCode, error = std::move(error)]() mutable {
                if (self->closedFlag_ || self->failing_) return;
                self->deadline_.cancel();
                self->processingControl_ = false;
                if (!errorCode.empty()) return self->fail(errorCode, error);
                self->recycleInput(*input);
                if (!output.text.empty()) self->send(std::move(output));
                self->schedule();
            });
        });
    }

    void workerDeadline(Clock::time_point deadline) {
        deadline_.expires_at(deadline);
        const auto self = shared_from_this();
        deadline_.async_wait([self, deadline](beast::error_code error) {
            if (!error && self->deadline_.expiry() == deadline && (self->processingControl_ || self->processingFrame_))
                self->fail("worker_timeout", "The NVIDIA frame worker timed out.");
        });
    }

    void startFrame(std::uint32_t outputSlot) {
        outputSlots_[outputSlot] = true;
        auto input = std::move(ready_.front());
        ready_.pop();
        // Only Native Messaging can authorize Boost. Page flags were validated before admission.
        if (gpuBoost_) input->frame->flags |= frameBoostFlag;
        const auto group = ++groupId_;
        processingFrame_ = true;
        workerDeadline(Clock::now() + 3s);
        const auto self = shared_from_this();
        asio::post(workers_, [self, input = std::move(input), outputSlot, group]() mutable {
            std::optional<EncodedFrame> encoded;
            std::string error;
            try {
                encoded = self->processor_.encode(*input, outputSlot, group, [self, slot = input->frame->slot] {
                    asio::post(self->network_, [self, slot] {
                        if (self->closedFlag_ || self->failing_) return;
                        self->inputSlots_[slot] = false;
                        self->schedule();
                    });
                });
            } catch (const std::exception& failure) {
                error = failure.what();
            }
            asio::post(self->network_, [self, input = std::move(input), encoded = std::move(encoded),
                                        error = std::move(error)]() mutable {
                if (self->closedFlag_ || self->failing_) return;
                self->deadline_.cancel();
                self->processingFrame_ = false;
                if (!encoded) return self->fail("frame_processing_failed", error);
                self->encoded_.emplace(std::move(input), std::move(*encoded));
                self->startMux();
                self->schedule();
            });
        });
    }

    void startMux() {
        if (muxing_ || encoded_.empty()) return;
        auto job = std::move(encoded_.front());
        encoded_.pop();
        muxing_ = true;
        muxDeadline_.expires_after(3s);
        const auto self = shared_from_this();
        muxDeadline_.async_wait([self](beast::error_code error) {
            if (!error && self->muxing_ && Clock::now() >= self->muxDeadline_.expiry())
                self->fail("frame_processing_failed", "The fMP4 muxer timed out.");
        });
        asio::post(muxers_, [self, job = std::move(job)]() mutable {
            std::optional<Output> output;
            std::string error;
            try {
                output = self->processor_.mux(*job.first, job.second);
            } catch (const std::exception& failure) {
                error = failure.what();
            }
            asio::post(self->network_, [self, slot = job.second.outputSlot, output = std::move(output),
                                        error = std::move(error)]() mutable {
                if (self->closedFlag_ || self->failing_) return;
                self->muxDeadline_.cancel();
                self->muxing_ = false;
                if (!output) return self->fail("frame_processing_failed", error);
                self->outputSlots_[slot] = false;
                self->send(std::move(*output));
                self->startMux();
                self->schedule();
            });
        });
    }

    void sendJson(json::object message) {
        Output output;
        output.text = json::serialize(message);
        send(std::move(output));
    }

    void acknowledge(double pts) {
        if (acknowledgements_.size() >= 12) return close();
        acknowledgements_.push(json::serialize(json::object{{"accepted", pts}}));
        if (acknowledgements_.size() == 1) writeAcknowledgement();
    }

    void writeAcknowledgement() {
        socket_.text(true);
        socket_.async_write(asio::buffer(acknowledgements_.front()),
            [self = shared_from_this()](beast::error_code error, std::size_t) {
                if (self->closedFlag_) return;
                if (error) return self->close();
                self->acknowledgements_.pop();
                if (!self->acknowledgements_.empty()) self->writeAcknowledgement();
            });
    }

    void send(Output output) {
        if (!output.bytes.empty()) ++outgoingVideo_;
        ++outgoingCount_;
        if (output.profile) {
            if (++packetId_ == 0) ++packetId_;
            store(output.bytes, 28, packetId_);
            output.stages[0] = packetId_;
            output.queued = Clock::now();
            output.queueDepth = outgoingVideo_;
        }
        if (traceSocketReads_) updateReadStall(Clock::now());
        auto packet = std::make_shared<Output>(std::move(output));
        asio::post(outputNetwork_, [self = shared_from_this(), packet] {
            if (self->outputClosed_) return;
            self->downlinkQueue_.push(packet);
            if (self->downlinkQueue_.size() == 1) self->writeOutput();
        });
    }

    // Keep HEVC writes on the output executor and return queue accounting to the input executor.
    void writeOutput() {
        const auto output = downlinkQueue_.front();
        const bool binary = !output->bytes.empty();
        downlink_->binary(binary);
        const auto start = Clock::now();
        if (output->profile) store(output->bytes, 12, epoch());
        const auto data = binary ? asio::buffer(output->bytes) : asio::buffer(output->text);
        downlink_->async_write(data, [self = shared_from_this(), output, start]
                (beast::error_code error, std::size_t) {
            const auto done = Clock::now();
            if (output->profile) {
                output->stages[1] = milliseconds(done - start);
                auto& details = output->stages[10].as_object();
                details["writeDoneEpoch"] = epoch();
                details["hostSendQueueMs"] = milliseconds(start - output->queued);
                details["outputQueueDepth"] = output->queueDepth;
            }
            self->downlinkQueue_.pop();
            if (error) self->outputClosed_ = true;
            if (!self->outputClosed_ && !self->downlinkQueue_.empty()) self->writeOutput();
            asio::post(self->network_, [self, output, error] { self->writeDone(output, error); });
        });
    }

    void writeDone(const std::shared_ptr<Output>& output, beast::error_code error) {
        if (closedFlag_) return;
        if (error) return close();
        --outgoingCount_;
        if (!output->bytes.empty()) --outgoingVideo_;
        if (traceSocketReads_) updateReadStall(Clock::now());
        if (output->profile) {
            sendTrace_.push_back(std::move(output->stages));
            ingress_.push_back(std::move(output->ingress));
            if (sendTrace_.size() == 12 && !failing_) {
                sendJson({{"sendTrace", std::move(sendTrace_)}, {"ingress", std::move(ingress_)}});
                sendTrace_.clear();
                ingress_.clear();
            }
        }
        if (!outgoingCount_ && failing_) return close();
        schedule();
    }

    void fail(std::string_view code, std::string_view diagnostic) {
        if (closedFlag_ || failing_) return;
        failing_ = true;
        muxDeadline_.cancel();
        processor_.cancel();
        discardQueuedWork();
        // Bound shutdown even if Chrome has stopped reading the socket.
        deadline_.expires_after(2s);
        deadline_.async_wait([self = shared_from_this()](beast::error_code waitError) {
            if (!waitError) self->close();
        });
        sendJson(errorReply(code, diagnostic));
    }

    FrameSocket socket_;
    std::optional<FrameSocket> downlink_;
    std::array<std::byte, 1> unexpectedDownlink_{};
    asio::any_io_executor network_, outputNetwork_;
    asio::steady_timer deadline_, muxDeadline_;
    asio::thread_pool& workers_;
    asio::thread_pool& muxers_;
    FrameProcessor processor_;
    std::function<void()> closed_;
    std::queue<std::shared_ptr<Input>> pending_, ready_;
    std::queue<std::pair<std::shared_ptr<Input>, EncodedFrame>> encoded_;
    std::array<bool, sharedInputSlots> inputSlots_{};
    std::array<bool, sharedOutputSlots> outputSlots_{};
    std::vector<beast::flat_buffer> spare_;
    std::queue<std::shared_ptr<Output>> downlinkQueue_;
    std::queue<std::string> acknowledgements_;
    std::size_t outgoingCount_{}, outgoingVideo_{};
    json::array sendTrace_;
    json::array ingress_;
    std::uint32_t packetId_{}, groupId_{};
    bool closedFlag_{};
    bool failing_{};
    bool gpuBoost_{};
    bool processingControl_{};
    bool processingFrame_{};
    bool muxing_{};
    bool reading_{};
    bool outputClosed_{}; // Accessed by the output executor.
    bool uplinkReady_{}, downlinkReady_{};
    const bool traceSocketReads_ = GetEnvironmentVariableW(L"WEBVFG_UPLINK_TRACE_SOCKET_READS", nullptr, 0) != 0;
    std::optional<Clock::time_point> previousReadEnd_;
    Clock::time_point previousReadArmed_, previousReadFirstChunk_, readStallStart_;
    unsigned readBlockers_{};
    std::vector<ReadStall> readStalls_;
};

class Host {
public:
    explicit Host(std::filesystem::path root)
        : root_(std::move(root)),
          listener_(listenForChrome(io_)), outputListener_(listenForChrome(outputIo_)),
          port_(listener_.local_endpoint().port()), outputPort_(outputListener_.local_endpoint().port()) {
        accept(outputListener_, outputHandshakes_);
        accept(listener_, handshakes_);
        thread_ = std::thread([this] { io_.run(); });
        try {
            outputThread_ = std::thread([this] { outputIo_.run(); });
        } catch (...) {
            io_.stop();
            thread_.join();
            throw;
        }
    }

    ~Host() {
        onNetwork([this] {
            listener_.close();
            cancelPreparation();
            stopSession();
        });
        workers_.join();
        muxers_.join();
        asio::post(outputIo_, [this] { outputListener_.close(); });
        outputWork_.reset();
        outputThread_.join();
        io_.stop();
        thread_.join();
    }

    json::object command(const json::object& message) {
        return onNetwork([this, &message] {
            json::object reply;
            try {
                reply = control(message);
            } catch (const HostError& error) {
                reply = errorReply(error.code, error.what());
            } catch (const std::exception& error) {
                reply = errorReply("native_request_failed", error.what());
            }
            const auto requestId = message.if_contains("requestId");
            reply["requestId"] = requestId ? *requestId : json::value(nullptr);
            reply["port"] = port_;
            reply["permissionProbe"] = true;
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
        std::string id, directTicket, outputTicket, owner, origin;
        Clock::time_point expiry;
        std::optional<FrameSize> size;
        std::shared_ptr<Connection> connection;
        bool gpuBoost{};
    };

    struct Preparation {
        std::string owner, origin;
        std::shared_ptr<PreparedWorker> worker;
    };

    struct PermissionProbe {
        std::string origin, ticket, proof;
        Clock::time_point expiry;
        bool receiveOnly;
    };

    struct HandshakeStatus {
        std::string sessionId;
        std::string_view upload{"not-received"}, output{"not-received"};
    };

    void expire() {
        if (session_ && !session_->connection && Clock::now() >= session_->expiry) session_.reset();
        std::erase_if(permissionProbes_, [](const PermissionProbe& probe) { return Clock::now() >= probe.expiry; });
    }

    void stopSession() {
        if (!session_) return;
        if (preparation_ && preparation_->owner == session_->owner) cancelPreparation();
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
        reply["directTicket"] = session_->directTicket;
        reply["outputPort"] = outputPort_;
        reply["outputTicket"] = session_->outputTicket;
        return reply;
    }

    void cancelPreparation() {
        preparationTimer_.cancel();
        if (preparation_) preparation_->worker->worker.cancel();
        preparation_.reset();
    }

    bool matchesPreparation(std::string_view owner, std::string_view origin, std::optional<FrameSize> size) const {
        return preparation_ && preparation_->owner == owner && preparation_->origin == origin &&
            size == preparation_->worker->size && Clock::now() < preparationTimer_.expiry();
    }

    void prepare(std::string_view owner, std::string_view origin, FrameSize size) {
        if (session_ || matchesPreparation(owner, origin, size)) return;
        cancelPreparation();
        auto worker = std::make_shared<PreparedWorker>(size);
        preparation_ = Preparation{std::string(owner), std::string(origin), worker};
        preparationTimer_.expires_after(4s);
        preparationTimer_.async_wait([this](beast::error_code error) {
            if (!error && Clock::now() >= preparationTimer_.expiry()) cancelPreparation();
        });
        asio::post(workers_, [this, worker = std::move(worker)] {
            try {
                worker->sequence = worker->worker.start(root_, worker->size.width, worker->size.height);
            } catch (const std::exception&) {
                // No sequence means the session will configure a fresh worker.
            }
        });
    }

    void setGpuBoost(const json::object& message) {
        const auto value = message.if_contains("gpuBoost");
        session_->gpuBoost = value && value->is_bool() && value->as_bool();
        if (session_->connection) session_->connection->setGpuBoost(session_->gpuBoost);
    }

    json::object control(const json::object& message) {
        expire();
        const auto action = string(message, "action");
        if (action == "status") return status();
        if (action == "gpu-boost") {
            if (session_ && session_->id == string(message, "sessionId")) setGpuBoost(message);
            return status();
        }
        if (action == "handshake-status") {
            if (handshake_ && handshake_->sessionId == string(message, "sessionId"))
                return {{"upload", handshake_->upload}, {"output", handshake_->output}};
            return {};
        }
        if (action == "stop") {
            if (session_ && session_->id == string(message, "sessionId")) stopSession();
            return status();
        }
        if (action == "permission") {
            const auto origin = string(message, "origin");
            if (!pageOrigin(origin)) throw HostError("invalid_request", "Invalid video document.");
            const bool receiveOnly = string(message, "endpoint") == "output";
            if (permissionProbes_.size() == 16) permissionProbes_.erase(permissionProbes_.begin());
            const auto& probe = permissionProbes_.emplace_back(std::string(origin), randomHex(), randomHex(), Clock::now() + 70s,
                receiveOnly);
            return {{"ticket", probe.ticket}, {"proof", probe.proof}, {"probePort", receiveOnly ? outputPort_ : port_}};
        }
        const auto origin = string(message, "origin");
        const auto owner = string(message, "owner");
        if (action == "cancel-prepare") {
            if (preparation_ && preparation_->owner == owner) cancelPreparation();
            return {};
        }
        if (action != "start" && action != "prepare") throw HostError("invalid_request", "Invalid native command.");
        if (!pageOrigin(origin) || owner.empty() || owner.size() > 128)
            throw HostError("invalid_request", "Invalid video document.");
        const auto size = frameSize(message);
        if (action == "prepare") {
            if (!size) throw HostError("invalid_request", "Invalid GPU worker dimensions.");
            prepare(owner, origin, *size);
            return {};
        }
        if (session_) {
            if (!session_->connection && session_->owner == owner && session_->origin == origin) {
                setGpuBoost(message);
                return connectionDetails();
            }
            if (session_->id != string(message, "replaceSessionId")) {
                auto reply = status();
                reply["busy"] = true;
                return reply;
            }
            stopSession();
        }
        if (!matchesPreparation(owner, origin, size)) cancelPreparation();
        session_ = Session{randomHex(), randomHex(), randomHex(), std::string(owner), std::string(origin), Clock::now() + 12s, size, {}};
        setGpuBoost(message);
        handshake_ = HandshakeStatus{session_->id};
        return connectionDetails();
    }

    struct Upgrade {
        explicit Upgrade(tcp::socket socket) : stream(std::move(socket)) { parser.header_limit(handshakeHeaderLimit); }
        beast::tcp_stream stream;
        beast::flat_buffer buffer{handshakeHeaderLimit};
        http::request_parser<http::empty_body> parser;
    };

    void accept(tcp::acceptor& listener, unsigned& handshakes) {
        listener.async_accept([this, &listener, &handshakes](beast::error_code error, tcp::socket socket) {
            if (!listener.is_open()) return;
            if (!error && handshakes < 16) {
                ++handshakes;
                auto upgrade = std::make_shared<Upgrade>(std::move(socket));
                upgrade->stream.expires_after(4s);
                http::async_read(upgrade->stream, upgrade->buffer, upgrade->parser,
                    [this, &listener, &handshakes, upgrade](beast::error_code readError, std::size_t) {
                        --handshakes;
                        if (!listener.is_open()) return;
                        if (&listener == &listener_) upgradeSocket(upgrade, false, readError);
                        else asio::post(io_, [this, upgrade, readError] {
                            if (listener_.is_open()) upgradeSocket(upgrade, true, readError);
                        });
                    });
            }
            accept(listener, handshakes);
        });
    }

    void upgradeSocket(const std::shared_ptr<Upgrade>& upgrade, bool receiveOnly, beast::error_code readError = {}) {
        const auto prefix = receiveOnly ? outputPrefix : uploadPrefix;
        if (readError) {
            if (session_) {
                const std::string_view target(upgrade->parser.get().target());
                if (target.starts_with(prefix)) {
                    const auto ticket = target.substr(prefix.size());
                    const auto& expected = receiveOnly ? session_->outputTicket : session_->directTicket;
                    if (!expected.empty() && sameTicket(ticket, expected)) {
                        const bool tooLarge = readError == http::error::header_limit || readError == http::error::buffer_overflow;
                        recordHandshake(receiveOnly, tooLarge ? "header-too-large" : "unreadable-request");
                    }
                }
            }
            return;
        }
        auto request = upgrade->parser.release();
        const std::string_view target(request.target());
        constexpr std::string_view permissionPrefix = "/permission?ticket=";
        if (request.method() == http::verb::head && target.starts_with(permissionPrefix)) {
            expire();
            const auto ticket = target.substr(permissionPrefix.size());
            const auto match = std::find_if(permissionProbes_.begin(), permissionProbes_.end(), [&](const PermissionProbe& probe) {
                return probe.receiveOnly == receiveOnly && request[http::field::origin] == probe.origin && sameTicket(ticket, probe.ticket);
            });
            if (match != permissionProbes_.end()) {
                auto reply = std::make_shared<http::response<http::empty_body>>(http::status::no_content, request.version());
                reply->set(http::field::cache_control, "no-store");
                reply->set(http::field::access_control_allow_origin, match->origin);
                reply->set(http::field::access_control_expose_headers, "X-Web-VFG-Probe");
                reply->set("X-Web-VFG-Probe", match->proof);
                permissionProbes_.erase(match);
                writeHttp(upgrade, reply);
                return;
            }
        }
        if (session_ && target.starts_with(prefix)) {
            const auto ticket = target.substr(prefix.size());
            const auto& expected = receiveOnly ? session_->outputTicket : session_->directTicket;
            const bool ticketMatches = !expected.empty() && sameTicket(ticket, expected);
            const bool originMatches = request[http::field::origin] == session_->origin;
            if (ticketMatches || originMatches) {
                if (!originMatches) recordHandshake(receiveOnly, "origin-mismatch");
                else if (!ticketMatches) recordHandshake(receiveOnly, "invalid-ticket");
                else if (Clock::now() >= session_->expiry) recordHandshake(receiveOnly, "expired");
                else if (!ws::is_upgrade(request)) recordHandshake(receiveOnly, "invalid-upgrade");
                else if (receiveOnly && session_->connection && session_->connection->canAttachOutput()) {
                    recordHandshake(true, "validated");
                    session_->outputTicket.clear();
                    session_->connection->attachOutput(std::move(upgrade->stream), std::move(request));
                    return;
                } else if (!receiveOnly && !session_->connection) {
                    recordHandshake(false, "validated");
                    session_->directTicket.clear();
                    const auto id = session_->id;
                    std::shared_ptr<PreparedWorker> prepared;
                    if (matchesPreparation(session_->owner, session_->origin, session_->size)) {
                        prepared = std::move(preparation_->worker);
                        preparation_.reset();
                        preparationTimer_.cancel();
                    }
                    session_->connection = std::make_shared<Connection>(std::move(upgrade->stream), workers_, muxers_, root_,
                        std::move(prepared), [this, id] {
                            if (session_ && session_->id == id) session_.reset();
                        });
                    session_->connection->setGpuBoost(session_->gpuBoost);
                    session_->connection->start(std::move(request));
                    return;
                } else recordHandshake(receiveOnly, "out-of-order");
            }
        }
        auto reply = std::make_shared<http::response<http::empty_body>>(http::status::forbidden, request.version());
        writeHttp(upgrade, reply);
    }

    void recordHandshake(bool receiveOnly, std::string_view status) {
        if (!handshake_) return;
        auto& handshake = receiveOnly ? handshake_->output : handshake_->upload;
        if (handshake != "validated") handshake = status;
    }

    static void writeHttp(const std::shared_ptr<Upgrade>& upgrade,
            const std::shared_ptr<http::response<http::empty_body>>& reply) {
        reply->keep_alive(false);
        reply->prepare_payload();
        asio::dispatch(upgrade->stream.get_executor(), [upgrade, reply] {
            http::async_write(upgrade->stream, *reply, [upgrade, reply](beast::error_code, std::size_t) {});
        });
    }

    const std::filesystem::path root_;
    asio::io_context io_{1};
    asio::executor_work_guard<asio::io_context::executor_type> work_{asio::make_work_guard(io_)};
    asio::io_context outputIo_{1};
    asio::executor_work_guard<asio::io_context::executor_type> outputWork_{asio::make_work_guard(outputIo_)};
    asio::thread_pool workers_{1};
    asio::thread_pool muxers_{1};
    asio::steady_timer preparationTimer_{io_};
    tcp::acceptor listener_, outputListener_;
    const unsigned port_, outputPort_;
    std::optional<Session> session_;
    std::optional<Preparation> preparation_;
    std::optional<HandshakeStatus> handshake_;
    std::vector<PermissionProbe> permissionProbes_;
    unsigned handshakes_{}, outputHandshakes_{};
    std::thread thread_, outputThread_;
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
                auto reply = errorReply("runtime_missing", "vfg-frames.exe or the NVIDIA VFG runtime is missing.");
                reply["requestId"] = id ? *id : json::value(nullptr);
                writeNative(reply);
            }
            return 1;
        }
        Host host(root);
        while (const auto message = readNative()) {
            if (!writeNative(host.command(*message))) break;
        }
        return 0;
    } catch (const std::exception& error) {
        std::fprintf(stderr, "Web VFG: %s\n", error.what());
        return 1;
    }
}
