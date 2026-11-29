#pragma once

#include "nvidia.h"

struct SharedNv12Timings {
    double decodeWaitMs;
    double readyToReadableMs;
    double readableToOutputMs;
    float modelMs;
    bool midpoint;
};

class SharedNv12Sender {
public:
    SharedNv12Sender(ID3D11Device* device, ID3D11DeviceContext* context, ID3D11Texture2D* decoderTexture,
                    const NvidiaOptions& options, VideoMatrix matrix, bool fullRange, bool verify);
    ~SharedNv12Sender();
    SharedNv12Timings Send(ID3D11Texture2D* decoded, UINT slice, bool interpolate);
    void Finish();

private:
    struct State;
    std::unique_ptr<State> state_;
};

int RunSharedNv12Worker(const wchar_t* requestHandle, const wchar_t* replyHandle, const wchar_t* sdkDir);
