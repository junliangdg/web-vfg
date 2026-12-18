#include "frame_ipc.h"
#include "nvidia.h"
#include "lossless_hevc.h"

#include <d3d11_1.h>
#include <windows.h>
#include <wrl/client.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdint>
#include <cstddef>
#include <format>
#include <filesystem>
#include <iostream>
#include <span>
#include <stdexcept>
#include <string>
#include <unordered_map>

#ifdef WEBVFG_HEVC_PIXEL_CHECK
#include <fstream>
#endif


using Microsoft::WRL::ComPtr;

namespace {
void check(HRESULT result, const char* operation) {
    if (FAILED(result)) throw std::runtime_error(std::format("{} failed (0x{:08X}).", operation, unsigned(result)));
}

bool transfer(HANDLE pipe, void* buffer, DWORD remaining, bool writing) {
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

class SharedFrameMemory {
public:
    SharedFrameMemory(const wchar_t* name, DWORD size) {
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
    ~SharedFrameMemory() {
        if (data) UnmapViewOfFile(data);
        if (mapping_) CloseHandle(mapping_);
    }
    SharedFrameMemory(const SharedFrameMemory&) = delete;
    SharedFrameMemory& operator=(const SharedFrameMemory&) = delete;
    std::byte* data{};
private:
    HANDLE mapping_{};
};

ComPtr<ID3D11Texture2D> texture(ID3D11Device* device, UINT width, UINT height, DXGI_FORMAT format, UINT bind) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = width;
    desc.Height = height;
    desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
    desc.Format = format;
    desc.BindFlags = bind;
    ComPtr<ID3D11Texture2D> texture;
    check(device->CreateTexture2D(&desc, nullptr, &texture), "Create live frame texture");
    return texture;
}

class Nv12Converter {
public:
    Nv12Converter(ID3D11Device* device, ID3D11DeviceContext* context, ID3D11Texture2D* output, UINT width, UINT height) {
        check(device->QueryInterface(IID_PPV_ARGS(&device_)), "Get D3D11 video device");
        check(context->QueryInterface(IID_PPV_ARGS(&context_)), "Get D3D11 video context");
        D3D11_VIDEO_PROCESSOR_CONTENT_DESC content{};
        content.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
        content.InputWidth = content.OutputWidth = width;
        content.InputHeight = content.OutputHeight = height;
        content.InputFrameRate = content.OutputFrameRate = {60, 1};
        content.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
        check(device_->CreateVideoProcessorEnumerator(&content, &enumerator_), "Enumerate D3D11 video conversion");
        ComPtr<ID3D11VideoProcessorEnumerator1> formats;
        check(enumerator_.As(&formats), "Get D3D11 video color conversion support");
        BOOL supported{};
        constexpr auto rgb = DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709;
        constexpr auto yuv = DXGI_COLOR_SPACE_YCBCR_FULL_G22_LEFT_P709;
        check(formats->CheckVideoProcessorFormatConversion(DXGI_FORMAT_R8G8B8A8_UNORM, rgb, DXGI_FORMAT_NV12, yuv, &supported),
              "Check full-range BT.709 NV12 conversion");
        if (!supported) throw std::runtime_error("The GPU does not support full-range BT.709 NV12 conversion.");

        check(device_->CreateVideoProcessor(enumerator_.Get(), 0, &processor_), "Create D3D11 NV12 converter");
        D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC outputDesc{};
        outputDesc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
        check(device_->CreateVideoProcessorOutputView(output, enumerator_.Get(), &outputDesc, &output_), "Create NV12 output view");
        context_->VideoProcessorSetStreamAutoProcessingMode(processor_.Get(), 0, FALSE);
        context_->VideoProcessorSetStreamFrameFormat(processor_.Get(), 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
        context_->VideoProcessorSetStreamColorSpace1(processor_.Get(), 0, rgb);
        context_->VideoProcessorSetOutputColorSpace1(processor_.Get(), yuv);
        const RECT area{0, 0, static_cast<LONG>(width), static_cast<LONG>(height)};
        context_->VideoProcessorSetStreamSourceRect(processor_.Get(), 0, TRUE, &area);
        context_->VideoProcessorSetStreamDestRect(processor_.Get(), 0, TRUE, &area);
        context_->VideoProcessorSetOutputTargetRect(processor_.Get(), TRUE, &area);
    }

    void convert(ID3D11Texture2D* texture) {
        auto& input = inputs_[texture];
        if (!input) {
            D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC desc{};
            desc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
            check(device_->CreateVideoProcessorInputView(texture, enumerator_.Get(), &desc, &input), "Create video input view");
        }
        D3D11_VIDEO_PROCESSOR_STREAM stream{};
        stream.Enable = TRUE;
        stream.pInputSurface = input.Get();
        // Write both planes in a single video blit. Separate render passes can leave UV unwritten.
        check(context_->VideoProcessorBlt(processor_.Get(), output_.Get(), 0, 1, &stream), "Convert RGB to NV12 on GPU");
    }

private:
    ComPtr<ID3D11VideoDevice> device_;
    ComPtr<ID3D11VideoContext1> context_;
    ComPtr<ID3D11VideoProcessorEnumerator> enumerator_;
    ComPtr<ID3D11VideoProcessor> processor_;
    ComPtr<ID3D11VideoProcessorOutputView> output_;
    std::unordered_map<ID3D11Texture2D*, ComPtr<ID3D11VideoProcessorInputView>> inputs_;
};

using Clock = std::chrono::steady_clock;
float milliseconds(Clock::time_point since) {
    return std::chrono::duration<float, std::milli>(Clock::now() - since).count();
}

void run(HANDLE in, HANDLE out, const NvidiaOptions& options, const wchar_t* mappingName) {
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                            nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context), "Create D3D11 live frame device");
    const auto input = texture(device.Get(), options.inputWidth, options.inputHeight, DXGI_FORMAT_R8G8B8A8_UNORM,
                               D3D11_BIND_SHADER_RESOURCE);
    const auto yuv = texture(device.Get(), options.inputWidth, options.inputHeight, DXGI_FORMAT_NV12, D3D11_BIND_SHADER_RESOURCE);
    ComPtr<ID3D11ShaderResourceView> view;
    check(device->CreateShaderResourceView(input.Get(), nullptr, &view), "Create live input view");
    std::array<ComPtr<ID3D11Texture2D>, 3> planarTextures;
    std::array<ComPtr<ID3D11ShaderResourceView>, 3> planarViews;
    NvidiaPipeline pipeline(device.Get(), context.Get(), options);
    const auto encodeTexture = texture(device.Get(), options.inputWidth, options.inputHeight, DXGI_FORMAT_NV12, D3D11_BIND_RENDER_TARGET);
    Nv12Converter converter(device.Get(), context.Get(), encodeTexture.Get(), options.inputWidth, options.inputHeight);
    LosslessHevc encoder;
    encoder.initialize(device.Get(), encodeTexture.Get(), options.inputWidth, options.inputHeight);
#ifdef WEBVFG_HEVC_PIXEL_CHECK
    std::ofstream reference;
    ComPtr<ID3D11Texture2D> referenceTexture;
    unsigned referenceFrames = 0;
    std::array<wchar_t, 32768> dump{};
    const auto length = GetEnvironmentVariableW(L"WEBVFG_HEVC_REFERENCE", dump.data(), static_cast<DWORD>(dump.size()));
    if (length && length < dump.size()) {
        reference.open(std::filesystem::path(dump.data()), std::ios::binary | std::ios::trunc);
        if (!reference) throw std::runtime_error("Unable to open the HEVC test reference file.");
        D3D11_TEXTURE2D_DESC desc{};
        encodeTexture->GetDesc(&desc);
        desc.BindFlags = 0;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        check(device->CreateTexture2D(&desc, nullptr, &referenceTexture), "Create HEVC reference staging texture");
        referenceFrames = 32;
    }
#endif
    const auto slotBytes = options.inputWidth * options.inputHeight * 4;
    SharedFrameMemory shared(mappingName, sharedInputSlots * slotBytes);
    const auto outputName = std::wstring(mappingName) + L"-HEVC";
    SharedFrameMemory bitstream(outputName.c_str(), sharedOutputSlots * sharedOutputSlotBytes);
    std::array<std::uint32_t, 3> outputSize{frameIpcSignature, options.inputWidth, options.inputHeight};
    if (!transfer(out, outputSize.data(), sizeof(outputSize), true)) return;
    auto sequence = encoder.sequence();
    auto sequenceSize = static_cast<uint32_t>(sequence.size());
    if (!transfer(out, &sequenceSize, sizeof(sequenceSize), true) ||
        !transfer(out, sequence.data(), sequenceSize, true)) return;

    FrameRequest request;
    while (transfer(in, &request, sizeof(request), false)) {
        const auto slot = request.inputSlot;
        const auto flags = request.flags;
        const auto outputSlot = request.outputSlot;
        const bool nv12 = (flags & nv12Input) != 0;
        const bool i420 = (flags & i420Input) != 0;
        if (slot >= sharedInputSlots || outputSlot >= sharedOutputSlots || !validInputFlags(flags & ~(frameProfileFlag | frameBoostFlag)))
            throw std::runtime_error("Invalid live frame input.");
        const auto* inputPixels = shared.data + slot * slotBytes;
        const auto vfgAt = Clock::now();
        const bool measure = (flags & frameProfileFlag) != 0;
        pipeline.measureVfg(measure);
        pipeline.setGpuBoost((flags & frameBoostFlag) != 0);
        if (flags & 1) pipeline.reset();
        if (nv12) {
            context->UpdateSubresource(yuv.Get(), 0, nullptr, inputPixels, options.inputWidth, 0);
        } else if (i420) {
            const auto* plane = inputPixels;
            for (size_t index = 0; index < planarTextures.size(); ++index) {
                const UINT planeStride = index ? options.inputWidth / 2 : options.inputWidth;
                const UINT lines = index ? options.inputHeight / 2 : options.inputHeight;
                if (!planarTextures[index]) {
                    planarTextures[index] = texture(device.Get(), planeStride, lines, DXGI_FORMAT_R8_UNORM, D3D11_BIND_SHADER_RESOURCE);
                    check(device->CreateShaderResourceView(planarTextures[index].Get(), nullptr, &planarViews[index]),
                          "Create I420 input plane");
                }
                context->UpdateSubresource(planarTextures[index].Get(), 0, nullptr, plane, planeStride, 0);
                plane += planeStride * lines;
            }
        } else {
            context->UpdateSubresource(input.Get(), 0, nullptr, inputPixels, options.inputWidth * 4, 0);
        }
        const auto uploadMs = measure ? milliseconds(vfgAt) : -1.0f;
        // UpdateSubresource has copied the CPU source by the time it returns.
        FrameNotice consumed{FrameNoticeKind::inputConsumed, request.group, slot};
        if (!transfer(out, &consumed, sizeof(consumed), true)) return;
        FramePair pair;
        const auto color = flags & inputColor;
        if (nv12) pair = pipeline.pushNv12(yuv.Get(), color);
        else if (i420) pair = pipeline.pushI420(planarViews[0].Get(), planarViews[1].Get(), planarViews[2].Get(), color);
        else pair = pipeline.pushRgb(view.Get());
        float vfgMs = milliseconds(vfgAt);
        uint32_t count = pair == FramePair::midpointAndAnchor ? 2 : 1;
        const auto vfg = pipeline.lastVfgTimings();
        std::array<float, 5> timings{vfgMs, uploadMs, vfg.inputInteropMs, vfg.inferenceMs, vfg.midpointInteropMs};
        auto* bitstreamCursor = bitstream.data + outputSlot * sharedOutputSlotBytes;
        for (uint32_t index = 0; index < count; ++index) {
            const auto encodeAt = Clock::now();
            converter.convert(pipeline.sdrFrame(count == 2 && index == 0));
#ifdef WEBVFG_HEVC_PIXEL_CHECK
            if (referenceFrames) {
                context->CopyResource(referenceTexture.Get(), encodeTexture.Get());
                D3D11_MAPPED_SUBRESOURCE mapped{};
                check(context->Map(referenceTexture.Get(), 0, D3D11_MAP_READ, 0, &mapped), "Read HEVC reference pixels");
                const auto* pixels = static_cast<const char*>(mapped.pData);
                for (UINT row = 0; row < options.inputHeight * 3 / 2; ++row) {
                    reference.write(pixels + size_t(row) * mapped.RowPitch, options.inputWidth);
                }
                context->Unmap(referenceTexture.Get(), 0);
                if (!--referenceFrames) reference.close();
            }
#endif
            BitstreamDescriptor descriptor{};
            descriptor.startedAt = vfgAt.time_since_epoch().count();
            descriptor.timings = timings;
            descriptor.runMs = vfg.runMs;
            descriptor.syncMs = vfg.syncMs;
            descriptor.boostRequested = vfg.boostRequested;
            descriptor.count = count;
            descriptor.index = index;
            descriptor.size = encoder.encode(options.inputWidth, options.inputHeight, (flags & 1) && index == 0,
                {bitstreamCursor, maxRgbaFrameBytes}, measure ? &descriptor : nullptr);
            descriptor.encodeMs = milliseconds(encodeAt);
            bitstreamCursor += descriptor.size;
            MemoryBarrier();
            FrameNotice ready{FrameNoticeKind::pictureReady, request.group, outputSlot};
            if (!transfer(out, &ready, sizeof(ready), true) ||
                !transfer(out, &descriptor, sizeof(descriptor), true)) return;
        }
    }
}
}

int wmain(int argc, wchar_t** argv) {
    try {
        if (argc != 5) throw std::runtime_error("Usage: vfg-frames SDK_DIRECTORY WIDTH HEIGHT MAPPING");
        const auto dimension = [](const wchar_t* argument) {
            const std::wstring text(argument);
            if (text.empty() || text.find_first_not_of(L"0123456789") != std::wstring::npos) {
                throw std::runtime_error("Invalid VFG frame dimension.");
            }
            const auto value = std::stoul(text);
            if (!value || value > maxLongEdge || (value & 1)) throw std::runtime_error("Invalid VFG frame dimension.");
            return static_cast<UINT>(value);
        };
        const NvidiaOptions options{argv[1], dimension(argv[2]), dimension(argv[3])};
        if (std::min(options.inputWidth, options.inputHeight) > maxShortEdge) {
            throw std::runtime_error("Unsupported VFG frame size.");
        }
        const auto output = GetStdHandle(STD_OUTPUT_HANDLE);
        SetStdHandle(STD_OUTPUT_HANDLE, GetStdHandle(STD_ERROR_HANDLE));
        auto* oldOutput = std::wcout.rdbuf(std::wcerr.rdbuf());
        run(GetStdHandle(STD_INPUT_HANDLE), output, options, argv[4]);
        std::wcout.rdbuf(oldOutput);
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
