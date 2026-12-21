#pragma once

#include <cstdint>

struct VfgTimings {
    float inferenceMs = -1.0f;
    float runMs = -1.0f;
    float syncMs = -1.0f;
};

struct EncodeTimings {
    std::int64_t lockedAt{}, copiedAt{};
    float waitMs{};
};

// Stage totals cover both pictures of an interpolated group.
struct CudaFrameTimings {
    float uploadCudaMs = -1.0f;
    float inputColorCudaMs = -1.0f;
    float outputColorCudaMs{};
    float outputReadyCpuMs{};
    float outputColorCpuMs{};
};

struct EncodeStageTimings {
    float mapMs{}, submitMs{}, lockMs{}, copyMs{}, recycleMs{};
};
