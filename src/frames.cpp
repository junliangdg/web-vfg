#include "nvidia.h"
#include "shared_nv12.h"

#include <d3dcompiler.h>
#include <d3d11_3.h>
#include <windows.h>
#include <wrl/client.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstddef>
#include <cstring>
#include <format>
#include <fstream>
#include <filesystem>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#if WEBVFG_HAS_NVENC
#include "lossless_hevc.h"
#endif

using Microsoft::WRL::ComPtr;

namespace {
void Check(HRESULT result, const char* operation) {
    if (FAILED(result)) throw std::runtime_error(std::format("{} failed (0x{:08X}).", operation, unsigned(result)));
}

constexpr DWORD i420Input = 8;
constexpr DWORD profileFrame = 16;

bool Transfer(HANDLE pipe, void* buffer, DWORD remaining, bool writing) {
    auto* bytes = static_cast<std::byte*>(buffer);
    while (remaining) {
        DWORD done{};
        const auto ok = writing ? WriteFile(pipe, bytes, remaining, &done, nullptr) : ReadFile(pipe, bytes, remaining, &done, nullptr);
        if (!ok || !done) return false;
        bytes += done;
        remaining -= done;
    }
    return true;
}

class SharedPixels {
public:
    SharedPixels(const wchar_t* name, DWORD size) {
        if (!name) return;
        mapping_ = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, 0, size, name);
        if (!mapping_) throw std::runtime_error("Unable to create the local frame mapping.");
        if (GetLastError() != ERROR_ALREADY_EXISTS) {
            data = static_cast<std::byte*>(MapViewOfFile(mapping_, FILE_MAP_WRITE, 0, 0, size));
        }
        if (!data) {
            CloseHandle(mapping_);
            throw std::runtime_error("Unable to open a private local frame mapping.");
        }
    }
    ~SharedPixels() {
        if (data) UnmapViewOfFile(data);
        if (mapping_) CloseHandle(mapping_);
    }
    SharedPixels(const SharedPixels&) = delete;
    SharedPixels& operator=(const SharedPixels&) = delete;
    std::byte* data{};
private:
    HANDLE mapping_{};
};

ComPtr<ID3D11Texture2D> Texture(ID3D11Device* device, UINT width, UINT height, DXGI_FORMAT format, UINT bind) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = width;
    desc.Height = height;
    desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
    desc.Format = format;
    desc.BindFlags = bind;
    desc.Usage = bind ? D3D11_USAGE_DEFAULT : D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = bind ? 0 : D3D11_CPU_ACCESS_READ;
    ComPtr<ID3D11Texture2D> texture;
    Check(device->CreateTexture2D(&desc, nullptr, &texture), "Create live frame texture");
    return texture;
}

class PackOutput {
public:
    PackOutput(ID3D11Device* device, bool hdr, bool hevc) {
        constexpr char shader[] = R"(
Texture2D<float4> rgb : register(t0);
static const float3 sdrWeights = float3(0.2126, 0.7152, 0.0722);
float4 Fullscreen(uint index : SV_VertexID) : SV_Position {
    float2 uv = float2((index << 1) & 2, index & 2);
    return float4(uv * float2(2, -2) + float2(-1, 1), 0, 1);
}
float2 SdrUv(int2 chroma) {
    float3 mean = (rgb.Load(int3(chroma, 0)).rgb + rgb.Load(int3(chroma + int2(1, 0), 0)).rgb +
                   rgb.Load(int3(chroma + int2(0, 1), 0)).rgb + rgb.Load(int3(chroma + 1, 0)).rgb) * 0.25;
    float luma = dot(mean, sdrWeights);
    return float2((mean.b - luma) / 1.8556, (mean.r - luma) / 1.5748) + (128.0 / 255.0);
}
float PackSdr(float4 pos : SV_Position) : SV_Target {
    uint width, height;
    rgb.GetDimensions(width, height);
    int2 pixel = int2(pos.xy);
    if (pixel.y < int(height)) return dot(rgb.Load(int3(pixel, 0)).rgb, sdrWeights);
    float2 uv = SdrUv(int2(pixel.x & ~1, (pixel.y - height) * 2));
    return pixel.x & 1 ? uv.y : uv.x;
}
float4 PackHdr(float4 pos : SV_Position) : SV_Target {
    // NGX scRGB is linear BT.709 with 1.0 at 80 nits. Encode a BT.2020 PQ transport texture.
    const float3x3 toBt2020 = float3x3(0.627404, 0.329283, 0.043313,
                                      0.069097, 0.919540, 0.011362,
                                      0.016391, 0.088013, 0.895595);
    float3 relative = saturate(mul(toBt2020, rgb.Load(int3(int2(pos.xy), 0)).rgb) * (80.0 / 10000.0));
    float3 power = pow(relative, 2610.0 / 16384.0);
    return float4(pow((3424.0 / 4096.0 + 2413.0 / 128.0 * power) /
                      (1 + 2392.0 / 128.0 * power), 2523.0 / 32.0), 1);
}
float SdrY(float4 pos : SV_Position) : SV_Target {
    return dot(rgb.Load(int3(int2(pos.xy), 0)).rgb, sdrWeights);
}
float2 SdrChroma(float4 pos : SV_Position) : SV_Target {
    return SdrUv(int2(pos.xy) * 2);
}
)";
        const auto compile = [&](const char* entry, const char* profile) {
            ComPtr<ID3DBlob> code, errors;
            const auto result = D3DCompile(shader, sizeof(shader) - 1, nullptr, nullptr, nullptr, entry, profile,
                                           D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &code, &errors);
            if (FAILED(result) && errors) throw std::runtime_error(static_cast<const char*>(errors->GetBufferPointer()));
            Check(result, "Compile frame packing shader");
            return code;
        };
        const auto vert = compile("Fullscreen", "vs_5_0");
        const auto frag = compile(hdr ? "PackHdr" : "PackSdr", "ps_5_0");
        Check(device->CreateVertexShader(vert->GetBufferPointer(), vert->GetBufferSize(), nullptr, &vertex_), "Create frame packing vertex shader");
        Check(device->CreatePixelShader(frag->GetBufferPointer(), frag->GetBufferSize(), nullptr, &pixel_), "Create frame packing pixel shader");
        if (hevc) {
            const auto luma = compile("SdrY", "ps_5_0");
            const auto chroma = compile("SdrChroma", "ps_5_0");
            Check(device->CreatePixelShader(luma->GetBufferPointer(), luma->GetBufferSize(), nullptr, &luma_), "Create NV12 luma shader");
            Check(device->CreatePixelShader(chroma->GetBufferPointer(), chroma->GetBufferSize(), nullptr, &chroma_), "Create NV12 chroma shader");
        }
    }

    void Draw(ID3D11DeviceContext* context, ID3D11ShaderResourceView* input, ID3D11RenderTargetView* output, UINT width, UINT rows) const {
        DrawPlane(context, input, output, width, rows, pixel_.Get());
    }

    void ToNv12(ID3D11DeviceContext* context, ID3D11ShaderResourceView* input, ID3D11RenderTargetView* y,
                ID3D11RenderTargetView* uv, UINT width, UINT height) const {
        DrawPlane(context, input, y, width, height, luma_.Get());
        DrawPlane(context, input, uv, width / 2, height / 2, chroma_.Get());
    }

private:
    void DrawPlane(ID3D11DeviceContext* context, ID3D11ShaderResourceView* input, ID3D11RenderTargetView* output,
                   UINT width, UINT rows, ID3D11PixelShader* pixel) const {
        context->ClearState();
        const D3D11_VIEWPORT area{0, 0, float(width), float(rows), 0, 1};
        context->RSSetViewports(1, &area);
        context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        context->VSSetShader(vertex_.Get(), nullptr, 0);
        context->PSSetShader(pixel, nullptr, 0);
        context->PSSetShaderResources(0, 1, &input);
        context->OMSetRenderTargets(1, &output, nullptr);
        context->Draw(3, 0);
        context->OMSetRenderTargets(0, nullptr, nullptr);
        input = nullptr;
        context->PSSetShaderResources(0, 1, &input);
    }

    ComPtr<ID3D11VertexShader> vertex_;
    ComPtr<ID3D11PixelShader> pixel_, luma_, chroma_;
};

constexpr DWORD timedPrefixSize = 20;
constexpr DWORD uploadPrefixSize = 32;

using Clock = std::chrono::steady_clock;
float Milliseconds(Clock::time_point since) {
    return std::chrono::duration<float, std::milli>(Clock::now() - since).count();
}

void Run(HANDLE in, HANDLE out, NvidiaOptions options, const wchar_t* mappingName, DWORD prefixSize, bool hevc, bool stages,
         bool profileOnRequest) {
#if !WEBVFG_HAS_NVENC
    if (hevc) throw std::runtime_error("Rebuild vfg-frames with NVENC_ROOT for lossless HEVC.");
#endif
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    Check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                            nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context), "Create D3D11 live frame device");
    const auto input = Texture(device.Get(), options.inputWidth, options.inputHeight, DXGI_FORMAT_R8G8B8A8_UNORM,
                               D3D11_BIND_SHADER_RESOURCE);
    const auto yuv = Texture(device.Get(), options.inputWidth, options.inputHeight, DXGI_FORMAT_NV12, D3D11_BIND_SHADER_RESOURCE);
    ComPtr<ID3D11ShaderResourceView> view;
    Check(device->CreateShaderResourceView(input.Get(), nullptr, &view), "Create live input view");
    std::array<ComPtr<ID3D11Texture2D>, 3> planarTextures;
    std::array<ComPtr<ID3D11ShaderResourceView>, 3> planarViews;
    std::unique_ptr<NvidiaPipeline> pipeline;
    if (options.packedHdr) {
        try {
            pipeline = std::make_unique<NvidiaPipeline>(device.Get(), context.Get(), options);
            std::cerr << "Maxine TrueHDR -> VSR -> VFG (HDR10 CUDA)\n";
        } catch (const std::exception& error) {
            std::cerr << "Packed HDR pipeline unavailable, trying NGX: " << error.what() << '\n';
            options.packedHdr = false;
        }
    }
    if (!pipeline) pipeline = std::make_unique<NvidiaPipeline>(device.Get(), context.Get(), options);
    const auto format = options.hdr ? DXGI_FORMAT_R16G16B16A16_FLOAT : DXGI_FORMAT_R8G8B8A8_UNORM;
    const UINT bind = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE |
        ((options.vsr || options.hdr) ? D3D11_BIND_UNORDERED_ACCESS : 0);
    const auto rows = options.hdr ? options.outputHeight : options.outputHeight * 3 / 2;
    const auto wireFormat = options.hdr ? DXGI_FORMAT_R10G10B10A2_UNORM : DXGI_FORMAT_R8_UNORM;
    const auto stride = options.outputWidth * (options.hdr ? 4u : 1u);
    const auto frameSize = stride * rows;
    ComPtr<ID3D11Texture2D> output, packed;
    std::array<ComPtr<ID3D11Texture2D>, 2> staging;
    ComPtr<ID3D11RenderTargetView> packedView;
    ComPtr<ID3D11ShaderResourceView> outputView;
    std::unique_ptr<PackOutput> pack;
    if (!options.packedHdr) {
        if (!hevc) {
            output = Texture(device.Get(), options.outputWidth, options.outputHeight, format, bind);
            packed = Texture(device.Get(), options.outputWidth, rows, wireFormat, D3D11_BIND_RENDER_TARGET);
            Check(device->CreateRenderTargetView(packed.Get(), nullptr, &packedView), "Create packed output view");
            Check(device->CreateShaderResourceView(output.Get(), nullptr, &outputView), "Create frame output view");
            for (auto& slot : staging) slot = Texture(device.Get(), options.outputWidth, rows, wireFormat, 0);
        }
        pack = std::make_unique<PackOutput>(device.Get(), options.hdr, hevc);
    }
#if WEBVFG_HAS_NVENC
    ComPtr<ID3D11Texture2D> encodeTexture;
    ComPtr<ID3D11RenderTargetView1> encodeY, encodeUv;
    LosslessHevc encoder;
    std::ofstream reference;
    unsigned referenceFrames = 0;
    if (hevc) {
        const auto plane = [&](ID3D11Device3* device3, DXGI_FORMAT format, UINT index, ID3D11RenderTargetView1** view) {
            D3D11_RENDER_TARGET_VIEW_DESC1 desc{};
            desc.Format = format;
            desc.ViewDimension = D3D11_RTV_DIMENSION_TEXTURE2D;
            desc.Texture2D.PlaneSlice = index;
            Check(device3->CreateRenderTargetView1(encodeTexture.Get(), &desc, view), "Create HEVC NV12 plane view");
        };
        encodeTexture = Texture(device.Get(), options.outputWidth, options.outputHeight, DXGI_FORMAT_NV12, D3D11_BIND_RENDER_TARGET);
        ComPtr<ID3D11Device3> device3;
        Check(device.As(&device3), "Get D3D11 plane view API");
        plane(device3.Get(), DXGI_FORMAT_R8_UNORM, 0, encodeY.GetAddressOf());
        plane(device3.Get(), DXGI_FORMAT_R8G8_UNORM, 1, encodeUv.GetAddressOf());
        encoder.Initialize(device.Get(), encodeTexture.Get(), options.outputWidth, options.outputHeight);
        std::array<wchar_t, 32768> dump{};
        const auto length = GetEnvironmentVariableW(L"WEBVFG_HEVC_REFERENCE", dump.data(), static_cast<DWORD>(dump.size()));
        if (length && length < dump.size()) {
            reference.open(std::filesystem::path(dump.data()), std::ios::binary | std::ios::trunc);
            if (!reference) throw std::runtime_error("Unable to open the HEVC test reference file.");
            packed = Texture(device.Get(), options.outputWidth, rows, wireFormat, D3D11_BIND_RENDER_TARGET);
            Check(device->CreateRenderTargetView(packed.Get(), nullptr, &packedView), "Create packed HEVC reference view");
            staging[0] = Texture(device.Get(), options.outputWidth, rows, wireFormat, 0);
            referenceFrames = 32;
        }
    }
#endif
    const DWORD maxInputBytes = options.inputWidth * options.inputHeight * 4;
    const DWORD slotSize = hevc ? 0 : 2 * frameSize + (options.hdr ? 2 : 1) * prefixSize;
    SharedPixels shared(mappingName, maxInputBytes + 2 * slotSize);
    std::vector<std::byte> frame(shared.data ? 0 : maxInputBytes);
    std::vector<std::byte> result(shared.data ? 0 : frameSize * 2);
    auto* inputPixels = shared.data ? shared.data : frame.data();
    std::array<uint32_t, 2> outputSize{options.outputWidth, options.outputHeight};
    if (!Transfer(out, outputSize.data(), sizeof(outputSize), true)) return;
#if WEBVFG_HAS_NVENC
    if (hevc) {
        auto sequence = encoder.Sequence();
        auto size = static_cast<uint32_t>(sequence.size());
        if (!Transfer(out, &size, sizeof(size), true) || !Transfer(out, sequence.data(), size, true)) return;
    }
#endif

    uint32_t flags{};
    while (Transfer(in, &flags, sizeof(flags), false)) {
        const bool nv12 = (flags & 2) != 0;
        const bool i420 = (flags & i420Input) != 0;
        const DWORD allowed = (shared.data ? 7u : 3u) | i420Input | (profileOnRequest ? profileFrame : 0u);
        if ((flags & ~allowed) || (nv12 && i420)) throw std::runtime_error("Invalid live frame flags.");
        auto* outputPixels = shared.data && !hevc ? shared.data + maxInputBytes + ((flags & 4) >> 2) * slotSize : result.data();
        const auto payload = [&](uint32_t index) {
            const auto prefix = shared.data ? (options.hdr ? index + 1 : 1) * prefixSize : 0;
            return outputPixels + index * frameSize + prefix;
        };
        const auto inputBytes = nv12 || i420 ? options.inputWidth * options.inputHeight * 3 / 2 : maxInputBytes;
        if (!shared.data && !Transfer(in, inputPixels, inputBytes, false)) return;
        const auto vfgAt = Clock::now();
        const bool measure = options.measureVfg && (!profileOnRequest || (flags & profileFrame));
        if (options.measureVfg) pipeline->MeasureVfg(measure);
        if (flags & 1) pipeline->Reset();
        FramePair pair;
        float uploadMs = -1.0f;
        if (nv12) {
            context->UpdateSubresource(yuv.Get(), 0, nullptr, inputPixels, options.inputWidth, 0);
            if (measure) uploadMs = Milliseconds(vfgAt);
            pair = pipeline->PushNv12(yuv.Get(), 0, 0, 0, VideoMatrix::bt709, false, true);
        } else if (i420) {
            const auto* plane = inputPixels;
            for (size_t index = 0; index < planarTextures.size(); ++index) {
                const UINT planeStride = index ? options.inputWidth / 2 : options.inputWidth;
                const UINT lines = index ? options.inputHeight / 2 : options.inputHeight;
                if (!planarTextures[index]) {
                    planarTextures[index] = Texture(device.Get(), planeStride, lines, DXGI_FORMAT_R8_UNORM, D3D11_BIND_SHADER_RESOURCE);
                    Check(device->CreateShaderResourceView(planarTextures[index].Get(), nullptr, &planarViews[index]),
                          "Create I420 input plane");
                }
                context->UpdateSubresource(planarTextures[index].Get(), 0, nullptr, plane, planeStride, 0);
                plane += planeStride * lines;
            }
            if (measure) uploadMs = Milliseconds(vfgAt);
            pair = pipeline->PushI420(planarViews[0].Get(), planarViews[1].Get(), planarViews[2].Get());
        } else {
            context->UpdateSubresource(input.Get(), 0, nullptr, inputPixels, options.inputWidth * 4, 0);
            if (measure) uploadMs = Milliseconds(vfgAt);
            pair = pipeline->PushRgb(view.Get(), true);
        }
        float vfgMs = Milliseconds(vfgAt);
        uint32_t count = pair == FramePair::midpointAndAnchor ? 2 : 1;
#if WEBVFG_HAS_NVENC
        if (hevc) {
            const auto vfg = pipeline->LastVfgTimings();
            std::array<float, 5> timings{vfgMs, uploadMs, vfg.inputInteropMs, vfg.inferenceMs, vfg.midpointInteropMs};
            const DWORD timingBytes = options.measureVfg ? sizeof(timings) : sizeof(vfgMs);
            if (!Transfer(out, &count, sizeof(count), true) || !Transfer(out, timings.data(), timingBytes, true)) return;
            for (uint32_t index = 0; index < count; ++index) {
                const auto encodeAt = Clock::now();
                auto* sdr = pipeline->SdrFrame(count == 2 && index == 0);
                pack->ToNv12(context.Get(), sdr, encodeY.Get(), encodeUv.Get(), options.outputWidth, options.outputHeight);
                auto bytes = encoder.Encode(options.outputWidth, options.outputHeight, (flags & 1) && index == 0);
                float encodeMs = Milliseconds(encodeAt);
                if (referenceFrames) {
                    pack->Draw(context.Get(), sdr, packedView.Get(), options.outputWidth, rows);
                    context->CopyResource(staging[0].Get(), packed.Get());
                    D3D11_MAPPED_SUBRESOURCE mapped{};
                    Check(context->Map(staging[0].Get(), 0, D3D11_MAP_READ, 0, &mapped), "Read HEVC test reference");
                    const auto* source = static_cast<const char*>(mapped.pData);
                    for (UINT row = 0; row < rows; ++row) reference.write(source + row * mapped.RowPitch, stride);
                    context->Unmap(staging[0].Get(), 0);
                    if (!--referenceFrames) reference.close();
                }
                auto size = static_cast<uint32_t>(bytes.size());
                if (!Transfer(out, &size, sizeof(size), true) || !Transfer(out, &encodeMs, sizeof(encodeMs), true) ||
                    !Transfer(out, bytes.data(), size, true)) return;
            }
            continue;
        }
#endif
        if (options.packedHdr) {
            pipeline->ReadPackedHdr(payload(count - 1), count == 2 ? payload(0) : nullptr);
            if (measure) vfgMs = Milliseconds(vfgAt);
        } else {
            for (uint32_t index = 0; index < count; ++index) {
                if (count == 2 && index == 0) pipeline->FinishMidpoint(output.Get());
                else pipeline->FinishAnchor(output.Get());
                pack->Draw(context.Get(), outputView.Get(), packedView.Get(), options.outputWidth, rows);
                context->CopyResource(staging[index].Get(), packed.Get());
            }
            for (uint32_t index = 0; index < count; ++index) {
                D3D11_MAPPED_SUBRESOURCE mapped{};
                Check(context->Map(staging[index].Get(), 0, D3D11_MAP_READ, 0, &mapped), "Read live GPU output");
                auto* destination = payload(index);
                auto* source = static_cast<const std::byte*>(mapped.pData);
                if (mapped.RowPitch == stride) {
                    std::memcpy(destination, source, frameSize);
                } else {
                    for (UINT row = 0; row < rows; ++row) {
                        std::memcpy(destination + row * stride, source + row * mapped.RowPitch, stride);
                    }
                }
                context->Unmap(staging[index].Get(), 0);
            }
        }
        if (!Transfer(out, &count, sizeof(count), true)) return;
        if (stages) {
            const auto vfg = pipeline->LastVfgTimings();
            std::array<float, 5> timings{vfgMs, uploadMs, vfg.inputInteropMs, vfg.inferenceMs, vfg.midpointInteropMs};
            const DWORD timingBytes = options.measureVfg ? sizeof(timings) : sizeof(vfgMs);
            if (!Transfer(out, timings.data(), timingBytes, true)) return;
        }
        if (!shared.data && !Transfer(out, outputPixels, count * frameSize, true)) return;
    }
}

constexpr unsigned maxDimension = 4096;
constexpr unsigned maxPixels = maxDimension * 2304;
constexpr unsigned qhdShortEdge = 1440;

void SetOutputSize(NvidiaOptions& options) {
    options.outputWidth = options.inputWidth;
    options.outputHeight = options.inputHeight;
    if (std::min(options.inputWidth, options.inputHeight) >= qhdShortEdge) options.vsr = false;
    if (!options.vsr) return;
    const auto longest = std::max(options.inputWidth, options.inputHeight);
    const auto pixels = options.inputWidth * options.inputHeight;
    const auto scale = std::min({1.5, double(maxDimension) / longest, std::sqrt(double(maxPixels) / pixels)});
    options.outputWidth = std::max(options.inputWidth, static_cast<UINT>(options.inputWidth * scale) & ~1u);
    options.outputHeight = std::max(options.inputHeight, static_cast<UINT>(options.inputHeight * scale) & ~1u);
    options.vsr = options.outputWidth != options.inputWidth || options.outputHeight != options.inputHeight;
}
}

int wmain(int argc, wchar_t** argv) {
    try {
        if (argc == 5 && std::wstring_view(argv[1]) == L"--shared-nv12") {
            return RunSharedNv12Worker(argv[2], argv[3], argv[4]);
        }
        if (argc != 4 && (argc < 6 || argc > 10)) {
            throw std::runtime_error("Usage: vfg-frames SDK_DIRECTORY VSR(0|1) HDR(0|1) [WIDTH HEIGHT [MAPPING [timed [upload-timing [stages|stages-v2|hevc|hevc-v2|hevc-v3]]]]]");
        }
        NvidiaOptions options;
        options.inputWidth = 1280;
        options.inputHeight = 720;
        options.logDir = L"build/webgpu-ngx";
        options.vfxDir = argv[1];
        options.vsr = std::wstring_view(argv[2]) == L"1";
        options.hdr = std::wstring_view(argv[3]) == L"1";
        if (argc >= 6) {
            const auto dimension = [](const wchar_t* argument) {
                const std::wstring text(argument);
                if (text.empty() || text.find_first_not_of(L"0123456789") != std::wstring::npos) {
                    throw std::runtime_error("Invalid VFG frame dimension.");
                }
                const auto value = std::stoul(text);
                if (!value || value > maxDimension || (value & 1)) throw std::runtime_error("Invalid VFG frame dimension.");
                return static_cast<UINT>(value);
            };
            options.inputWidth = dimension(argv[4]);
            options.inputHeight = dimension(argv[5]);
            if (options.inputWidth * options.inputHeight > maxPixels) {
                throw std::runtime_error("Unsupported VFG frame size.");
            }
        }
        if (options.vsr || options.hdr) options.rtxDir = options.vfxDir;
        const bool highResolution = std::min(options.inputWidth, options.inputHeight) >= qhdShortEdge;
        if ((options.vsr && options.hdr) || highResolution) options.vfgQuality = VfgQuality::low;
        const auto output = GetStdHandle(STD_OUTPUT_HANDLE);
        const auto diagnostics = GetStdHandle(STD_ERROR_HANDLE);
        SetStdHandle(STD_OUTPUT_HANDLE, diagnostics);
        auto* oldOutput = std::wcout.rdbuf(std::wcerr.rdbuf());
        SetOutputSize(options);
        wchar_t backend[4]{};
        const auto backendLength = GetEnvironmentVariableW(L"WEBVFG_RTX_PIPELINE", backend, 4);
        options.packedHdr = options.vsr && options.hdr &&
            !(backendLength == 3 && std::wstring_view(backend, backendLength) == L"ngx");
        const std::wstring_view transport = argc >= 8 ? argv[7] : L"";
        if (!transport.empty() && transport != L"timed") {
            throw std::runtime_error("Invalid frame worker transport.");
        }
        const std::wstring_view upload = argc >= 9 ? argv[8] : L"";
        if (argc >= 9 && (transport.empty() || upload != L"upload-timing")) {
            throw std::runtime_error("Invalid frame worker upload format.");
        }
        const DWORD prefixSize = !upload.empty() ? uploadPrefixSize : transport.empty() ? sizeof(float) : timedPrefixSize;
        const std::wstring_view mode = argc >= 10 ? argv[9] : L"";
        const bool profileOnRequest = mode == L"hevc-v3" || mode == L"stages-v2";
        options.measureVfg = profileOnRequest || mode == L"hevc-v2";
        const bool hevc = mode == L"hevc" || mode == L"hevc-v2" || mode == L"hevc-v3";
        const bool stages = mode == L"stages" || mode == L"stages-v2";
        if (!mode.empty() && (upload.empty() || (!stages && !hevc))) {
            throw std::runtime_error("Invalid frame worker output mode.");
        }
        if (hevc && (options.vsr || options.hdr)) throw std::runtime_error("Lossless HEVC requires VFG only.");
        Run(GetStdHandle(STD_INPUT_HANDLE), output, options, argc >= 7 ? argv[6] : nullptr, prefixSize,
            hevc, stages, profileOnRequest);
        std::wcout.rdbuf(oldOutput);
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
