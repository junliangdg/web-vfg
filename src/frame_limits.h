#pragma once

#include <algorithm>
#include <cstdint>

inline constexpr unsigned maxLongEdge = 3840;
inline constexpr unsigned maxShortEdge = 2160;
inline constexpr unsigned maxRgbaFrameBytes = maxLongEdge * maxShortEdge * 4;

constexpr bool validFrameSize(std::int64_t width, std::int64_t height) {
    return width >= 2 && height >= 2 && width % 2 == 0 && height % 2 == 0 &&
           std::max(width, height) <= maxLongEdge && std::min(width, height) <= maxShortEdge;
}
