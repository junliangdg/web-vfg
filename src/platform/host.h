#pragma once

#include <cstdint>
#include <filesystem>
#include <optional>
#include <span>
#include <string>

namespace platform {
std::string randomHex();
std::string base64(std::span<const std::uint8_t> bytes);
std::string pixelDigest(std::span<const std::uint8_t> pixels);
bool runtimeAvailable(const std::filesystem::path& root);
#ifdef WEBVFG_HOST_BUFFER_STUDY
struct TcpState {
    std::uint64_t window, buffer, limitedByWindow, limitedByCongestion, retransmitted;
};
std::optional<TcpState> tcpState(std::uintptr_t socket);
#endif
}
