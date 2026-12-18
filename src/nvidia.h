#pragma once

#include <d3d11.h>
#include <filesystem>
#include <memory>

struct NvidiaOptions {
    std::filesystem::path vfxDir;
    UINT inputWidth;
    UINT inputHeight;
};

enum class FramePair { anchor, midpointAndAnchor };

struct VfgTimings {
    float inputInteropMs = -1.0f;
    float inferenceMs = -1.0f;
    float midpointInteropMs = -1.0f;
    float runMs = -1.0f;
    float syncMs = -1.0f;
    bool boostRequested = false;
};

class NvidiaPipeline {
public:
    NvidiaPipeline(ID3D11Device* device, ID3D11DeviceContext* context, const NvidiaOptions& options);
    ~NvidiaPipeline();

    void reset();
    FramePair pushRgb(ID3D11ShaderResourceView* source);
    FramePair pushNv12(ID3D11Texture2D* source, unsigned color);
    FramePair pushI420(ID3D11ShaderResourceView* y, ID3D11ShaderResourceView* u, ID3D11ShaderResourceView* v, unsigned color);
    ID3D11Texture2D* sdrFrame(bool midpoint) const;
    void measureVfg(bool enabled);
    void setGpuBoost(bool enabled);
    VfgTimings lastVfgTimings() const;

private:
    struct State;
    std::unique_ptr<State> state_;
};
