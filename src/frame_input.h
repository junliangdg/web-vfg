#pragma once

#include <cstdint>

inline constexpr std::uint32_t nv12Input = 2;
inline constexpr std::uint32_t i420Input = 8;
inline constexpr std::uint32_t bt601Matrix = 32;
inline constexpr std::uint32_t fullRangeInput = 64;
inline constexpr std::uint32_t smpte170mPrimaries = 128;
inline constexpr std::uint32_t bt470bgPrimaries = 256;
inline constexpr auto inputPrimaries = smpte170mPrimaries | bt470bgPrimaries;
inline constexpr auto inputColor = bt601Matrix | fullRangeInput | inputPrimaries;

constexpr bool validInputFlags(std::uint32_t flags) {
    const auto layout = flags & (nv12Input | i420Input);
    if (!layout) return (flags & ~1u) == 0;
    return layout != (nv12Input | i420Input) && (flags & inputPrimaries) != inputPrimaries &&
           !(flags & ~(1u | nv12Input | i420Input | inputColor));
}
