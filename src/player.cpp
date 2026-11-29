#include "nvidia.h"
#include "shared_nv12.h"

#include <windows.h>
#include <d3d11_4.h>
#include <d3dcompiler.h>
#include <dxgi1_6.h>
#include <fcntl.h>
#include <io.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <wrl/client.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <deque>
#include <format>
#include <iomanip>
#include <iostream>
#include <optional>
#include <stdexcept>
#include <string_view>
#include <vector>

using Microsoft::WRL::ComPtr;

namespace {
constexpr UINT inputWidth = 1920, inputHeight = 1080;
constexpr DXGI_FORMAT scRgbPixels = DXGI_FORMAT_R16G16B16A16_FLOAT;
constexpr auto scRgb = DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709;
constexpr std::size_t queueSlots = 8;
constexpr double leadMs = 2.0;
constexpr auto videoStream = static_cast<DWORD>(MF_SOURCE_READER_FIRST_VIDEO_STREAM);

void Check(HRESULT result, const char* operation) {
    if (FAILED(result)) throw std::runtime_error(std::format("{} failed (0x{:08X}).", operation, static_cast<unsigned>(result)));
}

double NowMs() {
    return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

struct Runtime {
    Runtime() {
        Check(CoInitializeEx(nullptr, COINIT_MULTITHREADED), "Initialize COM");
        const HRESULT result = MFStartup(MF_VERSION);
        if (FAILED(result)) CoUninitialize();
        Check(result, "Start Media Foundation");
    }
    ~Runtime() { MFShutdown(); CoUninitialize(); }
};

struct Timer {
    Timer() {
        handle = CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS);
        if (!handle) throw std::runtime_error("Cannot create a high-resolution playback timer.");
    }
    ~Timer() { CloseHandle(handle); }
    void Wait(double ms) const {
        LARGE_INTEGER due{};
        due.QuadPart = -static_cast<LONGLONG>(std::max(0.25, ms) * 10000.0);
        if (!SetWaitableTimer(handle, &due, 0, nullptr, nullptr, FALSE) ||
            MsgWaitForMultipleObjectsEx(1, &handle, INFINITE, QS_ALLINPUT, MWMO_INPUTAVAILABLE) == WAIT_FAILED) {
            throw std::runtime_error("Playback timer wait failed.");
        }
    }
    HANDLE handle{};
};

D3D11_TEXTURE2D_DESC TextureDesc(UINT width, UINT height, DXGI_FORMAT format, UINT bindings) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = width;
    desc.Height = height;
    desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
    desc.Format = format;
    desc.BindFlags = bindings;
    return desc;
}

ComPtr<ID3D11ShaderResourceView> TextureView(ID3D11Device* device, ID3D11Texture2D* texture, DXGI_FORMAT format) {
    D3D11_SHADER_RESOURCE_VIEW_DESC desc{};
    desc.Format = format;
    desc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
    desc.Texture2D.MipLevels = 1;
    ComPtr<ID3D11ShaderResourceView> view;
    Check(device->CreateShaderResourceView(texture, &desc, &view), "Create texture shader view");
    return view;
}

struct FrameTexture {
    void Create(ID3D11Device* device, UINT width, UINT height, DXGI_FORMAT format) {
        const auto desc = TextureDesc(width, height, format, D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET);
        Check(device->CreateTexture2D(&desc, nullptr, &texture), "Create playback texture");
        view = TextureView(device, texture.Get(), format);
    }
    ComPtr<ID3D11Texture2D> texture;
    ComPtr<ID3D11ShaderResourceView> view;
};

struct DecodedFrame {
    ComPtr<IMFSample> sample;
    LONGLONG timestamp{};
};

struct DecodedTexture {
    ComPtr<ID3D11Texture2D> texture;
    UINT slice{};
};

class Decoder {
public:
    void Open(const std::filesystem::path& file, ID3D11Device* device) {
        UINT token{};
        Check(MFCreateDXGIDeviceManager(&token, &manager_), "Create MF DXGI manager");
        Check(manager_->ResetDevice(device, token), "Share playback device with Media Foundation");
        ComPtr<IMFAttributes> attributes;
        Check(MFCreateAttributes(&attributes, 3), "Create MF reader attributes");
        Check(attributes->SetUnknown(MF_SOURCE_READER_D3D_MANAGER, manager_.Get()), "Enable MF D3D11 decode");
        Check(attributes->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE), "Prefer hardware decode");
        Check(attributes->SetUINT32(MF_SOURCE_READER_DISABLE_DXVA, FALSE), "Enable DXVA");
        Check(MFCreateSourceReaderFromURL(file.c_str(), attributes.Get(), &reader_), "Open local media");
        Check(reader_->SetStreamSelection(static_cast<DWORD>(MF_SOURCE_READER_ALL_STREAMS), FALSE), "Disable non-video streams");
        Check(reader_->SetStreamSelection(videoStream, TRUE), "Select first video stream");
        ComPtr<IMFMediaType> native;
        Check(reader_->GetNativeMediaType(videoStream, 0, &native), "Read input video format");
        auto attribute = [&native](REFGUID key, UINT32 fallback) {
            UINT32 value{};
            return SUCCEEDED(native->GetUINT32(key, &value)) && value != 0 ? value : fallback;
        };
        const auto transfer = attribute(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
        if (transfer == MFVideoTransFunc_2084 || transfer == MFVideoTransFunc_HLG) {
            throw std::runtime_error("The prototype requires SDR video, not HDR10 or HLG.");
        }
        const auto matrix = attribute(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
        if (matrix != MFVideoTransferMatrix_BT709 && matrix != MFVideoTransferMatrix_BT601) {
            throw std::runtime_error("The prototype supports BT.709 and BT.601 SDR matrices only.");
        }
        const auto range = attribute(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
        if (range != MFNominalRange_0_255 && range != MFNominalRange_16_235) {
            throw std::runtime_error("Unsupported SDR video nominal range.");
        }
        matrix_ = matrix == MFVideoTransferMatrix_BT709 ? VideoMatrix::bt709 : VideoMatrix::bt601;
        fullRange_ = range == MFNominalRange_0_255;
        ComPtr<IMFMediaType> wanted;
        Check(MFCreateMediaType(&wanted), "Create NV12 request");
        Check(wanted->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video), "Request video output");
        Check(wanted->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12), "Request NV12 decoder textures");
        Check(reader_->SetCurrentMediaType(videoStream, nullptr, wanted.Get()), "Negotiate NV12 decoder output");
        ComPtr<IMFMediaType> actual;
        Check(reader_->GetCurrentMediaType(videoStream, &actual), "Read decoder output format");
        UINT32 width{}, height{}, numerator{}, denominator{};
        Check(MFGetAttributeSize(native.Get(), MF_MT_FRAME_SIZE, &width, &height), "Read visible video resolution");
        Check(MFGetAttributeRatio(native.Get(), MF_MT_FRAME_RATE, &numerator, &denominator), "Read source frame rate");
        const auto interlace = attribute(MF_MT_INTERLACE_MODE, MFVideoInterlace_Unknown);
        if (width != inputWidth || height != inputHeight || !denominator ||
            std::abs(double(numerator) / denominator - 30.0) > 0.1 ||
            (interlace != MFVideoInterlace_Unknown && interlace != MFVideoInterlace_Progressive && interlace != MFVideoInterlace_MixedInterlaceOrProgressive)) {
            throw std::runtime_error(std::format("Use a 1920x1080 progressive SDR source at 30 or 29.97 fps; got {}x{} {}/{} fps, interlace mode {}.",
                                                 width, height, numerator, denominator, interlace));
        }
        GUID subtype{};
        Check(actual->GetGUID(MF_MT_SUBTYPE, &subtype), "Read negotiated decoder subtype");
        if (subtype != MFVideoFormat_NV12) throw std::runtime_error("The decoder did not negotiate NV12.");
        sourceInterval_ = 10000000.0 * denominator / numerator;
        std::wcout << L"Media Foundation: " << width << L'x' << height << L' ' << numerator << L'/' << denominator
                   << L" fps, NV12, BT." << (matrix == MFVideoTransferMatrix_BT709 ? L"709" : L"601")
                   << (range == MFNominalRange_0_255 ? L" full" : L" limited") << L".\n" << std::flush;
    }

    DecodedFrame Read() {
        while (!ended_) {
            DWORD flags{};
            DecodedFrame frame;
            Check(reader_->ReadSample(videoStream, 0, nullptr, &flags, &frame.timestamp, &frame.sample), "Decode a video frame");
            constexpr DWORD formatChanged = MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED | MF_SOURCE_READERF_NATIVEMEDIATYPECHANGED;
            if ((flags & MF_SOURCE_READERF_ERROR) || (started_ && (flags & formatChanged))) {
                throw std::runtime_error(std::format("Media Foundation reported a reader error or format change (flags 0x{:X}).", flags));
            }
            ended_ = (flags & MF_SOURCE_READERF_ENDOFSTREAM) != 0;
            if (frame.sample) {
                started_ = true;
                UINT32 interlaced{};
                if (SUCCEEDED(frame.sample->GetUINT32(MFSampleExtension_Interlaced, &interlaced)) && interlaced) {
                    throw std::runtime_error("Interlaced samples are not supported.");
                }
                return frame;
            }
        }
        return {};
    }

    DecodedTexture TextureFrom(IMFSample* sample) {
        ComPtr<IMFMediaBuffer> buffer;
        ComPtr<IMFDXGIBuffer> gpuBuffer;
        Check(sample->GetBufferByIndex(0, &buffer), "Read decoder buffer");
        Check(buffer.As(&gpuBuffer), "Require a D3D11 GPU-backed decoder sample (no CPU fallback)");
        DecodedTexture result;
        Check(gpuBuffer->GetResource(IID_PPV_ARGS(&result.texture)), "Get decoded D3D11 texture");
        Check(gpuBuffer->GetSubresourceIndex(&result.slice), "Read decoder texture subresource");
        if (!reported_) {
            D3D11_TEXTURE2D_DESC desc{};
            result.texture->GetDesc(&desc);
            std::wcout << L"Decoder GPU surface: " << desc.Width << L'x' << desc.Height << L", array=" << desc.ArraySize
                       << L", slice=" << result.slice << L". No CPU pixel readback.\n" << std::flush;
            reported_ = true;
        }
        return result;
    }

    VideoMatrix Matrix() const { return matrix_; }
    bool FullRange() const { return fullRange_; }
    double SourceInterval() const { return sourceInterval_; }
    void Close() { reader_.Reset(); manager_.Reset(); }

private:
    ComPtr<IMFDXGIDeviceManager> manager_;
    ComPtr<IMFSourceReader> reader_;
    VideoMatrix matrix_ = VideoMatrix::bt709;
    double sourceInterval_{};
    bool fullRange_{}, reported_{}, started_{}, ended_{};
};

constexpr char shaderSource[] = R"(
Texture2D<float4> source : register(t0);
SamplerState linearClamp : register(s0);
struct Vertex { float4 pos : SV_Position; float2 uv : TEXCOORD0; };
Vertex Fullscreen(uint index : SV_VertexID) {
    Vertex result;
    result.uv = float2((index << 1) & 2, index & 2);
    result.pos = float4(result.uv * float2(2, -2) + float2(-1, 1), 0, 1);
    return result;
}
float4 Rgb(Vertex input) : SV_Target {
    return float4(source.SampleLevel(linearClamp, input.uv, 0).rgb, 1);
}
)";

ComPtr<ID3DBlob> Compile(const char* entry, const char* profile) {
    ComPtr<ID3DBlob> shader, errors;
    const auto result = D3DCompile(shaderSource, sizeof(shaderSource) - 1, "vfg-player", nullptr, nullptr,
                                   entry, profile, D3DCOMPILE_ENABLE_STRICTNESS, 0, &shader, &errors);
    if (FAILED(result) && errors) throw std::runtime_error(static_cast<const char*>(errors->GetBufferPointer()));
    Check(result, "Compile playback shader");
    return shader;
}

class Renderer {
public:
    void Initialize(ID3D11Device* device, ID3D11DeviceContext* context) {
        context_ = context;
        const auto vertex = Compile("Fullscreen", "vs_5_0");
        const auto rgb = Compile("Rgb", "ps_5_0");
        Check(device->CreateVertexShader(vertex->GetBufferPointer(), vertex->GetBufferSize(), nullptr, &vertex_), "Create vertex shader");
        Check(device->CreatePixelShader(rgb->GetBufferPointer(), rgb->GetBufferSize(), nullptr, &rgbShader_), "Create playback shader");
        D3D11_SAMPLER_DESC sampler{};
        sampler.Filter = D3D11_FILTER_MIN_MAG_LINEAR_MIP_POINT;
        sampler.AddressU = sampler.AddressV = sampler.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        sampler.ComparisonFunc = D3D11_COMPARISON_NEVER;
        sampler.MaxLOD = D3D11_FLOAT32_MAX;
        Check(device->CreateSamplerState(&sampler, &sampler_), "Create playback sampler");
    }

    void Draw(ID3D11RenderTargetView* target, ID3D11ShaderResourceView* source, const D3D11_VIEWPORT& viewport) {
        constexpr float black[]{0, 0, 0, 1};
        context_->ClearRenderTargetView(target, black);
        context_->ClearState();
        context_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        context_->RSSetViewports(1, &viewport);
        context_->VSSetShader(vertex_.Get(), nullptr, 0);
        context_->PSSetShader(rgbShader_.Get(), nullptr, 0);
        context_->PSSetShaderResources(0, 1, &source);
        auto* sampler = sampler_.Get();
        context_->PSSetSamplers(0, 1, &sampler);
        context_->OMSetRenderTargets(1, &target, nullptr);
        context_->Draw(3, 0);
        context_->OMSetRenderTargets(0, nullptr, nullptr);
        source = nullptr;
        context_->PSSetShaderResources(0, 1, &source);
    }

private:
    ID3D11DeviceContext* context_{};
    ComPtr<ID3D11VertexShader> vertex_;
    ComPtr<ID3D11PixelShader> rgbShader_;
    ComPtr<ID3D11SamplerState> sampler_;
};

struct PendingFrame {
    std::size_t slot;
    double pts;
    bool midpoint;
};

class Player {
public:
    ~Player() {
        if (window_) DestroyWindow(window_);
        decoder_.Close();
    }

    int Play(const std::filesystem::path& file, const NvidiaOptions& options, bool fullscreen) {
        const auto factory = OpenVideo(file);
        renderer_.Initialize(device_.Get(), context_.Get());
        auto first = decoder_.Read();
        if (!first.sample) throw std::runtime_error("The input did not contain a decoded frame.");
        const auto firstTexture = decoder_.TextureFrom(first.sample.Get());
        effect_ = std::make_unique<NvidiaPipeline>(device_.Get(), context_.Get(), options);
        std::wcout << L"NVIDIA VFG 2x -> RTX Video VSR -> RTX Video HDR, " << options.outputWidth << L'x' << options.outputHeight
                   << L" FP16 scRGB.\n" << std::flush;
        for (auto& frame : output_) frame.Create(device_.Get(), options.outputWidth, options.outputHeight, scRgbPixels);
        CreateWindowAndSwapChain(factory.Get(), fullscreen);
        Process(first.timestamp, firstTexture);
        first.sample.Reset();
        while (!eof_ && queue_.size() + 2 <= queueSlots) Decode();
        if (queue_.empty()) throw std::runtime_error("The input did not contain a decoded frame.");
        if (!SetWindowPos(window_, fullscreen ? HWND_TOPMOST : HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW)) {
            throw std::runtime_error("Cannot show the playback window.");
        }
        origin_ = NowMs() + 40.0;
        Timer timer;
        MSG message{};
        for (;;) {
            while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
                if (message.message == WM_QUIT) {
                    Summary(false);
                    return static_cast<int>(message.wParam);
                }
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            const bool retry = Present();
            if (!eof_ && queue_.size() + 2 <= queueSlots && !retry) {
                Decode();
                continue;
            }
            if (eof_ && queue_.empty()) {
                const double end = origin_ + static_cast<double>(*previousPts_ - *firstPts_) / 10000.0 + decoder_.SourceInterval() / 10000.0;
                if (const double remaining = end - NowMs(); remaining > 0.0) {
                    timer.Wait(remaining);
                    continue;
                }
                Summary(true);
                return 0;
            }
            const auto until = queue_.empty() ? 1.0 : origin_ + queue_.front().pts - leadMs - NowMs();
            timer.Wait(retry ? 0.5 : std::min(until, 10.0));
        }
    }

    int ProbeSharedNv12(const std::filesystem::path& file, const NvidiaOptions& options, bool verify) {
        OpenVideo(file);
        auto frame = decoder_.Read();
        if (!frame.sample) throw std::runtime_error("The input did not contain a decoded frame.");
        auto decoded = decoder_.TextureFrom(frame.sample.Get());
        SharedNv12Sender worker(device_.Get(), context_.Get(), decoded.texture.Get(), options,
                                decoder_.Matrix(), decoder_.FullRange(), verify);
        Timer timer;
        constexpr std::size_t warmup = 30;
        std::size_t anchors = 0, midpoints = 0, gaps = 0, vfgTimestampMisses = 0;
        std::vector<double> decodeWait, handoff, processing, model;
        const auto first = frame.timestamp;
        LONGLONG previous = first;
        const auto origin = NowMs();
        while (frame.sample) {
            const double nominal = decoder_.SourceInterval();
            const double delta = static_cast<double>(frame.timestamp - previous);
            const bool interpolate = anchors && delta >= 0.75 * nominal && delta <= 1.25 * nominal;
            if (anchors && delta <= 0) throw std::runtime_error("Decoder returned non-monotonic PTS.");
            if (anchors && !interpolate) ++gaps;
            const double nextDeadline = origin + static_cast<double>(frame.timestamp - first) / 10000.0;
            if (!verify && anchors && NowMs() > nextDeadline + nominal / 10000.0) ++vfgTimestampMisses;
            const auto timing = worker.Send(decoded.texture.Get(), decoded.slice, interpolate);
            if (!verify && timing.midpoint != interpolate) throw std::runtime_error("Unexpected VFG midpoint count.");
            if (!verify && timing.midpoint && anchors >= warmup) {
                decodeWait.push_back(timing.decodeWaitMs);
                handoff.push_back(timing.readyToReadableMs);
                processing.push_back(timing.readableToOutputMs);
                if (timing.modelMs >= 0) model.push_back(timing.modelMs);
            }
            previous = frame.timestamp;
            ++anchors;
            if (timing.midpoint) ++midpoints;
            frame.sample.Reset();
            if (!verify) {
                const auto due = nextDeadline + nominal / 10000.0;
                for (double remaining = due - NowMs(); remaining > 0.25; remaining = due - NowMs()) timer.Wait(remaining);
            }
            frame = decoder_.Read();
            if (frame.sample) decoded = decoder_.TextureFrom(frame.sample.Get());
        }
        worker.Finish();
        if (verify) {
            std::wcout << L"GPU NV12 verification: " << anchors << L'/' << anchors << L" frames byte-identical (Y and UV), negative control detected.\n";
            return 0;
        }
        if (handoff.empty()) throw std::runtime_error("The timing probe needs enough adjacent frames after 30 warmup inputs.");
        const auto print = [](const wchar_t* label, std::vector<double>& values) {
            if (values.empty()) return;
            std::sort(values.begin(), values.end());
            const auto at = [&values](double quantile) { return values[static_cast<std::size_t>(static_cast<double>(values.size() - 1) * quantile)]; };
            std::wcout << label << L" P50/P95/P99: " << at(0.50) << L" / " << at(0.95) << L" / " << at(0.99) << L" ms.\n";
        };
        std::wcout << L"Shared NV12, VFG 2x Medium only: " << anchors << L" anchors, " << midpoints << L" midpoints, " << gaps
                   << L" PTS gaps, " << vfgTimestampMisses << L" starts over one source interval late; " << handoff.size()
                   << L" timed pairs after " << warmup << L" warmup frames. No pixel readback.\n" << std::fixed << std::setprecision(3);
        print(L"Producer decode fence wait (excluded from handoff)", decodeWait);
        print(L"Decoded NV12 ready -> worker texture readable", handoff);
        print(L"Worker texture readable -> VFG GPU outputs ready", processing);
        print(L"VFG CUDA model only", model);
        return 0;
    }

private:
    ComPtr<IDXGIFactory2> OpenVideo(const std::filesystem::path& file) {
        Check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                                nullptr, 0, D3D11_SDK_VERSION, &device_, nullptr, &context_), "Create D3D11 video device");
        ComPtr<ID3D11Multithread> threading;
        Check(context_.As(&threading), "Get D3D11 multithread protection for MF");
        threading->SetMultithreadProtected(TRUE);
        ComPtr<IDXGIDevice> dxgi;
        ComPtr<IDXGIAdapter> adapter;
        ComPtr<IDXGIFactory2> factory;
        Check(device_.As(&dxgi), "Get playback DXGI device");
        Check(dxgi->GetAdapter(&adapter), "Find playback adapter");
        Check(adapter->GetParent(IID_PPV_ARGS(&factory)), "Get playback DXGI factory");
        DXGI_ADAPTER_DESC adapterDesc{};
        Check(adapter->GetDesc(&adapterDesc), "Get playback GPU description");
        if (adapterDesc.VendorId != 0x10de) throw std::runtime_error("The default D3D11 adapter is not NVIDIA.");
        std::wcout << L"D3D11 adapter: " << adapterDesc.Description << L".\n";
        decoder_.Open(file, device_.Get());
        return factory;
    }

    static LRESULT CALLBACK WindowProc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
        if (message == WM_KEYDOWN && wparam == VK_ESCAPE) {
            PostQuitMessage(0);
            return 0;
        }
        if (message == WM_CLOSE) {
            PostQuitMessage(0);
            return 0;
        }
        if (message == WM_ERASEBKGND) return 1;
        return DefWindowProcW(window, message, wparam, lparam);
    }

    void CreateWindowAndSwapChain(IDXGIFactory2* factory, bool fullscreen) {
        WNDCLASSW definition{};
        definition.lpfnWndProc = WindowProc;
        definition.lpszClassName = L"WebVfgNativePlayer";
        definition.hInstance = GetModuleHandleW(nullptr);
        definition.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        if (!RegisterClassW(&definition)) throw std::runtime_error("Cannot register the playback window.");
        RECT bounds{CW_USEDEFAULT, CW_USEDEFAULT, 1280, 760};
        if (fullscreen) {
            const auto monitor = MonitorFromPoint(POINT{0, 0}, MONITOR_DEFAULTTOPRIMARY);
            MONITORINFO info{sizeof(MONITORINFO)};
            if (!GetMonitorInfoW(monitor, &info)) throw std::runtime_error("Cannot find the primary display.");
            bounds = {info.rcMonitor.left, info.rcMonitor.top, info.rcMonitor.right - info.rcMonitor.left, info.rcMonitor.bottom - info.rcMonitor.top};
        }
        window_ = CreateWindowExW(0, definition.lpszClassName, L"VFG Player | 1080p30 to 60", fullscreen ? WS_POPUP : WS_OVERLAPPEDWINDOW,
                                  bounds.left, bounds.top, bounds.right, bounds.bottom, nullptr, nullptr, definition.hInstance, nullptr);
        if (!window_) throw std::runtime_error("Cannot create the playback window.");
        DXGI_SWAP_CHAIN_DESC1 desc{};
        desc.Format = scRgbPixels;
        desc.SampleDesc.Count = 1;
        desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        desc.BufferCount = 3;
        desc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
        desc.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
        ComPtr<IDXGISwapChain1> swap;
        Check(factory->CreateSwapChainForHwnd(device_.Get(), window_, &desc, nullptr, nullptr, &swap), "Create FP16 flip swap chain");
        Check(swap.As(&swap_), "Get scRGB swap chain interface");
        Check(factory->MakeWindowAssociation(window_, DXGI_MWA_NO_ALT_ENTER), "Configure playback window");
    }

    void Decode() {
        const auto frame = decoder_.Read();
        if (!frame.sample) { eof_ = true; return; }
        Process(frame.timestamp, decoder_.TextureFrom(frame.sample.Get()));
    }

    void Process(LONGLONG timestamp, const DecodedTexture& decoded) {
        if (!firstPts_) firstPts_ = timestamp;
        if (previousPts_ && timestamp <= *previousPts_) throw std::runtime_error("Decoder returned non-monotonic PTS.");
        const double interval = previousPts_ ? static_cast<double>(timestamp - *previousPts_) : 0.0;
        const double nominal = decoder_.SourceInterval();
        const bool interpolate = interval >= 0.75 * nominal && interval <= 1.25 * nominal;
        if (previousPts_ && !interpolate) ++gaps_;
        const double pts = static_cast<double>(timestamp - *firstPts_) / 10000.0;
        const auto pair = effect_->PushNv12(decoded.texture.Get(), decoded.slice, 0, 0, decoder_.Matrix(), decoder_.FullRange(), interpolate);
        if (pair == FramePair::midpointAndAnchor) {
            Queue(pts - interval / 20000.0, true);
            ++generated_;
        }
        Queue(pts, false);
        ++decoded_;
        previousPts_ = timestamp;
    }

    void Queue(double pts, bool midpoint) {
        if (queue_.size() >= queueSlots) throw std::logic_error("Playback queue overflow.");
        const auto index = nextSlot_;
        nextSlot_ = (nextSlot_ + 1) % queueSlots;
        auto* destination = output_[index].texture.Get();
        if (midpoint) effect_->FinishMidpoint(destination);
        else effect_->FinishAnchor(destination);
        queue_.push_back({index, pts, midpoint});
    }

    bool Present() {
        const double now = NowMs();
        while (queue_.size() > 1 && origin_ + queue_[1].pts <= now + leadMs) {
            queue_.pop_front();
            ++dropped_;
        }
        if (queue_.empty() || origin_ + queue_.front().pts > now + leadMs) return false;
        RECT bounds{};
        GetClientRect(window_, &bounds);
        if (!IsWindowVisible(window_) || IsIconic(window_) || bounds.right <= 0 || bounds.bottom <= 0) {
            queue_.pop_front();
            ++dropped_;
            return false;
        }
        const auto width = static_cast<UINT>(bounds.right);
        const auto height = static_cast<UINT>(bounds.bottom);
        if (!target_ || width != targetWidth_ || height != targetHeight_) {
            context_->OMSetRenderTargets(0, nullptr, nullptr);
            target_.Reset();
            Check(swap_->ResizeBuffers(0, width, height, scRgbPixels, 0), "Resize scRGB swap chain");
            ComPtr<ID3D11Texture2D> back;
            Check(swap_->GetBuffer(0, IID_PPV_ARGS(&back)), "Get playback back buffer");
            Check(device_->CreateRenderTargetView(back.Get(), nullptr, &target_), "Create playback target");
            targetWidth_ = width;
            targetHeight_ = height;
            monitor_ = nullptr;
        }
        const auto monitor = MonitorFromWindow(window_, MONITOR_DEFAULTTONEAREST);
        if (monitor_ != monitor) {
            UINT supported{};
            Check(swap_->CheckColorSpaceSupport(scRgb, &supported), "Check FP16 scRGB presentation");
            if (!(supported & DXGI_SWAP_CHAIN_COLOR_SPACE_SUPPORT_FLAG_PRESENT)) throw std::runtime_error("The active display cannot present the scRGB swap chain.");
            Check(swap_->SetColorSpace1(scRgb), "Set scRGB swap chain color space");
            ComPtr<IDXGIOutput> output;
            ComPtr<IDXGIOutput6> colorOutput;
            DXGI_OUTPUT_DESC1 desc{};
            if (SUCCEEDED(swap_->GetContainingOutput(&output)) && SUCCEEDED(output.As(&colorOutput)) && SUCCEEDED(colorOutput->GetDesc1(&desc))) {
                std::wcout << L"Display HDR desktop: " << (desc.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020 ? L"on" : L"not reported (enable Windows HDR for HDR viewing)") << L".\n" << std::flush;
            }
            monitor_ = monitor;
        }
        const auto next = queue_.front();
        const float contentWidth = std::min(float(width), float(height) * 16.0f / 9.0f);
        const float contentHeight = contentWidth * 9.0f / 16.0f;
        renderer_.Draw(target_.Get(), output_[next.slot].view.Get(),
                       {(float(width) - contentWidth) * 0.5f, (float(height) - contentHeight) * 0.5f, contentWidth, contentHeight, 0, 1});
        const auto result = swap_->Present(1, DXGI_PRESENT_DO_NOT_WAIT);
        if (result == DXGI_ERROR_WAS_STILL_DRAWING) { ++busy_; return true; }
        Check(result, "Present video frame");
        if (result == S_OK) ++(next.midpoint ? submittedMidpoints_ : submittedAnchors_);
        else ++dropped_;
        queue_.pop_front();
        return false;
    }

    void Summary(bool completed) const {
        const double seconds = std::max(0.001, (NowMs() - origin_) / 1000.0);
        std::wcout << std::fixed << std::setprecision(2) << L"Playback " << (completed ? L"finished" : L"stopped")
                   << L": decoded=" << decoded_ << L", generated=" << generated_ << L", timestamp gaps=" << gaps_
                   << L", submitted=" << submittedAnchors_ << L" anchor + " << submittedMidpoints_ << L" midpoint, "
                   << double(submittedAnchors_ + submittedMidpoints_) / seconds << L" Present S_OK/s, queue drops=" << dropped_
                   << L", DXGI busy=" << busy_ << L". Display rate requires ETW (e.g. PresentMon).\n" << std::flush;
    }

    ComPtr<ID3D11Device> device_;
    ComPtr<ID3D11DeviceContext> context_;
    Decoder decoder_;
    Renderer renderer_;
    std::unique_ptr<NvidiaPipeline> effect_;
    std::array<FrameTexture, queueSlots> output_;
    std::deque<PendingFrame> queue_;
    ComPtr<IDXGISwapChain3> swap_;
    ComPtr<ID3D11RenderTargetView> target_;
    HWND window_{};
    HMONITOR monitor_{};
    UINT targetWidth_{}, targetHeight_{};
    std::optional<LONGLONG> firstPts_, previousPts_;
    double origin_{};
    std::size_t nextSlot_{};
    bool eof_{};
    std::uint64_t decoded_{}, generated_{}, gaps_{}, dropped_{}, busy_{}, submittedAnchors_{}, submittedMidpoints_{};
};

void Usage() {
    std::wcout << L"vfg-player --input file.mp4 --vfx-dir directory --rtx-dir directory [--fullscreen]\n"
                  L"vfg-player --input file.mp4 --vfx-dir directory --shared-nv12 [--verify-nv12]\n"
                  L"Shared NV12 mode benchmarks an independent VFG worker without presenting. --verify-nv12 compares pixels on the GPU instead.\n"
                  L"Plays a local 1080p30 SDR video only, no audio or WGC. Esc exits.\n";
}
}

int wmain(int argc, wchar_t** argv) {
    _setmode(_fileno(stdout), _O_U8TEXT);
    _setmode(_fileno(stderr), _O_U8TEXT);
    try {
        if (argc == 1 || (argc == 2 && std::wstring_view(argv[1]) == L"--help")) { Usage(); return 0; }
        NvidiaOptions options;
        std::filesystem::path file;
        bool fullscreen{}, sharedNv12{}, verify{};
        for (int index = 1; index < argc; ++index) {
            const std::wstring_view flag = argv[index];
            if (flag == L"--fullscreen") { fullscreen = true; continue; }
            if (flag == L"--shared-nv12") { sharedNv12 = true; continue; }
            if (flag == L"--verify-nv12") { verify = true; continue; }
            if (++index == argc || !*argv[index]) throw std::invalid_argument("Missing argument value; see --help.");
            if (flag == L"--input") file = argv[index];
            else if (flag == L"--vfx-dir") options.vfxDir = argv[index];
            else if (flag == L"--rtx-dir") options.rtxDir = argv[index];
            else throw std::invalid_argument("Unknown option; see --help.");
        }
        if (file.empty() || options.vfxDir.empty() || (!sharedNv12 && options.rtxDir.empty())) {
            throw std::invalid_argument("--input and --vfx-dir are required; normal playback also requires --rtx-dir.");
        }
        if ((verify && !sharedNv12) || (sharedNv12 && (fullscreen || !options.rtxDir.empty()))) {
            throw std::invalid_argument("--verify-nv12 needs --shared-nv12, which cannot be used with --rtx-dir or --fullscreen.");
        }
        if (!std::filesystem::is_regular_file(file)) throw std::runtime_error("--input must be an existing local file.");
        options.logDir = std::filesystem::absolute(std::filesystem::path(L"captures") / L"player-ngx");
        if (!SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) throw std::runtime_error("Cannot enable per-monitor DPI awareness.");
        Runtime runtime;
        Player player;
        try {
            if (sharedNv12) return player.ProbeSharedNv12(std::filesystem::absolute(file), options, verify);
            return player.Play(std::filesystem::absolute(file), options, fullscreen);
        } catch (const std::exception& error) {
            std::wcerr << L"Playback error: " << error.what() << L'\n';
            return 1;
        }
    } catch (const std::exception& error) {
        std::wcerr << L"Error: " << error.what() << L'\n';
        return 1;
    }
}
