#pragma once

#include "frame_ipc.h"
#include "frame_mp4.h"

#include <windows.h>

#include <filesystem>
#include <functional>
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
    bool running();
    void cancel();
    void copyPixels(std::uint32_t slot, std::span<const std::uint8_t> pixels);
    std::span<const std::uint8_t> pixels(std::uint32_t slot, std::size_t length) const {
        return {pixels_ + slot * slotBytes_, length};
    }

    struct Result {
        std::array<float, 5> timings;
        float runMs{}, syncMs{};
        bool boostRequested{};
        std::array<float, maxEncodedFrames> encode{};
        std::array<std::span<const std::uint8_t>, maxEncodedFrames> frames;
        std::uint32_t count{};
        double bitstreamRecoveryMs{}, bitstreamDeliveryMs{};
        double encodeWaitMs{};
        std::int64_t startedAt{};
    };
    Result enhance(const FrameRequest& request, const std::function<void()>& inputConsumed);

private:
    void reset();
    void read(std::span<std::uint8_t> bytes);

    std::mutex mutex_;
    bool cancelled_{};
    HANDLE job_{};
    HANDLE request_{};
    HANDLE response_{};
    std::uint8_t* pixels_{};
    // Reconfiguration is a queue barrier. Only reset after all mux views have expired.
    const std::uint8_t* bitstream_{};
    std::size_t slotBytes_{};
};
