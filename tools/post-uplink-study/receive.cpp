#include <boost/beast.hpp>
#include <boost/json/src.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <iostream>
#include <memory>
#include <string>
#include <thread>
#include <vector>

namespace {
namespace asio = boost::asio;
namespace beast = boost::beast;
namespace http = beast::http;
namespace ws = beast::websocket;
namespace json = boost::json;
using asio::ip::tcp;
constexpr std::size_t packetSize = 12 + 3840 * 2160 * 3 / 2;
constexpr std::size_t chunkSize = 256 * 1024;
std::atomic<unsigned> preflights{};

double epoch() {
    return std::chrono::duration<double, std::milli>(std::chrono::system_clock::now().time_since_epoch()).count();
}

struct Packet {
    std::vector<std::uint8_t> bytes = std::vector<std::uint8_t>(packetSize);
    std::size_t offset{};
    double first{}, last{}, maxGap{};

    asio::mutable_buffer next() {
        return asio::buffer(bytes.data() + offset, std::min(chunkSize, bytes.size() - offset));
    }

    void advance(std::size_t count) {
        if (!count) return;
        const auto at = epoch();
        if (!offset) first = at;
        else maxGap = std::max(maxGap, at - last);
        last = at;
        offset += count;
    }

    std::string finish(unsigned connection) {
        if (offset != bytes.size()) throw std::runtime_error("Unexpected packet length");
        std::uint32_t id{};
        std::memcpy(&id, bytes.data(), sizeof(id));
        if (id == 0 && !std::all_of(bytes.begin() + sizeof(id), bytes.end(), [](auto value) { return value == 0xa5; }))
            throw std::runtime_error("Fixture bytes changed");
        const auto response = json::serialize(json::object{{"id", id}, {"first", first}, {"last", last},
            {"maxGap", maxGap}, {"connection", connection}, {"preflights", preflights.load()}});
        offset = 0;
        maxGap = 0;
        return response;
    }
};

void receiveWebSocket(beast::tcp_stream stream, const http::request<http::buffer_body>& request, unsigned connection) {
    ws::stream<beast::tcp_stream, false> socket(std::move(stream));
    socket.read_message_max(packetSize);
    socket.accept(request);
    Packet packet;
    for (;;) {
        beast::error_code error;
        packet.advance(socket.read_some(packet.next(), error));
        if (error == ws::error::closed || error == asio::error::connection_reset || error == asio::error::eof) return;
        if (error) throw beast::system_error(error);
        if (socket.is_message_done()) {
            if (socket.got_text()) throw std::runtime_error("Expected binary WebSocket data");
            const auto response = packet.finish(connection);
            socket.text(true);
            socket.write(asio::buffer(response));
        }
    }
}

void receive(tcp::socket socket, std::string_view origin, std::string_view path, unsigned connection) {
    socket.set_option(tcp::no_delay(true));
    beast::tcp_stream stream(std::move(socket));
    beast::flat_buffer header(16 * 1024);
    std::unique_ptr<Packet> packet;
    for (;;) {
        http::request_parser<http::buffer_body> parser;
        parser.header_limit(8 * 1024);
        parser.body_limit(packetSize);
        beast::error_code error;
        http::read_header(stream, header, parser, error);
        if (error == http::error::end_of_stream || error == asio::error::connection_reset) return;
        if (error) throw beast::system_error(error);
        const auto& request = parser.get();
        http::response<http::string_body> response(http::status::forbidden, request.version());
        if (request[http::field::origin] != origin || request.target() != path) {
            response.prepare_payload();
            http::write(stream, response);
            return;
        }
        if (ws::is_upgrade(request)) {
            receiveWebSocket(std::move(stream), request, connection);
            return;
        }
        response.set(http::field::access_control_allow_origin, origin);
        response.set(http::field::vary, "Origin");
        response.set(http::field::cache_control, "no-store");
        response.keep_alive(request.keep_alive());
        if (request.method() == http::verb::options && parser.is_done() &&
            request[http::field::access_control_request_method] == "POST" &&
            request[http::field::access_control_request_headers] == "content-type") {
            response.result(http::status::no_content);
            response.set(http::field::access_control_allow_methods, "POST");
            response.set(http::field::access_control_allow_headers, "content-type");
            response.set(http::field::access_control_max_age, "600");
            ++preflights;
        } else if (request.method() == http::verb::post && parser.content_length() == packetSize &&
                   request[http::field::content_type] == "application/octet-stream") {
            if (!packet) packet = std::make_unique<Packet>();
            const auto prefetched = asio::buffer_copy(packet->next(), header.data());
            packet->advance(prefetched);
            header.consume(prefetched);
            while (packet->offset < packetSize) packet->advance(stream.read_some(packet->next()));
            const auto acknowledgment = packet->finish(connection);
            if (path.ends_with("/header-ack")) {
                response.result(http::status::no_content);
                response.set(http::field::access_control_expose_headers, "X-Upload-Ack");
                response.set("X-Upload-Ack", acknowledgment);
            } else {
                response.result(http::status::ok);
                response.set(http::field::content_type, "application/json");
                response.body() = acknowledgment;
            }
        } else {
            response.result(http::status::bad_request);
            response.keep_alive(false);
        }
        response.prepare_payload();
        http::write(stream, response);
        if (!response.keep_alive()) return;
    }
}
}

int main(int argc, char** argv) {
    if (argc != 3) return 2;
    asio::io_context context;
    tcp::acceptor listener(context, {asio::ip::address_v4::loopback(), 0});
    std::cout << listener.local_endpoint().port() << std::endl;
    for (unsigned connection = 1;; ++connection) {
        auto socket = listener.accept();
        std::thread([socket = std::move(socket), origin = std::string(argv[1]), path = std::string(argv[2]), connection]() mutable {
            try {
                receive(std::move(socket), origin, path, connection);
            } catch (const std::exception& error) {
                std::cerr << error.what() << '\n';
            }
        }).detach();
    }
}
