#pragma once

#include "frame_timings.h"

#include <cstddef>
#include <filesystem>
#include <iosfwd>
#include <memory>
#include <span>
#include <vector>

struct NvidiaOptions {
    std::filesystem::path vfxDir;
    unsigned inputWidth;
    unsigned inputHeight;
};

enum class FramePair { anchor, midpointAndAnchor };

class CudaFramePipeline {
public:
    explicit CudaFramePipeline(const NvidiaOptions& options);
    ~CudaFramePipeline();

    std::vector<std::byte> sequence();
    void upload(const void* pixels, unsigned flags, bool measure);
    FramePair generate(unsigned flags);
    void convert(bool midpoint);
    std::uint32_t encode(bool keyframe, std::span<std::byte> destination,
                         EncodeTimings* timing, EncodeStageTimings* stages);
#ifdef WEBVFG_HEVC_PIXEL_CHECK
    void writeReference(std::ostream& reference);
#endif
    VfgTimings lastVfgTimings() const;
    CudaFrameTimings stageTimings() const;

private:
    struct State;
    std::unique_ptr<State> state_;
};
