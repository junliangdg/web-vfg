#pragma once

#include <cstddef>
#include <cstdint>

inline constexpr std::uint32_t discontinuousInput = 1;
inline constexpr std::uint32_t nv12Input = 2;
inline constexpr std::uint32_t i420Input = 8;
inline constexpr std::uint32_t bt601Matrix = 32;
inline constexpr std::uint32_t fullRangeInput = 64;
inline constexpr std::uint32_t smpte170mPrimaries = 128;
inline constexpr std::uint32_t bt470bgPrimaries = 256;
inline constexpr std::uint32_t gapReferenceInput = 1024;
inline constexpr auto inputPrimaries = smpte170mPrimaries | bt470bgPrimaries;
inline constexpr auto inputColor = bt601Matrix | fullRangeInput | inputPrimaries;
inline constexpr auto yuvInput = nv12Input | i420Input;

constexpr bool validInputFlags(std::uint32_t flags) {
    if ((flags & gapReferenceInput) && (flags & discontinuousInput)) return false;
    flags &= ~gapReferenceInput;
    const auto layout = flags & yuvInput;
    if (!layout) return (flags & ~discontinuousInput) == 0;
    return layout != yuvInput && (flags & inputPrimaries) != inputPrimaries &&
           !(flags & ~(discontinuousInput | yuvInput | inputColor));
}

constexpr std::size_t inputFrameBytes(std::size_t pixels, std::uint32_t flags) {
    return (flags & yuvInput) ? pixels * 3 / 2 : pixels * 4;
}
