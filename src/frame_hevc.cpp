#include "frame_hevc.h"

#include <algorithm>
#include <format>
#include <stdexcept>

namespace {
template<class Receive>
void annexB(std::span<const std::uint8_t> data, Receive receive) {
    constexpr std::array<std::uint8_t, 3> start{0, 0, 1};
    auto marker = std::search(data.begin(), data.end(), start.begin(), start.end());
    while (marker != data.end()) {
        const auto begin = marker + start.size();
        marker = std::search(begin, data.end(), start.begin(), start.end());
        auto end = marker;
        while (end != begin && end[-1] == 0) --end;
        if (end - begin >= 2) receive((begin[0] >> 1) & 63, std::span(begin, end));
    }
}

}

std::string hevcMime(std::span<const std::uint8_t> sequence) {
    std::array<std::span<const std::uint8_t>, 3> sets{};
    annexB(sequence, [&](int kind, auto nal) {
        if (kind >= 32 && kind <= 34) sets[kind - 32] = nal;
    });
    if (std::ranges::any_of(sets, [](auto nal) { return nal.empty(); })) {
        throw std::runtime_error("NVENC did not return HEVC VPS, SPS and PPS.");
    }
    FrameBytes sps;
    unsigned zeroBytes = 0;
    for (auto byte : sets[1].subspan(2)) {
        if (zeroBytes == 2 && byte == 3) {
            zeroBytes = 0;
            continue;
        }
        sps.push_back(byte);
        zeroBytes = byte == 0 ? zeroBytes + 1 : 0;
    }
    if (sps.size() < 13 || (sps[1] & 31) != 1) {
        throw std::runtime_error("NVENC did not produce the HEVC Main profile.");
    }
    const auto profile = std::span(sps).subspan(1, 12);
    std::uint32_t compatibility = 0;
    for (unsigned bit = 0; bit < 32; ++bit) {
        compatibility |= static_cast<std::uint32_t>((profile[1 + bit / 8] >> (7 - bit % 8)) & 1) << bit;
    }
    auto mime = std::format("video/mp4; codecs=\"hvc1.1.{:X}.{}{}", compatibility, profile[0] & 32 ? 'H' : 'L', profile[11]);
    auto constraints = profile.subspan(5, 6);
    while (!constraints.empty() && constraints.back() == 0) constraints = constraints.first(constraints.size() - 1);
    for (auto byte : constraints) mime += std::format(".{:02X}", byte);
    mime += '"';
    return mime;
}
