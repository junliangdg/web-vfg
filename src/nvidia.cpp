#include "nvidia.h"
#include "frame_input.h"
#include "cuda_color.h"
#include "lossless_hevc.h"
#include "platform.h"

#include <array>
#include <chrono>
#include <cstring>
#include <format>
#include <optional>
#include <ostream>
#include <stdexcept>
#include <vector>

namespace {

// NvCVImage's public descriptor layout, used with the dynamically loaded Maxine API.
struct NvImage {
    unsigned width, height, pitch;
    int pixelFormat, componentType;
    unsigned char pixelBytes, componentBytes, numComponents, planar, gpuMem, colorspace, reserved[2];
    void* pixels;
    void* deletePtr;
    void (*deleteProc)(void*);
    unsigned long long bufferBytes;
};
struct NvEffect;
struct CudaStream;
struct CudaEvent;
constexpr int nvRgba = 6;
constexpr int nvU8 = 1;
constexpr unsigned qualityLow = 0;
constexpr unsigned qualityMedium = 1;
constexpr unsigned nvInterleaved = 0;
constexpr unsigned nvCuda = 1;

using Clock = std::chrono::steady_clock;
float elapsedMs(Clock::time_point start) {
    return std::chrono::duration<float, std::milli>(Clock::now() - start).count();
}

using platform::Library;
using platform::NvidiaLibrary;

struct VfxApi {
    explicit VfxApi(const std::filesystem::path& folder)
        : cuda(folder / libraryName(NvidiaLibrary::runtime)), images(folder / libraryName(NvidiaLibrary::images)),
          core(folder / libraryName(NvidiaLibrary::effects)), feature(folder / libraryName(NvidiaLibrary::generation)) {
        setDevice = cuda.symbol<decltype(setDevice)>("cudaSetDevice");
        create = core.symbol<decltype(create)>("NvVFX_CreateEffect");
        destroy = core.symbol<decltype(destroy)>("NvVFX_DestroyEffect");
        setU32 = core.symbol<decltype(setU32)>("NvVFX_SetU32");
        setImage = core.symbol<decltype(setImage)>("NvVFX_SetImage");
        setStream = core.symbol<decltype(setStream)>("NvVFX_SetCudaStream");
        load = core.symbol<decltype(load)>("NvVFX_Load");
        run = core.symbol<decltype(run)>("NvVFX_Run");
        streamCreate = core.symbol<decltype(streamCreate)>("NvVFX_CudaStreamCreate");
        streamDestroy = core.symbol<decltype(streamDestroy)>("NvVFX_CudaStreamDestroy");
        sync = core.symbol<decltype(sync)>("NvVFX_CudaStreamSynchronize");
        imageCreate = images.symbol<decltype(imageCreate)>("NvCVImage_Create");
        imageDestroy = images.symbol<decltype(imageDestroy)>("NvCVImage_Destroy");
        getError = images.symbol<decltype(getError)>("NvCV_GetErrorStringFromCode");
    }

    void check(int status, const char* operation) const {
        if (status == 0) return;
        const char* reason = getError(status);
        throw std::runtime_error(std::format("{} failed: NvCV {} ({})", operation, status, reason ? reason : "unknown"));
    }

    Library cuda, images, core, feature;
    int (*setDevice)(int){};
    int (*create)(const char*, NvEffect**){};
    void (*destroy)(NvEffect*){};
    int (*setU32)(NvEffect*, const char*, unsigned){};
    int (*setImage)(NvEffect*, const char*, NvImage*){};
    int (*setStream)(NvEffect*, const char*, CudaStream*){};
    int (*load)(NvEffect*){};
    int (*run)(NvEffect*, int){};
    int (*streamCreate)(CudaStream**){};
    int (*streamDestroy)(CudaStream*){};
    int (*sync)(CudaStream*){};
    int (*imageCreate)(unsigned, unsigned, int, int, unsigned, unsigned, unsigned, NvImage**){};
    void (*imageDestroy)(NvImage*){};
    const char* (*getError)(int){};
};

struct Vfg {
    explicit Vfg(const std::filesystem::path& folder) : api(folder) { }
    ~Vfg() {
        for (auto* event : inferenceEvents) if (event) eventDestroy(event);
        if (effect) api.destroy(effect);
        for (auto* image : inputs) if (image) api.imageDestroy(image);
        if (generated) api.imageDestroy(generated);
        if (stream) api.streamDestroy(stream);
    }
    void initializeEffect(int cudaDevice, const NvidiaOptions& options) {
        const int status = api.setDevice(cudaDevice);
        if (status != 0) throw std::runtime_error(std::format("Cannot select CUDA adapter {} ({}).", cudaDevice, status));
        api.check(api.streamCreate(&stream), "Create VFG CUDA stream");
        {
            const auto& cuda = api.cuda;
            const auto eventCreate = cuda.symbol<int (*)(CudaEvent**)>("cudaEventCreate");
            eventRecord = cuda.symbol<decltype(eventRecord)>("cudaEventRecord");
            eventElapsed = cuda.symbol<decltype(eventElapsed)>("cudaEventElapsedTime");
            eventDestroy = cuda.symbol<decltype(eventDestroy)>("cudaEventDestroy");
            if (eventCreate(&inferenceEvents[0]) == 0) eventCreate(&inferenceEvents[1]);
        }
        const auto width = options.inputWidth, height = options.inputHeight;
        api.check(api.create("VideoFrameGeneration", &effect), "Create NVIDIA VFG");
        api.check(api.setStream(effect, "CudaStream", stream), "Bind NVIDIA effect stream");
        api.check(api.setU32(effect, "InputWidth", width), "Set VFG input width");
        api.check(api.setU32(effect, "InputHeight", height), "Set VFG input height");
        // Prewarm and cold start both know the padded dimensions before the first frame arrives.
        const auto quality = width * height >= 3840U * 2160U ? qualityLow : qualityMedium;
        api.check(api.setU32(effect, "Mode", quality), "Set VFG quality");
        api.check(api.load(effect), "Load NVIDIA VFG model");
        api.check(api.setU32(effect, "FrameMultiplier", 2), "Set VFG multiplier");
        for (auto& image : inputs) allocate(image, width, height);
        allocate(generated, width, height);
        api.check(api.setImage(effect, "DstImage0", generated), "Bind VFG output");
    }
    void allocate(NvImage*& image, unsigned w, unsigned h) {
        api.check(api.imageCreate(w, h, nvRgba, nvU8,
                                  nvInterleaved, nvCuda, 32, &image), "Allocate NVIDIA CUDA image");
    }
    void runMidpoint(unsigned previous, unsigned current) {
        api.check(api.setImage(effect, "SrcImage0", inputs[previous]), "Bind previous VFG frame");
        api.check(api.setImage(effect, "SrcImage1", inputs[current]), "Bind current VFG frame");
        api.check(api.setU32(effect, "FrameIndex", 1), "Set VFG midpoint");
        const bool timing = measure && inferenceEvents[0] && inferenceEvents[1] && eventRecord(inferenceEvents[0], stream) == 0;
        const auto runStart = measure ? Clock::now() : Clock::time_point{};
        api.check(api.run(effect, 1), "Run NVIDIA VFG");
        if (measure) timings.runMs = elapsedMs(runStart);
        inferenceRecorded = timing && eventRecord(inferenceEvents[1], stream) == 0;
    }
    void readInferenceTime() {
        float inferenceMs{};
        if (inferenceRecorded && eventElapsed(&inferenceMs, inferenceEvents[0], inferenceEvents[1]) == 0) {
            timings.inferenceMs = inferenceMs;
        }
    }
    VfxApi api;
    CudaStream* stream{};
    NvEffect* effect{};
    std::array<NvImage*, 2> inputs{};
    NvImage* generated{};
    int (*eventRecord)(CudaEvent*, CudaStream*){};
    int (*eventElapsed)(float*, CudaEvent*, CudaEvent*){};
    int (*eventDestroy)(CudaEvent*){};
    std::array<CudaEvent*, 2> inferenceEvents{};
    VfgTimings timings{};
    bool measure{}, inferenceRecorded{};
};

struct CudaContext;
struct CudaModule;
struct CudaFunction;

void checkCuda(int status, const char* operation) {
    if (status != 0) throw std::runtime_error(std::format("{} failed (CUDA {})", operation, status));
}
}

struct CudaFramePipeline::State {
    explicit State(const NvidiaOptions& options)
        : vfg(std::filesystem::absolute(options.vfxDir)), width(options.inputWidth), height(options.inputHeight) {}
    ~State() {
        // NVENC must unregister its input before the CUDA allocation is released.
        encoder.reset();
        if (vfg.stream) vfg.api.sync(vfg.stream);
        if (registeredInput) unregisterHost(registeredInput);
        for (auto* event : events) if (event) vfg.eventDestroy(event);
        if (colorModule) unloadModule(colorModule);
        if (nv12) freePitch(nv12);
        if (staging) freeStaging(staging);
    }

    void initialize(const NvidiaOptions& options, std::span<std::byte> sharedInput) {
        vfg.initializeEffect(0, options);
        const auto currentContext = driver.symbol<int (*)(CudaContext**)>("cuCtxGetCurrent");
        const auto streamContext = driver.symbol<int (*)(CudaStream*, CudaContext**)>("cuStreamGetCtx");
        CudaContext* context{};
        checkCuda(currentContext(&context), "Read CUDA primary context");
        CudaContext* actual{};
        checkCuda(streamContext(vfg.stream, &actual), "Read VFG CUDA stream context");
        if (!context || actual != context) throw std::runtime_error("VFG CUDA stream uses a different context.");
        const auto loadModule = driver.symbol<int (*)(CudaModule**, const void*)>("cuModuleLoadData");
        unloadModule = driver.symbol<decltype(unloadModule)>("cuModuleUnload");
        const auto function = driver.symbol<int (*)(CudaFunction**, CudaModule*, const char*)>("cuModuleGetFunction");
        launch = driver.symbol<decltype(launch)>("cuLaunchKernel");
        checkCuda(loadModule(&colorModule, cudaColorPtx), "Load CUDA color kernels");
        checkCuda(function(&toRgba, colorModule, "inputToRgba"), "Load input CUDA color kernel");
        checkCuda(function(&toNv12, colorModule, "rgbaToNv12"), "Load output CUDA color kernel");

        const auto allocatePitch = driver.symbol<int (*)(std::uintptr_t*, size_t*, size_t, size_t, unsigned)>("cuMemAllocPitch_v2");
        freePitch = driver.symbol<decltype(freePitch)>("cuMemFree_v2");
        checkCuda(allocatePitch(&nv12, &nv12Pitch, width, height * 3 / 2, 4), "Allocate CUDA NV12 encoder input");
        const auto& cuda = vfg.api.cuda;
        hostAllocate = cuda.symbol<decltype(hostAllocate)>("cudaHostAlloc");
        copy2DAsync = cuda.symbol<decltype(copy2DAsync)>("cudaMemcpy2DAsync");
        freeStaging = cuda.symbol<decltype(freeStaging)>("cudaFreeHost");
#ifdef WEBVFG_HEVC_PIXEL_CHECK
        copy = cuda.symbol<decltype(copy)>("cudaMemcpy");
#endif
        copyAsync = cuda.symbol<decltype(copyAsync)>("cudaMemcpyAsync");
        syncEvent = cuda.symbol<decltype(syncEvent)>("cudaEventSynchronize");
        const auto eventCreate = cuda.symbol<int (*)(CudaEvent**)>("cudaEventCreate");
        // Register the whole mapping once. Adjacent slots can share a page boundary.
        const auto registerHost = cuda.symbol<int (*)(void*, size_t, unsigned)>("cudaHostRegister");
        unregisterHost = cuda.symbol<decltype(unregisterHost)>("cudaHostUnregister");
        if (!sharedInput.empty() && registerHost(sharedInput.data(), sharedInput.size(), 0) == 0) {
            registeredInput = sharedInput.data();
        } else {
            // Page locking can fail under memory pressure. Retain the smaller staging path.
            if (!sharedInput.empty()) cuda.symbol<int (*)()>("cudaGetLastError")();
            allocateUpload(inputFrameBytes(size_t(width) * height, nv12Input));
        }
#ifdef WEBVFG_FRAME_STAGE_CHECK
        for (auto& event : events) checkCuda(eventCreate(&event), "Create CUDA timing event");
#else
        checkCuda(eventCreate(&events[5]), "Create NV12 completion event");
#endif
        encoder.emplace().initializeCuda(context, reinterpret_cast<void*>(nv12), static_cast<unsigned>(nv12Pitch),
                                         width, height);
    }

    void allocateUpload(size_t bytes) {
        // Each group's color output and encoding finish before upload starts for the next group.
        if (staging) {
            checkCuda(freeStaging(staging), "Release CUDA upload staging");
            staging = nullptr;
        }
        checkCuda(hostAllocate(&staging, bytes, 0), "Allocate CUDA upload staging");
        inputCapacity = bytes;
    }

    bool measureStages() const {
#ifdef WEBVFG_FRAME_STAGE_CHECK
        return vfg.measure;
#else
        return false;
#endif
    }
    void mark(size_t index) const { checkCuda(vfg.eventRecord(events[index], vfg.stream), "Record CUDA event"); }
    float eventTime(size_t start) const {
        float ms{};
        checkCuda(vfg.eventElapsed(&ms, events[start], events[start + 1]), "Read CUDA event duration");
        return ms;
    }
    void runColor(CudaFunction* function, unsigned columns, unsigned rows, void** parameters) const {
        constexpr unsigned blockWidth = 32, blockHeight = 8;
        checkCuda(launch(function, (columns + blockWidth - 1) / blockWidth, (rows + blockHeight - 1) / blockHeight,
                         1, blockWidth, blockHeight, 1, 0, vfg.stream, parameters, nullptr), "Launch CUDA color kernel");
    }

    Library driver{libraryName(NvidiaLibrary::driver)};
    Vfg vfg;
    std::optional<LosslessHevc> encoder;
    CudaModule* colorModule{};
    CudaFunction *toRgba{}, *toNv12{};
    void* staging{};
    void* registeredInput{};
    std::uintptr_t nv12{};
    size_t nv12Pitch{};
    size_t inputCapacity{};
    unsigned width, height, current{};
    bool havePrevious{};
    CudaFrameTimings timings;
#ifdef WEBVFG_HEVC_PIXEL_CHECK
    std::vector<char> reference;
    int (*copy)(void*, const void*, size_t, int){};
#endif
    std::array<CudaEvent*, 6> events{};
    int (*unloadModule)(CudaModule*){};
    int (*freePitch)(std::uintptr_t){};
    int (*hostAllocate)(void**, size_t, unsigned){};
    int (*freeStaging)(void*){};
    int (*unregisterHost)(void*){};
    int (*copy2DAsync)(void*, size_t, const void*, size_t, size_t, size_t, int, CudaStream*){};
    int (*copyAsync)(void*, const void*, size_t, int, CudaStream*){};
    int (*syncEvent)(CudaEvent*){};
    int (*launch)(CudaFunction*, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned,
                  unsigned, CudaStream*, void**, void**){};
};

CudaFramePipeline::CudaFramePipeline(const NvidiaOptions& options, std::span<std::byte> sharedInput)
    : state_(std::make_unique<State>(options)) {
    state_->initialize(options, sharedInput);
}
CudaFramePipeline::~CudaFramePipeline() = default;

bool CudaFramePipeline::usesRegisteredInput() const { return state_->registeredInput != nullptr; }

std::vector<std::byte> CudaFramePipeline::sequence() {
    return state_->encoder->sequence();
}

std::uint32_t CudaFramePipeline::encode(bool keyframe, std::span<std::byte> destination,
                                        EncodeTimings* timing, EncodeStageTimings* stages) {
    return state_->encoder->encode(keyframe, destination, timing, stages);
}

void CudaFramePipeline::upload(const void* pixels, unsigned flags, bool measure) {
    auto& s = *state_;
    s.vfg.measure = measure;
    s.vfg.timings = {};
    s.vfg.inferenceRecorded = false;
    s.timings = {};
    const auto bytes = inputFrameBytes(size_t(s.width) * s.height, flags);
    if (!s.registeredInput) {
        if (bytes > s.inputCapacity) s.allocateUpload(bytes);
        std::memcpy(s.staging, pixels, bytes);
        pixels = s.staging;
    }
    if (s.measureStages()) s.mark(0);
    constexpr int hostToDevice = 1;
    if (flags & yuvInput) {
        // The previous NVENC map is closed. Read packed YUV before the same stream overwrites
        // this surface with pitched NV12. The registered surface stays allocated for the session.
        checkCuda(s.copyAsync(reinterpret_cast<void*>(s.nv12), pixels, bytes, hostToDevice, s.vfg.stream),
                  "Upload packed YUV on CUDA stream");
    } else {
        const auto& next = *s.vfg.inputs[1 - s.current];
        const auto rowBytes = size_t(s.width) * 4;
        checkCuda(s.copy2DAsync(next.pixels, next.pitch, pixels, rowBytes, rowBytes, s.height, hostToDevice,
                               s.vfg.stream), "Upload RGBA to the next VFG image");
    }
    if (s.measureStages()) s.mark(1);
}

bool CudaFramePipeline::generateMidpoint(unsigned flags) {
    auto& s = *state_;
    const auto next = 1 - s.current;
    auto& image = *s.vfg.inputs[next];
    int layout = flags & nv12Input ? 2 : flags & i420Input ? 1 : 0;
    int full = (flags & fullRangeInput) != 0;
    int primaries = (flags & inputPrimaries) / smpte170mPrimaries;
    float kr = flags & bt601Matrix ? .299f : .2126f, kb = flags & bt601Matrix ? .114f : .0722f;
    void* args[]{&s.nv12, &image.pixels, &image.pitch, &s.width, &s.height, &layout, &full, &primaries, &kr, &kb};
    if (s.measureStages()) s.mark(2);
    s.runColor(s.toRgba, s.width, s.height, args);
    if (s.measureStages()) s.mark(3);
    const bool interpolate = s.havePrevious && !(flags & discontinuousInput);
    if (interpolate) s.vfg.runMidpoint(s.current, next);
    s.current = next;
    s.havePrevious = true;
    return interpolate;
}

void CudaFramePipeline::finishGroup(bool hasMidpoint) {
    auto& s = *state_;
    auto& image = *s.vfg.generated;
    auto pitch = static_cast<unsigned>(s.nv12Pitch);
    void* args[]{&image.pixels, &image.pitch, &s.nv12, &pitch, &s.width, &s.height};
    const auto submit = s.measureStages() ? Clock::now() : Clock::time_point{};
    if (s.measureStages()) s.mark(4);
    if (hasMidpoint) s.runColor(s.toNv12, s.width / 2, s.height / 2, args);
    s.mark(5);
    if (s.measureStages()) s.timings.outputColorCpuMs += elapsedMs(submit);
    const auto wait = s.vfg.measure ? Clock::now() : Clock::time_point{};
    checkCuda(s.syncEvent(s.events[5]), "Wait for CUDA frame group completion");
    if (s.vfg.measure) {
        s.timings.outputReadyCpuMs += elapsedMs(wait);
        if (hasMidpoint) {
            s.vfg.timings.syncMs = s.timings.outputReadyCpuMs;
            s.vfg.readInferenceTime();
        }
    }
    if (s.measureStages()) {
        s.timings.outputColorCudaMs += s.eventTime(4);
        if (s.timings.uploadCudaMs < 0) {
            s.timings.uploadCudaMs = s.eventTime(0);
            s.timings.inputColorCudaMs = s.eventTime(2);
        }
    }
}

#ifdef WEBVFG_HEVC_PIXEL_CHECK
void CudaFramePipeline::writeReference(std::ostream& reference) {
    auto& s = *state_;
    const auto rows = s.height * 3 / 2;
    s.reference.resize(s.nv12Pitch * rows);
    constexpr int deviceToHost = 2;
    checkCuda(s.copy(s.reference.data(), reinterpret_cast<void*>(s.nv12), s.reference.size(), deviceToHost), "Read CUDA NV12 reference");
    for (unsigned row = 0; row < rows; ++row) reference.write(s.reference.data() + row * s.nv12Pitch, s.width);
    if (!reference) throw std::runtime_error("Unable to write CUDA NV12 reference.");
}

#endif

VfgTimings CudaFramePipeline::lastVfgTimings() const { return state_->vfg.timings; }
CudaFrameTimings CudaFramePipeline::stageTimings() const { return state_->timings; }
