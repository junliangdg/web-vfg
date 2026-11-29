#pragma once

#include "frame_mp4.h"

#include <windows.h>

#include <filesystem>
#include <mutex>
#include <string>
#include <string_view>

std::string randomHex();

class FrameWorker {
public:
    FrameWorker() = default;
    ~FrameWorker();
    FrameWorker(const FrameWorker&) = delete;
    FrameWorker& operator=(const FrameWorker&) = delete;

    FrameBytes start(const std::filesystem::path& root, unsigned width, unsigned height);
    void cancel();
    void copyPixels(std::span<const std::uint8_t> pixels);
    std::span<const std::uint8_t> pixels(std::size_t length) const { return {pixels_, length}; }

    struct Result {
        std::array<float, 5> timings;
        std::array<float, 2> encode{};
        std::vector<FrameBytes> frames;
    };
    Result enhance(std::uint32_t flags);

private:
    void reset();
    void read(std::span<std::uint8_t> bytes);

    std::mutex mutex_;
    bool cancelled_{};
    HANDLE job_{};
    HANDLE request_{};
    HANDLE response_{};
    std::uint8_t* pixels_{};
};
