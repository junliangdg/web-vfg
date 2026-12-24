#pragma once

#include <array>
#include <cstdint>
#include <span>
#include <string>
#include <vector>

using FrameBytes = std::vector<std::uint8_t>;

std::string hevcMime(std::span<const std::uint8_t> sequence);
