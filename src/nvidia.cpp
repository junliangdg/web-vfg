#include "nvidia.h"
#include "frame_input.h"
#include "playback_boost.h"

#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <windows.h>
#include <wrl/client.h>

#include <array>
#include <chrono>
#include <cstring>
#include <format>
#include <optional>
#include <stdexcept>

using Microsoft::WRL::ComPtr;

namespace {
constexpr DXGI_FORMAT rgba8 = DXGI_FORMAT_R8G8B8A8_UNORM;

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
constexpr unsigned qualityMedium = 1;
constexpr unsigned nvInterleaved = 0;
constexpr unsigned nvCpu = 0;
constexpr unsigned nvCuda = 1;

using Clock = std::chrono::steady_clock;
float elapsedMs(Clock::time_point start) {
    return std::chrono::duration<float, std::milli>(Clock::now() - start).count();
}

void checkHr(HRESULT status, const char* operation) {
    if (FAILED(status)) throw std::runtime_error(std::format("{} failed: HRESULT 0x{:08X}", operation, unsigned(status)));
}

class Module {
public:
    ~Module() { if (handle_) FreeLibrary(handle_); }
    void load(const std::filesystem::path& file) {
        handle_ = LoadLibraryExW(file.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
        if (!handle_) throw std::runtime_error(std::format("Cannot load {}: Win32 {}", file.filename().string(), GetLastError()));
    }
    template<class Fn> Fn symbol(const char* name) const {
        const auto address = GetProcAddress(handle_, name);
        if (!address) throw std::runtime_error(std::format("Required NVIDIA export is missing: {}", name));
        static_assert(sizeof(address) == sizeof(Fn));
        Fn result{};
        std::memcpy(&result, &address, sizeof(result));
        return result;
    }
private:
    HMODULE handle_{};
};

struct VfxApi {
    explicit VfxApi(const std::filesystem::path& folder) {
        const auto absolute = std::filesystem::absolute(folder);
        cuda.load(absolute / L"cudart64_12.dll");
        images.load(absolute / L"NVCVImage.dll");
        core.load(absolute / L"NVVideoEffects.dll");
        feature.load(absolute / L"nvVFXVideoFrameGeneration.dll");
        getDevice = cuda.symbol<decltype(getDevice)>("cudaD3D11GetDevice");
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
        imageDealloc = images.symbol<decltype(imageDealloc)>("NvCVImage_Dealloc");
        imageFromTexture = images.symbol<decltype(imageFromTexture)>("NvCVImage_InitFromD3D11Texture");
        map = images.symbol<decltype(map)>("NvCVImage_MapResource");
        unmap = images.symbol<decltype(unmap)>("NvCVImage_UnmapResource");
        transfer = images.symbol<decltype(transfer)>("NvCVImage_Transfer");
        getError = images.symbol<decltype(getError)>("NvCV_GetErrorStringFromCode");
    }

    void check(int status, const char* operation) const {
        if (status == 0) return;
        const char* reason = getError(status);
        throw std::runtime_error(std::format("{} failed: NvCV {} ({})", operation, status, reason ? reason : "unknown"));
    }

    Module cuda, images, core, feature;
    int (*getDevice)(int*, IDXGIAdapter*){};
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
    void (*imageDealloc)(NvImage*){};
    int (*imageFromTexture)(NvImage*, ID3D11Texture2D*){};
    int (*map)(NvImage*, CudaStream*){};
    int (*unmap)(NvImage*, CudaStream*){};
    int (*transfer)(const NvImage*, NvImage*, float, CudaStream*, NvImage*){};
    const char* (*getError)(int){};
};

struct Vfg {
    explicit Vfg(const std::filesystem::path& folder) : api(folder) { }
    ~Vfg() {
        if (stream) api.sync(stream);
        for (auto* event : inferenceEvents) if (event) eventDestroy(event);
        if (effect) api.destroy(effect);
        for (auto* image : inputs) if (image) api.imageDestroy(image);
        for (auto* image : wrapped) if (image) api.imageDestroy(image);
        if (generated) api.imageDestroy(generated);
        if (wrappedOutput) api.imageDestroy(wrappedOutput);
        if (stream) api.streamDestroy(stream);
    }
    void newDescriptor(NvImage*& image) {
        api.check(api.imageCreate(1, 1, nvRgba, nvU8, nvInterleaved, nvCpu, 1, &image), "Create NvCV descriptor");
        api.imageDealloc(image);
    }
    void wrap(NvImage*& image, ID3D11Texture2D* texture) {
        newDescriptor(image);
        api.check(api.imageFromTexture(image, texture), "Register D3D11 texture with NvCVImage");
    }
    void initialize(ID3D11Device* device, ID3D11Texture2D* first, ID3D11Texture2D* second,
                    ID3D11Texture2D* output, const NvidiaOptions& options) {
        ComPtr<IDXGIDevice> dxgi;
        checkHr(device->QueryInterface(IID_PPV_ARGS(&dxgi)), "Query IDXGIDevice");
        ComPtr<IDXGIAdapter> adapter;
        checkHr(dxgi->GetAdapter(&adapter), "Find D3D11 adapter");
        int cudaDevice = -1;
        int status = api.getDevice(&cudaDevice, adapter.Get());
        if (status != 0) throw std::runtime_error(std::format("D3D11 adapter does not map to a CUDA device ({}).", status));
        status = api.setDevice(cudaDevice);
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
        api.check(api.setU32(effect, "Mode", qualityMedium), "Set VFG quality");
        api.check(api.load(effect), "Load NVIDIA VFG model");
        api.check(api.setU32(effect, "FrameMultiplier", 2), "Set VFG multiplier");
        for (auto& image : inputs) allocate(image, width, height);
        allocate(generated, width, height);
        wrap(wrapped[0], first);
        wrap(wrapped[1], second);
        wrap(wrappedOutput, output);
        api.check(api.setImage(effect, "DstImage0", generated), "Bind VFG output");
    }
    void allocate(NvImage*& image, UINT w, UINT h) {
        api.check(api.imageCreate(w, h, nvRgba, nvU8,
                                  nvInterleaved, nvCuda, 32, &image), "Allocate NVIDIA CUDA image");
    }
    void upload(unsigned slot) {
        inferenceRecorded = false;
        const auto at = measure ? Clock::now() : Clock::time_point{};
        transfer(wrapped[slot], wrapped[slot], inputs[slot]);
        timings = {};
        if (measure) timings.inputInteropMs = elapsedMs(at);
    }
    void generate(unsigned previous, unsigned current) {
        api.check(api.setImage(effect, "SrcImage0", inputs[previous]), "Bind previous VFG frame");
        api.check(api.setImage(effect, "SrcImage1", inputs[current]), "Bind current VFG frame");
        api.check(api.setU32(effect, "FrameIndex", 1), "Set VFG midpoint");
        const bool timing = measure && inferenceEvents[0] && inferenceEvents[1] && eventRecord(inferenceEvents[0], stream) == 0;
        const auto runStart = measure ? Clock::now() : Clock::time_point{};
        api.check(api.run(effect, 1), "Run NVIDIA VFG");
        if (measure) timings.runMs = elapsedMs(runStart);
        inferenceRecorded = timing && eventRecord(inferenceEvents[1], stream) == 0;
        const auto at = measure ? Clock::now() : Clock::time_point{};
        transfer(wrappedOutput, generated, wrappedOutput);
        const auto syncStart = measure ? Clock::now() : Clock::time_point{};
        api.check(api.sync(stream), "Synchronize VFG output");
        if (measure) {
            timings.syncMs = elapsedMs(syncStart);
            timings.midpointInteropMs = elapsedMs(at);
        }
        readInferenceTime();
    }
    void readInferenceTime() {
        float inferenceMs{};
        if (inferenceRecorded && eventElapsed(&inferenceMs, inferenceEvents[0], inferenceEvents[1]) == 0) {
            timings.inferenceMs = inferenceMs;
        }
    }
    void transfer(NvImage* mapped, NvImage* source, NvImage* destination) {
        api.check(api.map(mapped, stream), "Map D3D11/CUDA resource");
        const int transferred = api.transfer(source, destination, 1.0f, stream, nullptr);
        const int unmapped = api.unmap(mapped, stream);
        api.check(transferred, "Copy VFG texture on GPU");
        api.check(unmapped, "Unmap D3D11/CUDA resource");
    }
    VfxApi api;
    CudaStream* stream{};
    NvEffect* effect{};
    std::array<NvImage*, 2> inputs{}, wrapped{};
    NvImage* generated{};
    NvImage* wrappedOutput{};
    int (*eventRecord)(CudaEvent*, CudaStream*){};
    int (*eventElapsed)(float*, CudaEvent*, CudaEvent*){};
    int (*eventDestroy)(CudaEvent*){};
    std::array<CudaEvent*, 2> inferenceEvents{};
    VfgTimings timings{};
    bool measure{}, inferenceRecorded{};
};

constexpr char conversion[] = R"(
Texture2D<float4> source : register(t0);
Texture2D<float2> chroma : register(t1);
Texture2D<float> chromaV : register(t2);
SamplerState linearClamp : register(s0);
cbuffer VideoColor : register(b0) { float kr; float kb; float black; float range; float primaries; };
struct Vertex { float4 pos : SV_Position; float2 uv : TEXCOORD0; };
Vertex Fullscreen(uint index : SV_VertexID) {
    Vertex result;
    result.uv = float2((index << 1) & 2, index & 2);
    result.pos = float4(result.uv * float2(2, -2) + float2(-1, 1), 0, 1);
    return result;
}
float4 CopyRgb(Vertex input) : SV_Target { return float4(source.Sample(linearClamp, input.uv).rgb, 1); }
float4 VideoRgb(Vertex input, float2 chromaSample) {
    float luma = (source.Load(int3(int2(input.pos.xy), 0)).r * 255 - black) / range;
    float2 uv = (chromaSample * 255 - 128) / (black == 0 ? 255 : 224);
    float red = luma + 2 * (1 - kr) * uv.y;
    float blue = luma + 2 * (1 - kb) * uv.x;
    float green = (luma - red * kr - blue * kb) / (1 - kr - kb);
    float3 rgb = float3(red, green, blue);
    if (primaries != 0) {
        // BT.709 and SMPTE 170M share the transfer curve. Change D65 primaries in linear light.
        float3 a = abs(rgb);
        float3 light = sign(rgb) * (a < .081 ? a / 4.5 : pow((a + .099) / 1.099, 1 / .45));
        const float3x3 ntsc = float3x3(.939542064, .050181357, .010276579,
                                        .017772223, .965792862, .016434914,
                                       -.001621600,-.004369750, 1.005991350);
        const float3x3 pal = float3x3(1.044043209, -.044043209, 0,
                                      0, 1, 0,
                                      0, .011793378, .988206622);
        light = saturate(primaries == 1 ? mul(ntsc, light) : mul(pal, light));
        rgb = light < .018 ? 4.5 * light : 1.099 * pow(light, .45) - .099;
    }
    return float4(saturate(rgb), 1);
}
float4 Nv12(Vertex input) : SV_Target {
    return VideoRgb(input, chroma.SampleLevel(linearClamp, input.uv, 0));
}
float4 I420(Vertex input) : SV_Target {
    return VideoRgb(input, float2(chroma.SampleLevel(linearClamp, input.uv, 0).r,
                                  chromaV.SampleLevel(linearClamp, input.uv, 0)));
}
)";

ComPtr<ID3DBlob> compile(const char* entry, const char* target) {
    ComPtr<ID3DBlob> output, errors;
    const HRESULT status = D3DCompile(conversion, sizeof(conversion) - 1, "NVIDIA preview conversion", nullptr, nullptr,
                                      entry, target, D3DCOMPILE_ENABLE_STRICTNESS, 0, &output, &errors);
    if (FAILED(status) && errors) throw std::runtime_error(static_cast<const char*>(errors->GetBufferPointer()));
    checkHr(status, "Compile D3D11 color pass");
    return output;
}

struct Surface {
    ComPtr<ID3D11Texture2D> texture;
    ComPtr<ID3D11RenderTargetView> out;
};

Surface makeSurface(ID3D11Device* device, UINT width, UINT height, DXGI_FORMAT format) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = width;
    desc.Height = height;
    desc.ArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
    desc.Format = format;
    desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;

    Surface surface;
    checkHr(device->CreateTexture2D(&desc, nullptr, &surface.texture), "Allocate processing texture");
    checkHr(device->CreateRenderTargetView(surface.texture.Get(), nullptr, &surface.out), "Create processing RTV");
    return surface;
}

}

struct NvidiaPipeline::State {
    State(ID3D11Device* gpu, ID3D11DeviceContext* immediate, const NvidiaOptions& requested)
        : device(gpu), context(immediate), options(requested), vfg(requested.vfxDir) {
        for (auto& canvas : anchors) canvas = makeSurface(device, options.inputWidth, options.inputHeight, rgba8);
        midpoint = makeSurface(device, options.inputWidth, options.inputHeight, rgba8);
        const auto vert = compile("Fullscreen", "vs_5_0");
        checkHr(device->CreateVertexShader(vert->GetBufferPointer(), vert->GetBufferSize(), nullptr, &vertex), "Create NVIDIA vertex shader");
        createPixel("CopyRgb", copy);
        D3D11_SAMPLER_DESC samplerDesc{};
        samplerDesc.Filter = D3D11_FILTER_MIN_MAG_LINEAR_MIP_POINT;
        samplerDesc.AddressU = samplerDesc.AddressV = samplerDesc.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        samplerDesc.ComparisonFunc = D3D11_COMPARISON_NEVER;
        samplerDesc.MaxLOD = D3D11_FLOAT32_MAX;
        checkHr(device->CreateSamplerState(&samplerDesc, &sampler), "Create NVIDIA sampler");
        vfg.initialize(device, anchors[0].texture.Get(), anchors[1].texture.Get(), midpoint.texture.Get(), options);
    }

    void createPixel(const char* entry, ComPtr<ID3D11PixelShader>& shader) {
        const auto code = compile(entry, "ps_5_0");
        checkHr(device->CreatePixelShader(code->GetBufferPointer(), code->GetBufferSize(), nullptr, &shader), "Create NVIDIA pixel shader");
    }

    void pass(ID3D11ShaderResourceView* input, ID3D11RenderTargetView* output, ID3D11PixelShader* shader, UINT width, UINT height,
              ID3D11ShaderResourceView* chroma = nullptr, ID3D11ShaderResourceView* chromaV = nullptr,
              ID3D11Buffer* constants = nullptr) {
        context->ClearState();
        const D3D11_VIEWPORT viewport{0, 0, float(width), float(height), 0, 1};
        context->RSSetViewports(1, &viewport);
        context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        context->VSSetShader(vertex.Get(), nullptr, 0);
        context->PSSetShader(shader, nullptr, 0);
        std::array<ID3D11ShaderResourceView*, 3> views{input, chroma, chromaV};
        const UINT viewCount = chromaV ? 3 : 2;
        context->PSSetShaderResources(0, viewCount, views.data());
        if (constants) context->PSSetConstantBuffers(0, 1, &constants);
        auto* state = sampler.Get();
        context->PSSetSamplers(0, 1, &state);
        context->OMSetRenderTargets(1, &output, nullptr);
        context->Draw(3, 0);
        context->OMSetRenderTargets(0, nullptr, nullptr);
        views.fill(nullptr);
        context->PSSetShaderResources(0, viewCount, views.data());
    }

    FramePair pushRgb(ID3D11ShaderResourceView* source) {
        const unsigned next = 1 - current;
        pass(source, anchors[next].out.Get(), copy.Get(), options.inputWidth, options.inputHeight);
        return commit(next);
    }

    FramePair pushNv12(ID3D11Texture2D* source, unsigned color) {
        if (planeSource.Get() != source) {
            D3D11_SHADER_RESOURCE_VIEW_DESC view{};
            view.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
            view.Texture2D.MipLevels = 1;
            view.Format = DXGI_FORMAT_R8_UNORM;
            checkHr(device->CreateShaderResourceView(source, &view, lumaPlane.ReleaseAndGetAddressOf()), "Create NV12 luma view");
            view.Format = DXGI_FORMAT_R8G8_UNORM;
            checkHr(device->CreateShaderResourceView(source, &view, chromaPlane.ReleaseAndGetAddressOf()), "Create NV12 chroma view");
            planeSource = source;
        }
        return pushYuvPlanes(lumaPlane.Get(), chromaPlane.Get(), nullptr, color);
    }

    FramePair pushYuvPlanes(ID3D11ShaderResourceView* luma, ID3D11ShaderResourceView* chroma,
                            ID3D11ShaderResourceView* chromaV, unsigned color) {
        auto& shader = chromaV ? i420 : nv12;
        if (!shader) createPixel(chromaV ? "I420" : "Nv12", shader);
        const bool bt601 = (color & bt601Matrix) != 0;
        const bool full = (color & fullRangeInput) != 0;
        const auto primaries = (color & inputPrimaries) / smpte170mPrimaries;
        auto& constants = videoConstants[primaries * 4 + full * 2 + bt601];
        if (!constants) {
            const std::array<float, 8> coefficients{bt601 ? .299f : .2126f, bt601 ? .114f : .0722f,
                                                    full ? 0.f : 16.f, full ? 255.f : 219.f, float(primaries)};
            D3D11_BUFFER_DESC params{};
            params.ByteWidth = sizeof(coefficients);
            params.Usage = D3D11_USAGE_IMMUTABLE;
            params.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
            const D3D11_SUBRESOURCE_DATA data{coefficients.data(), 0, 0};
            checkHr(device->CreateBuffer(&params, &data, constants.ReleaseAndGetAddressOf()), "Create video color constants");
        }
        const unsigned next = 1 - current;
        pass(luma, anchors[next].out.Get(), shader.Get(), options.inputWidth, options.inputHeight, chroma, chromaV, constants.Get());
        return commit(next);
    }

    FramePair commit(unsigned next) {
        vfg.upload(next);
        const bool generate = havePrevious;
        if (generate) {
            if (boostEnabled) {
                if (!boost) boost.emplace(device);
                vfg.timings.boostRequested = boost->onPair();
            }
            vfg.generate(current, next);
        }
        current = next;
        havePrevious = true;
        return generate ? FramePair::midpointAndAnchor : FramePair::anchor;
    }

    ID3D11Device* device;
    ID3D11DeviceContext* context;
    NvidiaOptions options;
    std::array<Surface, 2> anchors;
    Surface midpoint;
    ComPtr<ID3D11VertexShader> vertex;
    ComPtr<ID3D11PixelShader> copy, nv12, i420;
    ComPtr<ID3D11SamplerState> sampler;
    std::array<ComPtr<ID3D11Buffer>, 12> videoConstants;
    ComPtr<ID3D11Texture2D> planeSource;
    ComPtr<ID3D11ShaderResourceView> lumaPlane, chromaPlane;
    unsigned current{};
    bool havePrevious{};
    Vfg vfg;
    bool boostEnabled{};
    std::optional<PlaybackBoost> boost;
};

NvidiaPipeline::NvidiaPipeline(ID3D11Device* device, ID3D11DeviceContext* context, const NvidiaOptions& options)
    : state_(std::make_unique<State>(device, context, options)) { }
NvidiaPipeline::~NvidiaPipeline() = default;
void NvidiaPipeline::reset() { state_->havePrevious = false; }
FramePair NvidiaPipeline::pushRgb(ID3D11ShaderResourceView* source) { return state_->pushRgb(source); }
FramePair NvidiaPipeline::pushNv12(ID3D11Texture2D* source, unsigned color) { return state_->pushNv12(source, color); }
FramePair NvidiaPipeline::pushI420(ID3D11ShaderResourceView* y, ID3D11ShaderResourceView* u, ID3D11ShaderResourceView* v, unsigned color) {
    return state_->pushYuvPlanes(y, u, v, color);
}
ID3D11Texture2D* NvidiaPipeline::sdrFrame(bool midpoint) const {
    return midpoint ? state_->midpoint.texture.Get() : state_->anchors[state_->current].texture.Get();
}
void NvidiaPipeline::setGpuBoost(bool enabled) {
    if (!enabled && state_->boostEnabled && state_->boost) state_->boost->disable();
    state_->boostEnabled = enabled;
}
void NvidiaPipeline::measureVfg(bool enabled) { state_->vfg.measure = enabled; }
VfgTimings NvidiaPipeline::lastVfgTimings() const { return state_->vfg.timings; }
