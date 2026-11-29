#pragma once

#include <cstdint>
#include <filesystem>
#include <string>
#include <vector>

struct Snapshot {
    std::uint32_t width{};
    std::uint32_t height{};
    std::vector<std::uint16_t> pixels;
};

void WriteDds(const std::filesystem::path& path, const Snapshot& snapshot);
std::string DescribePixels(const Snapshot& snapshot, const Snapshot* reference);
