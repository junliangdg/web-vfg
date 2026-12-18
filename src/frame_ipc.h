#pragma once

#include "frame_input.h"
#include "frame_limits.h"

#include <array>
#include <cstdint>

inline constexpr std::uint32_t frameIpcSignature = 0x37474656; // VFG7
inline constexpr std::uint32_t frameProfileFlag = 16;
inline constexpr std::uint32_t frameBoostFlag = 512;
inline constexpr unsigned maxEncodedFrames = 2;
inline constexpr unsigned sharedInputSlots = 2;
inline constexpr unsigned sharedOutputSlots = 2;
inline constexpr unsigned sharedOutputSlotBytes = maxEncodedFrames * maxRgbaFrameBytes;

struct FrameRequest {
    std::uint32_t group, inputSlot, flags, outputSlot;
};

enum class FrameNoticeKind : std::uint32_t { inputConsumed = 1, pictureReady };

struct FrameNotice {
    FrameNoticeKind kind;
    std::uint32_t group, slot;
};

struct BitstreamDescriptor {
    std::int64_t startedAt, lockedAt, copiedAt;
    std::array<float, 5> timings;
    float runMs, syncMs;
    float encodeMs, waitMs;
    std::uint32_t count, index, size, boostRequested;
};

static_assert(sizeof(FrameRequest) == 16 && sizeof(FrameNotice) == 12 && sizeof(BitstreamDescriptor) == 80);
