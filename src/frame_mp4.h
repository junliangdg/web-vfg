#pragma once

#include <array>
#include <cstdint>
#include <span>
#include <string>
#include <vector>

using FrameBytes = std::vector<std::uint8_t>;

class FrameMp4 {
public:
    static constexpr std::uint32_t timescale = 90000;

    FrameMp4(unsigned width, unsigned height, std::span<const std::uint8_t> sequence);
    FrameBytes fragment(std::span<const std::span<const std::uint8_t>> frames, std::uint32_t duration, std::size_t prefixBytes);
    std::uint64_t time() const { return time_; }

    std::string mime;
    FrameBytes initialization;

private:
    std::uint32_t number_{};
    std::uint64_t time_{};
};
