#include "nvidia.h"

#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <windows.h>
#include <wrl/client.h>

#if WGC_HAS_NGX
#include <nvsdk_ngx.h>
#endif

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstring>
#include <format>
#include <iostream>
#include <stdexcept>

using Microsoft::WRL::ComPtr;

namespace {
constexpr UINT signatureWidth = 64;
constexpr UINT signatureHeight = 36;
constexpr DXGI_FORMAT rgba8 = DXGI_FORMAT_R8G8B8A8_UNORM;
constexpr DXGI_FORMAT rgba16 = DXGI_FORMAT_R16G16B16A16_FLOAT;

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
constexpr int nvRgb10a2 = 13;
constexpr int nvP32 = 11;
constexpr unsigned nvInterleaved = 0;
constexpr unsigned nvCpu = 0;
constexpr unsigned nvCuda = 1;

using Clock = std::chrono::steady_clock;
float ElapsedMs(Clock::time_point start) {
    return std::chrono::duration<float, std::milli>(Clock::now() - start).count();
}

void CheckHr(HRESULT status, const char* operation) {
    if (FAILED(status)) throw std::runtime_error(std::format("{} failed: HRESULT 0x{:08X}", operation, unsigned(status)));
}

class Module {
public:
    ~Module() { if (handle_) FreeLibrary(handle_); }
    void Load(const std::filesystem::path& file) {
        handle_ = LoadLibraryExW(file.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
        if (!handle_) throw std::runtime_error(std::format("Cannot load {}: Win32 {}", file.filename().string(), GetLastError()));
    }
    template<class Fn> Fn Symbol(const char* name) const {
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
        cuda.Load(absolute / L"cudart64_12.dll");
        images.Load(absolute / L"NVCVImage.dll");
        core.Load(absolute / L"NVVideoEffects.dll");
        feature.Load(absolute / L"nvVFXVideoFrameGeneration.dll");
        getDevice = cuda.Symbol<decltype(getDevice)>("cudaD3D11GetDevice");
        setDevice = cuda.Symbol<decltype(setDevice)>("cudaSetDevice");
        create = core.Symbol<decltype(create)>("NvVFX_CreateEffect");
        destroy = core.Symbol<decltype(destroy)>("NvVFX_DestroyEffect");
        setU32 = core.Symbol<decltype(setU32)>("NvVFX_SetU32");
        setImage = core.Symbol<decltype(setImage)>("NvVFX_SetImage");
        setStream = core.Symbol<decltype(setStream)>("NvVFX_SetCudaStream");
        load = core.Symbol<decltype(load)>("NvVFX_Load");
        run = core.Symbol<decltype(run)>("NvVFX_Run");
        streamCreate = core.Symbol<decltype(streamCreate)>("NvVFX_CudaStreamCreate");
        streamDestroy = core.Symbol<decltype(streamDestroy)>("NvVFX_CudaStreamDestroy");
        sync = core.Symbol<decltype(sync)>("NvVFX_CudaStreamSynchronize");
        imageCreate = images.Symbol<decltype(imageCreate)>("NvCVImage_Create");
        imageDestroy = images.Symbol<decltype(imageDestroy)>("NvCVImage_Destroy");
        imageDealloc = images.Symbol<decltype(imageDealloc)>("NvCVImage_Dealloc");
        imageInit = images.Symbol<decltype(imageInit)>("NvCVImage_Init");
        imageFromTexture = images.Symbol<decltype(imageFromTexture)>("NvCVImage_InitFromD3D11Texture");
        map = images.Symbol<decltype(map)>("NvCVImage_MapResource");
        unmap = images.Symbol<decltype(unmap)>("NvCVImage_UnmapResource");
        transfer = images.Symbol<decltype(transfer)>("NvCVImage_Transfer");
        getError = images.Symbol<decltype(getError)>("NvCV_GetErrorStringFromCode");
    }

    void Check(int status, const char* operation) const {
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
    int (*imageInit)(NvImage*, unsigned, unsigned, int, void*, int, int, unsigned, unsigned){};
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
        if (hdrEffect) api.destroy(hdrEffect);
        if (vsrEffect) api.destroy(vsrEffect);
        for (auto* image : inputs) if (image) api.imageDestroy(image);
        for (auto* image : wrapped) if (image) api.imageDestroy(image);
        if (generated) api.imageDestroy(generated);
        if (wrappedOutput) api.imageDestroy(wrappedOutput);
        if (sdrInput) api.imageDestroy(sdrInput);
        if (hdrInput) api.imageDestroy(hdrInput);
        if (hostOutput) api.imageDestroy(hostOutput);
        if (stream) api.streamDestroy(stream);
    }
    void NewDescriptor(NvImage*& image) {
        api.Check(api.imageCreate(1, 1, nvRgba, nvU8, nvInterleaved, nvCpu, 1, &image), "Create NvCV descriptor");
        api.imageDealloc(image);
    }
    void Wrap(NvImage*& image, ID3D11Texture2D* texture) {
        NewDescriptor(image);
        api.Check(api.imageFromTexture(image, texture), "Register D3D11 texture with NvCVImage");
    }
    void Initialize(ID3D11Device* device, ID3D11Texture2D* first, ID3D11Texture2D* second,
                    ID3D11Texture2D* output, const NvidiaOptions& options) {
        ComPtr<IDXGIDevice> dxgi;
        CheckHr(device->QueryInterface(IID_PPV_ARGS(&dxgi)), "Query IDXGIDevice");
        ComPtr<IDXGIAdapter> adapter;
        CheckHr(dxgi->GetAdapter(&adapter), "Find D3D11 adapter");
        int cudaDevice = -1;
        int status = api.getDevice(&cudaDevice, adapter.Get());
        if (status != 0) throw std::runtime_error(std::format("D3D11 adapter does not map to a CUDA device ({}).", status));
        status = api.setDevice(cudaDevice);
        if (status != 0) throw std::runtime_error(std::format("Cannot select CUDA adapter {} ({}).", cudaDevice, status));
        api.Check(api.streamCreate(&stream), "Create VFG CUDA stream");
        measure = options.measureVfg;
        if (measure) {
            const auto& cuda = api.cuda;
            const auto eventCreate = cuda.Symbol<int (*)(CudaEvent**)>("cudaEventCreate");
            eventRecord = cuda.Symbol<decltype(eventRecord)>("cudaEventRecord");
            eventElapsed = cuda.Symbol<decltype(eventElapsed)>("cudaEventElapsedTime");
            eventDestroy = cuda.Symbol<decltype(eventDestroy)>("cudaEventDestroy");
            if (eventCreate(&inferenceEvents[0]) == 0) eventCreate(&inferenceEvents[1]);
        }
        packed = options.packedHdr;
        width = packed ? options.outputWidth : options.inputWidth;
        height = packed ? options.outputHeight : options.inputHeight;
        if (packed) InitializeHdrVsr(options);
        CreateEffect("VideoFrameGeneration", effect);
        api.Check(api.setU32(effect, "InputWidth", width), "Set VFG input width");
        api.Check(api.setU32(effect, "InputHeight", height), "Set VFG input height");
        api.Check(api.setU32(effect, "Mode", static_cast<unsigned>(options.vfgQuality)), "Set VFG quality");
        api.Check(api.load(effect), "Load NVIDIA VFG model");
        api.Check(api.setU32(effect, "FrameMultiplier", 2), "Set VFG multiplier");
        for (auto& image : inputs) Allocate(image, width, height, packed);
        Allocate(generated, width, height, packed);
        Wrap(wrapped[0], first);
        Wrap(wrapped[1], second);
        if (!packed) Wrap(wrappedOutput, output);
        api.Check(api.setImage(effect, "DstImage0", generated), "Bind VFG output");
    }
    void CreateEffect(const char* name, NvEffect*& handle) {
        api.Check(api.create(name, &handle), name);
        api.Check(api.setStream(handle, "CudaStream", stream), "Bind NVIDIA effect stream");
    }
    void InitializeHdrVsr(const NvidiaOptions& options) {
        const auto directory = std::filesystem::absolute(options.vfxDir);
        hdrModule.Load(directory / L"nvVFXTrueHDR.dll");
        vsrModule.Load(directory / L"nvVFXVideoSuperRes.dll");
        CreateEffect("TrueHDR", hdrEffect);
        api.Check(api.setU32(hdrEffect, "Luminance", 650), "Set TrueHDR peak luminance");
        api.Check(api.load(hdrEffect), "Load Maxine TrueHDR");
        CreateEffect("VideoSuperRes", vsrEffect);
        api.Check(api.setU32(vsrEffect, "QualityLevel", 1), "Set VSR Low quality");
        api.Check(api.setU32(vsrEffect, "ImageEncodingMode", 1), "Set VSR RGB10A2 encoding");
        api.Check(api.load(vsrEffect), "Load Maxine Video Super Resolution");
        Allocate(sdrInput, options.inputWidth, options.inputHeight, false);
        Allocate(hdrInput, options.inputWidth, options.inputHeight, true);
        NewDescriptor(hostOutput);
        api.Check(api.setImage(hdrEffect, "SrcImage0", sdrInput), "Bind TrueHDR SDR input");
        api.Check(api.setImage(hdrEffect, "DstImage0", hdrInput), "Bind TrueHDR HDR10 output");
        api.Check(api.setImage(vsrEffect, "SrcImage0", hdrInput), "Bind VSR HDR10 input");
    }
    void Allocate(NvImage*& image, UINT w, UINT h, bool hdr) {
        api.Check(api.imageCreate(w, h, hdr ? nvRgb10a2 : nvRgba, hdr ? nvP32 : nvU8,
                                  nvInterleaved, nvCuda, 32, &image), "Allocate NVIDIA CUDA image");
    }
    void Upload(unsigned slot) {
        inferenceRecorded = false;
        const auto at = measure ? Clock::now() : Clock::time_point{};
        Transfer(wrapped[slot], wrapped[slot], packed ? sdrInput : inputs[slot]);
        timings = {};
        if (measure) timings.inputInteropMs = ElapsedMs(at);
        if (!packed) return;
        api.Check(api.run(hdrEffect, 1), "Run Maxine TrueHDR");
        // Keep the two enhanced anchors in the same CUDA buffers VFG reads.
        api.Check(api.setImage(vsrEffect, "DstImage0", inputs[slot]), "Bind VSR HDR10 anchor");
        api.Check(api.run(vsrEffect, 1), "Run Maxine Video Super Resolution");
    }
    void Generate(unsigned previous, unsigned current) {
        api.Check(api.setImage(effect, "SrcImage0", inputs[previous]), "Bind previous VFG frame");
        api.Check(api.setImage(effect, "SrcImage1", inputs[current]), "Bind current VFG frame");
        api.Check(api.setU32(effect, "FrameIndex", 1), "Set VFG midpoint");
        const bool timing = measure && inferenceEvents[0] && inferenceEvents[1] && eventRecord(inferenceEvents[0], stream) == 0;
        api.Check(api.run(effect, 1), "Run NVIDIA VFG");
        inferenceRecorded = timing && eventRecord(inferenceEvents[1], stream) == 0;
        if (packed) return;
        const auto at = measure ? Clock::now() : Clock::time_point{};
        Transfer(wrappedOutput, generated, wrappedOutput);
        api.Check(api.sync(stream), "Synchronize VFG output");
        if (measure) timings.midpointInteropMs = ElapsedMs(at);
        ReadInferenceTime();
    }
    void ReadInferenceTime() {
        float inferenceMs{};
        if (inferenceRecorded && eventElapsed(&inferenceMs, inferenceEvents[0], inferenceEvents[1]) == 0) {
            timings.inferenceMs = inferenceMs;
        }
    }
    void ReadPacked(unsigned current, std::byte* anchor, std::byte* midpoint) {
        if (midpoint) Download(generated, midpoint);
        Download(inputs[current], anchor);
        api.Check(api.sync(stream), "Synchronize packed HDR output");
        ReadInferenceTime();
    }
    void Download(NvImage* source, std::byte* output) {
        api.Check(api.imageInit(hostOutput, width, height, width * 4, output, nvRgb10a2, nvP32,
                                nvInterleaved, nvCpu), "Wrap packed HDR destination");
        api.Check(api.transfer(source, hostOutput, 1.0f, stream, nullptr), "Read packed HDR10 from CUDA");
    }
    void Transfer(NvImage* mapped, NvImage* source, NvImage* destination) {
        api.Check(api.map(mapped, stream), "Map D3D11/CUDA resource");
        const int transferred = api.transfer(source, destination, 1.0f, stream, nullptr);
        const int unmapped = api.unmap(mapped, stream);
        api.Check(transferred, "Copy VFG texture on GPU");
        api.Check(unmapped, "Unmap D3D11/CUDA resource");
    }
    VfxApi api;
    Module hdrModule, vsrModule;
    CudaStream* stream{};
    NvEffect *effect{}, *hdrEffect{}, *vsrEffect{};
    std::array<NvImage*, 2> inputs{}, wrapped{};
    NvImage* generated{};
    NvImage* wrappedOutput{};
    NvImage *sdrInput{}, *hdrInput{}, *hostOutput{};
    int (*eventRecord)(CudaEvent*, CudaStream*){};
    int (*eventElapsed)(float*, CudaEvent*, CudaEvent*){};
    int (*eventDestroy)(CudaEvent*){};
    std::array<CudaEvent*, 2> inferenceEvents{};
    VfgTimings timings{};
    UINT width{}, height{};
    bool packed{}, measure{}, inferenceRecorded{};
};

#if WGC_HAS_NGX
void CheckNgx(NVSDK_NGX_Result status, const char* operation) {
    if (NVSDK_NGX_FAILED(status)) throw std::runtime_error(std::format("{} failed: NGX 0x{:08X}", operation, unsigned(status)));
}

struct NgxFeature {
    ~NgxFeature() { Reset(); }
    void Reset() {
        if (handle) NVSDK_NGX_D3D11_ReleaseFeature(handle);
        if (parameters) NVSDK_NGX_D3D11_DestroyParameters(parameters);
        handle = nullptr;
        parameters = nullptr;
    }
    void Create(ID3D11DeviceContext* context, NVSDK_NGX_Feature feature, const char* name) {
        CheckNgx(NVSDK_NGX_D3D11_AllocateParameters(&parameters), "Allocate NGX parameters");
        NVSDK_NGX_Parameter_SetUI(parameters, "CreationNodeMask", 1);
        NVSDK_NGX_Parameter_SetUI(parameters, "VisibilityNodeMask", 1);
        CheckNgx(NVSDK_NGX_D3D11_CreateFeature(context, feature, parameters, &handle), name);
    }
    NVSDK_NGX_Handle* handle{};
    NVSDK_NGX_Parameter* parameters{};
};

struct RtxVideo {
    ~RtxVideo() {
        if (immediate) {
            immediate->ClearState();
            immediate->Flush();
        }
        hdr.Reset();
        vsr.Reset();
        if (device) NVSDK_NGX_D3D11_Shutdown1(nullptr);
    }
    void Initialize(ID3D11Device* gpu, ID3D11DeviceContext* context, const NvidiaOptions& options) {
        const auto directory = std::filesystem::absolute(options.rtxDir);
        if ((options.vsr && !std::filesystem::is_regular_file(directory / L"nvngx_vsr.dll")) ||
            (options.hdr && !std::filesystem::is_regular_file(directory / L"nvngx_truehdr.dll"))) {
            throw std::runtime_error("--rtx-dir does not contain the requested NVIDIA RTX Video feature DLLs.");
        }
        const auto logDir = std::filesystem::absolute(options.logDir);
        std::filesystem::create_directories(logDir);
        const auto* path = directory.c_str();
        NVSDK_NGX_FeatureCommonInfo common{};
        common.PathListInfo = {&path, 1};
        CheckNgx(NVSDK_NGX_D3D11_Init_with_ProjectID("558469c2-6a8b-4554-9299-507748679f40", NVSDK_NGX_ENGINE_TYPE_CUSTOM,
                                                    "1.0", logDir.c_str(), gpu, &common), "Initialize NVIDIA NGX D3D11");
        immediate = context;
        device = gpu;
        if (options.vsr) vsr.Create(context, static_cast<NVSDK_NGX_Feature>(16), "Create RTX Video VSR (NGX feature 16)");
        if (options.hdr) hdr.Create(context, static_cast<NVSDK_NGX_Feature>(14), "Create RTX Video HDR (NGX feature 14)");
        std::wcout << L"RTX Video VSR/HDR NGX modules: " << directory.wstring() << L'\n';
    }
    void RunVsr(ID3D11DeviceContext* context, ID3D11Texture2D* source, ID3D11Texture2D* scaled,
                const NvidiaOptions& options) {
        auto* params = vsr.parameters;
        NVSDK_NGX_Parameter_SetD3d11Resource(params, "Input1", source);
        NVSDK_NGX_Parameter_SetD3d11Resource(params, "Output", scaled);
        NVSDK_NGX_Parameter_SetUI(params, "Rect.X", 0);
        NVSDK_NGX_Parameter_SetUI(params, "Rect.Y", 0);
        NVSDK_NGX_Parameter_SetUI(params, "Rect.W", options.inputWidth);
        NVSDK_NGX_Parameter_SetUI(params, "Rect.H", options.inputHeight);
        NVSDK_NGX_Parameter_SetUI(params, "OutRect.X", 0);
        NVSDK_NGX_Parameter_SetUI(params, "OutRect.Y", 0);
        NVSDK_NGX_Parameter_SetUI(params, "OutRect.W", options.outputWidth);
        NVSDK_NGX_Parameter_SetUI(params, "OutRect.H", options.outputHeight);
        NVSDK_NGX_Parameter_SetUI(params, "VSR.QualityLevel", 1);
        CheckNgx(NVSDK_NGX_D3D11_EvaluateFeature(context, vsr.handle, params), "Evaluate RTX Video VSR");
    }

    void RunHdr(ID3D11DeviceContext* context, ID3D11Texture2D* source, ID3D11Texture2D* output,
                const NvidiaOptions& options) {
        auto* params = hdr.parameters;
        NVSDK_NGX_Parameter_SetD3d11Resource(params, "Input1", source);
        NVSDK_NGX_Parameter_SetD3d11Resource(params, "Output", output);
        NVSDK_NGX_Parameter_SetUI(params, "TrueHDR.InLeft", 0);
        NVSDK_NGX_Parameter_SetUI(params, "TrueHDR.InTop", 0);
        NVSDK_NGX_Parameter_SetUI(params, "TrueHDR.InRight", options.vsr ? options.outputWidth : options.inputWidth);
        NVSDK_NGX_Parameter_SetUI(params, "TrueHDR.InBottom", options.vsr ? options.outputHeight : options.inputHeight);
        NVSDK_NGX_Parameter_SetUI(params, "TrueHDR.OutLeft", 0);
        NVSDK_NGX_Parameter_SetUI(params, "TrueHDR.OutTop", 0);
        NVSDK_NGX_Parameter_SetUI(params, "TrueHDR.OutRight", options.outputWidth);
        NVSDK_NGX_Parameter_SetUI(params, "TrueHDR.OutBottom", options.outputHeight);
        NVSDK_NGX_Parameter_SetUI(params, "TrueHDR.Contrast", 100);
        NVSDK_NGX_Parameter_SetUI(params, "TrueHDR.Saturation", 100);
        NVSDK_NGX_Parameter_SetUI(params, "TrueHDR.MiddleGray", 50);
        NVSDK_NGX_Parameter_SetUI(params, "TrueHDR.MaxLuminance", 650);
        CheckNgx(NVSDK_NGX_D3D11_EvaluateFeature(context, hdr.handle, params), "Evaluate RTX Video HDR");
    }
    ID3D11DeviceContext* immediate{};
    ID3D11Device* device{};
    NgxFeature vsr, hdr;
};
#endif

constexpr char conversion[] = R"(
Texture2D<float4> source : register(t0);
Texture2D<float2> chroma : register(t1);
Texture2D<float> chromaV : register(t2);
SamplerState linearClamp : register(s0);
cbuffer Settings : register(b0) { float white; float3 unused; };
cbuffer VideoColor : register(b1) { float kr; float kb; float black; float range; };
struct Vertex { float4 pos : SV_Position; float2 uv : TEXCOORD0; };
Vertex Fullscreen(uint index : SV_VertexID) {
    Vertex result;
    result.uv = float2((index << 1) & 2, index & 2);
    result.pos = float4(result.uv * float2(2, -2) + float2(-1, 1), 0, 1);
    return result;
}
float4 Encode(Vertex input) : SV_Target {
    float3 rgb = saturate(source.Sample(linearClamp, input.uv).rgb / white);
    return float4(lerp(rgb * 12.92, 1.055 * pow(rgb, 1.0 / 2.4) - 0.055, step(0.0031308, rgb)), 1);
}
float4 Decode(Vertex input) : SV_Target {
    float3 rgb = source.Sample(linearClamp, input.uv).rgb;
    rgb = lerp(rgb / 12.92, pow((rgb + 0.055) / 1.055, 2.4), step(0.04045, rgb));
    return float4(rgb * white, 1);
}
float4 Copy(Vertex input) : SV_Target { return float4(source.Sample(linearClamp, input.uv).rgb, 1); }
float4 VideoRgb(Vertex input, float2 chromaSample) {
    float luma = (source.Load(int3(int2(input.pos.xy), 0)).r * 255 - black) / range;
    float2 uv = (chromaSample * 255 - 128) / (black == 0 ? 255 : 224);
    float red = luma + 2 * (1 - kr) * uv.y;
    float blue = luma + 2 * (1 - kb) * uv.x;
    float green = (luma - red * kr - blue * kb) / (1 - kr - kb);
    return float4(saturate(float3(red, green, blue)), 1);
}
float4 Nv12(Vertex input) : SV_Target {
    return VideoRgb(input, chroma.SampleLevel(linearClamp, input.uv, 0));
}
float4 I420(Vertex input) : SV_Target {
    return VideoRgb(input, float2(chroma.SampleLevel(linearClamp, input.uv, 0).r,
                                  chromaV.SampleLevel(linearClamp, input.uv, 0)));
}
)";

ComPtr<ID3DBlob> Compile(const char* entry, const char* target) {
    ComPtr<ID3DBlob> output, errors;
    const HRESULT status = D3DCompile(conversion, sizeof(conversion) - 1, "NVIDIA preview conversion", nullptr, nullptr,
                                      entry, target, D3DCOMPILE_ENABLE_STRICTNESS, 0, &output, &errors);
    if (FAILED(status) && errors) throw std::runtime_error(static_cast<const char*>(errors->GetBufferPointer()));
    CheckHr(status, "Compile D3D11 color pass");
    return output;
}

ComPtr<ID3D11Texture2D> MakeTexture(ID3D11Device* device, UINT width, UINT height, DXGI_FORMAT format, UINT bind) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = width;
    desc.Height = height;
    desc.ArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
    desc.Format = format;
    desc.BindFlags = bind;
    if (!bind) {
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    }
    ComPtr<ID3D11Texture2D> result;
    CheckHr(device->CreateTexture2D(&desc, nullptr, &result), "Allocate processing texture");
    return result;
}

struct Surface {
    ComPtr<ID3D11Texture2D> texture;
    ComPtr<ID3D11ShaderResourceView> in;
    ComPtr<ID3D11RenderTargetView> out;
};

Surface MakeSurface(ID3D11Device* device, UINT width, UINT height, DXGI_FORMAT format,
                    UINT bind = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET) {
    Surface surface;
    surface.texture = MakeTexture(device, width, height, format, bind);
    CheckHr(device->CreateShaderResourceView(surface.texture.Get(), nullptr, &surface.in), "Create processing SRV");
    CheckHr(device->CreateRenderTargetView(surface.texture.Get(), nullptr, &surface.out), "Create processing RTV");
    return surface;
}

#if WGC_HAS_NGX
constexpr UINT rtxOutputBind = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_UNORDERED_ACCESS | D3D11_BIND_RENDER_TARGET;

bool CanWriteRtx(const D3D11_TEXTURE2D_DESC& desc, DXGI_FORMAT format, const NvidiaOptions& options) {
    return desc.Format == format && desc.Width == options.outputWidth && desc.Height == options.outputHeight &&
        desc.Usage == D3D11_USAGE_DEFAULT && desc.SampleDesc.Count == 1 && (desc.BindFlags & rtxOutputBind) == rtxOutputBind;
}
#endif
}

struct NvidiaPipeline::State {
    State(ID3D11Device* gpu, ID3D11DeviceContext* immediate, const NvidiaOptions& requested)
        : device(gpu), context(immediate), options(requested), vfg(requested.vfxDir) {
#if !WGC_HAS_NGX
        if (!options.packedHdr && !options.rtxDir.empty()) {
            throw std::runtime_error("This build has no NGX support. Configure CMake with -DNGX_ROOT=... first.");
        }
#endif
        for (auto& canvas : anchors) canvas = MakeSurface(device, options.inputWidth, options.inputHeight, rgba8);
        if (!options.packedHdr) midpoint = MakeSurface(device, options.inputWidth, options.inputHeight, rgba8);
        signature = MakeSurface(device, signatureWidth, signatureHeight, rgba8);
        readSignature = MakeTexture(device, signatureWidth, signatureHeight, rgba8, 0);
        const auto vert = Compile("Fullscreen", "vs_5_0");
        CheckHr(device->CreateVertexShader(vert->GetBufferPointer(), vert->GetBufferSize(), nullptr, &vertex), "Create NVIDIA vertex shader");
        CreatePixel("Encode", encode);
        CreatePixel("Decode", decode);
        CreatePixel("Copy", copy);
        D3D11_SAMPLER_DESC samplerDesc{};
        samplerDesc.Filter = D3D11_FILTER_MIN_MAG_LINEAR_MIP_POINT;
        samplerDesc.AddressU = samplerDesc.AddressV = samplerDesc.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        samplerDesc.ComparisonFunc = D3D11_COMPARISON_NEVER;
        samplerDesc.MaxLOD = D3D11_FLOAT32_MAX;
        CheckHr(device->CreateSamplerState(&samplerDesc, &sampler), "Create NVIDIA sampler");
        D3D11_BUFFER_DESC constantsDesc{};
        constantsDesc.ByteWidth = 16;
        constantsDesc.Usage = D3D11_USAGE_IMMUTABLE;
        constantsDesc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        const std::array<float, 4> white{options.sdrWhite / 80.0f};
        const D3D11_SUBRESOURCE_DATA data{white.data(), 0, 0};
        CheckHr(device->CreateBuffer(&constantsDesc, &data, &constants), "Create SDR reference white buffer");

        vfg.Initialize(device, anchors[0].texture.Get(), anchors[1].texture.Get(), midpoint.texture.Get(), options);
#if WGC_HAS_NGX
        if (!options.packedHdr && !options.rtxDir.empty() && (options.vsr || options.hdr)) {
            rtx = std::make_unique<RtxVideo>();
            rtx->Initialize(device, context, options);
        }
#endif
    }

    void CreatePixel(const char* entry, ComPtr<ID3D11PixelShader>& shader) {
        const auto code = Compile(entry, "ps_5_0");
        CheckHr(device->CreatePixelShader(code->GetBufferPointer(), code->GetBufferSize(), nullptr, &shader), "Create NVIDIA pixel shader");
    }

    void Pass(ID3D11ShaderResourceView* input, ID3D11RenderTargetView* output, ID3D11PixelShader* shader, UINT width, UINT height,
              ID3D11ShaderResourceView* chroma = nullptr, ID3D11ShaderResourceView* chromaV = nullptr) {
        context->ClearState();
        const D3D11_VIEWPORT viewport{0, 0, float(width), float(height), 0, 1};
        context->RSSetViewports(1, &viewport);
        context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        context->VSSetShader(vertex.Get(), nullptr, 0);
        context->PSSetShader(shader, nullptr, 0);
        std::array<ID3D11ShaderResourceView*, 3> views{input, chroma, chromaV};
        const UINT viewCount = chromaV ? 3 : 2;
        context->PSSetShaderResources(0, viewCount, views.data());
        auto* buffer = constants.Get();
        context->PSSetConstantBuffers(0, 1, &buffer);
        if (chroma) {
            buffer = videoConstants.Get();
            context->PSSetConstantBuffers(1, 1, &buffer);
        }
        auto* state = sampler.Get();
        context->PSSetSamplers(0, 1, &state);
        context->OMSetRenderTargets(1, &output, nullptr);
        context->Draw(3, 0);
        context->OMSetRenderTargets(0, nullptr, nullptr);
        views.fill(nullptr);
        context->PSSetShaderResources(0, viewCount, views.data());
    }

    bool IsDuplicate(ID3D11ShaderResourceView* frame) {
        Pass(frame, signature.out.Get(), copy.Get(), signatureWidth, signatureHeight);
        context->CopyResource(readSignature.Get(), signature.texture.Get());
        D3D11_MAPPED_SUBRESOURCE mapped{};
        CheckHr(context->Map(readSignature.Get(), 0, D3D11_MAP_READ, 0, &mapped), "Read small frame signature");
        std::array<unsigned char, signatureWidth * signatureHeight * 4> bytes{};
        for (UINT row = 0; row < signatureHeight; ++row) {
            std::memcpy(bytes.data() + row * signatureWidth * 4, static_cast<unsigned char*>(mapped.pData) + row * mapped.RowPitch,
                        signatureWidth * 4);
        }
        context->Unmap(readSignature.Get(), 0);
        unsigned changed = 0;
        if (havePrevious) {
            for (std::size_t offset = 0; offset < bytes.size() && changed < 3; offset += 4) {
                for (std::size_t channel = 0; channel < 3; ++channel) {
                    if (std::abs(int(bytes[offset + channel]) - lastSignature[offset + channel]) >= 4) {
                        ++changed;
                        break;
                    }
                }
            }
        }
        if (havePrevious && changed < 3) return true;
        lastSignature = bytes;
        return false;
    }

    FramePair Push(ID3D11ShaderResourceView* source, bool interpolate) {
        const unsigned next = 1 - current;
        Pass(source, anchors[next].out.Get(), encode.Get(), options.inputWidth, options.inputHeight);
        if (IsDuplicate(anchors[next].in.Get())) return FramePair::duplicate;
        return Commit(next, interpolate);
    }

    FramePair PushRgb(ID3D11ShaderResourceView* source, bool interpolate) {
        const unsigned next = 1 - current;
        Pass(source, anchors[next].out.Get(), copy.Get(), options.inputWidth, options.inputHeight);
        return Commit(next, interpolate);
    }

    FramePair PushNv12(ID3D11Texture2D* source, UINT subresource, UINT left, UINT top,
                       VideoMatrix matrix, bool fullRange, bool interpolate) {
        D3D11_TEXTURE2D_DESC desc{};
        source->GetDesc(&desc);
        ComPtr<ID3D11Device> owner;
        source->GetDevice(&owner);
        if (owner.Get() != device || desc.Format != DXGI_FORMAT_NV12 || desc.MipLevels != 1 || subresource >= desc.ArraySize ||
            ((left | top | options.inputWidth | options.inputHeight) & 1) || left > desc.Width || top > desc.Height ||
            options.inputWidth > desc.Width - left || options.inputHeight > desc.Height - top) {
            throw std::runtime_error("Unexpected decoder surface: need a same-device NV12 subresource and even, in-bounds crop.");
        }
        auto* sampled = source;
        if (desc.ArraySize != 1 || left || top || desc.Width != options.inputWidth || desc.Height != options.inputHeight ||
            !(desc.BindFlags & D3D11_BIND_SHADER_RESOURCE) || (desc.BindFlags & D3D11_BIND_DECODER)) {
            if (!nv12Texture) {
                nv12Texture = MakeTexture(device, options.inputWidth, options.inputHeight, DXGI_FORMAT_NV12, D3D11_BIND_SHADER_RESOURCE);
            }
            const D3D11_BOX area{left, top, 0, left + options.inputWidth, top + options.inputHeight, 1};
            context->CopySubresourceRegion(nv12Texture.Get(), 0, 0, 0, 0, source, subresource, &area);
            sampled = nv12Texture.Get();
        }
        if (planeSource.Get() != sampled) {
            D3D11_SHADER_RESOURCE_VIEW_DESC view{};
            view.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
            view.Texture2D.MipLevels = 1;
            view.Format = DXGI_FORMAT_R8_UNORM;
            CheckHr(device->CreateShaderResourceView(sampled, &view, lumaPlane.ReleaseAndGetAddressOf()), "Create NV12 luma view");
            view.Format = DXGI_FORMAT_R8G8_UNORM;
            CheckHr(device->CreateShaderResourceView(sampled, &view, chromaPlane.ReleaseAndGetAddressOf()), "Create NV12 chroma view");
            planeSource = sampled;
        }
        return PushYuvPlanes(lumaPlane.Get(), chromaPlane.Get(), nullptr, matrix, fullRange, interpolate);
    }

    FramePair PushYuvPlanes(ID3D11ShaderResourceView* luma, ID3D11ShaderResourceView* chroma,
                            ID3D11ShaderResourceView* chromaV, VideoMatrix matrix, bool fullRange, bool interpolate) {
        auto& shader = chromaV ? i420 : nv12;
        if (!shader) CreatePixel(chromaV ? "I420" : "Nv12", shader);
        if (!videoConstants || videoMatrix != matrix || videoFullRange != fullRange) {
            const std::array<float, 4> coefficients{matrix == VideoMatrix::bt709 ? 0.2126f : 0.299f,
                                                    matrix == VideoMatrix::bt709 ? 0.0722f : 0.114f,
                                                    fullRange ? 0.0f : 16.0f, fullRange ? 255.0f : 219.0f};
            D3D11_BUFFER_DESC params{};
            params.ByteWidth = 16;
            params.Usage = D3D11_USAGE_IMMUTABLE;
            params.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
            const D3D11_SUBRESOURCE_DATA data{coefficients.data(), 0, 0};
            CheckHr(device->CreateBuffer(&params, &data, videoConstants.ReleaseAndGetAddressOf()), "Create video color constants");
            videoMatrix = matrix;
            videoFullRange = fullRange;
        }
        const unsigned next = 1 - current;
        Pass(luma, anchors[next].out.Get(), shader.Get(), options.inputWidth, options.inputHeight, chroma, chromaV);
        return Commit(next, interpolate);
    }

    FramePair Commit(unsigned next, bool interpolate) {
        vfg.Upload(next);
        const bool generate = havePrevious && interpolate;
        if (generate) vfg.Generate(current, next);
        current = next;
        havePrevious = true;
        return generate ? FramePair::midpointAndAnchor : FramePair::anchor;
    }

    void Finish(Surface& source, ID3D11Texture2D* output) {
        auto* input = source.in.Get();
        D3D11_TEXTURE2D_DESC desc{};
        output->GetDesc(&desc);
#if WGC_HAS_NGX
        if (rtx && options.vsr) {
            if (!options.hdr && CanWriteRtx(desc, rgba8, options)) {
                rtx->RunVsr(context, source.texture.Get(), output, options);
                return;
            }
            if (!scaled.texture) scaled = MakeSurface(device, options.outputWidth, options.outputHeight, rgba8, rtxOutputBind);
            rtx->RunVsr(context, source.texture.Get(), scaled.texture.Get(), options);
            input = scaled.in.Get();
        }
        if (rtx && options.hdr) {
            auto* hdrInput = options.vsr ? scaled.texture.Get() : source.texture.Get();
            if (CanWriteRtx(desc, rgba16, options)) {
                rtx->RunHdr(context, hdrInput, output, options);
            } else {
                if (!hdrTarget) hdrTarget = MakeTexture(device, options.outputWidth, options.outputHeight, rgba16, rtxOutputBind);
                rtx->RunHdr(context, hdrInput, hdrTarget.Get(), options);
                context->ClearState();
                context->CopyResource(output, hdrTarget.Get());
            }
            return;
        }
#endif
        ComPtr<ID3D11RenderTargetView> view;
        CheckHr(device->CreateRenderTargetView(output, nullptr, &view), "Create VFG output view");
        Pass(input, view.Get(), desc.Format == rgba8 ? copy.Get() : decode.Get(), options.outputWidth, options.outputHeight);
    }

    ID3D11Device* device;
    ID3D11DeviceContext* context;
    NvidiaOptions options;
    std::array<Surface, 2> anchors;
    Surface midpoint, signature;
    ComPtr<ID3D11Texture2D> readSignature;
    ComPtr<ID3D11VertexShader> vertex;
    ComPtr<ID3D11PixelShader> encode, decode, copy, nv12, i420;
    ComPtr<ID3D11SamplerState> sampler;
    ComPtr<ID3D11Buffer> constants, videoConstants;
    VideoMatrix videoMatrix{};
    bool videoFullRange{};
    ComPtr<ID3D11Texture2D> nv12Texture, planeSource;
    ComPtr<ID3D11ShaderResourceView> lumaPlane, chromaPlane;
    std::array<unsigned char, signatureWidth * signatureHeight * 4> lastSignature{};
    unsigned current{};
    bool havePrevious{};
    Vfg vfg;
#if WGC_HAS_NGX
    Surface scaled;
    ComPtr<ID3D11Texture2D> hdrTarget;
    std::unique_ptr<RtxVideo> rtx;
#endif
};

NvidiaPipeline::NvidiaPipeline(ID3D11Device* device, ID3D11DeviceContext* context, const NvidiaOptions& options)
    : state_(std::make_unique<State>(device, context, options)) { }
NvidiaPipeline::~NvidiaPipeline() = default;
void NvidiaPipeline::Reset() { state_->havePrevious = false; }
FramePair NvidiaPipeline::Push(ID3D11ShaderResourceView* source, bool interpolate) { return state_->Push(source, interpolate); }
FramePair NvidiaPipeline::PushRgb(ID3D11ShaderResourceView* source, bool interpolate) { return state_->PushRgb(source, interpolate); }
FramePair NvidiaPipeline::PushNv12(ID3D11Texture2D* source, UINT subresource, UINT left, UINT top,
                                   VideoMatrix matrix, bool fullRange, bool interpolate) {
    return state_->PushNv12(source, subresource, left, top, matrix, fullRange, interpolate);
}
FramePair NvidiaPipeline::PushI420(ID3D11ShaderResourceView* y, ID3D11ShaderResourceView* u, ID3D11ShaderResourceView* v) {
    return state_->PushYuvPlanes(y, u, v, VideoMatrix::bt709, false, true);
}
void NvidiaPipeline::FinishAnchor(ID3D11Texture2D* output) { state_->Finish(state_->anchors[state_->current], output); }
void NvidiaPipeline::FinishMidpoint(ID3D11Texture2D* output) { state_->Finish(state_->midpoint, output); }
ID3D11ShaderResourceView* NvidiaPipeline::SdrFrame(bool midpoint) const {
    return midpoint ? state_->midpoint.in.Get() : state_->anchors[state_->current].in.Get();
}
void NvidiaPipeline::MeasureVfg(bool enabled) { state_->vfg.measure = enabled; }
VfgTimings NvidiaPipeline::LastVfgTimings() const { return state_->vfg.timings; }
void NvidiaPipeline::ReadPackedHdr(std::byte* anchor, std::byte* midpoint) {
    state_->vfg.ReadPacked(state_->current, anchor, midpoint);
}
