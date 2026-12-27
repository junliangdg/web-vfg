#include "frame_limits.h"
#include "frame_worker.h"

#include <atomic>
#include <chrono>
#include <cstring>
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
    FrameReplyBytes reply;
    read(reply);
    std::memcpy(&notice, reply.data(), sizeof(notice));
    if (notice.kind != FrameNoticeKind::pictureReady || notice.group != request.group || notice.slot != request.outputSlot)
        throw std::runtime_error("Unexpected NVIDIA worker output group or slot.");
    BitstreamDescriptor descriptor;
    std::memcpy(&descriptor, reply.data() + sizeof(notice), sizeof(descriptor));
    if (descriptor.index || descriptor.count > 1 || descriptor.size > sharedOutputSlotBytes ||
        (descriptor.size == 0) != (descriptor.count == 0))
        throw std::runtime_error("Invalid NVIDIA bitstream descriptor.");
    result.count = descriptor.count;
    result.vfgMs = descriptor.vfgMs;
    result.uploadMs = descriptor.uploadMs;
    result.inferenceMs = descriptor.inferenceMs;
    result.runMs = descriptor.runMs;
    result.syncMs = descriptor.syncMs;
    result.startedAt = descriptor.startedAt;
    std::atomic_thread_fence(std::memory_order_acquire);
    result.frame = {begin, descriptor.size};
    result.encodeMs = descriptor.encodeMs;
    if (result.count && (request.flags & frameProfileFlag)) {
        using Clock = std::chrono::steady_clock;
        using Milliseconds = std::chrono::duration<double, std::milli>;
        const auto received = Clock::now().time_since_epoch();
        result.bitstreamRecoveryMs += Milliseconds(received - Clock::duration(descriptor.lockedAt)).count();
        result.bitstreamDeliveryMs += Milliseconds(received - Clock::duration(descriptor.copiedAt)).count();
        result.encodeWaitMs += descriptor.waitMs;
    }
    return result;
}
