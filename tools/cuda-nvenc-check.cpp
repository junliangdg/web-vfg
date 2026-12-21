#include "lossless_hevc.h"

#include <filesystem>
#include <fstream>
#include <iostream>

namespace {
using platform::Library;
using platform::NvidiaLibrary;

// CUDA Driver API types used by this x64 test. All transfers use scalar arguments.
struct CudaContext;
struct CudaStream;
using DevicePointer = std::uintptr_t;
static_assert(sizeof(DevicePointer) == 8);

void check(int status, const char* operation) {
    if (status != 0) throw std::runtime_error(std::format("{} failed ({})", operation, status));
}

struct PrimaryContext {
    explicit PrimaryContext(const Library& cuda) {
        check(cuda.symbol<int (*)(unsigned)>("cuInit")(0), "Initialize CUDA");
        check(cuda.symbol<int (*)(int*, int)>("cuDeviceGet")(&device, 0), "Select CUDA device 0");
        const auto retain = cuda.symbol<int (*)(CudaContext**, int)>("cuDevicePrimaryCtxRetain");
        release = cuda.symbol<int (*)(int)>("cuDevicePrimaryCtxRelease_v2");
        setCurrent = cuda.symbol<int (*)(CudaContext*)>("cuCtxSetCurrent");
        getCurrent = cuda.symbol<int (*)(CudaContext**)>("cuCtxGetCurrent");
        check(getCurrent(&previous), "Read previous context");
        check(retain(&context, device), "Retain CUDA primary context");
        const auto status = setCurrent(context);
        if (status != 0) release(device);
        check(status, "Bind CUDA primary context");
    }
    ~PrimaryContext() { setCurrent(previous); release(device); }
    PrimaryContext(const PrimaryContext&) = delete;
    PrimaryContext& operator=(const PrimaryContext&) = delete;

    void verifyCurrent() const {
        CudaContext* current{};
        check(getCurrent(&current), "Read current CUDA context");
        if (current != context) throw std::runtime_error("CUDA primary context changed during the test.");
    }

    int device{};
    CudaContext *context{}, *previous{};
    int (*release)(int){};
    int (*setCurrent)(CudaContext*){};
    int (*getCurrent)(CudaContext**){};
};

struct Surface {
    Surface(const Library& cuda, unsigned width, unsigned height) {
        const auto allocate = cuda.symbol<int (*)(DevicePointer*, size_t*, size_t, size_t, unsigned)>("cuMemAllocPitch_v2");
        free = cuda.symbol<int (*)(DevicePointer)>("cuMemFree_v2");
        // Force a padded allocation even when the visible width is already aligned.
        check(allocate(&pixels, &pitch, width + 4, height * 3 / 2, 4), "Allocate CUDA NV12 surface");
    }
    ~Surface() { free(pixels); }
    Surface(const Surface&) = delete;
    Surface& operator=(const Surface&) = delete;
    DevicePointer pixels{};
    size_t pitch{};
    int (*free)(DevicePointer){};
};

void encodeRun(const Library& cuda, const PrimaryContext& context, const std::filesystem::path& output,
               unsigned width, unsigned height, int run) {
    const auto copy = cuda.symbol<int (*)(DevicePointer, const void*, size_t)>("cuMemcpyHtoD_v2");
    const auto sync = cuda.symbol<int (*)()>("cuCtxSynchronize");
    context.verifyCurrent();
    Surface surface(cuda, width, height);
    LosslessHevc encoder;
    encoder.initializeCuda(context.context, reinterpret_cast<void*>(surface.pixels),
                           static_cast<uint32_t>(surface.pitch), width, height);
    if (encoder.sequence().empty()) throw std::runtime_error("Missing NVENC sequence parameters.");
    const auto stem = std::format("{}p-run{}", height, run);
    std::ofstream reference(output / (stem + ".nv12"), std::ios::binary);
    std::ofstream stream(output / (stem + ".hevc"), std::ios::binary);
    if (!reference || !stream) throw std::runtime_error("Unable to open CUDA NVENC output files.");

    const auto rows = height * 3 / 2;
    std::vector<uint8_t> padded(surface.pitch * rows, 0xcd);
    std::vector<std::byte> bits(size_t(width) * height * 4);
    for (unsigned frame = 0; frame < 8; ++frame) {
        for (unsigned row = 0; row < rows; ++row) {
            auto* line = padded.data() + row * surface.pitch;
            for (unsigned x = 0; x < width; ++x) {
                const auto value = row < height ? x / 8 + row / 4 + 29 * frame
                    : (x % 2 ? 201 - x / 32 + 3 * frame : 47 + row / 16 + 7 * frame);
                line[x] = static_cast<uint8_t>(value);
            }
            reference.write(reinterpret_cast<const char*>(line), width);
        }
        check(copy(surface.pixels, padded.data(), padded.size()), "Upload padded NV12");
        check(sync(), "Complete NV12 upload before NVENC map");
        const auto size = encoder.encode(frame % 4 == 0, bits, nullptr);
        stream.write(reinterpret_cast<const char*>(bits.data()), size);
    }
    reference.close();
    stream.close();
    if (!reference || !stream) throw std::runtime_error("Unable to write CUDA NVENC output files.");
    context.verifyCurrent();
    std::cout << stem << ": " << width << 'x' << height << ", pitch " << surface.pitch << ", 8 pictures\n";
}
}

int main(int argc, char** argv) {
    try {
        if (argc != 3) throw std::runtime_error("Usage: webvfg-cuda-nvenc-check VFX_DIRECTORY OUTPUT_DIRECTORY");
        const auto runtime = std::filesystem::absolute(platform::argumentPath(argc, argv, 1));
        const std::filesystem::path output = platform::argumentPath(argc, argv, 2);
        std::filesystem::create_directories(output);
        Library cuda(libraryName(NvidiaLibrary::driver));
        const PrimaryContext context(cuda);
        Library cudart(runtime / libraryName(NvidiaLibrary::runtime));
        Library maxine(runtime / libraryName(NvidiaLibrary::effects));
        const auto create = maxine.symbol<int (*)(CudaStream**)>("NvVFX_CudaStreamCreate");
        const auto destroy = maxine.symbol<int (*)(CudaStream*)>("NvVFX_CudaStreamDestroy");
        const auto streamContext = cuda.symbol<int (*)(CudaStream*, CudaContext**)>("cuStreamGetCtx");
        CudaStream* stream{};
        check(create(&stream), "Create Maxine CUDA stream");
        try {
            CudaContext* actual{};
            check(streamContext(stream, &actual), "Read Maxine stream context");
            if (actual != context.context) throw std::runtime_error("Maxine stream uses a different CUDA context.");
            std::cout << "Maxine stream and NVENC use CUDA device 0's primary context.\n";
            for (int run = 1; run <= 2; ++run) {
                encodeRun(cuda, context, output, 2560, 1440, run);
                encodeRun(cuda, context, output, 3840, 2160, run);
            }
        } catch (...) {
            destroy(stream);
            throw;
        }
        check(destroy(stream), "Destroy Maxine CUDA stream");
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
