#pragma once

#include "frame_ipc.h"

#include <d3d11.h>
#include <nvEncodeAPI.h>

#include <chrono>
#include <cstddef>
#include <cstring>
#include <format>
#include <span>
#include <stdexcept>
#include <vector>

class LosslessHevc {
public:
    LosslessHevc() = default;
    LosslessHevc(const LosslessHevc&) = delete;
    LosslessHevc& operator=(const LosslessHevc&) = delete;

    ~LosslessHevc() {
        if (bits_) api_.nvEncDestroyBitstreamBuffer(encoder_, bits_);
        if (resource_) api_.nvEncUnregisterResource(encoder_, resource_);
        if (encoder_) api_.nvEncDestroyEncoder(encoder_);
        if (library_) FreeLibrary(library_);
    }

    void initialize(ID3D11Device* device, ID3D11Texture2D* texture, UINT width, UINT height) {
        library_ = LoadLibraryExW(L"nvEncodeAPI64.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!library_) throw std::runtime_error("NVIDIA NVENC driver library unavailable.");
        using CreateInstance = NVENCSTATUS(NVENCAPI*)(NV_ENCODE_API_FUNCTION_LIST*);
        const auto create = reinterpret_cast<CreateInstance>(GetProcAddress(library_, "NvEncodeAPICreateInstance"));
        if (!create) throw std::runtime_error("NVIDIA NVENC driver API unavailable.");
        api_.version = NV_ENCODE_API_FUNCTION_LIST_VER;
        checkStatus(create(&api_), "Load NVENC API");

        NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS session{};
        session.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
        session.apiVersion = NVENCAPI_VERSION;
        session.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
        session.device = device;
        checkStatus(api_.nvEncOpenEncodeSessionEx(&session, &encoder_), "Open NVENC D3D11 session");

        NV_ENC_CAPS_PARAM caps{};
        caps.version = NV_ENC_CAPS_PARAM_VER;
        caps.capsToQuery = NV_ENC_CAPS_SUPPORT_LOSSLESS_ENCODE;
        int supported{};
        checkStatus(api_.nvEncGetEncodeCaps(encoder_, NV_ENC_CODEC_HEVC_GUID, &caps, &supported), "Query NVENC HEVC lossless support");
        if (!supported) throw std::runtime_error("NVENC HEVC lossless encoding is unavailable.");

        NV_ENC_PRESET_CONFIG preset{};
        preset.version = NV_ENC_PRESET_CONFIG_VER;
        preset.presetCfg.version = NV_ENC_CONFIG_VER;
        checkStatus(api_.nvEncGetEncodePresetConfigEx(encoder_, NV_ENC_CODEC_HEVC_GUID, NV_ENC_PRESET_P4_GUID,
                    NV_ENC_TUNING_INFO_LOSSLESS, &preset), "Get NVENC lossless preset");
        auto& config = preset.presetCfg;
        config.profileGUID = NV_ENC_HEVC_PROFILE_MAIN_GUID;
        // Keep lossless 4K GOPs short enough for Chrome to evict complete groups during playback.
        config.gopLength = width * height >= 3840U * 2160U ? 24 : 60;
        config.frameIntervalP = 1;
        config.rcParams.rateControlMode = NV_ENC_PARAMS_RC_CONSTQP;
        config.rcParams.constQP = {};
        config.rcParams.enableLookahead = 0;
        config.rcParams.enableAQ = 0;
        config.rcParams.enableTemporalAQ = 0;
        auto& hevc = config.encodeCodecConfig.hevcConfig;
        hevc.idrPeriod = config.gopLength;
        hevc.repeatSPSPPS = 1;
        hevc.chromaFormatIDC = 1;
        hevc.inputBitDepth = hevc.outputBitDepth = NV_ENC_BIT_DEPTH_8;
        auto& color = hevc.hevcVUIParameters;
        color.videoSignalTypePresentFlag = color.videoFullRangeFlag = color.colourDescriptionPresentFlag = 1;
        color.videoFormat = NV_ENC_VUI_VIDEO_FORMAT_UNSPECIFIED;
        color.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709;
        color.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709;
        color.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709;

        NV_ENC_INITIALIZE_PARAMS init{};
        init.version = NV_ENC_INITIALIZE_PARAMS_VER;
        init.encodeGUID = NV_ENC_CODEC_HEVC_GUID;
        init.presetGUID = NV_ENC_PRESET_P4_GUID;
        init.tuningInfo = NV_ENC_TUNING_INFO_LOSSLESS;
        init.encodeWidth = init.darWidth = width;
        init.encodeHeight = init.darHeight = height;
        // Let NVENC choose an HEVC level that can carry the 2× output of a 60 FPS source.
        // The MP4 fragment timestamps still follow the actual source cadence.
        init.frameRateNum = 120;
        init.frameRateDen = 1;
        init.enablePTD = 1;
        init.encodeConfig = &config;
        checkStatus(api_.nvEncInitializeEncoder(encoder_, &init), "Initialize NVENC lossless HEVC");

        NV_ENC_REGISTER_RESOURCE reg{};
        reg.version = NV_ENC_REGISTER_RESOURCE_VER;
        reg.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX;
        reg.resourceToRegister = texture;
        reg.width = width;
        reg.height = height;
        reg.bufferFormat = NV_ENC_BUFFER_FORMAT_NV12;
        reg.bufferUsage = NV_ENC_INPUT_IMAGE;
        checkStatus(api_.nvEncRegisterResource(encoder_, &reg), "Register the NV12 GPU texture");
        resource_ = reg.registeredResource;

        NV_ENC_CREATE_BITSTREAM_BUFFER createBits{};
        createBits.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
        checkStatus(api_.nvEncCreateBitstreamBuffer(encoder_, &createBits), "Allocate NVENC bitstream");
        bits_ = createBits.bitstreamBuffer;
    }

    std::vector<std::byte> sequence() {
        std::vector<std::byte> bytes(4096);
        uint32_t size{};
        NV_ENC_SEQUENCE_PARAM_PAYLOAD request{};
        request.version = NV_ENC_SEQUENCE_PARAM_PAYLOAD_VER;
        request.spsppsBuffer = bytes.data();
        request.inBufferSize = static_cast<uint32_t>(bytes.size());
        request.outSPSPPSPayloadSize = &size;
        checkStatus(api_.nvEncGetSequenceParams(encoder_, &request), "Read NVENC HEVC parameter sets");
        bytes.resize(size);
        return bytes;
    }

    std::uint32_t encode(UINT width, UINT height, bool keyframe, std::span<std::byte> destination,
                         BitstreamDescriptor* timing) {
        NV_ENC_MAP_INPUT_RESOURCE map{};
        map.version = NV_ENC_MAP_INPUT_RESOURCE_VER;
        map.registeredResource = resource_;
        checkStatus(api_.nvEncMapInputResource(encoder_, &map), "Map NVENC texture");

        NV_ENC_LOCK_BITSTREAM result{};
        bool locked = false;
        try {
            NV_ENC_PIC_PARAMS pic{};
            pic.version = NV_ENC_PIC_PARAMS_VER;
            pic.inputWidth = width;
            pic.inputHeight = height;
            pic.inputBuffer = map.mappedResource;
            pic.bufferFmt = map.mappedBufferFmt;
            pic.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
            pic.outputBitstream = bits_;
            if (keyframe) pic.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR;
            checkStatus(api_.nvEncEncodePicture(encoder_, &pic), "Encode lossless HEVC frame");

            result.version = NV_ENC_LOCK_BITSTREAM_VER;
            result.outputBitstream = bits_;
            const auto waiting = timing ? Clock::now() : Clock::time_point{};
            checkStatus(api_.nvEncLockBitstream(encoder_, &result), "Read NVENC bitstream");
            locked = true;
            if (timing) {
                const auto lockedAt = Clock::now();
                timing->lockedAt = lockedAt.time_since_epoch().count();
                timing->waitMs = std::chrono::duration<float, std::milli>(lockedAt - waiting).count();
            }

            if (!result.bitstreamSizeInBytes || result.bitstreamSizeInBytes > destination.size())
                throw std::runtime_error("NVENC bitstream exceeds its shared slot.");
            std::memcpy(destination.data(), result.bitstreamBufferPtr, result.bitstreamSizeInBytes);
            if (timing) timing->copiedAt = Clock::now().time_since_epoch().count();
        } catch (...) {
            if (locked) api_.nvEncUnlockBitstream(encoder_, bits_);
            api_.nvEncUnmapInputResource(encoder_, map.mappedResource);
            throw;
        }
        const auto unlocked = api_.nvEncUnlockBitstream(encoder_, bits_);
        const auto unmapped = api_.nvEncUnmapInputResource(encoder_, map.mappedResource);
        checkStatus(unlocked, "Unlock NVENC bitstream");
        checkStatus(unmapped, "Unmap NVENC texture");
        return result.bitstreamSizeInBytes;
    }

private:
    using Clock = std::chrono::steady_clock;

    void checkStatus(NVENCSTATUS status, const char* operation) const {
        if (status == NV_ENC_SUCCESS) return;
        const auto detail = encoder_ ? api_.nvEncGetLastErrorString(encoder_) : nullptr;
        throw std::runtime_error(std::format("{} failed ({}): {}", operation, int(status), detail ? detail : ""));
    }

    HMODULE library_{};
    NV_ENCODE_API_FUNCTION_LIST api_{};
    void* encoder_{};
    NV_ENC_REGISTERED_PTR resource_{};
    NV_ENC_OUTPUT_PTR bits_{};
};
