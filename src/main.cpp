#include "snapshot.h"
#include "nvidia.h"

#include <windows.h>
#include <d3d11_1.h>
#include <d3dcompiler.h>
#include <dwmapi.h>
#include <DirectXPackedVector.h>
#include <dxgi1_6.h>
#include <fcntl.h>
#include <io.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>

#include <algorithm>
#include <array>
#include <cstdio>
#include <cstring>
#include <deque>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <limits>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>

namespace capture = winrt::Windows::Graphics::Capture;
namespace graphics = winrt::Windows::Graphics;
namespace directx = winrt::Windows::Graphics::DirectX;
namespace dx11 = winrt::Windows::Graphics::DirectX::Direct3D11;
using winrt::check_hresult;
using winrt::com_ptr;

namespace {
constexpr auto fp16 = DXGI_FORMAT_R16G16B16A16_FLOAT;
constexpr auto captureFormat = directx::DirectXPixelFormat::R16G16B16A16Float;
constexpr auto scRgb = DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709;
constexpr wchar_t windowClass[] = L"WebVfgWgcProbe";
constexpr double maxAgeMs = 1500.0;
constexpr double settleMs = 400.0;
constexpr double playoutDelayMs = 64.0;
constexpr double presentLeadMs = 2.0;
constexpr std::size_t playoutCapacity = 6;
constexpr int gpuCaptureBuffers = 3;

enum Hotkey { referenceKey = 1, sampleKey, coverKey, compareKey, showKey, quitKey };
enum class Preview { live, splitLive, splitSaved };
constexpr std::array hotkeys{
    std::pair{referenceKey, VK_F6}, std::pair{sampleKey, VK_F7}, std::pair{coverKey, VK_F8},
    std::pair{compareKey, VK_F9}, std::pair{showKey, VK_F5}, std::pair{quitKey, VK_F10}
};

constexpr char previewShader[] = R"(
Texture2D<float4> currentFrame : register(t0);
Texture2D<float4> referenceFrame : register(t1);
SamplerState linearClamp : register(s0);
struct Vertex { float4 pos : SV_Position; float2 uv : TEXCOORD0; };
Vertex VertexMain(uint index : SV_VertexID) {
    Vertex result;
    result.uv = float2((index << 1) & 2, index & 2);
    result.pos = float4(result.uv * float2(2, -2) + float2(-1, 1), 0, 1);
    return result;
}
float4 LiveMain(Vertex input) : SV_Target {
    return float4(currentFrame.Sample(linearClamp, input.uv).rgb, 1);
}
float4 CompareMain(Vertex input) : SV_Target {
    float3 rgb = input.uv.x < 0.5 ? referenceFrame.Sample(linearClamp, input.uv).rgb
                                  : currentFrame.Sample(linearClamp, input.uv).rgb;
    return float4(rgb, 1);
}
)";

struct Crop {
    UINT left{};
    UINT top{};
    UINT width{};
    UINT height{};
};

struct Options {
    HWND source{};
    std::optional<Crop> crop;
    std::filesystem::path output = L"captures";
    NvidiaOptions nvidia;
    bool gpuCheck{};
};

struct Texture {
    com_ptr<ID3D11Texture2D> pixels;
    com_ptr<ID3D11ShaderResourceView> view;
    UINT width{};
    UINT height{};
};

struct QueuedFrame {
    std::size_t slot;
    double due;
    bool midpoint;
};

struct Cadence {
    std::uint64_t captures{}, duplicates{}, anchors{}, midpoints{}, gaps{}, dropped{}, busy{};
    std::uint64_t presentedAnchors{}, presentedMidpoints{};
};

void PrintUsage() {
    std::wcout << L"wgc-probe --list\n"
                  L"wgc-probe --check\n"
                  L"wgc-probe --hwnd 0x12345 [--crop left,top,width,height] [--output directory] [GPU options]\n"
                  L"wgc-probe --gpu-check --vfx-dir directory [--rtx-dir directory] [--vsr-size widthxheight]\n"
                  L"GPU options: --vfx-dir directory [--rtx-dir directory] [--vsr-size widthxheight] [--sdr-white nits]\n"
                  L"\nAll hotkeys use Ctrl+Alt: F5 hide/show, F6 save reference, F7 save sample,\n"
                  L"F8 toggle opaque cover, F9 cycle live/reference splits, F10 quit.\n";
}

unsigned long long ParseNumber(std::wstring_view value, int base) {
    if (value.empty() || value.front() < L'0' || value.front() > L'9') {
        throw std::invalid_argument("Expected an unsigned number.");
    }
    std::size_t parsed{};
    const auto number = std::stoull(std::wstring(value), &parsed, base);
    if (parsed != value.size()) {
        throw std::invalid_argument("Unexpected characters after a number.");
    }
    return number;
}

Crop ParseCrop(std::wstring_view value) {
    std::array<UINT, 4> fields{};
    for (std::size_t index = 0; index < fields.size(); ++index) {
        const auto comma = value.find(L',');
        if ((comma == std::wstring_view::npos) != (index == fields.size() - 1)) {
            throw std::invalid_argument("Use --crop left,top,width,height.");
        }
        const auto number = ParseNumber(value.substr(0, comma), 10);
        if (number > static_cast<UINT>(std::numeric_limits<LONG>::max())) {
            throw std::invalid_argument("Crop coordinates are too large.");
        }
        fields[index] = static_cast<UINT>(number);
        if (comma != std::wstring_view::npos) {
            value.remove_prefix(comma + 1);
        }
    }
    if (fields[2] == 0 || fields[3] == 0) {
        throw std::invalid_argument("Crop width and height must be positive.");
    }
    return {fields[0], fields[1], fields[2], fields[3]};
}

Options ParseOptions(int argc, wchar_t** argv) {
    Options options;
    for (int index = 1; index < argc; ++index) {
        const std::wstring_view name = argv[index];
        if (name == L"--gpu-check") {
            options.gpuCheck = true;
            continue;
        }
        if (index + 1 == argc) {
            throw std::invalid_argument("Missing option value; run with --help.");
        }
        const std::wstring_view value = argv[++index];
        if (name == L"--hwnd") {
            const auto number = ParseNumber(value, value.starts_with(L"0x") || value.starts_with(L"0X") ? 16 : 10);
            if (number > std::numeric_limits<UINT_PTR>::max()) {
                throw std::invalid_argument("Window handle is too large.");
            }
            options.source = reinterpret_cast<HWND>(static_cast<UINT_PTR>(number));
        } else if (name == L"--crop") {
            options.crop = ParseCrop(value);
        } else if (name == L"--output" && !value.empty()) {
            options.output = value;
        } else if (name == L"--vfx-dir" && !value.empty()) {
            options.nvidia.vfxDir = value;
        } else if (name == L"--rtx-dir" && !value.empty()) {
            options.nvidia.rtxDir = value;
        } else if (name == L"--vsr-size") {
            const auto separator = value.find(L'x');
            if (separator == std::wstring_view::npos) throw std::invalid_argument("Use --vsr-size widthxheight.");
            const auto width = ParseNumber(value.substr(0, separator), 10);
            const auto height = ParseNumber(value.substr(separator + 1), 10);
            if (width <= 1920 || width > 3840 || height <= 1080 || height > 2160 || width * 9 != height * 16) {
                throw std::invalid_argument("Select a 16:9 VSR output larger than 1080p, up to 3840x2160.");
            }
            options.nvidia.outputWidth = static_cast<UINT>(width);
            options.nvidia.outputHeight = static_cast<UINT>(height);
        } else if (name == L"--sdr-white") {
            const auto nits = ParseNumber(value, 10);
            if (nits < 80 || nits > 480) throw std::invalid_argument("SDR white must be 80..480 nits.");
            options.nvidia.sdrWhite = static_cast<float>(nits);
        } else {
            throw std::invalid_argument("Unknown or empty option; run with --help.");
        }
    }
    if ((options.gpuCheck || !options.nvidia.rtxDir.empty()) && options.nvidia.vfxDir.empty()) {
        throw std::invalid_argument("--gpu-check and --rtx-dir require --vfx-dir.");
    }
    if (options.gpuCheck && (options.source || options.crop)) {
        throw std::invalid_argument("--gpu-check uses synthetic frames, not a capture window.");
    }
    if (options.nvidia.rtxDir.empty()) {
        options.nvidia.outputWidth = options.nvidia.inputWidth;
        options.nvidia.outputHeight = options.nvidia.inputHeight;
    }
    return options;
}

void ListWindows() {
    EnumWindows([](HWND window, LPARAM) -> BOOL {
        BOOL cloaked{};
        DwmGetWindowAttribute(window, DWMWA_CLOAKED, &cloaked, sizeof(cloaked));
        std::array<wchar_t, 512> title{};
        if (!IsWindowVisible(window) || cloaked || GetWindowTextW(window, title.data(), static_cast<int>(title.size())) <= 0) {
            return TRUE;
        }
        DWORD processId{};
        GetWindowThreadProcessId(window, &processId);
        std::array<wchar_t, 1024> processPath{};
        DWORD pathLength = static_cast<DWORD>(processPath.size());
        std::wstring processName;
        if (const HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, processId)) {
            if (QueryFullProcessImageNameW(process, 0, processPath.data(), &pathLength)) {
                processName = std::filesystem::path(processPath.data()).filename().wstring();
            }
            CloseHandle(process);
        }
        std::wcout << L"0x" << std::hex << reinterpret_cast<UINT_PTR>(window) << std::dec << L"  "
                   << processName << L"  " << title.data() << L'\n';
        return TRUE;
    }, 0);
}

double NowMs() {
    static const auto frequency = [] {
        LARGE_INTEGER result{};
        QueryPerformanceFrequency(&result);
        return static_cast<double>(result.QuadPart);
    }();
    LARGE_INTEGER counter{};
    QueryPerformanceCounter(&counter);
    return static_cast<double>(counter.QuadPart) * 1000.0 / frequency;
}

std::wstring DisplayError(const char* text) {
    const int inputLength = static_cast<int>(std::strlen(text));
    UINT codePage = CP_UTF8;
    int length = MultiByteToWideChar(codePage, MB_ERR_INVALID_CHARS, text, inputLength, nullptr, 0);
    if (length == 0) {
        codePage = CP_ACP;
        length = MultiByteToWideChar(codePage, 0, text, inputLength, nullptr, 0);
    }
    std::wstring result(static_cast<std::size_t>(length), L'\0');
    if (length != 0) MultiByteToWideChar(codePage, 0, text, inputLength, result.data(), length);
    return result;
}

std::filesystem::path SessionFolder(const std::filesystem::path& root) {
    SYSTEMTIME local{};
    GetLocalTime(&local);
    std::wostringstream name;
    name << L"session-" << std::setfill(L'0') << std::setw(4) << local.wYear << std::setw(2) << local.wMonth
         << std::setw(2) << local.wDay << L'-' << std::setw(2) << local.wHour << std::setw(2) << local.wMinute
         << std::setw(2) << local.wSecond << L'-' << GetCurrentProcessId();
    return std::filesystem::absolute(root / name.str());
}

com_ptr<ID3DBlob> CompileShader(const char* entry, const char* profile) {
    com_ptr<ID3DBlob> bytecode;
    com_ptr<ID3DBlob> errors;
    const HRESULT result = D3DCompile(previewShader, sizeof(previewShader) - 1, "WGC probe preview", nullptr, nullptr,
                                      entry, profile, D3DCOMPILE_ENABLE_STRICTNESS, 0, bytecode.put(), errors.put());
    if (FAILED(result) && errors) {
        throw std::runtime_error(static_cast<const char*>(errors->GetBufferPointer()));
    }
    check_hresult(result);
    return bytecode;
}

class Probe {
public:
    explicit Probe(Options options) : options_(std::move(options)) { }

    ~Probe() noexcept {
        if (session_) {
            try { session_.Close(); } catch (...) { }
        }
        if (pool_) {
            try { pool_.Close(); } catch (...) { }
        }
        if (window_) {
            DestroyWindow(window_);
        }
    }

    void InitializeDevice() {
        if (!options_.gpuCheck && !capture::GraphicsCaptureSession::IsSupported()) {
            throw std::runtime_error("Windows Graphics Capture is not supported in this Windows session.");
        }
        check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                        nullptr, 0, D3D11_SDK_VERSION, device_.put(), nullptr, context_.put()));
        const auto dxgiDevice = device_.as<IDXGIDevice>();
        com_ptr<IDXGIAdapter> adapter;
        check_hresult(dxgiDevice->GetAdapter(adapter.put()));
        DXGI_ADAPTER_DESC description{};
        check_hresult(adapter->GetDesc(&description));
        std::wcout << L"D3D11 adapter: " << description.Description << L'\n';
        if (description.VendorId != 0x10de) {
            if (!options_.nvidia.vfxDir.empty()) throw std::runtime_error("The default D3D11 adapter is not NVIDIA.");
            std::wcout << L"Warning: default capture adapter is not NVIDIA. Recheck hybrid-GPU routing.\n";
        }
        if (options_.gpuCheck) return;
        check_hresult(adapter->GetParent(IID_PPV_ARGS(factory_.put())));
        com_ptr<IInspectable> inspectable;
        check_hresult(CreateDirect3D11DeviceFromDXGIDevice(dxgiDevice.get(), inspectable.put()));
        interopDevice_ = inspectable.as<dx11::IDirect3DDevice>();
        CreateTexture(2, 2);
        CreateShaders();
    }

    int CheckGpu() {
        InitializeDevice();
        InitializeNvidia();
        const auto& config = options_.nvidia;
        auto frame = CreateTexture(config.inputWidth, config.inputHeight, D3D11_BIND_RENDER_TARGET);
        com_ptr<ID3D11RenderTargetView> sourceTarget;
        check_hresult(device_->CreateRenderTargetView(frame.pixels.get(), nullptr, sourceTarget.put()));
        const auto immediate = context_.as<ID3D11DeviceContext1>();
        auto original = CreateTexture(config.outputWidth, config.outputHeight, D3D11_BIND_RENDER_TARGET);
        auto midpoint = CreateTexture(config.outputWidth, config.outputHeight, D3D11_BIND_RENDER_TARGET);
        const float white = config.sdrWhite / 80.0f;
        const float background[]{0.03f * white, 0.04f * white, 0.08f * white, 1.0f};
        const float square[]{white, 0.5f * white, 0.2f * white, 1.0f};
        const auto sourceAt = [&](LONG offset) {
            immediate->ClearView(sourceTarget.get(), background, nullptr, 0);
            const D3D11_RECT area{offset, 350, offset + 300, 700};
            immediate->ClearView(sourceTarget.get(), square, &area, 1);
        };
        sourceAt(510);
        if (nvidia_->Push(frame.view.get(), false) != FramePair::anchor) throw std::runtime_error("First synthetic anchor was not accepted.");
        nvidia_->FinishAnchor(original.pixels.get());
        const auto first = ReadSnapshot(original);
        if (nvidia_->Push(frame.view.get(), true) != FramePair::duplicate) throw std::runtime_error("Duplicate synthetic anchor was not rejected.");
        sourceAt(558);
        if (nvidia_->Push(frame.view.get(), true) != FramePair::midpointAndAnchor) throw std::runtime_error("Synthetic midpoint was not produced.");
        nvidia_->FinishMidpoint(midpoint.pixels.get());
        nvidia_->FinishAnchor(original.pixels.get());
        const auto generated = ReadSnapshot(midpoint);
        const auto second = ReadSnapshot(original);
        if (first.pixels == second.pixels || generated.pixels == first.pixels || generated.pixels == second.pixels) {
            throw std::runtime_error("Synthetic output is frozen or the generated frame is identical to an anchor.");
        }
        const auto movingEdge = [](const Snapshot& snapshot) {
            const auto row = std::size_t(snapshot.height / 2) * snapshot.width * 4;
            const auto level = [&](UINT column) {
                return DirectX::PackedVector::XMConvertHalfToFloat(snapshot.pixels[row + std::size_t(column) * 4]);
            };
            const float midLevel = (level(0) + level(snapshot.width / 3 + 20)) * 0.5f;
            for (UINT column = 0; column < snapshot.width / 2; ++column) {
                if (level(column) > midLevel) return column;
            }
            return snapshot.width;
        };
        const auto edgeFirst = movingEdge(first);
        const auto edgeGenerated = movingEdge(generated);
        const auto edgeSecond = movingEdge(second);
        if (!(edgeFirst < edgeGenerated && edgeGenerated < edgeSecond)) {
            throw std::runtime_error("Synthetic output did not place the moving edge between its anchors.");
        }
        std::wcout << L"Moving edge x: anchor=" << edgeFirst << L", midpoint=" << edgeGenerated << L", anchor=" << edgeSecond
                   << L"\nMidpoint pixels:\n" << DisplayError(DescribePixels(generated, nullptr).c_str()) << L'\n' << std::flush;
        const auto fenceReadback = CreateReadback(midpoint, 1, 1);
        const D3D11_BOX pixel{0, 0, 0, 1, 1, 1};
        std::vector<double> durations;
        for (int index = 0; index < 35; ++index) {
            const double started = NowMs();
            sourceAt(622 + (index % 24) * 32);
            if (nvidia_->Push(frame.view.get(), true) != FramePair::midpointAndAnchor) throw std::runtime_error("Benchmark midpoint missing.");
            nvidia_->FinishMidpoint(midpoint.pixels.get());
            nvidia_->FinishAnchor(original.pixels.get());
            context_->CopySubresourceRegion(fenceReadback.get(), 0, 0, 0, 0, original.pixels.get(), 0, &pixel);
            D3D11_MAPPED_SUBRESOURCE mapped{};
            context_->Flush();
            HRESULT status{};
            while ((status = context_->Map(fenceReadback.get(), 0, D3D11_MAP_READ, D3D11_MAP_FLAG_DO_NOT_WAIT, &mapped)) == DXGI_ERROR_WAS_STILL_DRAWING) {
                if (NowMs() - started > 2000.0) throw std::runtime_error("GPU completion timed out in the synthetic benchmark.");
                SwitchToThread();
            }
            check_hresult(status);
            context_->Unmap(fenceReadback.get(), 0);
            if (index >= 5) durations.push_back(NowMs() - started);
        }
        double total{};
        for (const auto time : durations) total += time;
        std::ranges::sort(durations);
        const auto p95 = durations[(durations.size() * 95 + 99) / 100 - 1];
        std::wcout << std::fixed << std::setprecision(2) << L"Completed " << durations.size() << L" measured 1080p pairs, mean "
                   << total / static_cast<double>(durations.size()) << L" ms, p95 " << p95 << L" ms, 30 fps input budget 33.33 ms: "
                   << (p95 <= 1000.0 / 30.0 ? L"PASS" : L"MISS") << L". No WGC, overlay, or display measured.\n" << std::flush;
        return p95 <= 1000.0 / 30.0 ? 0 : 2;
    }

    int Run() {
        if (!IsWindow(options_.source) || GetAncestor(options_.source, GA_ROOT) != options_.source ||
            !IsWindowVisible(options_.source) || IsIconic(options_.source)) {
            throw std::runtime_error("Choose a visible, non-minimized top-level browser window from --list.");
        }
        InitializeDevice();
        const auto interop = winrt::get_activation_factory<capture::GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
        check_hresult(interop->CreateForWindow(options_.source, winrt::guid_of<capture::IGraphicsCaptureItem>(),
                                                winrt::put_abi(item_)));
        framePoolSize_ = item_.Size();
        if (framePoolSize_.Width <= 0 || framePoolSize_.Height <= 0) {
            throw std::runtime_error("Selected window has no capturable area.");
        }
        const auto region = ValidateCrop(framePoolSize_);
        folder_ = SessionFolder(options_.output);
        if (!options_.nvidia.vfxDir.empty()) {
            if (region.width != options_.nvidia.inputWidth || region.height != options_.nvidia.inputHeight) {
                throw std::runtime_error("GPU mode requires a fixed 1920x1080 WGC region. Use --crop left,top,1920,1080.");
            }
            if (!CoverBounds()) throw std::runtime_error("The 1920x1080 region cannot be aligned with DWM window bounds.");
            InitializeNvidia();
            for (auto& slot : playout_) {
                slot = CreateTexture(options_.nvidia.outputWidth, options_.nvidia.outputHeight, D3D11_BIND_RENDER_TARGET);
            }
        }
        CreatePreview();
        const int bufferCount = nvidia_ ? gpuCaptureBuffers : 2;
        pool_ = capture::Direct3D11CaptureFramePool::CreateFreeThreaded(interopDevice_, captureFormat, bufferCount, framePoolSize_);
        session_ = pool_.CreateCaptureSession(item_);
        session_.IsCursorCaptureEnabled(false);
        session_.StartCapture();
        if (!nvidia_ && !SetTimer(window_, 1, 15, nullptr)) {
            winrt::throw_last_error();
        }
        modeChangedAt_ = NowMs();
        cadenceAt_ = modeChangedAt_;
        std::wcout << L"Output directory: " << folder_.wstring() << L'\n';
        PrintUsage();
        std::wcout << (nvidia_ ? L"GPU preview starts hidden. Ctrl+Alt+F8 covers the source, F10 quits.\n"
                               : L"Preview hidden for an unobstructed baseline. Ctrl+Alt+F5 to show.\n") << std::flush;
        if (nvidia_) return RunCadence();
        MSG message{};
        int result{};
        while ((result = GetMessageW(&message, nullptr, 0, 0)) > 0) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        if (result == -1) {
            winrt::throw_last_error();
        }
        return static_cast<int>(message.wParam);
    }

private:
    void InitializeNvidia() {
        if (folder_.empty()) folder_ = SessionFolder(options_.output);
        options_.nvidia.logDir = folder_ / L"ngx";
        nvidia_ = std::make_unique<NvidiaPipeline>(device_.get(), context_.get(), options_.nvidia);
        std::wcout << L"NVIDIA VFG 1920x1080, 2x; " << (options_.nvidia.rtxDir.empty() ? L"SDR diagnostic (no RTX Video)" : L"RTX Video VSR + HDR")
                   << L", output " << options_.nvidia.outputWidth << L'x' << options_.nvidia.outputHeight << L".\n" << std::flush;
    }

    int RunCadence() {
        winrt::handle timer{CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS)};
        if (!timer) winrt::throw_last_error();
        const HANDLE event = timer.get();
        MSG message{};
        for (;;) {
            while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
                if (message.message == WM_QUIT) return static_cast<int>(message.wParam);
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            Tick();
            if (!window_) continue;
            const double waitMs = pending_.empty() ? 2.0 : std::clamp(pending_.front().due - NowMs() - presentLeadMs, 0.5, 2.0);
            LARGE_INTEGER due{};
            due.QuadPart = -static_cast<LONGLONG>(waitMs * 10000.0);
            if (!SetWaitableTimer(timer.get(), &due, 0, nullptr, nullptr, FALSE)) winrt::throw_last_error();
            if (MsgWaitForMultipleObjectsEx(1, &event, INFINITE, QS_ALLINPUT, MWMO_INPUTAVAILABLE) == WAIT_FAILED) {
                winrt::throw_last_error();
            }
        }
    }

    void ResetCadence() {
        if (!nvidia_) return;
        nvidia_->Reset();
        pending_.clear();
        displayed_.reset();
        anchorAt_ = 0.0;
        lastPresentAt_ = 0.0;
        cadence_ = {};
        cadenceAt_ = NowMs();
    }

    static LRESULT CALLBACK WindowProc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
        if (message == WM_NCCREATE) {
            auto* probe = static_cast<Probe*>(reinterpret_cast<CREATESTRUCTW*>(lparam)->lpCreateParams);
            probe->window_ = window;
            SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(probe));
        }
        auto* probe = reinterpret_cast<Probe*>(GetWindowLongPtrW(window, GWLP_USERDATA));
        if (probe) {
            try {
                return probe->OnMessage(window, message, wparam, lparam);
            } catch (const winrt::hresult_error& error) {
                std::wcerr << L"WGC/D3D error 0x" << std::hex << static_cast<unsigned long>(error.code().value)
                           << std::dec << L": " << error.message().c_str() << L'\n';
            } catch (const std::exception& error) {
                std::wcerr << L"Probe error: " << DisplayError(error.what()) << L'\n';
            }
            PostQuitMessage(1);
            return 0;
        }
        return DefWindowProcW(window, message, wparam, lparam);
    }

    LRESULT OnMessage(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
        switch (message) {
        case WM_TIMER:
            Tick();
            return 0;
        case WM_HOTKEY:
            OnHotkey(static_cast<int>(wparam));
            return 0;
        case WM_ERASEBKGND:
            return 1;
        case WM_DISPLAYCHANGE:
        case WM_SETTINGCHANGE:
            outputMonitor_ = nullptr;
            [[fallthrough]];
        case WM_SIZE:
            redraw_ = true;
            return 0;
        case WM_MOUSEACTIVATE:
            if (covered_) return MA_NOACTIVATE;
            break;
        case WM_KEYDOWN:
            if (wparam == VK_ESCAPE && covered_) {
                SetCover(false);
                return 0;
            }
            break;
        case WM_DESTROY:
            KillTimer(window, 1);
            for (const auto& [id, virtualKey] : hotkeys) {
                UnregisterHotKey(window, id);
            }
            PostQuitMessage(0);
            return 0;
        case WM_NCDESTROY:
            window_ = nullptr;
            SetWindowLongPtrW(window, GWLP_USERDATA, 0);
            break;
        }
        return DefWindowProcW(window, message, wparam, lparam);
    }

    void CreatePreview() {
        WNDCLASSW windowDefinition{};
        windowDefinition.lpfnWndProc = WindowProc;
        windowDefinition.hInstance = GetModuleHandleW(nullptr);
        windowDefinition.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        windowDefinition.lpszClassName = windowClass;
        if (!RegisterClassW(&windowDefinition)) {
            winrt::throw_last_error();
        }
        if (!CreateWindowExW(0, windowClass, L"WGC FP16 Probe", WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT,
                             760, 480, nullptr, nullptr, windowDefinition.hInstance, this)) {
            winrt::throw_last_error();
        }
        for (const auto& [id, virtualKey] : hotkeys) {
            if (!RegisterHotKey(window_, id, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, virtualKey)) {
                throw std::runtime_error("A Ctrl+Alt+F5..F10 hotkey is already in use. Close the conflicting app.");
            }
        }
        DXGI_SWAP_CHAIN_DESC1 swap{};
        swap.Format = fp16;
        swap.SampleDesc.Count = 1;
        swap.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        swap.BufferCount = 2;
        swap.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
        swap.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
        check_hresult(factory_->CreateSwapChainForHwnd(device_.get(), window_, &swap, nullptr, nullptr, swap_.put()));
        check_hresult(factory_->MakeWindowAssociation(window_, DXGI_MWA_NO_ALT_ENTER));
        swapColor_ = swap_.as<IDXGISwapChain3>();
    }

    void CreateShaders() {
        const auto vertex = CompileShader("VertexMain", "vs_5_0");
        const auto livePixel = CompileShader("LiveMain", "ps_5_0");
        const auto comparePixel = CompileShader("CompareMain", "ps_5_0");
        check_hresult(device_->CreateVertexShader(vertex->GetBufferPointer(), vertex->GetBufferSize(), nullptr, vertex_.put()));
        check_hresult(device_->CreatePixelShader(livePixel->GetBufferPointer(), livePixel->GetBufferSize(), nullptr, livePixel_.put()));
        check_hresult(device_->CreatePixelShader(comparePixel->GetBufferPointer(), comparePixel->GetBufferSize(), nullptr, comparePixel_.put()));
        D3D11_SAMPLER_DESC sampler{};
        sampler.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
        sampler.AddressU = sampler.AddressV = sampler.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        sampler.ComparisonFunc = D3D11_COMPARISON_NEVER;
        sampler.MaxLOD = D3D11_FLOAT32_MAX;
        check_hresult(device_->CreateSamplerState(&sampler, sampler_.put()));
    }

    Crop ValidateCrop(graphics::SizeInt32 size) const {
        const auto width = static_cast<UINT>(size.Width);
        const auto height = static_cast<UINT>(size.Height);
        const auto crop = options_.crop.value_or(Crop{0, 0, width, height});
        if (crop.left >= width || crop.top >= height || crop.width > width - crop.left || crop.height > height - crop.top) {
            throw std::runtime_error("Capture crop falls outside the window. Restore its size or restart with a new crop.");
        }
        return crop;
    }

    Texture CreateTexture(UINT width, UINT height, UINT extraBindings = 0) {
        Texture texture;
        texture.width = width;
        texture.height = height;
        if (width == 0 || height == 0) return texture;
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = width;
        desc.Height = height;
        desc.MipLevels = 1;
        desc.ArraySize = 1;
        desc.Format = fp16;
        desc.SampleDesc.Count = 1;
        desc.Usage = D3D11_USAGE_DEFAULT;
        desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | extraBindings;
        check_hresult(device_->CreateTexture2D(&desc, nullptr, texture.pixels.put()));
        check_hresult(device_->CreateShaderResourceView(texture.pixels.get(), nullptr, texture.view.put()));
        return texture;
    }

    void ReadFrames() {
        const int buffers = nvidia_ ? gpuCaptureBuffers : 2;
        for (int poll = 0; poll < buffers; ++poll) {
            auto frame = pool_.TryGetNextFrame();
            if (!frame) return;
            const auto size = frame.ContentSize();
            if (size.Width <= 0 || size.Height <= 0) continue;
            if (size.Width != framePoolSize_.Width || size.Height != framePoolSize_.Height) {
                frame.Close();
                if (nvidia_) {
                    const auto region = ValidateCrop(size);
                    if (region.width != options_.nvidia.inputWidth || region.height != options_.nvidia.inputHeight) {
                        throw std::runtime_error("WGC region no longer matches 1920x1080. Restart after resizing the source.");
                    }
                    ResetCadence();
                }
                pool_.Recreate(interopDevice_, captureFormat, buffers, size);
                framePoolSize_ = size;
                latest_ = {};
                lastFrameMs_ = 0.0;
                redraw_ = true;
                return;
            }
            const auto region = ValidateCrop(size);
            const auto access = frame.Surface().as<Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
            com_ptr<ID3D11Texture2D> source;
            check_hresult(access->GetInterface(IID_PPV_ARGS(source.put())));
            D3D11_TEXTURE2D_DESC desc{};
            source->GetDesc(&desc);
            if (desc.Format != fp16) {
                throw std::runtime_error("WGC returned a surface that is not RGBA FP16.");
            }
            if (region.left + region.width > desc.Width || region.top + region.height > desc.Height) continue;
            if (!latest_.pixels || latest_.width != region.width || latest_.height != region.height) {
                latest_ = CreateTexture(region.width, region.height);
            }
            const D3D11_BOX box{region.left, region.top, 0, region.left + region.width, region.top + region.height, 1};
            context_->CopySubresourceRegion(latest_.pixels.get(), 0, 0, 0, 0, source.get(), 0, &box);
            lastFrameMs_ = static_cast<double>(frame.SystemRelativeTime().count()) / 10000.0;
            ++receivedFrames_;
            if (nvidia_) {
                context_->Flush();
                frame.Close();
                ProcessFrame();
                if (!hidden_) PresentFrames();
                continue;
            }
            redraw_ = true;
        }
    }

    void ProcessFrame() {
        ++cadence_.captures;
        const double interval = lastFrameMs_ - anchorAt_;
        const bool plausible = anchorAt_ > 0.0 && interval >= 18.0 && interval <= 53.0;
        const auto pair = nvidia_->Push(latest_.view.get(), plausible);
        if (pair == FramePair::duplicate) {
            ++cadence_.duplicates;
            return;
        }
        ++cadence_.anchors;
        if (pair == FramePair::midpointAndAnchor) ++cadence_.midpoints;
        else if (anchorAt_ > 0.0) ++cadence_.gaps;
        if (!hidden_) {
            if (pair == FramePair::midpointAndAnchor) Enqueue(lastFrameMs_ - interval * 0.5, true);
            Enqueue(lastFrameMs_, false);
        }
        anchorAt_ = lastFrameMs_;
    }

    void Enqueue(double timestamp, bool midpoint) {
        if (pending_.size() >= playoutCapacity - 1) {
            pending_.pop_front();
            ++cadence_.dropped;
        }
        std::size_t index = 0;
        while (displayed_ == index || std::ranges::any_of(pending_, [index](const QueuedFrame& frame) { return frame.slot == index; })) {
            ++index;
        }
        auto* target = playout_[index].pixels.get();
        if (midpoint) nvidia_->FinishMidpoint(target);
        else nvidia_->FinishAnchor(target);
        pending_.push_back({index, timestamp + playoutDelayMs, midpoint});
    }

    void PresentFrames() {
        if (hidden_ || IsIconic(window_) || !IsWindowVisible(window_)) return;
        const double now = NowMs();
        while (pending_.size() > 1 && pending_[1].due <= now + presentLeadMs) {
            pending_.pop_front();
            ++cadence_.dropped;
        }
        if (!pending_.empty() && pending_.front().due <= now + presentLeadMs && now - lastPresentAt_ >= 8.0) {
            const auto next = pending_.front();
            const auto result = Draw(playout_[next.slot]);
            if (result == S_OK) {
                ++(next.midpoint ? cadence_.presentedMidpoints : cadence_.presentedAnchors);
                displayed_ = next.slot;
                lastPresentAt_ = NowMs();
            } else if (result == DXGI_ERROR_WAS_STILL_DRAWING) {
                ++cadence_.busy;
                return;
            } else {
                ++cadence_.dropped;
            }
            pending_.pop_front();
        } else if (redraw_ && displayed_) {
            Draw(playout_[*displayed_]);
        }
    }

    void ReportCadence(double now) {
        const double seconds = (now - cadenceAt_) / 1000.0;
        if (seconds < 2.0) return;
        const auto fps = [seconds](std::uint64_t count) { return static_cast<double>(count) / seconds; };
        const auto submitted = fps(cadence_.presentedAnchors + cadence_.presentedMidpoints);
        std::wostringstream report;
        report << std::fixed << std::setprecision(1) << (covered_ ? L"[cover] " : hidden_ ? L"[hidden] " : L"[preview] ")
               << L"WGC " << fps(cadence_.captures) << L"/s, distinct " << fps(cadence_.anchors) << L"/s, generated "
               << fps(cadence_.midpoints) << L"/s, Present S_OK " << submitted << L"/s ("
               << fps(cadence_.presentedAnchors) << L" anchor + " << fps(cadence_.presentedMidpoints)
               << L" midpoint), duplicate=" << cadence_.duplicates << L", gap=" << cadence_.gaps << L", dropped="
               << cadence_.dropped << L", busy=" << cadence_.busy;
        std::wcout << report.str() << L'\n' << std::flush;
        cadence_ = {};
        cadenceAt_ = now;
    }

    std::optional<RECT> CoverBounds() const {
        RECT bounds{};
        if (FAILED(DwmGetWindowAttribute(options_.source, DWMWA_EXTENDED_FRAME_BOUNDS, &bounds, sizeof(bounds)))) {
            return std::nullopt;
        }
        if (options_.crop) {
            if (bounds.right - bounds.left != framePoolSize_.Width || bounds.bottom - bounds.top != framePoolSize_.Height) {
                return std::nullopt;
            }
            const auto& crop = *options_.crop;
            bounds.left += static_cast<LONG>(crop.left);
            bounds.top += static_cast<LONG>(crop.top);
            bounds.right = bounds.left + static_cast<LONG>(crop.width);
            bounds.bottom = bounds.top + static_cast<LONG>(crop.height);
        }
        if (bounds.right <= bounds.left || bounds.bottom <= bounds.top) return std::nullopt;
        return bounds;
    }

    void ApplyCoverBounds(const RECT& bounds, UINT flags) {
        if (!SetWindowPos(window_, HWND_TOPMOST, bounds.left, bounds.top, bounds.right - bounds.left,
                          bounds.bottom - bounds.top, flags | SWP_NOACTIVATE)) {
            winrt::throw_last_error();
        }
        coverBounds_ = bounds;
    }

    void SetCover(bool enable) {
        if (enable) {
            const auto bounds = CoverBounds();
            if (!bounds || IsIconic(options_.source)) {
                std::wcout << L"Cover unavailable: source minimized or crop cannot be aligned with window bounds.\n";
                return;
            }
            GetWindowPlacement(window_, &previewPlacement_);
            if (IsIconic(window_) || IsZoomed(window_)) ShowWindow(window_, SW_SHOWNOACTIVATE);
            SetWindowLongPtrW(window_, GWL_STYLE, WS_POPUP | WS_CLIPSIBLINGS);
            SetWindowLongPtrW(window_, GWL_EXSTYLE, WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW);
            covered_ = true;
            hidden_ = false;
            ApplyCoverBounds(*bounds, SWP_FRAMECHANGED | SWP_SHOWWINDOW);
            std::wcout << L"Cover ON (opaque, topmost, without activation). F8 to exit.\n";
        } else {
            covered_ = false;
            SetWindowLongPtrW(window_, GWL_STYLE, WS_OVERLAPPEDWINDOW | WS_VISIBLE);
            SetWindowLongPtrW(window_, GWL_EXSTYLE, 0);
            if (!SetWindowPos(window_, HWND_NOTOPMOST, 0, 0, 0, 0,
                              SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)) {
                winrt::throw_last_error();
            }
            auto placement = previewPlacement_;
            placement.showCmd = SW_SHOWNOACTIVATE;
            SetWindowPlacement(window_, &placement);
            std::wcout << L"Cover OFF. F5 hides the preview for an unobstructed baseline.\n";
        }
        modeChangedAt_ = NowMs();
        redraw_ = true;
        ResetCadence();
    }

    void ToggleVisible() {
        if (covered_) SetCover(false);
        hidden_ = IsWindowVisible(window_) && !IsIconic(window_);
        ShowWindow(window_, hidden_ ? SW_HIDE : SW_SHOWNOACTIVATE);
        modeChangedAt_ = NowMs();
        redraw_ = true;
        ResetCadence();
        std::wcout << (hidden_ ? L"Preview hidden; capture remains active.\n" : L"Preview visible.\n");
    }

    void OnHotkey(int id) {
        if (nvidia_ && (id == referenceKey || id == sampleKey || id == compareKey)) {
            std::wcout << L"A/B snapshots and comparison are only available in the original WGC probe mode.\n";
            return;
        }
        switch (id) {
        case referenceKey:
        case sampleKey:
            try {
                Save(id == referenceKey);
            } catch (const winrt::hresult_error& error) {
                std::wcerr << L"Snapshot failed: " << error.message().c_str() << L'\n';
            } catch (const std::exception& error) {
                std::wcerr << L"Snapshot failed: " << DisplayError(error.what()) << L'\n';
            }
            break;
        case coverKey: SetCover(!covered_); break;
        case compareKey:
            CyclePreview();
            break;
        case showKey: ToggleVisible(); break;
        case quitKey: DestroyWindow(window_); break;
        }
    }

    bool MatchesReference(const Texture& texture) const {
        return referenceTexture_.view && texture.view && referenceTexture_.width == texture.width &&
               referenceTexture_.height == texture.height;
    }

    void CyclePreview() {
        if (preview_ == Preview::live && MatchesReference(latest_)) {
            preview_ = Preview::splitLive;
            std::wcout << L"Split: reference left, live right.\n";
        } else if (preview_ != Preview::splitSaved && MatchesReference(sampleTexture_)) {
            preview_ = Preview::splitSaved;
            std::wcout << L"Split: reference left, last saved sample right.\n";
        } else {
            preview_ = Preview::live;
            std::wcout << L"Live preview; use F6/F7 to save matching reference and sample frames.\n";
        }
        redraw_ = true;
    }

    void Tick() {
        if (!IsWindow(options_.source)) {
            std::wcout << L"Source window closed.\n";
            DestroyWindow(window_);
            return;
        }
        if (nvidia_) PresentFrames();
        ReadFrames();
        if (covered_) {
            const auto bounds = CoverBounds();
            if (!bounds || IsIconic(options_.source) || !IsWindowVisible(options_.source)) {
                SetCover(false);
            } else if (nvidia_ && lastFrameMs_ > 0.0 && NowMs() - lastFrameMs_ > maxAgeMs) {
                SetCover(false);
                hidden_ = true;
                ShowWindow(window_, SW_HIDE);
                ResetCadence();
                std::wcout << L"Covered WGC capture stopped; overlay removed.\n";
            } else if (!EqualRect(&*bounds, &coverBounds_)) {
                ApplyCoverBounds(*bounds, 0);
                modeChangedAt_ = NowMs();
                redraw_ = true;
            }
        }
        const double now = NowMs();
        if (nvidia_) {
            PresentFrames();
            ReportCadence(now);
            return;
        }
        if (redraw_ && !hidden_ && IsWindowVisible(window_) && !IsIconic(window_)) {
            const auto& frame = preview_ == Preview::splitSaved && MatchesReference(sampleTexture_) ? sampleTexture_ : latest_;
            Draw(frame);
        }
        if (now - titleAt_ >= 500.0) {
            std::wostringstream title;
            title << L"WGC FP16 Probe | " << latest_.width << L'x' << latest_.height << L" | " << receivedFrames_ << L" frames";
            if (!latest_.pixels || now - lastFrameMs_ > maxAgeMs) title << L" | STALE / no frame";
            if (preview_ == Preview::splitSaved && MatchesReference(sampleTexture_)) {
                title << L" | reference \u2190 / saved sample \u2192";
            } else if (preview_ == Preview::splitLive && MatchesReference(latest_)) {
                title << L" | reference \u2190 / live \u2192";
            }
            SetWindowTextW(window_, title.str().c_str());
            if (covered_ && (!latest_.pixels || now - lastFrameMs_ > maxAgeMs) && !reportedStale_) {
                std::wcout << L"Covered capture is stale: resume motion or record this result as inconclusive.\n";
                reportedStale_ = true;
            } else if (!covered_ || (latest_.pixels && now - lastFrameMs_ <= maxAgeMs)) {
                reportedStale_ = false;
            }
            titleAt_ = now;
        }
    }

    HRESULT Draw(const Texture& frame) {
        RECT client{};
        GetClientRect(window_, &client);
        if (client.right <= 0 || client.bottom <= 0) return DXGI_STATUS_OCCLUDED;
        const auto width = static_cast<UINT>(client.right);
        const auto height = static_cast<UINT>(client.bottom);
        const auto monitor = MonitorFromWindow(window_, MONITOR_DEFAULTTONEAREST);
        if (!target_ || width != targetWidth_ || height != targetHeight_) {
            context_->OMSetRenderTargets(0, nullptr, nullptr);
            target_ = nullptr;
            check_hresult(swap_->ResizeBuffers(0, width, height, fp16, 0));
            com_ptr<ID3D11Texture2D> backBuffer;
            check_hresult(swap_->GetBuffer(0, IID_PPV_ARGS(backBuffer.put())));
            check_hresult(device_->CreateRenderTargetView(backBuffer.get(), nullptr, target_.put()));
            targetWidth_ = width;
            targetHeight_ = height;
            outputMonitor_ = nullptr;
        }
        if (outputMonitor_ != monitor) {
            UINT flags{};
            check_hresult(swapColor_->CheckColorSpaceSupport(scRgb, &flags));
            if (!(flags & DXGI_SWAP_CHAIN_COLOR_SPACE_SUPPORT_FLAG_PRESENT)) {
                throw std::runtime_error("The preview display cannot present an FP16 scRGB swap chain.");
            }
            check_hresult(swapColor_->SetColorSpace1(scRgb));
            outputMonitor_ = monitor;
        }
        constexpr float black[]{0.0f, 0.0f, 0.0f, 1.0f};
        context_->ClearRenderTargetView(target_.get(), black);
        if (frame.view) {
            const auto frameWidth = static_cast<float>(frame.width);
            const auto frameHeight = static_cast<float>(frame.height);
            const auto clientWidth = static_cast<float>(width);
            const auto clientHeight = static_cast<float>(height);
            const float scale = std::min(clientWidth / frameWidth, clientHeight / frameHeight);
            const float drawWidth = scale * frameWidth;
            const float drawHeight = scale * frameHeight;
            const D3D11_VIEWPORT viewport{(clientWidth - drawWidth) * 0.5f, (clientHeight - drawHeight) * 0.5f,
                                          drawWidth, drawHeight, 0.0f, 1.0f};
            context_->RSSetViewports(1, &viewport);
            auto* target = target_.get();
            context_->OMSetRenderTargets(1, &target, nullptr);
            context_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            context_->VSSetShader(vertex_.get(), nullptr, 0);
            const bool compare = preview_ != Preview::live && MatchesReference(frame);
            context_->PSSetShader(compare ? comparePixel_.get() : livePixel_.get(), nullptr, 0);
            std::array<ID3D11ShaderResourceView*, 2> views{frame.view.get(), compare ? referenceTexture_.view.get() : nullptr};
            context_->PSSetShaderResources(0, static_cast<UINT>(views.size()), views.data());
            auto* sampler = sampler_.get();
            context_->PSSetSamplers(0, 1, &sampler);
            context_->Draw(3, 0);
            views.fill(nullptr);
            context_->PSSetShaderResources(0, static_cast<UINT>(views.size()), views.data());
        }
        const HRESULT result = swap_->Present(1, DXGI_PRESENT_DO_NOT_WAIT);
        if (result != DXGI_ERROR_WAS_STILL_DRAWING) check_hresult(result);
        redraw_ = result == DXGI_ERROR_WAS_STILL_DRAWING;
        return result;
    }

    com_ptr<ID3D11Texture2D> CreateReadback(const Texture& texture, UINT width, UINT height) {
        D3D11_TEXTURE2D_DESC desc{};
        texture.pixels->GetDesc(&desc);
        desc.Width = width;
        desc.Height = height;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.BindFlags = 0;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        com_ptr<ID3D11Texture2D> staging;
        check_hresult(device_->CreateTexture2D(&desc, nullptr, staging.put()));
        return staging;
    }

    Snapshot ReadSnapshot(const Texture& texture) {
        const auto staging = CreateReadback(texture, texture.width, texture.height);
        Snapshot result{texture.width, texture.height, std::vector<std::uint16_t>(std::size_t(texture.width) * texture.height * 4)};
        context_->CopyResource(staging.get(), texture.pixels.get());
        D3D11_MAPPED_SUBRESOURCE mapped{};
        check_hresult(context_->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapped));
        const auto rowBytes = std::size_t(texture.width) * 8;
        for (UINT row = 0; row < texture.height; ++row) {
            std::memcpy(reinterpret_cast<char*>(result.pixels.data()) + row * rowBytes,
                        static_cast<const char*>(mapped.pData) + std::size_t(row) * mapped.RowPitch, rowBytes);
        }
        context_->Unmap(staging.get(), 0);
        return result;
    }

    void Save(bool isReference) {
        ReadFrames();
        const auto age = NowMs() - lastFrameMs_;
        if (!IsWindowVisible(options_.source) || IsIconic(options_.source) || !latest_.pixels ||
            age > maxAgeMs || lastFrameMs_ < modeChangedAt_ + settleMs) {
            std::wcout << L"No fresh post-transition frame; no snapshot saved. Wait with moving video and retry.\n";
            return;
        }
        const auto region = ValidateCrop(framePoolSize_);
        auto snapshot = ReadSnapshot(latest_);
        const auto stats = DescribePixels(snapshot, !isReference && reference_ ? &*reference_ : nullptr);
        const char* mode = covered_ ? "covered" : (hidden_ ? "preview_hidden" : "preview_visible");
        std::ostringstream name;
        name << std::setfill('0') << std::setw(3) << ++savedFrames_ << '_' << (isReference ? "reference_" : "sample_") << mode;
        const auto basename = name.str();
        std::filesystem::create_directories(folder_);
        const auto ddsPath = folder_ / (basename + ".dds");
        WriteDds(ddsPath, snapshot);
        std::ofstream report(folder_ / (basename + ".txt"));
        report.exceptions(std::ios::badbit | std::ios::failbit);
        report << "Mode: " << mode << "\nWindow: 0x" << std::hex << reinterpret_cast<UINT_PTR>(options_.source) << std::dec
               << "\nSource foreground: " << (GetForegroundWindow() == options_.source ? "yes" : "no")
               << "\nCapture: RGBA FP16 (Windows scRGB), " << framePoolSize_.Width << 'x' << framePoolSize_.Height
               << "\nRegion: " << region.left << ',' << region.top << ',' << region.width << ',' << region.height
               << "\nWGC frame count: " << receivedFrames_ << "\nWGC frame age (ms): " << age
               << "\nWGC frame ms since last mode change: " << lastFrameMs_ - modeChangedAt_
               << "\nCompared reference: " << (isReference ? "none" : referenceName_) << '\n' << stats << '\n';
        report.close();
        if (isReference) {
            referenceTexture_ = CreateTexture(snapshot.width, snapshot.height);
            context_->CopyResource(referenceTexture_.pixels.get(), latest_.pixels.get());
            reference_ = std::move(snapshot);
            referenceName_ = basename;
            sampleTexture_ = {};
            if (preview_ == Preview::splitSaved) preview_ = Preview::splitLive;
        } else {
            if (!sampleTexture_.pixels || sampleTexture_.width != latest_.width || sampleTexture_.height != latest_.height) {
                sampleTexture_ = CreateTexture(latest_.width, latest_.height);
            }
            context_->CopyResource(sampleTexture_.pixels.get(), latest_.pixels.get());
        }
        redraw_ = true;
        std::wcout << L"Saved " << ddsPath.wstring() << L'\n' << std::wstring(stats.begin(), stats.end()) << L'\n' << std::flush;
    }

    Options options_;
    HWND window_{};
    std::filesystem::path folder_;
    com_ptr<ID3D11Device> device_;
    com_ptr<ID3D11DeviceContext> context_;
    com_ptr<IDXGIFactory2> factory_;
    dx11::IDirect3DDevice interopDevice_{nullptr};
    capture::GraphicsCaptureItem item_{nullptr};
    capture::Direct3D11CaptureFramePool pool_{nullptr};
    capture::GraphicsCaptureSession session_{nullptr};
    graphics::SizeInt32 framePoolSize_{};
    com_ptr<IDXGISwapChain1> swap_;
    com_ptr<IDXGISwapChain3> swapColor_;
    com_ptr<ID3D11RenderTargetView> target_;
    com_ptr<ID3D11VertexShader> vertex_;
    com_ptr<ID3D11PixelShader> livePixel_;
    com_ptr<ID3D11PixelShader> comparePixel_;
    com_ptr<ID3D11SamplerState> sampler_;
    std::unique_ptr<NvidiaPipeline> nvidia_;
    std::array<Texture, playoutCapacity> playout_;
    std::deque<QueuedFrame> pending_;
    std::optional<std::size_t> displayed_;
    Cadence cadence_;
    double anchorAt_{};
    double lastPresentAt_{};
    double cadenceAt_{};
    Texture latest_;
    Texture referenceTexture_;
    Texture sampleTexture_;
    std::optional<Snapshot> reference_;
    std::string referenceName_ = "none";
    WINDOWPLACEMENT previewPlacement_{sizeof(WINDOWPLACEMENT)};
    RECT coverBounds_{};
    HMONITOR outputMonitor_{};
    UINT targetWidth_{};
    UINT targetHeight_{};
    std::uint64_t receivedFrames_{};
    std::uint64_t savedFrames_{};
    double lastFrameMs_{};
    double modeChangedAt_{};
    double titleAt_{};
    bool redraw_ = true;
    bool hidden_ = true;
    bool covered_{};
    Preview preview_ = Preview::live;
    bool reportedStale_{};
};
}

int wmain(int argc, wchar_t** argv) {
    _setmode(_fileno(stdout), _O_U8TEXT);
    _setmode(_fileno(stderr), _O_U8TEXT);
    try {
        if (argc == 1 || (argc == 2 && std::wstring_view(argv[1]) == L"--help")) {
            PrintUsage();
            return 0;
        }
        if (argc == 2 && std::wstring_view(argv[1]) == L"--list") {
            ListWindows();
            return 0;
        }
        const auto oldDpi = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        if (!oldDpi) winrt::throw_last_error();
        winrt::init_apartment(winrt::apartment_type::single_threaded);
        if (argc == 2 && std::wstring_view(argv[1]) == L"--check") {
            Probe(Options{}).InitializeDevice();
            std::wcout << L"Windows Graphics Capture supported; D3D11 RGBA FP16 texture and preview shaders created.\n";
            return 0;
        }
        auto options = ParseOptions(argc, argv);
        const bool gpuCheck = options.gpuCheck;
        Probe probe(std::move(options));
        return gpuCheck ? probe.CheckGpu() : probe.Run();
    } catch (const winrt::hresult_error& error) {
        std::wcerr << L"Error 0x" << std::hex << static_cast<unsigned long>(error.code().value) << std::dec
                   << L": " << error.message().c_str() << L'\n';
    } catch (const std::exception& error) {
        std::wcerr << L"Error: " << DisplayError(error.what()) << L'\n';
    }
    return 1;
}
