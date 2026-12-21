#include "host.h"
#include "platform.h"

#include <winsock2.h>
#include <windows.h>
#include <bcrypt.h>
#include <wincrypt.h>
#ifdef WEBVFG_HOST_BUFFER_STUDY
#include <mstcpip.h>
#endif

#include <array>
#include <stdexcept>
#include <string_view>

namespace platform {
namespace {
std::string hexString(std::span<const unsigned char> bytes) {
    constexpr std::string_view digits = "0123456789abcdef";
    std::string result;
    result.reserve(bytes.size() * 2);
    for (const auto byte : bytes) {
        result.push_back(digits[byte >> 4]);
        result.push_back(digits[byte & 15]);
    }
    return result;
}
}

std::string randomHex() {
    std::array<unsigned char, 24> bytes;
    if (BCryptGenRandom(nullptr, bytes.data(), static_cast<ULONG>(bytes.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0)
        throw std::runtime_error("Unable to generate a private frame token.");
    return hexString(bytes);
}

bool runtimeAvailable(const std::filesystem::path& root) {
    return std::filesystem::is_regular_file(root / "build/native-player/Release/vfg-frames.exe") &&
           std::filesystem::is_regular_file(root / "build/sdk-cache/nvvfx/libs" / libraryName(NvidiaLibrary::generation));
}

std::string base64(std::span<const std::uint8_t> bytes) {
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
    return hexString(digest);
}

#ifdef WEBVFG_HOST_BUFFER_STUDY
std::optional<TcpState> tcpState(std::uintptr_t socket) {
    DWORD version = 1, length{};
    TCP_INFO_v1 info{};
    if (WSAIoctl(socket, SIO_TCP_INFO, &version, sizeof(version), &info, sizeof(info), &length, nullptr, nullptr))
        return std::nullopt;
    return TcpState{info.RcvWnd, info.RcvBuf, info.SndLimTimeRwin, info.SndLimTimeCwnd, info.BytesRetrans};
}
#endif
}
