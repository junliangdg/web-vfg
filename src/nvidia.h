#pragma once

#include <d3d11.h>
#include <cstddef>
#include <filesystem>
#include <memory>

enum class VfgQuality : unsigned { low, medium };

struct NvidiaOptions {
    std::filesystem::path vfxDir;
    std::filesystem::path rtxDir;
    std::filesystem::path logDir;
    UINT inputWidth = 1920;
    UINT inputHeight = 1080;
    UINT outputWidth = 2560;
    UINT outputHeight = 1440;
    float sdrWhite = 80.0f;
    bool vsr = true;
    bool hdr = true;
    bool packedHdr = false; // Web worker can consume BT.2020 PQ directly.
    bool measureVfg = false;
    VfgQuality vfgQuality = VfgQuality::medium;
};

enum class FramePair { duplicate, anchor, midpointAndAnchor };
enum class VideoMatrix { bt601, bt709 };

struct VfgTimings {
    float inputInteropMs = -1.0f;
    float inferenceMs = -1.0f;
    float midpointInteropMs = -1.0f;
};

class NvidiaPipeline {
public:
    NvidiaPipeline(ID3D11Device* device, ID3D11DeviceContext* context, const NvidiaOptions& options);
    ~NvidiaPipeline();

    void Reset();
    FramePair Push(ID3D11ShaderResourceView* source, bool interpolate);
    FramePair PushRgb(ID3D11ShaderResourceView* source, bool interpolate);
    FramePair PushNv12(ID3D11Texture2D* source, UINT subresource, UINT left, UINT top,
                       VideoMatrix matrix, bool fullRange, bool interpolate);
    FramePair PushI420(ID3D11ShaderResourceView* y, ID3D11ShaderResourceView* u, ID3D11ShaderResourceView* v);
    void FinishAnchor(ID3D11Texture2D* output);
    void FinishMidpoint(ID3D11Texture2D* output);
    ID3D11ShaderResourceView* SdrFrame(bool midpoint) const;
    void MeasureVfg(bool enabled);
    VfgTimings LastVfgTimings() const;
    void ReadPackedHdr(std::byte* anchor, std::byte* midpoint);

private:
    struct State;
    std::unique_ptr<State> state_;
};
