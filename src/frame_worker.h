#pragma once

#include "frame_ipc.h"

#include <array>
#include <filesystem>
#include <functional>
#include <memory>
#include <span>
#include <vector>

class FrameWorker {
public:
    FrameWorker();
    ~FrameWorker();
    FrameWorker(const FrameWorker&) = delete;
    FrameWorker& operator=(const FrameWorker&) = delete;

    std::vector<std::uint8_t> start(const std::filesystem::path& root, unsigned width, unsigned height);
    bool running();
    void cancel();
    std::span<std::uint8_t> inputBuffer(std::uint32_t slot, std::size_t length);
    bool releaseSecondView();
    std::span<const std::uint8_t> pixels(std::uint32_t slot, std::size_t length) const;

    struct Result {
        float vfgMs{}, uploadMs{}, inferenceMs{}, runMs{}, syncMs{};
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
    void write(const FrameRequest& request);
    void read(std::span<std::uint8_t> bytes);

    struct Process;
    std::unique_ptr<Process> process_;
    // Reconfiguration is a queue barrier. Only reset after all mux views have expired.
    const std::uint8_t* bitstream_{};
    std::size_t slotBytes_{};
};
