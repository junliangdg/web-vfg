#include <boost/beast.hpp>
#include <boost/json/src.hpp>
#include <boost/asio/thread_pool.hpp>

#include "frame_limits.h"
#include "frame_hevc.h"
#include "frame_worker.h"

#include "platform.h"
#include "platform/host.h"

#include <algorithm>
#include <array>
#include <bit>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <functional>
#include <future>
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

// Little-endian WebSocket headers, mirrored in frame-player.js.
namespace inputHeader {
constexpr std::size_t flags = 0;
constexpr std::size_t pts = 4;
constexpr std::size_t size = 12;
}

namespace outputHeader {
constexpr std::size_t nativeMs = 0;
constexpr std::size_t readyAt = 4;
constexpr std::size_t sendAt = 12;
constexpr std::size_t receivedAt = 20;
constexpr std::size_t packetId = 28;
constexpr std::size_t encodedCount = 32;
constexpr std::size_t vfgMs = 36;
constexpr std::size_t encodeMs = 40;
constexpr std::size_t reserved = 44;
constexpr std::size_t firstTick = 48;
constexpr std::size_t duration = 52;
constexpr std::size_t size = 56;
}

constexpr std::size_t maxPacket = maxRgbaFrameBytes + 16;
constexpr std::size_t socketReadChunk = 256 * 1024;
constexpr std::size_t inputQueueLimit = 4;
constexpr std::size_t maxSpareOutputBytes = 8 * 1024 * 1024;
constexpr std::size_t maxControlSize = 256;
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
    if (!validFrameSize(width, height)) return {};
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

constexpr int uplinkWindow = 16 * 1024 * 1024;

tcp::acceptor listenForChrome(asio::io_context& context, bool upload) {
    // Chromium's default restricted ports in the Windows dynamic TCP range (1024 and up).
    constexpr std::array restrictedPorts{1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566,
        6665, 6666, 6667, 6668, 6669, 6697, 10080};
    std::vector<tcp::acceptor> restrictedListeners;
    for (std::size_t attempt = 0; attempt <= restrictedPorts.size(); ++attempt) {
        tcp::acceptor candidate(context, {asio::ip::address_v4::loopback(), 0});
        // The handshake limits the negotiated window even if SO_RCVBUF grows after accept.
        if (upload) {
            beast::error_code ignored;
            candidate.set_option(asio::socket_base::receive_buffer_size(uplinkWindow), ignored);
        }
        if (!std::binary_search(restrictedPorts.begin(), restrictedPorts.end(), candidate.local_endpoint().port()))
            return candidate;
        // Keep rejected ports reserved until bind selects a different one.
        restrictedListeners.push_back(std::move(candidate));
    }
    throw std::runtime_error("Unable to allocate a Chrome-compatible loopback port.");
}

struct InputFrame {
    std::uint32_t slot, flags;
    double pts;
    std::size_t pixelBytes;
    Clock::time_point copyStart, copiedAt;
    double admitted;
    bool direct{};
};

struct Input {
    beast::flat_buffer buffer{maxPacket};
    std::span<std::uint8_t> directPixels;
    std::size_t bytesRead{};
    std::uint8_t overflow{};
    bool text{};
    std::optional<InputFrame> frame;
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

#ifdef WEBVFG_HOST_BUFFER_STUDY
double monotonicMs(Clock::time_point time) {
    return milliseconds(time.time_since_epoch());
}

#endif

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
        const auto directory = platform::environmentPath("WEBVFG_INGRESS_TRACE");
        if (!directory.empty()) {
            trace_ = directory / ("ingress-" + platform::randomHex() + ".json");
            hashPixels_ = !platform::environmentPath("WEBVFG_INGRESS_HASH").empty();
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

    InputFrame parseHeader(const Input& input, std::uint32_t slot) const {
        const auto buffer = input.buffer.data();
        const auto data = static_cast<const std::uint8_t*>(buffer.data());
        if (!pixelCount_ || buffer.size() < inputHeader::size)
            throw HostError("invalid_frame", "Expected a configured video frame.");
        const std::span packet{data, buffer.size()};
        const auto flags = load<std::uint32_t>(packet, inputHeader::flags);
        const auto pts = load<double>(packet, inputHeader::pts);
        if ((!gapReference_ && (flags & gapReferenceInput)) || !validInputFlags(flags) ||
            !std::isfinite(pts) || std::abs(pts) > 1e9)
            throw HostError("invalid_frame", "Invalid video frame format or size.");
        return {slot, flags, pts, inputFrameBytes(pixelCount_, flags), {}, {}, 0};
    }

    std::span<std::uint8_t> inputBuffer(const InputFrame& frame) {
        auto target = worker_.inputBuffer(frame.slot, frame.pixelBytes);
        if (target.empty())
            throw HostError("frame_processing_failed", "Unable to map the second input slot.");
        return target;
    }

    void admit(Input& input, std::uint32_t slot) {
        if (!input.frame) input.frame = parseHeader(input, slot);
        auto& frame = *input.frame;
        if (input.bytesRead != inputHeader::size + frame.pixelBytes)
            throw HostError("invalid_frame", "Invalid video frame format or size.");
        frame.copyStart = Clock::now();
        if (input.directPixels.empty()) {
            const auto data = static_cast<const std::uint8_t*>(input.buffer.data().data());
            std::memcpy(inputBuffer(frame).data(), data + inputHeader::size, frame.pixelBytes);
            frame.copiedAt = Clock::now();
        } else {
            frame.direct = true;
            frame.copiedAt = frame.copyStart;
            input.directPixels = {};
        }
        frame.admitted = epoch();
    }

    EncodedFrame encode(const Input& input, std::uint32_t outputSlot, std::uint32_t group,
                        const std::function<void()>& inputConsumed) {
        const auto& frame = *input.frame;
        if (hashPixels_ && (frame.flags & yuvInput) && hashes_.size() < 24)
            hashes_.push_back(json::array{std::llround(frame.pts * 1e6),
                platform::pixelDigest(worker_.pixels(frame.slot, frame.pixelBytes))});
        const auto flags = frame.flags | (profiling_ ? frameProfileFlag : 0);
        const FrameRequest request{group, frame.slot, flags, outputSlot};
        return {worker_.enhance(request, inputConsumed), Clock::now(), outputSlot};
    }

    Output pack(const Input& input, const EncodedFrame& encoded, FrameBytes bytes) {
        const auto packStart = Clock::now();
        const auto& frame = *input.frame;
        const auto copyMs = milliseconds(frame.copiedAt - frame.copyStart);
        const auto& result = encoded.result;
        const auto started = Clock::time_point(Clock::duration(result.startedAt));
        const auto count = result.count;
        const auto delta = previousPts_ ? frame.pts - *previousPts_ : 0;
        previousPts_ = frame.pts;
        const auto pictures = count + 1u;
        constexpr unsigned timescale = 90000;
        const auto duration = pictures == 2 && delta >= .010 && delta <= .080 ?
            static_cast<std::uint32_t>(std::lround(delta * timescale / 2)) : timescale / 60;
        const auto tick = nextTick_;
        nextTick_ += duration * pictures;
        Output output;
        const auto size = outputHeader::size + result.frame.size();
        const bool reused = bytes.capacity() >= size;
        // Successive keyframes can set slightly larger high-water marks.
        bytes.reserve(size <= maxSpareOutputBytes ? std::bit_ceil(size) : size);
        output.bytes = std::move(bytes);
        output.bytes.resize(outputHeader::size);
        output.bytes.insert(output.bytes.end(), result.frame.begin(), result.frame.end());
        const auto packDone = Clock::now();
        const auto packMs = milliseconds(packDone - packStart);
        store(output.bytes, outputHeader::nativeMs, static_cast<float>(copyMs + milliseconds(encoded.ready - started) + packMs));
        store(output.bytes, outputHeader::readyAt, epoch());
        store(output.bytes, outputHeader::receivedAt, input.arrived);
        store(output.bytes, outputHeader::encodedCount, count);
        store(output.bytes, outputHeader::vfgMs, result.vfgMs);
        store(output.bytes, outputHeader::encodeMs, result.encodeMs);
        store(output.bytes, outputHeader::reserved, 0.0f);
        store(output.bytes, outputHeader::firstTick, tick);
        store(output.bytes, outputHeader::duration, duration);
        output.profile = profiling_;
        if (output.profile) {
            const auto measured = [](float ms) { return ms >= 0 ? json::value(ms) : json::value(nullptr); };
            // Keep the former interop columns at indices 5 and 7 for existing trace readers.
            output.stages = {0, 0, result.vfgMs, milliseconds(frame.copyStart - input.received),
                measured(result.uploadMs), nullptr, measured(result.inferenceMs), nullptr, copyMs};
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
            output.stages.push_back(json::object{{"muxQueueMs", milliseconds(packStart - encoded.ready)},
                {"muxMs", packMs},
                {"bitstreamRecoveryMs", result.bitstreamRecoveryMs}, {"bitstreamDeliveryMs", result.bitstreamDeliveryMs},
                {"encodeWaitMs", result.encodeWaitMs}});
            auto& details = output.stages.back().as_object();
            details["directInput"] = frame.direct;
            details["outputBufferReused"] = reused;
#ifdef WEBVFG_HOST_BUFFER_STUDY
            details["inputSlot"] = frame.slot;
            if (input.readChunks) {
                details["socketTiming"] = json::object{{"first", monotonicMs(input.firstChunk)},
                    {"received", monotonicMs(input.received)}, {"admitted", monotonicMs(frame.copiedAt)},
                    {"muxed", monotonicMs(packDone)}};
            }
#endif
            if (result.runMs >= 0) details["vfgRunMs"] = result.runMs;
            if (result.syncMs >= 0) details["vfgSyncMs"] = result.syncMs;
            output.ingress = {frame.pts, input.arrived, frame.admitted, milliseconds(started - frame.copiedAt)};
        }
        return output;
    }

    bool releaseSecondView() { return worker_.releaseSecondView(); }

    Output configure(const Input& input) {
        const auto buffer = input.buffer.data();
        if (buffer.size() > maxControlSize) throw HostError("invalid_configuration", "Frame configuration is too large.");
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
        if (string(config, "output") != "midpoint-v1")
            throw HostError("invalid_configuration", "Unsupported frame output format.");
        const auto size = frameSize(config);
        const auto generation = integer(config, "generation");
        if (string(config, "type") != "configure" || !size || generation < 1 || generation > INT32_MAX)
            throw HostError("invalid_configuration", "Invalid VFG frame configuration or unsupported dimensions.");
        const auto [width, height] = *size;
        auto sequence = std::exchange(startup_->sequence, {});
        const bool prewarmed = !sequence.empty() && startup_->size == *size && worker_.running();
        if (!prewarmed) sequence = worker_.start(root_, width, height);
        pixelCount_ = static_cast<std::size_t>(width * height);
        const auto reference = config.if_contains("gapReferenceV1");
        gapReference_ = reference && reference->is_bool() && reference->as_bool();
        previousPts_.reset();
        nextTick_ = 0;
        Output output;
        json::object response{
            {"inputWidth", width}, {"inputHeight", height}, {"width", width}, {"height", height},
            {"generation", generation}, {"pixelFormat", "hevc-midpoint-v1"}, {"nv12", true},
            {"i420Input", true}, {"yuvColorV1", true}, {"timedPackets", true}, {"uploadTiming", true},
            {"returnDiagnostics", true}, {"asyncUplink", true}, {"prewarmed", prewarmed},
            {"gapReferenceV1", gapReference_}, {"mime", hevcMime(sequence)}, {"annexB", true}
        };
        output.text = json::serialize(response);
        return output;
    }

private:
    const std::filesystem::path root_;
    std::filesystem::path trace_;
    const std::shared_ptr<PreparedWorker> startup_;
    FrameWorker& worker_;
    std::optional<double> previousPts_;
    std::uint32_t nextTick_{};
    std::size_t pixelCount_{};
    bool profiling_{};
    bool gapReference_{};
    bool hashPixels_{};
    json::array hashes_;
};

class Connection : public std::enable_shared_from_this<Connection> {
public:
    Connection(beast::tcp_stream stream, asio::thread_pool& workers, asio::thread_pool& packers,
               const std::filesystem::path& root, std::shared_ptr<PreparedWorker> prepared, std::function<void()> closed)
        : socket_(std::move(stream)), network_(socket_.get_executor()), deadline_(network_), packDeadline_(network_),
          workers_(workers), packers_(packers),
          processor_(root, std::move(prepared)), closed_(std::move(closed)) {}

    void start(http::request<http::empty_body> request) {
        setup(socket_, maxPacket);
#ifdef WEBVFG_HOST_BUFFER_STUDY
        if (traceSocketReads_) {
            asio::socket_base::receive_buffer_size size;
            beast::error_code ignored;
            beast::get_lowest_layer(socket_).socket().get_option(size, ignored);
            if (!ignored) receiveSize_ = size.value();
        }
#endif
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
        packDeadline_.cancel();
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
        constexpr int defaultWindow = 4 * 1024 * 1024;
        const int receiveWindow = separateOutput ? defaultWindow : uplinkWindow;
        tcpSocket.set_option(asio::socket_base::receive_buffer_size(receiveWindow), ignored);
        if (ignored && receiveWindow != defaultWindow)
            tcpSocket.set_option(asio::socket_base::receive_buffer_size(defaultWindow), ignored);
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
    enum ReadBlocker : unsigned { frameWorker = 1, hevcDownlink = 2, controlDownlink = 4, packQueue = 8 };

    std::size_t reservedOutputs() const {
        return std::ranges::count(outputSlots_, true);
    }

    bool outputFull(std::size_t reserved) const {
        // Include reserved results so packet assembly can always hand off to the output queue.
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
            if (reserved == outputSlots_.size() || (reserved && full)) blockers |= packQueue;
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
            const auto& next = pending_.front();
            const auto slot = next->frame ? inputSlots_.begin() + next->frame->slot : std::ranges::find(inputSlots_, false);
            if (slot == inputSlots_.end()) return;
            auto input = std::move(pending_.front());
            pending_.pop();
            try {
                processor_.admit(*input, static_cast<std::uint32_t>(slot - inputSlots_.begin()));
            } catch (const HostError& error) {
                return fail(error.code, error.what());
            }
            *slot = true;
            // Only the input executor changes slot ownership. Reconfiguration is a queue barrier.
            constexpr unsigned releaseAfter = 8;
            if (inputSlots_[1]) {
                idleFrames_ = 0;
            } else if (idleFrames_ < releaseAfter) {
                ++idleFrames_;
                if (idleFrames_ == releaseAfter && processor_.releaseSecondView()) ++releasedViews_;
            }
            recycleInput(*input);
            ready_.push(input);
            acknowledge(input->frame->pts);
            dispatch();
        }
    }

    void recycleInput(Input& input) {
        input.buffer.consume(input.buffer.size());
        if (!spare_.empty()) {
            // Keep one reusable buffer during bursts. Slots and pending reads keep their own credit.
            if (input.buffer.capacity() > spare_.back().capacity()) std::swap(input.buffer, spare_.back());
#ifdef WEBVFG_HOST_BUFFER_STUDY
            inputBufferBytes_ -= input.buffer.capacity();
#endif
            input.buffer = beast::flat_buffer{maxPacket};
            return;
        }
        spare_.push_back(std::move(input.buffer));
    }

    void discardQueuedWork() {
        pending_ = {};
        ready_ = {};
        encoded_ = {};
        spare_.clear();
        spareOutput_ = FrameBytes{};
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

    void reserveInput(Input& input) {
        // No earlier message may still need admission or replace the mapping.
        // The next read cannot begin until this message ends.
        if (processingControl_ || !pending_.empty()) return;
        const auto slot = std::ranges::find(inputSlots_, false);
        if (slot == inputSlots_.end()) return;
        input.frame = processor_.parseHeader(input, static_cast<std::uint32_t>(slot - inputSlots_.begin()));
        input.directPixels = processor_.inputBuffer(*input.frame);
        *slot = true;
    }

    asio::mutable_buffer nextChunk(Input& input) {
        if (!input.directPixels.empty()) {
            const auto remaining = input.directPixels.subspan(input.bytesRead - inputHeader::size);
            // A fragmented message can end with an empty FIN. Never read past the slot.
            if (remaining.empty()) return asio::buffer(&input.overflow, 1);
            return asio::buffer(remaining.data(), std::min(socketReadChunk, remaining.size()));
        }
        auto end = maxPacket;
        if (input.bytesRead < inputHeader::size) end = inputHeader::size;
        else if (socket_.got_text() && input.bytesRead < maxControlSize) end = maxControlSize;
#ifdef WEBVFG_HOST_BUFFER_STUDY
        const auto capacity = input.buffer.capacity();
#endif
        const auto chunk = input.buffer.prepare(std::min(socketReadChunk, end - input.bytesRead));
#ifdef WEBVFG_HOST_BUFFER_STUDY
        inputBufferBytes_ += input.buffer.capacity() - capacity;
#endif
        return chunk;
    }

    void readChunk(const std::shared_ptr<Input>& input) {
        if (input->bytesRead == maxPacket) return close();
        const auto chunk = nextChunk(*input);
        socket_.async_read_some(chunk, [self = shared_from_this(), input](beast::error_code error, std::size_t size) {
            if (self->closedFlag_ || self->failing_) return;
            if (error) return self->close();
            input->bytesRead += size;
            if (input->directPixels.empty()) input->buffer.commit(size);
            else if (input->bytesRead > inputHeader::size + input->directPixels.size())
                return self->fail("invalid_frame", "Invalid video frame format or size.");
            if (self->traceSocketReads_ && size) {
                const auto completed = Clock::now();
                if (input->readChunks++ == 0) input->firstChunk = completed;
                else {
                    const auto gap = std::chrono::duration<double, std::milli>(completed - input->lastChunk).count();
                    input->longestReadGap = std::max(input->longestReadGap, gap);
                    if (gap >= 2 && input->readGaps.size() < 32) {
                        const auto offset = std::chrono::duration<double, std::milli>(completed - input->firstChunk).count();
                        input->readGaps.emplace_back(json::array{offset, gap, input->bytesRead - size, input->bytesRead});
                    }
                }
                input->lastChunk = completed;
            }
            if (!self->socket_.is_message_done()) {
                if (size && input->bytesRead == inputHeader::size && self->socket_.got_binary()) {
                    try {
                        self->reserveInput(*input);
                    } catch (const HostError& failure) {
                        return self->fail(failure.code, failure.what());
                    }
                }
                return self->readChunk(input);
            }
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
        // Reconfiguration may replace mappings and the output clock only after all prior groups finish.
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
        if (packing_ || encoded_.empty()) return;
        auto job = std::move(encoded_.front());
        encoded_.pop();
        packing_ = true;
        packDeadline_.expires_after(3s);
        const auto self = shared_from_this();
        packDeadline_.async_wait([self](beast::error_code error) {
            if (!error && self->packing_ && Clock::now() >= self->packDeadline_.expiry())
                self->fail("frame_processing_failed", "HEVC packet assembly timed out.");
        });
        asio::post(packers_, [self, job = std::move(job), bytes = std::move(spareOutput_)]() mutable {
            std::optional<Output> output;
            std::string error;
            try {
                output = self->processor_.pack(*job.first, job.second, std::move(bytes));
            } catch (const std::exception& failure) {
                error = failure.what();
            }
            asio::post(self->network_, [self, slot = job.second.outputSlot, output = std::move(output),
                                        error = std::move(error)]() mutable {
                if (self->closedFlag_ || self->failing_) return;
                self->packDeadline_.cancel();
                self->packing_ = false;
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
            store(output.bytes, outputHeader::packetId, packetId_);
            output.stages[0] = packetId_;
            output.queued = Clock::now();
            output.queueDepth = outgoingVideo_;
        }
#ifdef WEBVFG_HOST_BUFFER_STUDY
        outputBufferBytes_ += output.bytes.capacity();
        if (output.profile) {
            std::size_t spareBytes{};
            if (traceSocketReads_) {
                auto& timing = output.stages.back().as_object().at("socketTiming").as_object();
                timing["receiveSize"] = receiveSize_;
                if (const auto info = platform::tcpState(beast::get_lowest_layer(socket_).socket().native_handle())) {
                    timing["receiveWindow"] = info->window;
                    timing["receiveBuffer"] = info->buffer;
                }
            }
            for (const auto& buffer : spare_) spareBytes += buffer.capacity();
            output.stages.back().as_object()["buffers"] = json::object{{"inputBytes", inputBufferBytes_},
                {"releasedViews", releasedViews_},
                {"spareBytes", spareBytes}, {"spareCount", spare_.size()}, {"outputBytes", outputBufferBytes_}};
        }
#endif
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
#ifdef WEBVFG_HOST_BUFFER_STUDY
        const auto before = traceSocketReads_ && output->profile ?
            platform::tcpState(beast::get_lowest_layer(*downlink_).socket().native_handle()) : std::nullopt;
#endif
        const auto start = Clock::now();
        if (output->profile) store(output->bytes, outputHeader::sendAt, epoch());
        const auto data = binary ? asio::buffer(output->bytes) : asio::buffer(output->text);
        downlink_->async_write(data, [self = shared_from_this(), output, start
#ifdef WEBVFG_HOST_BUFFER_STUDY
            , before
#endif
            ]
                (beast::error_code error, std::size_t) {
            const auto done = Clock::now();
            if (output->profile) {
                output->stages[1] = milliseconds(done - start);
                auto& details = output->stages[10].as_object();
                details["writeDoneEpoch"] = epoch();
                details["hostSendQueueMs"] = milliseconds(start - output->queued);
                details["outputQueueDepth"] = output->queueDepth;
#ifdef WEBVFG_HOST_BUFFER_STUDY
                if (auto* timing = details.if_contains("socketTiming")) {
                    auto& trace = timing->as_object();
                    trace["write"] = monotonicMs(start);
                    trace["done"] = monotonicMs(done);
                    if (before && !error) {
                        const auto after = platform::tcpState(beast::get_lowest_layer(*self->downlink_).socket().native_handle());
                        if (after) {
                            trace["rwinMs"] = after->limitedByWindow - before->limitedByWindow;
                            trace["cwndMs"] = after->limitedByCongestion - before->limitedByCongestion;
                            trace["retransmitted"] = after->retransmitted - before->retransmitted;
                        }
                    }
                }
#endif
            }
            self->downlinkQueue_.pop();
            if (error) self->outputClosed_ = true;
            if (!self->outputClosed_ && !self->downlinkQueue_.empty()) {
                // A second video group waiting behind this write indicates downlink backpressure.
                // Keep one async write in flight and let Winsock use its live buffer directly.
                if (!self->sendBufferTried_ && !output->bytes.empty() && !self->downlinkQueue_.front()->bytes.empty()) {
                    self->sendBufferTried_ = true;
                    beast::error_code ignored;
                    beast::get_lowest_layer(*self->downlink_).socket().set_option(asio::socket_base::send_buffer_size(0), ignored);
                }
                self->writeOutput();
            }
            asio::post(self->network_, [self, output, error] { self->writeDone(output, error); });
        });
    }

    void writeDone(const std::shared_ptr<Output>& output, beast::error_code error) {
        if (closedFlag_) return;
        if (error) return close();
#ifdef WEBVFG_HOST_BUFFER_STUDY
        outputBufferBytes_ -= output->bytes.capacity();
#endif
        --outgoingCount_;
        if (!output->bytes.empty()) {
            --outgoingVideo_;
            // Only the input executor recycles completed writes. Clear even the
            // header so a non-profiled packet cannot inherit timing fields.
            const auto capacity = output->bytes.capacity();
            if (!failing_ && capacity <= maxSpareOutputBytes && capacity > spareOutput_.capacity()) {
                output->bytes.clear();
                spareOutput_ = std::move(output->bytes);
            }
        }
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
        if (!outgoingCount_ && failing_) {
            // A completed write may still be buffered. Give the receiver a
            // chance to read the error before tearing down either TCP stream.
            // fail() already armed the deadline for an unresponsive peer.
            asio::post(outputNetwork_, [self = shared_from_this()] {
                if (self->outputClosed_) return;
                self->downlink_->async_close(ws::close_code::internal_error, [self](beast::error_code) {
                    asio::post(self->network_, [self] { self->close(); });
                });
            });
            return;
        }
        schedule();
    }

    void fail(std::string_view code, std::string_view diagnostic) {
        if (closedFlag_ || failing_) return;
        failing_ = true;
        packDeadline_.cancel();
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
    asio::steady_timer deadline_, packDeadline_;
    asio::thread_pool& workers_;
    asio::thread_pool& packers_;
    FrameProcessor processor_;
    std::function<void()> closed_;
    std::queue<std::shared_ptr<Input>> pending_, ready_;
    std::queue<std::pair<std::shared_ptr<Input>, EncodedFrame>> encoded_;
    std::array<bool, sharedInputSlots> inputSlots_{};
    std::array<bool, sharedOutputSlots> outputSlots_{};
    std::vector<beast::flat_buffer> spare_;
    FrameBytes spareOutput_;
    unsigned idleFrames_{}, releasedViews_{};
#ifdef WEBVFG_HOST_BUFFER_STUDY
    int receiveSize_{};
    std::size_t inputBufferBytes_{}, outputBufferBytes_{};
#endif
    std::queue<std::shared_ptr<Output>> downlinkQueue_;
    std::queue<std::string> acknowledgements_;
    std::size_t outgoingCount_{}, outgoingVideo_{};
    json::array sendTrace_;
    json::array ingress_;
    std::uint32_t packetId_{}, groupId_{};
    bool closedFlag_{};
    bool failing_{};
    bool processingControl_{};
    bool processingFrame_{};
    bool packing_{};
    bool reading_{};
    bool outputClosed_{}; // Accessed by the output executor.
    bool sendBufferTried_{};
    bool uplinkReady_{}, downlinkReady_{};
    const bool traceSocketReads_ = !platform::environmentPath("WEBVFG_UPLINK_TRACE_SOCKET_READS").empty();
    std::optional<Clock::time_point> previousReadEnd_;
    Clock::time_point previousReadArmed_, previousReadFirstChunk_, readStallStart_;
    unsigned readBlockers_{};
    std::vector<ReadStall> readStalls_;
};

class Host {
public:
    explicit Host(std::filesystem::path root)
        : root_(std::move(root)),
          listener_(listenForChrome(io_, true)), outputListener_(listenForChrome(outputIo_, false)),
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
            stopAccepting(listener_, handshakes_);
            cancelPreparation();
            stopSession();
        });
        workers_.join();
        packers_.join();
        asio::post(outputIo_, [this] { stopAccepting(outputListener_, outputHandshakes_); });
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

    json::object control(const json::object& message) {
        expire();
        const auto action = string(message, "action");
        if (action == "status") return status();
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
            const auto& probe = permissionProbes_.emplace_back(std::string(origin), platform::randomHex(),
                platform::randomHex(), Clock::now() + 70s, receiveOnly);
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
        session_ = Session{platform::randomHex(), platform::randomHex(), platform::randomHex(), std::string(owner),
                           std::string(origin), Clock::now() + 12s, size, {}};
        handshake_ = HandshakeStatus{session_->id};
        return connectionDetails();
    }

    struct Upgrade {
        explicit Upgrade(tcp::socket socket) : stream(std::move(socket)) { parser.header_limit(handshakeHeaderLimit); }
        beast::tcp_stream stream;
        beast::flat_buffer buffer{handshakeHeaderLimit};
        http::request_parser<http::empty_body> parser;
    };
    using Handshakes = std::vector<std::shared_ptr<Upgrade>>;

    static void stopAccepting(tcp::acceptor& listener, const Handshakes& handshakes) {
        beast::error_code ignored;
        listener.close(ignored);
        // Closing the acceptor leaves already accepted sockets open.
        for (const auto& upgrade : handshakes) upgrade->stream.close();
    }

    void accept(tcp::acceptor& listener, Handshakes& handshakes) {
        listener.async_accept([this, &listener, &handshakes](beast::error_code error, tcp::socket socket) {
            if (!listener.is_open()) return;
            if (!error && handshakes.size() < 16) {
                auto upgrade = std::make_shared<Upgrade>(std::move(socket));
                handshakes.push_back(upgrade);
                upgrade->stream.expires_after(4s);
                http::async_read(upgrade->stream, upgrade->buffer, upgrade->parser,
                    [this, &listener, &handshakes, upgrade](beast::error_code readError, std::size_t) {
                        std::erase(handshakes, upgrade);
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
                    session_->connection = std::make_shared<Connection>(std::move(upgrade->stream), workers_, packers_, root_,
                        std::move(prepared), [this, id] {
                            if (session_ && session_->id == id) session_.reset();
                        });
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
    asio::thread_pool packers_{1};
    asio::steady_timer preparationTimer_{io_};
    tcp::acceptor listener_, outputListener_;
    const unsigned port_, outputPort_;
    std::optional<Session> session_;
    std::optional<Preparation> preparation_;
    std::optional<HandshakeStatus> handshake_;
    std::vector<PermissionProbe> permissionProbes_;
    Handshakes handshakes_, outputHandshakes_;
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

int main(int argc, char** argv) {
    try {
        if (argc < 2) return 1;
        auto config = platform::executablePath();
        config.replace_extension(".txt");
        std::ifstream file(config);
        std::string directory, origin;
        if (!std::getline(file, directory) || !std::getline(file, origin) ||
            !origin.starts_with("chrome-extension://") || origin.size() != 51 ||
            origin.substr(19).find_first_not_of("abcdefghijklmnop") != std::string::npos ||
            origin + "/" != argv[1]) return 1;
        const std::filesystem::path root(std::u8string(directory.begin(), directory.end()));

        platform::binaryStdio();
        if (!platform::runtimeAvailable(root)) {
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
