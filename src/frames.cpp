#include "frame_ipc.h"
#include "nvidia.h"
#include "platform.h"

#include <array>
#include <atomic>
#include <charconv>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>

#if defined(WEBVFG_HEVC_PIXEL_CHECK) || defined(WEBVFG_FRAME_STAGE_CHECK)
#include <fstream>
#endif

namespace {

bool send(std::FILE* pipe, const void* buffer, std::size_t bytes) {
    return std::fwrite(buffer, 1, bytes, pipe) == bytes && std::fflush(pipe) == 0;
}

using Clock = std::chrono::steady_clock;
float milliseconds(Clock::time_point since) {
    return std::chrono::duration<float, std::milli>(Clock::now() - since).count();
}

#ifdef WEBVFG_FRAME_STAGE_CHECK
struct WorkerStageTimings {
    float groupMs{}, uploadMs{}, outputPathMs{};
    CudaFrameTimings cuda;
    VfgTimings vfg;
    EncodeStageTimings encode;
};

class FrameStageLog {
public:
    FrameStageLog() {
        const auto path = platform::environmentPath("WEBVFG_FRAME_STAGES");
        if (path.empty()) return;
        log_.open(path);
        if (!log_) throw std::runtime_error("Unable to open the frame stages log.");
        log_ << "group,pictures,groupMs,uploadCpuMs,uploadCudaMs,inputColorCudaMs,vfgRunCpuMs,vfgCudaMs,"
                "vfgSyncCpuMs,outputColorCpuMs,outputColorCudaMs,outputReadyCpuMs,encodeMapCpuMs,encodeSubmitCpuMs,"
                "encodeLockCpuMs,bitstreamCopyCpuMs,encodeRecycleCpuMs,outputPathMs\n";
    }
    bool enabled() const { return log_.is_open(); }

    void finish(uint32_t group, uint32_t pictures, const WorkerStageTimings& t) {
        const auto& encode = t.encode;
        const auto& cuda = t.cuda;
        log_ << group << ',' << pictures << ',' << t.groupMs << ',' << t.uploadMs << ',' << cuda.uploadCudaMs << ','
             << cuda.inputColorCudaMs << ',' << t.vfg.runMs << ',' << t.vfg.inferenceMs << ',' << t.vfg.syncMs << ','
             << cuda.outputColorCpuMs << ',' << cuda.outputColorCudaMs << ',' << cuda.outputReadyCpuMs << ','
             << encode.mapMs << ',' << encode.submitMs << ',' << encode.lockMs << ',' << encode.copyMs << ','
             << encode.recycleMs << ',' << t.outputPathMs << '\n';
        log_.flush();
        if (!log_) throw std::runtime_error("Unable to write the frame stages log.");
    }

private:
    std::ofstream log_;
};
#endif

void run(std::FILE* out, const NvidiaOptions& options, const std::string& mappingName) {
    const auto slotBytes = sharedInputSlotBytes(options.inputWidth, options.inputHeight);
    platform::SharedFrameMemory shared(mappingName, sharedInputSlots * slotBytes);
    std::span inputMapping(shared.data(), sharedInputSlots * slotBytes);
#ifdef WEBVFG_HEVC_PIXEL_CHECK
    const auto testUpload = platform::environmentPath("WEBVFG_TEST_UPLOAD");
    if (testUpload == "staged") inputMapping = {};
#endif
    CudaFramePipeline pipeline(options, inputMapping);
    const bool direct = pipeline.usesRegisteredInput();
#ifdef WEBVFG_HEVC_PIXEL_CHECK
    if (testUpload == "registered" && !direct) throw std::runtime_error("CUDA input registration failed.");
#endif
#ifdef WEBVFG_FRAME_STAGE_CHECK
    FrameStageLog stageLog;
    const bool measureStages = stageLog.enabled();
#else
    constexpr bool measureStages = false;
#endif
#ifdef WEBVFG_HEVC_PIXEL_CHECK
    std::ofstream reference;
    unsigned referenceFrames = 0;
    const auto dump = platform::environmentPath("WEBVFG_HEVC_REFERENCE");
    if (!dump.empty()) {
        reference.open(dump, std::ios::binary | std::ios::trunc);
        if (!reference) throw std::runtime_error("Unable to open the HEVC test reference file.");
        referenceFrames = 32;
    }
#endif
    const auto outputName = mappingName + "-HEVC";
    platform::SharedFrameMemory bitstream(outputName, sharedOutputSlots * sharedOutputSlotBytes);
    std::array<std::uint32_t, 3> outputSize{frameIpcSignature, options.inputWidth, options.inputHeight};
    if (!send(out, outputSize.data(), sizeof(outputSize))) return;
    const auto sequence = pipeline.sequence();
    auto sequenceSize = static_cast<uint32_t>(sequence.size());
    if (!send(out, &sequenceSize, sizeof(sequenceSize)) ||
        !send(out, sequence.data(), sequenceSize)) return;

    FrameRequest request;
    // Only one skipped group may retain a valid encoder reference.
    enum class Reference { empty, current, skipped };
    auto referenceState = Reference::empty;
    std::uint32_t referenceLayout{};
    while (std::fread(&request, sizeof(request), 1, stdin) == 1) {
        const auto slot = request.inputSlot;
        const auto flags = request.flags;
        const auto outputSlot = request.outputSlot;
        if (slot >= sharedInputSlots || outputSlot >= sharedOutputSlots || !validInputFlags(flags & ~frameProfileFlag))
            throw std::runtime_error("Invalid live frame input.");
        const auto* inputPixels = shared.data() + slot * slotBytes;
        const auto vfgAt = Clock::now();
        const bool measure = (flags & frameProfileFlag) != 0 || measureStages;
        pipeline.upload(inputPixels, flags, measure);
        const auto uploadMs = measure ? milliseconds(vfgAt) : -1.0f;
        FrameNotice consumed{FrameNoticeKind::inputConsumed, request.group, slot};
        if (!direct && !send(out, &consumed, sizeof(consumed))) return;
        const bool hasMidpoint = pipeline.generateMidpoint(flags);
        const float vfgMs = milliseconds(vfgAt);
        const uint32_t count = hasMidpoint ? 1u : 0u;
        auto* bitstreamCursor = bitstream.data() + outputSlot * sharedOutputSlotBytes;
        EncodeStageTimings* encodeStages = nullptr;
#ifdef WEBVFG_FRAME_STAGE_CHECK
        WorkerStageTimings stageTimings;
        stageTimings.uploadMs = uploadMs;
        if (measureStages) encodeStages = &stageTimings.encode;
#endif
        const auto encodeAt = Clock::now();
        pipeline.finishGroup(hasMidpoint);
        // The input DMA fence is required even for a group with no midpoint.
        if (direct && !send(out, &consumed, sizeof(consumed))) return;
#ifdef WEBVFG_HEVC_PIXEL_CHECK
        if (count && referenceFrames) {
            pipeline.writeReference(reference);
            if (!--referenceFrames) reference.close();
        }
#endif
        const auto vfg = pipeline.lastVfgTimings();
        BitstreamDescriptor descriptor{};
        descriptor.startedAt = vfgAt.time_since_epoch().count();
        descriptor.vfgMs = vfgMs;
        descriptor.uploadMs = uploadMs;
        descriptor.inferenceMs = vfg.inferenceMs;
        descriptor.runMs = vfg.runMs;
        descriptor.syncMs = vfg.syncMs;
        descriptor.count = count;
        EncodeTimings timing{};
        const auto layout = flags & (yuvInput | inputColor);
        if (count) {
            const bool keep = referenceState == Reference::skipped && (flags & gapReferenceInput) &&
                              layout == referenceLayout;
            const bool needIdr = referenceState != Reference::current && !keep;
            descriptor.size = pipeline.encode(needIdr, {bitstreamCursor, maxRgbaFrameBytes},
                                              measure ? &timing : nullptr, encodeStages);
            referenceLayout = layout;
            referenceState = Reference::current;
        } else {
            referenceState = referenceState == Reference::current && layout == referenceLayout
                ? Reference::skipped : Reference::empty;
        }
        descriptor.lockedAt = timing.lockedAt;
        descriptor.copiedAt = timing.copiedAt;
        descriptor.waitMs = timing.waitMs;
        descriptor.encodeMs = hasMidpoint ? milliseconds(encodeAt) : 0.0f;
#ifdef WEBVFG_FRAME_STAGE_CHECK
        if (measureStages) {
            stageTimings.outputPathMs = milliseconds(encodeAt);
            stageTimings.groupMs = milliseconds(vfgAt);
            stageTimings.vfg = vfg;
            stageTimings.cuda = pipeline.stageTimings();
            stageLog.finish(request.group, count, stageTimings);
        }
#endif
        std::atomic_thread_fence(std::memory_order_release);
        const FrameNotice ready{FrameNoticeKind::pictureReady, request.group, outputSlot};
        FrameReplyBytes reply;
        std::memcpy(reply.data(), &ready, sizeof(ready));
        std::memcpy(reply.data() + sizeof(ready), &descriptor, sizeof(descriptor));
        if (!send(out, reply.data(), reply.size())) return;
    }
}
}

int main(int argc, char** argv) {
    try {
        if (argc != 5) throw std::runtime_error("Usage: vfg-frames SDK_DIRECTORY WIDTH HEIGHT MAPPING");
        const auto dimension = [](std::string_view text) {
            unsigned value{};
            const auto end = text.data() + text.size();
            const auto [ptr, error] = std::from_chars(text.data(), end, value);
            if (error != std::errc{} || ptr != end)
                throw std::runtime_error("Invalid VFG frame dimension.");
            return value;
        };
        const NvidiaOptions options{platform::argumentPath(argc, argv, 1), dimension(argv[2]), dimension(argv[3])};
        if (!validFrameSize(options.inputWidth, options.inputHeight)) {
            throw std::runtime_error("Unsupported VFG frame size.");
        }
        const std::unique_ptr<std::FILE, decltype(&std::fclose)> output(platform::takeWorkerOutput(), std::fclose);
        run(output.get(), options, argv[4]);
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
