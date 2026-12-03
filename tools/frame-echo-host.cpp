#include <boost/beast.hpp>
#include <boost/json/src.hpp>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <deque>
#include <iostream>
#include <memory>
#include <vector>

namespace {
namespace asio = boost::asio;
namespace beast = boost::beast;
namespace ws = beast::websocket;
namespace http = beast::http;
namespace json = boost::json;
using asio::ip::tcp;
using Clock = std::chrono::steady_clock;
constexpr std::size_t pixels = 3840 * 2160;
constexpr std::size_t nv12Packet = 12 + pixels * 3 / 2;
constexpr std::size_t maximumPacket = 12 + pixels * 4;
constexpr std::size_t queueLimit = 8;

using Socket = ws::stream<beast::tcp_stream, false>;

double epoch() {
    return std::chrono::duration<double, std::milli>(std::chrono::system_clock::now().time_since_epoch()).count();
}

void accept(Socket& stream, tcp::acceptor& listener, std::string_view origin, std::string_view path,
            int sendBuffer, int receiveBuffer, std::size_t fragment = 0) {
    auto& low = beast::get_lowest_layer(stream);
    listener.accept(low.socket());
    low.socket().set_option(tcp::no_delay(true));
    if (receiveBuffer >= 0) low.socket().set_option(asio::socket_base::receive_buffer_size(receiveBuffer));
    if (sendBuffer >= 0) low.socket().set_option(asio::socket_base::send_buffer_size(sendBuffer));
    beast::flat_buffer header(16 * 1024);
    http::request_parser<http::empty_body> parser;
    parser.header_limit(16 * 1024);
    http::read(low, header, parser);
    const auto& request = parser.get();
    if (request[http::field::origin] != origin || request.target() != path || !ws::is_upgrade(request)) {
        http::response<http::empty_body> rejection(http::status::forbidden, request.version());
        http::write(low, rejection);
        throw std::runtime_error("Unexpected benchmark Origin or ticket.");
    }
    stream.read_message_max(maximumPacket);
    stream.auto_fragment(fragment != 0);
    if (fragment) stream.write_buffer_bytes(fragment);
    stream.accept(request);
    listener.close();
}

class Echo {
public:
    Echo(std::string origin, const std::string& uploadTicket, const std::string& outputTicket,
         std::size_t fragment, int sendBuffer, int receiveBuffer, bool trace, std::size_t messageBytes)
        : trace_(trace), messageBytes_(messageBytes) {
        const tcp::endpoint loopback(asio::ip::address_v4::loopback(), 0);
        tcp::acceptor uploadListener(io_, loopback), outputListener(io_, loopback);
        std::cout << json::serialize(json::object{{"port", uploadListener.local_endpoint().port()},
            {"outputPort", outputListener.local_endpoint().port()}}) << std::endl;
        accept(upload_, uploadListener, origin, "/frames?ticket=" + uploadTicket, 2 * 1024 * 1024, receiveBuffer);
        accept(output_, outputListener, origin, "/output?ticket=" + outputTicket, sendBuffer, receiveBuffer, fragment);
        output_.async_read(disconnect_, [this](beast::error_code error, std::size_t) {
            if (!ended(error)) throw std::runtime_error("Unexpected benchmark downlink message.");
        });
        read();
        io_.run();
        std::cout << json::serialize(json::object{{"readFrames", readFrames_}, {"writtenFrames", writtenFrames_},
            {"queuePeak", queuePeak_}, {"queueP95Ms", percentile(queuedMs_)}, {"writeP95Ms", percentile(writeMs_)},
            {"frames", std::move(frames_)}}) << std::endl;
    }

private:
    struct Packet {
        beast::flat_buffer bytes{maximumPacket};
        Clock::time_point queued;
        double pts{}, armedAt{}, firstReadAt{}, readAt{}, writeAt{};
    };

    static double elapsed(Clock::time_point at) {
        return std::chrono::duration<double, std::milli>(Clock::now() - at).count();
    }

    static double percentile(std::vector<double>& values) {
        if (values.empty()) return 0;
        std::ranges::sort(values);
        return values[(values.size() - 1) * 95 / 100];
    }

    bool ended(beast::error_code error) {
        if (!error) return false;
        if (error != ws::error::closed && error != asio::error::connection_reset && error != asio::error::operation_aborted)
            throw beast::system_error(error);
        io_.stop();
        return true;
    }

    void read() {
        if (reading_ || outgoing_.size() >= queueLimit || acknowledgements_.size() >= queueLimit) return;
        auto packet = spare_.empty() ? std::make_unique<Packet>() : std::move(spare_.back());
        if (!spare_.empty()) spare_.pop_back();
        if (configured_ && !download_) packet->bytes.reserve(nv12Packet);
        auto& bytes = packet->bytes;
        reading_ = true;
        packet->armedAt = trace_ ? epoch() : 0;
        packet->firstReadAt = 0;
        if (trace_) return readSome(std::move(packet));
        upload_.async_read(bytes, [this, packet = std::move(packet)](beast::error_code error, std::size_t) mutable {
            if (!ended(error)) readDone(std::move(packet));
        });
    }

    void readSome(std::unique_ptr<Packet> packet) {
        auto& bytes = packet->bytes;
        upload_.async_read_some(bytes, 256 * 1024, [this, packet = std::move(packet)](beast::error_code error, std::size_t count) mutable {
            if (ended(error)) return;
            if (count && !packet->firstReadAt) packet->firstReadAt = epoch();
            if (upload_.is_message_done()) readDone(std::move(packet));
            else readSome(std::move(packet));
        });
    }

    void readDone(std::unique_ptr<Packet> packet) {
        reading_ = false;
        const auto data = packet->bytes.data();
        if (upload_.got_text()) {
            if (data.size() > 512) throw std::runtime_error("Unexpected benchmark control message size.");
            configure({static_cast<const char*>(data.data()), data.size()});
            packet->bytes.consume(data.size());
            spare_.push_back(std::move(packet));
        } else {
            if (!configured_ || download_ || (data.size() != nv12Packet && data.size() != maximumPacket))
                throw std::runtime_error("Unexpected echo packet size.");
            std::memcpy(&packet->pts, static_cast<const char*>(data.data()) + 4, sizeof(packet->pts));
            if (!std::isfinite(packet->pts)) throw std::runtime_error("Invalid echo timestamp.");
            packet->readAt = epoch();
            acknowledgements_.push_back(json::serialize(json::object{{"accepted", packet->pts}, {"hostReceivedAt", packet->readAt}}));
            if (acknowledgements_.size() == 1) acknowledge();
            ++readFrames_;
            if (uploadOnly_) {
                packet->bytes.consume(data.size());
                spare_.push_back(std::move(packet));
            } else {
                packet->queued = Clock::now();
                outgoing_.push_back(std::move(packet));
                queuePeak_ = std::max(queuePeak_, outgoing_.size());
                if (outgoing_.size() == 1) write();
            }
        }
        read();
    }

    void configure(std::string_view text) {
        const auto command = json::parse(text).as_object();
        if (command.at("type") == "profile") return;
        if (command.at("type") != "configure" || command.at("width") != 3840 || command.at("height") != 2160 ||
            !outgoing_.empty() || download_) throw std::runtime_error("Unexpected benchmark configuration.");
        const auto mode = command.if_contains("mode");
        download_ = mode && (*mode == "download" || *mode == "download-capacity");
        uploadOnly_ = mode && (*mode == "upload" || *mode == "upload-capacity");
        paced_ = mode && *mode == "download";
        configured_ = true;
        const auto reply = json::serialize(json::object{{"generation", command.at("generation")}, {"inputWidth", 3840},
            {"inputHeight", 2160}, {"pixelFormat", "hevc-lossless"}, {"asyncUplink", true}, {"benchmarkEcho", true}});
        output_.text(true);
        output_.write(asio::buffer(reply));
        output_.binary(true);
        if (download_) {
            downloadPacket_.resize(nv12Packet, 0xa5);
            nextDownload_ = Clock::now();
            writeDownload();
        }
    }

    void acknowledge() {
        upload_.text(true);
        upload_.async_write(asio::buffer(acknowledgements_.front()), [this](beast::error_code error, std::size_t) {
            if (ended(error)) return;
            acknowledgements_.pop_front();
            if (!acknowledgements_.empty()) acknowledge();
            read();
        });
    }

    void write() {
        const auto begin = Clock::now();
        auto& packet = *outgoing_.front();
        if (trace_) packet.writeAt = epoch();
        queuedMs_.push_back(elapsed(packet.queued));
        writeMessage(packet.bytes.data(), 0, [this, begin] {
            writeMs_.push_back(elapsed(begin));
            ++writtenFrames_;
            auto packet = std::move(outgoing_.front());
            outgoing_.pop_front();
            if (trace_) frames_.emplace_back(json::array{packet->pts, packet->armedAt, packet->firstReadAt,
                packet->readAt, packet->writeAt, epoch(), packet->bytes.size()});
            packet->bytes.consume(packet->bytes.size());
            spare_.push_back(std::move(packet));
            if (!outgoing_.empty()) write();
            read();
        });
    }

    void writeMessage(asio::const_buffer data, std::size_t offset, std::function<void()> complete) {
        const auto remaining = data + offset;
        const auto bytes = messageBytes_ ? std::min(messageBytes_, remaining.size()) : remaining.size();
        output_.async_write(asio::buffer(remaining, bytes), [this, data, offset, complete = std::move(complete)]
                            (beast::error_code error, std::size_t size) mutable {
            if (ended(error)) return;
            const auto next = offset + size;
            if (next == data.size()) complete();
            else writeMessage(data, next, std::move(complete));
        });
    }

    void writeDownload() {
        const auto begin = Clock::now();
        writeMessage(asio::buffer(downloadPacket_), 0, [this, begin] {
            writeMs_.push_back(elapsed(begin));
            ++writtenFrames_;
            if (!paced_) return writeDownload();
            nextDownload_ = std::max(nextDownload_ + std::chrono::nanoseconds(1'000'000'000 / 30), Clock::now());
            timer_.expires_at(nextDownload_);
            timer_.async_wait([this](beast::error_code timerError) { if (!timerError) writeDownload(); });
        });
    }

    asio::io_context io_{1};
    Socket upload_{io_}, output_{io_};
    asio::steady_timer timer_{io_};
    beast::flat_buffer disconnect_{1};
    bool configured_{}, download_{}, uploadOnly_{}, paced_{}, reading_{}, trace_{};
    std::size_t messageBytes_{};
    std::size_t queuePeak_{}, readFrames_{}, writtenFrames_{};
    Clock::time_point nextDownload_;
    std::vector<std::uint8_t> downloadPacket_;
    std::vector<std::unique_ptr<Packet>> spare_;
    std::deque<std::unique_ptr<Packet>> outgoing_;
    std::deque<std::string> acknowledgements_;
    std::vector<double> queuedMs_, writeMs_;
    json::array frames_;
};
}

int main(int argc, char** argv) {
    if (argc != 9) return 2;
    try {
        Echo echo(argv[1], argv[2], argv[3], static_cast<std::size_t>(std::stoul(argv[4])),
            std::stoi(argv[5]), std::stoi(argv[6]), std::string_view(argv[7]) == "1", std::stoul(argv[8]));
    } catch (const std::exception& error) {
        std::cerr << "Frame echo: " << error.what() << '\n';
        return 1;
    }
}
