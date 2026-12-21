#include "frame_limits.h"
#include "frame_worker.h"

#include <atomic>
#include <chrono>
#include <stdexcept>

namespace {
template<typename T>
std::span<std::uint8_t> bytes(T& value) {
    return {reinterpret_cast<std::uint8_t*>(&value), sizeof(value)};
}
}

FrameWorker::Result FrameWorker::enhance(const FrameRequest& request, const std::function<void()>& inputConsumed) {
    write(request);
    FrameNotice notice;
    read(bytes(notice));
    if (notice.kind != FrameNoticeKind::inputConsumed || notice.group != request.group || notice.slot != request.inputSlot)
        throw std::runtime_error("Invalid NVIDIA input slot release.");
    inputConsumed();

    Result result{};
    const auto* begin = bitstream_ + request.outputSlot * sharedOutputSlotBytes;
    std::size_t offset = 0;
    std::uint32_t index = 0;
    do {
        read(bytes(notice));
        if (notice.kind != FrameNoticeKind::pictureReady || notice.group != request.group || notice.slot != request.outputSlot)
            throw std::runtime_error("Unexpected NVIDIA worker output group or slot.");
        BitstreamDescriptor descriptor;
        read(bytes(descriptor));
        if (descriptor.index != index || !descriptor.count || descriptor.count > maxEncodedFrames ||
            (index && descriptor.count != result.count) ||
            !descriptor.size || descriptor.size > maxRgbaFrameBytes ||
            descriptor.size > sharedOutputSlotBytes - offset)
            throw std::runtime_error("Invalid NVIDIA bitstream descriptor.");
        if (!index) {
            result.count = descriptor.count;
            result.vfgMs = descriptor.vfgMs;
            result.uploadMs = descriptor.uploadMs;
            result.inferenceMs = descriptor.inferenceMs;
            result.runMs = descriptor.runMs;
            result.syncMs = descriptor.syncMs;
            result.startedAt = descriptor.startedAt;
        }
        std::atomic_thread_fence(std::memory_order_acquire);
        result.frames[index] = {begin + offset, descriptor.size};
        result.encode[index++] = descriptor.encodeMs;
        offset += descriptor.size;
        if (request.flags & frameProfileFlag) {
            using Clock = std::chrono::steady_clock;
            using Milliseconds = std::chrono::duration<double, std::milli>;
            const auto received = Clock::now().time_since_epoch();
            result.bitstreamRecoveryMs += Milliseconds(received - Clock::duration(descriptor.lockedAt)).count();
            result.bitstreamDeliveryMs += Milliseconds(received - Clock::duration(descriptor.copiedAt)).count();
            result.encodeWaitMs += descriptor.waitMs;
        }
    } while (index < result.count);
    return result;
}
