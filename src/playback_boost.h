#pragma once

#include <d3d11.h>
#include <windows.h>

#include <atomic>
#include <bit>
#include <mutex>

// Optional device-local NVAPI request. Only this worker owns the D3D device.
class PlaybackBoost {
public:
    explicit PlaybackBoost(ID3D11Device* device) : device_(device) {
        wchar_t disabled[2]{};
        if (GetEnvironmentVariableW(L"WEBVFG_DISABLE_GPU_BOOST", disabled, 2) == 1 && disabled[0] == L'1') return;
        module_ = LoadLibraryExW(L"nvapi64.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!module_) return;
        // NVIDIA nvapi_interface.h: Initialize, Unload and D3D_SetSleepMode.
        const auto query = std::bit_cast<void* (*)(unsigned)>(GetProcAddress(module_, "nvapi_QueryInterface"));
        if (!query) return;
        const auto initialize = std::bit_cast<int (*)()>(query(0x0150e828));
        const auto unload = std::bit_cast<int (*)()>(query(0xd22bdd7e));
        if (!initialize || !unload || initialize() != 0) return;
        unload_ = unload;
        setMode_ = std::bit_cast<decltype(setMode_)>(query(0xac1ca9e0));
        if (setMode_) timer_ = CreateThreadpoolTimer(updateMode, this, nullptr);
    }

    ~PlaybackBoost() {
        if (timer_) {
            SetThreadpoolTimer(timer_, nullptr, 0, 0);
            WaitForThreadpoolTimerCallbacks(timer_, TRUE);
            CloseThreadpoolTimer(timer_);
            if (active_) request(false);
        }
        if (unload_) unload_();
        if (module_) FreeLibrary(module_);
    }

    bool onPair() {
        if (!timer_) return false;
        const auto now = GetTickCount64();
        const auto last = lastPair_.exchange(now);
        if (!last || now - last >= 1000) {
            // Never wait for a power transition on the frame thread. The pipe may block while paused.
            FILETIME immediate{};
            SetThreadpoolTimer(timer_, &immediate, 1000, 0);
        }
        return active_;
    }

    void disable() {
        lastPair_ = 0;
        if (!timer_) return;
        FILETIME immediate{};
        SetThreadpoolTimer(timer_, &immediate, 1000, 0);
    }

private:
    // ABI of NV_SET_SLEEP_MODE_PARAMS_V1 from NVIDIA nvapi.h. No pacing or frame rate cap.
    struct SleepParams {
        unsigned version;
        unsigned char lowLatencyMode, lowLatencyBoost;
        unsigned minimumIntervalUs;
        unsigned char useMarkers, useMinQueueTime, reserved[30];
    };
    static_assert(sizeof(SleepParams) == 44);

    static bool onAcPower() {
        SYSTEM_POWER_STATUS power{};
        return GetSystemPowerStatus(&power) && power.ACLineStatus == 1;
    }

    bool request(bool enable) {
        SleepParams params{};
        params.version = sizeof(params) | (1u << 16);
        params.lowLatencyBoost = enable;
        if (setMode_(device_, &params) != 0) return false;
        active_ = enable;
        return true;
    }

    static void CALLBACK updateMode(PTP_CALLBACK_INSTANCE, void* context, PTP_TIMER) {
        auto& self = *static_cast<PlaybackBoost*>(context);
        const std::lock_guard guard(self.mutex_);
        const auto last = self.lastPair_.load();
        const auto now = GetTickCount64();
        const bool idle = !last || now - last >= 1000;
        if (idle || !onAcPower()) {
            if (self.active_) self.request(false);
        } else if (!self.active_ && now >= self.retryAt_ && !self.request(true)) {
            self.retryAt_ = now + 5000;
        }
    }

    ID3D11Device* device_;
    HMODULE module_{};
    int (*unload_)(){};
    int (*setMode_)(IUnknown*, SleepParams*){};
    PTP_TIMER timer_{};
    std::mutex mutex_;
    ULONGLONG retryAt_{};
    std::atomic<ULONGLONG> lastPair_{};
    std::atomic<bool> active_{};
};
