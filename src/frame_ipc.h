#pragma once

#include "frame_input.h"
#include "frame_limits.h"

#include <cstddef>
#include <cstdint>

inline constexpr std::uint32_t frameIpcSignature = 0x38474656; // VFG8
inline constexpr std::uint32_t frameProfileFlag = 16;
inline constexpr unsigned maxEncodedFrames = 2;
inline constexpr unsigned sharedInputSlots = 2;
inline constexpr unsigned sharedOutputSlots = 2;
inline constexpr unsigned sharedOutputSlotBytes = maxEncodedFrames * maxRgbaFrameBytes;

// Both processes must use the same stride, including when the input layout changes mid-session.
constexpr std::size_t sharedInputSlotBytes(unsigned width, unsigned height) {
    return inputFrameBytes(static_cast<std::size_t>(width) * height, 0); // RGBA is the largest layout.
}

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
    float vfgMs, uploadMs, inferenceMs;
    float runMs, syncMs;
    float encodeMs, waitMs;
    std::uint32_t count, index, size;
};

static_assert(sizeof(FrameRequest) == 16 && sizeof(FrameNotice) == 12 && sizeof(BitstreamDescriptor) == 64);
