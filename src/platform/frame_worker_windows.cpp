#include "frame_worker.h"
#include "host.h"

#include <windows.h>

#include <mutex>
#include <stdexcept>
#include <utility>

namespace {
class Handle {
public:
    explicit Handle(HANDLE value = nullptr) : value_(value == INVALID_HANDLE_VALUE ? nullptr : value) {}
    ~Handle() { if (value_) CloseHandle(value_); }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    HANDLE get() const { return value_; }
    HANDLE release() { return std::exchange(value_, nullptr); }

private:
    HANDLE value_{};
};

class InheritedHandles {
public:
    InheritedHandles() {
        SIZE_T size = 0;
        InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
        bytes_.resize(size);
        if (!InitializeProcThreadAttributeList(get(), 1, 0, &size))
            throw std::runtime_error("Unable to initialize NVIDIA worker startup.");
    }
    ~InheritedHandles() { DeleteProcThreadAttributeList(get()); }
    LPPROC_THREAD_ATTRIBUTE_LIST get() {
        return reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(bytes_.data());
    }

private:
    std::vector<std::byte> bytes_;
};

}

struct FrameWorker::Process {
    std::mutex mutex;
    bool cancelled{};
    HANDLE job{}, request{}, response{}, inputMapping{};
    std::uint8_t* pixels{};
    std::uint8_t* secondView{};
    std::size_t viewOffset{};
};

FrameWorker::FrameWorker() : process_(std::make_unique<Process>()) {}
FrameWorker::~FrameWorker() { reset(); }

bool FrameWorker::running() {
    const std::lock_guard guard(process_->mutex);
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info{};
    return process_->job && !process_->cancelled && QueryInformationJobObject(process_->job, JobObjectBasicAccountingInformation,
        &info, sizeof(info), nullptr) && info.ActiveProcesses > 0;
}

void FrameWorker::cancel() {
    const std::lock_guard guard(process_->mutex);
    process_->cancelled = true;
    if (process_->job) TerminateJobObject(process_->job, 1);
}

void FrameWorker::reset() {
    releaseSecondView();
    if (process_->inputMapping) CloseHandle(std::exchange(process_->inputMapping, nullptr));
    if (process_->pixels) UnmapViewOfFile(std::exchange(process_->pixels, nullptr));
    if (bitstream_) UnmapViewOfFile(std::exchange(bitstream_, nullptr));
    const std::lock_guard guard(process_->mutex);
    if (process_->job) CloseHandle(std::exchange(process_->job, nullptr));
    if (process_->request) CloseHandle(std::exchange(process_->request, nullptr));
    if (process_->response) CloseHandle(std::exchange(process_->response, nullptr));
}

std::vector<std::uint8_t> FrameWorker::start(const std::filesystem::path& root, unsigned width, unsigned height) try {
    reset();
    const auto worker = root / L"build/native-player/Release/vfg-frames.exe";
    const auto runtime = root / L"build/sdk-cache/nvvfx/libs";
    const auto token = platform::randomHex();
    const auto mapping = L"Local\\WebVfgFrames-" + std::wstring(token.begin(), token.end());
    auto command = L"\"" + worker.wstring() + L"\" \"" + runtime.wstring() + L"\" "
        + std::to_wstring(width) + L" " + std::to_wstring(height) + L" " + mapping;

    {
        const std::lock_guard guard(process_->mutex);
        if (process_->cancelled) throw std::runtime_error("Frame session stopped.");
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        Handle job(CreateJobObjectW(nullptr, nullptr));
        if (!job.get() || !SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation, &limits, sizeof(limits)))
            throw std::runtime_error("Unable to create the NVIDIA worker job.");

        SECURITY_ATTRIBUTES inheritable{sizeof(inheritable), nullptr, TRUE};
        HANDLE inRead{}, inWrite{}, outRead{}, outWrite{};
        if (!CreatePipe(&inRead, &inWrite, &inheritable, 0))
            throw std::runtime_error("Unable to create the NVIDIA worker input pipe.");
        Handle childInput(inRead), parentInput(inWrite);
        if (!CreatePipe(&outRead, &outWrite, &inheritable, 0))
            throw std::runtime_error("Unable to create the NVIDIA worker output pipe.");
        Handle parentOutput(outRead), childOutput(outWrite);
        const Handle log(CreateFileW((root / L"build/vfg-worker.log").c_str(), FILE_APPEND_DATA,
            FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritable, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr));
        if (!log.get()) throw std::runtime_error("Unable to open the NVIDIA worker log.");
        std::array inherited{childInput.get(), childOutput.get(), log.get()};
        InheritedHandles handles;
        if (!UpdateProcThreadAttribute(handles.get(), 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                inherited.data(), sizeof(inherited), nullptr, nullptr))
            throw std::runtime_error("Unable to configure the NVIDIA worker pipes.");
        STARTUPINFOEXW startup{};
        startup.StartupInfo.cb = sizeof(startup);
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = childInput.get();
        startup.StartupInfo.hStdOutput = childOutput.get();
        startup.StartupInfo.hStdError = log.get();
        startup.lpAttributeList = handles.get();
        PROCESS_INFORMATION process{};
        if (!CreateProcessW(worker.c_str(), command.data(), nullptr, nullptr, TRUE,
                CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                nullptr, root.c_str(), &startup.StartupInfo, &process))
            throw std::runtime_error("Unable to launch vfg-frames.exe.");
        const Handle processHandle(process.hProcess), thread(process.hThread);
        if (!AssignProcessToJobObject(job.get(), processHandle.get()) || ResumeThread(thread.get()) == DWORD(-1)) {
            TerminateProcess(processHandle.get(), 1);
            throw std::runtime_error("Unable to start the NVIDIA worker job.");
        }
        process_->job = job.release();
        process_->request = parentInput.release();
        process_->response = parentOutput.release();
    }

    std::uint32_t signature{};
    read({reinterpret_cast<std::uint8_t*>(&signature), sizeof(signature)});
    if (signature != frameIpcSignature)
        throw std::runtime_error("Incompatible NVIDIA frame worker IPC version.");
    std::array<std::uint32_t, 3> header;
    read({reinterpret_cast<std::uint8_t*>(header.data()), sizeof(header)});
    if (header[0] != width || header[1] != height || !header[2] || header[2] > 4096)
        throw std::runtime_error("Invalid NVIDIA worker initialization response.");
    std::vector<std::uint8_t> sequence(header[2]);
    read(sequence);
    slotBytes_ = sharedInputSlotBytes(width, height);
    Handle shared(OpenFileMappingW(FILE_MAP_WRITE, FALSE, mapping.c_str()));
    static_assert(sharedInputSlots == 2);
    SYSTEM_INFO system{};
    GetSystemInfo(&system);
    process_->viewOffset = slotBytes_ % system.dwAllocationGranularity;
    if (shared.get())
        process_->pixels = static_cast<std::uint8_t*>(MapViewOfFile(shared.get(), FILE_MAP_WRITE, 0, 0, slotBytes_));
    if (!process_->pixels) throw std::runtime_error("Unable to open the NVIDIA frame mapping.");
    process_->inputMapping = shared.release();
    const Handle output(OpenFileMappingW(FILE_MAP_READ, FALSE, (mapping + L"-HEVC").c_str()));
    if (output.get())
        bitstream_ = static_cast<const std::uint8_t*>(MapViewOfFile(output.get(), FILE_MAP_READ, 0, 0,
            sharedOutputSlots * sharedOutputSlotBytes));
    if (!bitstream_) throw std::runtime_error("Unable to open the NVIDIA bitstream mapping.");
    return sequence;
} catch (...) {
    reset();
    throw;
}

void FrameWorker::read(std::span<std::uint8_t> bytes) {
    while (!bytes.empty()) {
        DWORD size{};
        if (!ReadFile(process_->response, bytes.data(), static_cast<DWORD>(bytes.size()), &size, nullptr) || !size)
            throw std::runtime_error("The NVIDIA frame worker closed its output. See build/vfg-worker.log.");
        bytes = bytes.subspan(size);
    }
}

std::span<std::uint8_t> FrameWorker::inputBuffer(std::uint32_t slot, std::size_t length) {
    if (slot >= sharedInputSlots || length > slotBytes_) return {};
    if (slot && !process_->secondView) {
        // A view must start at an allocation boundary even for unaligned slot strides.
        process_->secondView = static_cast<std::uint8_t*>(MapViewOfFile(process_->inputMapping, FILE_MAP_WRITE, 0,
            static_cast<DWORD>(slotBytes_ - process_->viewOffset), slotBytes_ + process_->viewOffset));
        if (!process_->secondView) return {};
    }
    return {slot ? process_->secondView + process_->viewOffset : process_->pixels, length};
}

std::span<const std::uint8_t> FrameWorker::pixels(std::uint32_t slot, std::size_t length) const {
    return {slot ? process_->secondView + process_->viewOffset : process_->pixels, length};
}

bool FrameWorker::releaseSecondView() {
    if (!process_->secondView || !UnmapViewOfFile(process_->secondView)) return false;
    process_->secondView = nullptr;
    return true;
}

void FrameWorker::write(const FrameRequest& request) {
    DWORD written{};
    if (!WriteFile(process_->request, &request, sizeof(request), &written, nullptr) || written != sizeof(request))
        throw std::runtime_error("The NVIDIA frame worker closed its input.");
}
