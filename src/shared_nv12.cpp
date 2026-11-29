#include "shared_nv12.h"

#include <windows.h>
#include <d3d11_4.h>
#include <d3dcompiler.h>
#include <dxgi1_4.h>
#include <wrl/client.h>

#include <array>
#include <cstdint>
#include <format>
#include <iostream>
#include <stdexcept>
#include <string>
#include <utility>

using Microsoft::WRL::ComPtr;

namespace {
constexpr DWORD timeoutMs = 10000;
constexpr std::uint32_t compareFrame = 1, interpolateFrame = 2, stopWorker = 4;

void Check(HRESULT hr, const char* operation) {
    if (FAILED(hr)) throw std::runtime_error(std::format("{} failed (0x{:08X}).", operation, unsigned(hr)));
}

void CheckWindows(bool ok, const char* operation) {
    if (!ok) throw std::runtime_error(std::format("{} failed (Win32 {}).", operation, GetLastError()));
}

class Handle {
public:
    Handle() = default;
    explicit Handle(HANDLE handle) : handle_(handle) { }
    ~Handle() { if (handle_) CloseHandle(handle_); }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    HANDLE Get() const { return handle_; }
    HANDLE* Put() { Reset(); return &handle_; }
    void Reset() { if (handle_) CloseHandle(std::exchange(handle_, nullptr)); }

private:
    HANDLE handle_{};
};

struct Attributes {
    explicit Attributes(std::array<HANDLE, 2> handles) : inherited(handles) {
        SIZE_T bytes{};
        InitializeProcThreadAttributeList(nullptr, 1, 0, &bytes);
        storage = std::make_unique<std::byte[]>(bytes);
        list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.get());
        CheckWindows(InitializeProcThreadAttributeList(list, 1, 0, &bytes), "Initialize worker handle list");
        if (!UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                       inherited.data(), sizeof(inherited), nullptr, nullptr)) {
            const DWORD error = GetLastError();
            DeleteProcThreadAttributeList(list);
            SetLastError(error);
            CheckWindows(false, "Set worker handle list");
        }
    }
    ~Attributes() { DeleteProcThreadAttributeList(list); }
    std::array<HANDLE, 2> inherited;
    std::unique_ptr<std::byte[]> storage;
    LPPROC_THREAD_ATTRIBUTE_LIST list{};
};

struct Setup {
    LUID adapter;
    UINT width, height;
    std::uintptr_t texture, reference, fence;
    bool bt709, fullRange;
};

struct Request {
    UINT64 fenceValue;
    std::uint32_t flags;
};

struct Reply {
    std::int64_t readableTick, outputTick;
    float modelMs;
    UINT mismatches;
    bool midpoint;
};

std::int64_t Tick() {
    LARGE_INTEGER count{};
    QueryPerformanceCounter(&count);
    return count.QuadPart;
}

double Milliseconds(std::int64_t count) {
    static const auto frequency = [] {
        LARGE_INTEGER value{};
        QueryPerformanceFrequency(&value);
        return value.QuadPart;
    }();
    return static_cast<double>(count) * 1000.0 / static_cast<double>(frequency);
}

template<class Message>
void Write(HANDLE pipe, const Message& message) {
    DWORD bytes{};
    CheckWindows(WriteFile(pipe, &message, sizeof(message), &bytes, nullptr) && bytes == sizeof(message),
                 "Send shared NV12 control packet");
}

template<class Message>
bool Read(HANDLE pipe, Message& message) {
    DWORD bytes{};
    const auto ok = ReadFile(pipe, &message, sizeof(message), &bytes, nullptr);
    if (!ok && GetLastError() == ERROR_BROKEN_PIPE) return false;
    CheckWindows(ok && bytes == sizeof(message), "Receive shared NV12 control packet");
    return true;
}

void WaitForGpu(ID3D11Fence* fence, UINT64 value, HANDLE event) {
    const auto completed = fence->GetCompletedValue();
    if (completed == UINT64_MAX) throw std::runtime_error("D3D11 fence device was removed.");
    if (completed < value) {
        Check(fence->SetEventOnCompletion(value, event), "Arm D3D11 fence event");
        if (WaitForSingleObject(event, timeoutMs) != WAIT_OBJECT_0 || fence->GetCompletedValue() == UINT64_MAX) {
            throw std::runtime_error("D3D11 fence wait failed or timed out.");
        }
    }
}

ComPtr<ID3D11Texture2D> MakeTexture(ID3D11Device* device, UINT width, UINT height, DXGI_FORMAT format, UINT bind, UINT misc = 0) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = width;
    desc.Height = height;
    desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
    desc.Format = format;
    desc.BindFlags = bind;
    desc.MiscFlags = misc;
    ComPtr<ID3D11Texture2D> texture;
    Check(device->CreateTexture2D(&desc, nullptr, &texture), "Create probe texture");
    return texture;
}

std::uintptr_t ShareInto(ID3D11Texture2D* texture, HANDLE child) {
    ComPtr<IDXGIResource1> resource;
    Check(texture->QueryInterface(IID_PPV_ARGS(&resource)), "Get DXGI shared resource");
    Handle local;
    Check(resource->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE, nullptr, local.Put()),
          "Create NV12 texture NT handle");
    HANDLE remote{};
    CheckWindows(DuplicateHandle(GetCurrentProcess(), local.Get(), child, &remote, 0, FALSE, DUPLICATE_SAME_ACCESS),
                 "Duplicate NV12 texture handle into VFG worker");
    return reinterpret_cast<std::uintptr_t>(remote);
}

std::uintptr_t ShareInto(ID3D11Fence* fence, HANDLE child) {
    Handle local;
    Check(fence->CreateSharedHandle(nullptr, GENERIC_ALL, nullptr, local.Put()), "Create D3D11 shared fence handle");
    HANDLE remote{};
    CheckWindows(DuplicateHandle(GetCurrentProcess(), local.Get(), child, &remote, 0, FALSE, DUPLICATE_SAME_ACCESS),
                 "Duplicate shared fence handle into VFG worker");
    return reinterpret_cast<std::uintptr_t>(remote);
}

ComPtr<ID3D11Texture2D> OpenTexture(ID3D11Device1* device, std::uintptr_t token) {
    const Handle handle(reinterpret_cast<HANDLE>(token));
    ComPtr<ID3D11Texture2D> texture;
    Check(device->OpenSharedResource1(handle.Get(), IID_PPV_ARGS(&texture)), "Open shared NV12 texture on worker device");
    return texture;
}

constexpr char compareShader[] = R"(
Texture2D<float> inputY : register(t0);
Texture2D<float2> inputUV : register(t1);
Texture2D<float> referenceY : register(t2);
Texture2D<float2> referenceUV : register(t3);
RWStructuredBuffer<uint> mismatches : register(u0);
cbuffer Bounds : register(b0) { uint width, height, pad0, pad1; };
[numthreads(16,16,1)]
void CompareNv12(uint3 id : SV_DispatchThreadID) {
    if (id.x >= width || id.y >= height) return;
    int3 coordinate = int3(id.xy, 0);
    uint count = (uint)(inputY.Load(coordinate) != referenceY.Load(coordinate));
    if (id.x < width / 2 && id.y < height / 2) {
        bool2 uv = inputUV.Load(coordinate) != referenceUV.Load(coordinate);
        count += (uint)uv.x + (uint)uv.y;
    }
    if (count) InterlockedAdd(mismatches[0], count);
}
)";

class CompareNv12 {
public:
    CompareNv12(ID3D11Device* device, ID3D11Texture2D* input, ID3D11Texture2D* reference, UINT width, UINT height)
        : width_(width), height_(height) {
        ComPtr<ID3DBlob> code, errors;
        const auto result = D3DCompile(compareShader, sizeof(compareShader) - 1, "shared-nv12", nullptr, nullptr,
                                       "CompareNv12", "cs_5_0", D3DCOMPILE_ENABLE_STRICTNESS, 0, &code, &errors);
        if (FAILED(result) && errors) throw std::runtime_error(static_cast<const char*>(errors->GetBufferPointer()));
        Check(result, "Compile NV12 comparison shader");
        Check(device->CreateComputeShader(code->GetBufferPointer(), code->GetBufferSize(), nullptr, &shader_), "Create NV12 comparison shader");
        D3D11_SHADER_RESOURCE_VIEW_DESC view{};
        view.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
        view.Texture2D.MipLevels = 1;
        for (std::size_t index = 0; index < planes_.size(); ++index) {
            view.Format = index % 2 ? DXGI_FORMAT_R8G8_UNORM : DXGI_FORMAT_R8_UNORM;
            Check(device->CreateShaderResourceView(index < 2 ? input : reference, &view, &planes_[index]), "Create NV12 comparison plane view");
        }
        const std::array<UINT, 4> bounds{width, height, 0, 0};
        D3D11_BUFFER_DESC desc{};
        desc.ByteWidth = sizeof(bounds);
        desc.Usage = D3D11_USAGE_IMMUTABLE;
        desc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        D3D11_SUBRESOURCE_DATA data{bounds.data(), 0, 0};
        Check(device->CreateBuffer(&desc, &data, &bounds_), "Create NV12 comparison bounds");
        desc = {};
        desc.ByteWidth = sizeof(UINT);
        desc.BindFlags = D3D11_BIND_UNORDERED_ACCESS;
        desc.MiscFlags = D3D11_RESOURCE_MISC_BUFFER_STRUCTURED;
        desc.StructureByteStride = sizeof(UINT);
        Check(device->CreateBuffer(&desc, nullptr, &counter_), "Create GPU mismatch counter");
        D3D11_UNORDERED_ACCESS_VIEW_DESC counterView{};
        counterView.ViewDimension = D3D11_UAV_DIMENSION_BUFFER;
        counterView.Buffer.NumElements = 1;
        Check(device->CreateUnorderedAccessView(counter_.Get(), &counterView, &counterView_), "Create mismatch counter view");
        desc = {};
        desc.ByteWidth = sizeof(UINT);
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        Check(device->CreateBuffer(&desc, nullptr, &readback_), "Create four-byte verification result buffer");
    }

    UINT Verify(ID3D11DeviceContext* context) {
        constexpr UINT zero[4]{};
        context->ClearUnorderedAccessViewUint(counterView_.Get(), zero);
        std::array<ID3D11ShaderResourceView*, 4> planes{};
        for (std::size_t index = 0; index < planes.size(); ++index) planes[index] = planes_[index].Get();
        auto* bounds = bounds_.Get();
        auto* counter = counterView_.Get();
        context->CSSetShader(shader_.Get(), nullptr, 0);
        context->CSSetConstantBuffers(0, 1, &bounds);
        context->CSSetShaderResources(0, static_cast<UINT>(planes.size()), planes.data());
        context->CSSetUnorderedAccessViews(0, 1, &counter, nullptr);
        context->Dispatch((width_ + 15) / 16, (height_ + 15) / 16, 1);
        context->ClearState();
        context->CopyResource(readback_.Get(), counter_.Get());
        D3D11_MAPPED_SUBRESOURCE mapped{};
        Check(context->Map(readback_.Get(), 0, D3D11_MAP_READ, 0, &mapped), "Read GPU mismatch count (no pixels)");
        const auto count = *static_cast<const UINT*>(mapped.pData);
        context->Unmap(readback_.Get(), 0);
        return count;
    }

private:
    UINT width_, height_;
    std::array<ComPtr<ID3D11ShaderResourceView>, 4> planes_;
    ComPtr<ID3D11ComputeShader> shader_;
    ComPtr<ID3D11Buffer> bounds_, counter_, readback_;
    ComPtr<ID3D11UnorderedAccessView> counterView_;
};
}

struct SharedNv12Sender::State {
    ~State() {
        requests.Reset();
        replies.Reset();
        if (process.Get() && WaitForSingleObject(process.Get(), 1000) == WAIT_TIMEOUT) TerminateProcess(process.Get(), 1);
    }

    void Start(ID3D11Device* device, ID3D11DeviceContext* immediate, ID3D11Texture2D* decoded,
               const NvidiaOptions& options, VideoMatrix matrix, bool fullRange, bool verify) {
        width = options.inputWidth;
        height = options.inputHeight;
        D3D11_TEXTURE2D_DESC desc{};
        decoded->GetDesc(&desc);
        Validate(desc);
        ComPtr<ID3D11Device5> modernDevice;
        Check(device->QueryInterface(IID_PPV_ARGS(&modernDevice)), "Get D3D11.5 device");
        Check(immediate->QueryInterface(IID_PPV_ARGS(&context)), "Get D3D11.4 context");
        Check(modernDevice->CreateFence(0, D3D11_FENCE_FLAG_SHARED, IID_PPV_ARGS(&fence)), "Create shared NV12 fence");
        *event.Put() = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        CheckWindows(event.Get() != nullptr, "Create decoder fence event");
        constexpr UINT shareFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED;
        texture = MakeTexture(device, width, height, DXGI_FORMAT_NV12, D3D11_BIND_SHADER_RESOURCE, shareFlags);
        if (verify) {
            originalWidth = desc.Width;
            originalHeight = desc.Height;
            reference = MakeTexture(device, originalWidth, originalHeight, DXGI_FORMAT_NV12, D3D11_BIND_SHADER_RESOURCE, shareFlags);
            D3D11_TEXTURE2D_DESC control{};
            control.Width = control.Height = 2;
            control.MipLevels = control.ArraySize = control.SampleDesc.Count = 1;
            control.Format = DXGI_FORMAT_NV12;
            constexpr std::array<unsigned char, 6> altered{0, 255, 0, 255, 0, 255};
            const D3D11_SUBRESOURCE_DATA initial{altered.data(), 2, 6};
            Check(device->CreateTexture2D(&control, &initial, &badReference), "Create NV12 negative control");
        }
        ComPtr<IDXGIDevice> dxgi;
        ComPtr<IDXGIAdapter> adapter;
        DXGI_ADAPTER_DESC adapterDesc{};
        Check(device->QueryInterface(IID_PPV_ARGS(&dxgi)), "Get decoder DXGI device");
        Check(dxgi->GetAdapter(&adapter), "Get decoder adapter");
        Check(adapter->GetDesc(&adapterDesc), "Get decoder adapter LUID");

        SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
        Handle workerInput, workerOutput;
        CheckWindows(CreatePipe(workerInput.Put(), requests.Put(), &security, 0), "Create shared NV12 request pipe");
        CheckWindows(CreatePipe(replies.Put(), workerOutput.Put(), &security, 0), "Create shared NV12 reply pipe");
        Attributes attributes({workerInput.Get(), workerOutput.Get()});
        wchar_t buffer[32768]{};
        const auto length = GetModuleFileNameW(nullptr, buffer, static_cast<DWORD>(std::size(buffer)));
        if (!length || length == std::size(buffer)) throw std::runtime_error("Cannot locate the sibling vfg-frames.exe.");
        const auto executable = std::filesystem::path(buffer).parent_path() / L"vfg-frames.exe";
        auto command = std::format(L"\"{}\" --shared-nv12 {} {} \"{}\"", executable.native(),
                                   reinterpret_cast<std::uintptr_t>(workerInput.Get()), reinterpret_cast<std::uintptr_t>(workerOutput.Get()),
                                   std::filesystem::absolute(options.vfxDir).native());
        STARTUPINFOEXW startup{};
        startup.StartupInfo.cb = sizeof(startup);
        startup.lpAttributeList = attributes.list;
        PROCESS_INFORMATION child{};
        CheckWindows(CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, TRUE, EXTENDED_STARTUPINFO_PRESENT,
                                    nullptr, nullptr, &startup.StartupInfo, &child), "Launch independent vfg-frames worker");
        *process.Put() = child.hProcess;
        const Handle thread(child.hThread);
        workerInput.Reset();
        workerOutput.Reset();
        const Setup setup{adapterDesc.AdapterLuid, width, height, ShareInto(texture.Get(), process.Get()),
                          reference ? ShareInto(reference.Get(), process.Get()) : 0, ShareInto(fence.Get(), process.Get()),
                          matrix == VideoMatrix::bt709, fullRange};
        Write(requests.Get(), setup);
        AwaitReply();
        std::wcout << L"Shared NV12 VFG worker PID=" << child.dwProcessId << L", two D3D11 devices on the same RTX adapter.\n" << std::flush;
    }

    void Validate(const D3D11_TEXTURE2D_DESC& desc) const {
        if (desc.Format != DXGI_FORMAT_NV12 || desc.MipLevels != 1 || desc.Width < width || desc.Height < height ||
            (reference && (desc.Width != originalWidth || desc.Height != originalHeight))) {
            throw std::runtime_error("Unexpected decoded NV12 surface or dimensions.");
        }
    }

    Reply AwaitReply() const {
        const auto until = GetTickCount64() + timeoutMs;
        for (;;) {
            DWORD available{};
            if (!PeekNamedPipe(replies.Get(), nullptr, 0, nullptr, &available, nullptr)) break;
            if (available >= sizeof(Reply)) {
                Reply reply{};
                if (Read(replies.Get(), reply)) return reply;
                break;
            }
            if (GetTickCount64() >= until) throw std::runtime_error("Shared NV12 worker response timed out.");
            if (WaitForSingleObject(process.Get(), 1) != WAIT_TIMEOUT) break;
        }
        throw std::runtime_error("Shared NV12 worker closed the reply pipe.");
    }

    SharedNv12Timings Submit(ID3D11Texture2D* decoded, UINT slice, bool interpolate, bool bad) {
        D3D11_TEXTURE2D_DESC desc{};
        decoded->GetDesc(&desc);
        Validate(desc);
        if (slice >= desc.ArraySize) throw std::runtime_error("Invalid decoder texture subresource.");
        const auto begin = Tick();
        Check(context->Signal(fence.Get(), ++value), "Signal decode device completion");
        context->Flush();
        WaitForGpu(fence.Get(), value, event.Get());
        const auto ready = Tick();
        const D3D11_BOX area{0, 0, 0, width, height, 1};
        context->CopySubresourceRegion(texture.Get(), 0, 0, 0, 0, decoded, slice, &area);
        if (reference) {
            context->CopySubresourceRegion(reference.Get(), 0, 0, 0, 0, decoded, slice, nullptr);
            if (bad) {
                context->CopySubresourceRegion(reference.Get(), 0, 0, 0, 0, badReference.Get(), 0, nullptr);
            }
        }
        Check(context->Signal(fence.Get(), ++value), "Publish shared NV12 texture");
        context->Flush();
        Write(requests.Get(), Request{value, reference ? compareFrame : interpolate ? interpolateFrame : 0});
        const auto reply = AwaitReply();
        if (reply.readableTick < ready || reply.outputTick < reply.readableTick) throw std::runtime_error("Invalid cross-process QPC timestamps.");
        if (reference && (bad ? reply.mismatches == 0 : reply.mismatches != 0)) {
            throw std::runtime_error(std::format("GPU NV12 verification failed: {} mismatched bytes, negative control={}.", reply.mismatches, bad));
        }
        if (bad) std::wcout << L"Negative control: GPU detected " << reply.mismatches << L" changed bytes.\n";
        return {Milliseconds(ready - begin), Milliseconds(reply.readableTick - ready),
                Milliseconds(reply.outputTick - reply.readableTick), reply.modelMs, reply.midpoint};
    }

    Handle requests, replies, process, event;
    ComPtr<ID3D11DeviceContext4> context;
    ComPtr<ID3D11Fence> fence;
    ComPtr<ID3D11Texture2D> texture, reference, badReference;
    UINT64 value{};
    UINT width{}, height{}, originalWidth{}, originalHeight{};
    bool testedMismatch{};
};

SharedNv12Sender::SharedNv12Sender(ID3D11Device* device, ID3D11DeviceContext* context, ID3D11Texture2D* decoderTexture,
                                   const NvidiaOptions& options, VideoMatrix matrix, bool fullRange, bool verify)
    : state_(std::make_unique<State>()) {
    state_->Start(device, context, decoderTexture, options, matrix, fullRange, verify);
}

SharedNv12Sender::~SharedNv12Sender() = default;

SharedNv12Timings SharedNv12Sender::Send(ID3D11Texture2D* decoded, UINT slice, bool interpolate) {
    if (state_->reference && !state_->testedMismatch) {
        state_->Submit(decoded, slice, false, true);
        state_->testedMismatch = true;
    }
    return state_->Submit(decoded, slice, interpolate, false);
}

void SharedNv12Sender::Finish() {
    Write(state_->requests.Get(), Request{0, stopWorker});
    if (WaitForSingleObject(state_->process.Get(), timeoutMs) != WAIT_OBJECT_0) throw std::runtime_error("VFG worker did not exit.");
    DWORD code{};
    CheckWindows(GetExitCodeProcess(state_->process.Get(), &code), "Get VFG worker exit code");
    if (code) throw std::runtime_error(std::format("VFG worker exited with code {}.", code));
    state_->process.Reset();
}

int RunSharedNv12Worker(const wchar_t* requestHandle, const wchar_t* replyHandle, const wchar_t* sdkDir) {
    const Handle requests(reinterpret_cast<HANDLE>(std::stoull(requestHandle)));
    const Handle replies(reinterpret_cast<HANDLE>(std::stoull(replyHandle)));
    Setup setup{};
    if (!Read(requests.Get(), setup)) return 1;
    ComPtr<IDXGIFactory4> factory;
    ComPtr<IDXGIAdapter> adapter;
    Check(CreateDXGIFactory1(IID_PPV_ARGS(&factory)), "Create VFG worker DXGI factory");
    Check(factory->EnumAdapterByLuid(setup.adapter, IID_PPV_ARGS(&adapter)), "Find decoder GPU in VFG worker");
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    Check(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                            nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context), "Create separate VFG worker D3D11 device");
    ComPtr<ID3D11Device5> modernDevice;
    ComPtr<ID3D11DeviceContext4> modernContext;
    Check(device.As(&modernDevice), "Get VFG worker D3D11.5 device");
    Check(context.As(&modernContext), "Get VFG worker D3D11.4 context");
    const auto input = OpenTexture(modernDevice.Get(), setup.texture);
    ComPtr<ID3D11Fence> inputFence, outputFence;
    {
        const Handle shared(reinterpret_cast<HANDLE>(setup.fence));
        Check(modernDevice->OpenSharedFence(shared.Get(), IID_PPV_ARGS(&inputFence)), "Open producer D3D11 fence");
    }
    const Handle event(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    CheckWindows(event.Get() != nullptr, "Create VFG worker fence event");
    std::unique_ptr<CompareNv12> comparison;
    ComPtr<ID3D11Texture2D> reference, anchor, midpoint;
    std::unique_ptr<NvidiaPipeline> pipeline;
    if (setup.reference) {
        reference = OpenTexture(modernDevice.Get(), setup.reference);
        comparison = std::make_unique<CompareNv12>(device.Get(), input.Get(), reference.Get(), setup.width, setup.height);
    } else {
        NvidiaOptions options;
        options.vfxDir = sdkDir;
        options.vsr = options.hdr = false;
        options.measureVfg = true;
        options.inputWidth = options.outputWidth = setup.width;
        options.inputHeight = options.outputHeight = setup.height;
        pipeline = std::make_unique<NvidiaPipeline>(device.Get(), context.Get(), options);
        anchor = MakeTexture(device.Get(), setup.width, setup.height, DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_RENDER_TARGET);
        midpoint = MakeTexture(device.Get(), setup.width, setup.height, DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_RENDER_TARGET);
        Check(modernDevice->CreateFence(0, D3D11_FENCE_FLAG_NONE, IID_PPV_ARGS(&outputFence)), "Create VFG output completion fence");
    }
    Write(replies.Get(), Reply{});
    Request request{};
    while (Read(requests.Get(), request) && request.flags != stopWorker) {
        WaitForGpu(inputFence.Get(), request.fenceValue, event.Get());
        const auto readable = Tick();
        Reply reply{};
        reply.readableTick = readable;
        reply.modelMs = -1.0f;
        if (request.flags == compareFrame && comparison) {
            reply.mismatches = comparison->Verify(context.Get());
        } else if (pipeline && (request.flags == 0 || request.flags == interpolateFrame)) {
            const auto pair = pipeline->PushNv12(input.Get(), 0, 0, 0, setup.bt709 ? VideoMatrix::bt709 : VideoMatrix::bt601,
                                                 setup.fullRange, request.flags == interpolateFrame);
            reply.midpoint = pair == FramePair::midpointAndAnchor;
            if (reply.midpoint) pipeline->FinishMidpoint(midpoint.Get());
            pipeline->FinishAnchor(anchor.Get());
            Check(modernContext->Signal(outputFence.Get(), request.fenceValue), "Signal complete D3D11 VFG output");
            context->Flush();
            WaitForGpu(outputFence.Get(), request.fenceValue, event.Get());
            reply.outputTick = Tick();
            reply.modelMs = pipeline->LastVfgTimings().inferenceMs;
        } else {
            throw std::runtime_error("Invalid shared NV12 worker request.");
        }
        if (comparison) reply.outputTick = Tick();
        Write(replies.Get(), reply);
    }
    return 0;
}
