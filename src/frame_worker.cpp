#include "frame_limits.h"
#include "frame_worker.h"

#include <bcrypt.h>

#include <chrono>
#include <cstring>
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

template<typename T>
std::span<std::uint8_t> bytes(T& value) {
    return {reinterpret_cast<std::uint8_t*>(&value), sizeof(value)};
}
}

std::string randomHex() {
    std::array<unsigned char, 24> bytes;
    if (BCryptGenRandom(nullptr, bytes.data(), static_cast<ULONG>(bytes.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0)
        throw std::runtime_error("Unable to generate a private frame token.");
    constexpr std::string_view digits = "0123456789abcdef";
    std::string token;
    token.reserve(bytes.size() * 2);
    for (const auto byte : bytes) {
        token.push_back(digits[byte >> 4]);
        token.push_back(digits[byte & 15]);
    }
    return token;
}

FrameWorker::~FrameWorker() {
    reset();
}

bool FrameWorker::running() {
    const std::lock_guard guard(mutex_);
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info{};
    return job_ && !cancelled_ && QueryInformationJobObject(job_, JobObjectBasicAccountingInformation,
        &info, sizeof(info), nullptr) && info.ActiveProcesses > 0;
}

void FrameWorker::cancel() {
    const std::lock_guard guard(mutex_);
    cancelled_ = true;
    if (job_) TerminateJobObject(job_, 1);
}

void FrameWorker::reset() {
    if (pixels_) UnmapViewOfFile(std::exchange(pixels_, nullptr));
    if (bitstream_) UnmapViewOfFile(std::exchange(bitstream_, nullptr));
    const std::lock_guard guard(mutex_);
    if (job_) CloseHandle(std::exchange(job_, nullptr));
    if (request_) CloseHandle(std::exchange(request_, nullptr));
    if (response_) CloseHandle(std::exchange(response_, nullptr));
}

FrameBytes FrameWorker::start(const std::filesystem::path& root, unsigned width, unsigned height) try {
    reset();
    const auto worker = root / L"build/native-player/Release/vfg-frames.exe";
    const auto runtime = root / L"build/sdk-cache/nvvfx/libs";
    const auto token = randomHex();
    const auto mapping = L"Local\\WebVfgFrames-" + std::wstring(token.begin(), token.end());
    auto command = L"\"" + worker.wstring() + L"\" \"" + runtime.wstring() + L"\" "
        + std::to_wstring(width) + L" " + std::to_wstring(height) + L" " + mapping;

    {
        const std::lock_guard guard(mutex_);
        if (cancelled_) throw std::runtime_error("Frame session stopped.");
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
        job_ = job.release();
        request_ = parentInput.release();
        response_ = parentOutput.release();
    }

    std::uint32_t signature{};
    read(bytes(signature));
    if (signature != frameIpcSignature)
        throw std::runtime_error("Incompatible NVIDIA frame worker IPC version.");
    std::array<std::uint32_t, 3> header;
    read(bytes(header));
    if (header[0] != width || header[1] != height || !header[2] || header[2] > 4096)
        throw std::runtime_error("Invalid NVIDIA worker initialization response.");
    FrameBytes sequence(header[2]);
    read(sequence);
    slotBytes_ = static_cast<std::size_t>(width) * height * 4;
    const Handle shared(OpenFileMappingW(FILE_MAP_WRITE, FALSE, mapping.c_str()));
    if (shared.get())
        pixels_ = static_cast<std::uint8_t*>(MapViewOfFile(shared.get(), FILE_MAP_WRITE, 0, 0,
            sharedInputSlots * slotBytes_));
    if (!pixels_) throw std::runtime_error("Unable to open the NVIDIA frame mapping.");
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
        if (!ReadFile(response_, bytes.data(), static_cast<DWORD>(bytes.size()), &size, nullptr) || !size)
            throw std::runtime_error("The NVIDIA frame worker closed its output. See build/vfg-worker.log.");
        bytes = bytes.subspan(size);
    }
}

void FrameWorker::copyPixels(std::uint32_t slot, std::span<const std::uint8_t> pixels) {
    std::memcpy(pixels_ + slot * slotBytes_, pixels.data(), pixels.size());
}

FrameWorker::Result FrameWorker::enhance(const FrameRequest& request, const std::function<void()>& inputConsumed) {
    DWORD written{};
    if (!WriteFile(request_, &request, sizeof(request), &written, nullptr) || written != sizeof(request))
        throw std::runtime_error("The NVIDIA frame worker closed its input.");

    FrameNotice notice;
    read(bytes(notice));
    if (notice.kind != FrameNoticeKind::inputConsumed || notice.group != request.group || notice.slot != request.inputSlot)
        throw std::runtime_error("Invalid NVIDIA input slot release.");
    inputConsumed();

    Result result{};
    const auto* begin = bitstream_ + request.outputSlot * sharedOutputSlotBytes;
    std::size_t offset = 0;
    std::uint32_t index = 0;
    do {
        read(bytes(notice));
        if (notice.kind != FrameNoticeKind::pictureReady || notice.group != request.group || notice.slot != request.outputSlot)
            throw std::runtime_error("Unexpected NVIDIA worker output group or slot.");
        BitstreamDescriptor descriptor;
        read(bytes(descriptor));
        if (descriptor.index != index || !descriptor.count || descriptor.count > maxEncodedFrames ||
            (index && descriptor.count != result.count) ||
            !descriptor.size || descriptor.size > maxRgbaFrameBytes ||
            descriptor.size > sharedOutputSlotBytes - offset)
            throw std::runtime_error("Invalid NVIDIA bitstream descriptor.");
        if (!index) {
            result.count = descriptor.count;
            result.timings = descriptor.timings;
            result.runMs = descriptor.runMs;
            result.syncMs = descriptor.syncMs;
            result.boostRequested = descriptor.boostRequested != 0;
            result.startedAt = descriptor.startedAt;
        }
        MemoryBarrier();
        result.frames[index] = {begin + offset, descriptor.size};
        result.encode[index++] = descriptor.encodeMs;
        offset += descriptor.size;
        if (request.flags & frameProfileFlag) {
            using Clock = std::chrono::steady_clock;
            using Milliseconds = std::chrono::duration<double, std::milli>;
            const auto received = Clock::now().time_since_epoch();
            result.bitstreamRecoveryMs += Milliseconds(received - Clock::duration(descriptor.lockedAt)).count();
            result.bitstreamDeliveryMs += Milliseconds(received - Clock::duration(descriptor.copiedAt)).count();
            result.encodeWaitMs += descriptor.waitMs;
        }
    } while (index < result.count);
    return result;
}
