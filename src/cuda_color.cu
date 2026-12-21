using Byte = unsigned char;

__device__ Byte quantize(float value) {
    return static_cast<Byte>(__float2int_rn(fminf(255.0f, fmaxf(0.0f, value))));
}

__device__ float linearLight(float value) {
    const float a = fabsf(value);
    return copysignf(a < .081f ? a / 4.5f : powf((a + .099f) / 1.099f, 1.0f / .45f), value);
}

__device__ float nonlinearLight(float value) {
    const float a = __saturatef(value);
    return a < .018f ? 4.5f * a : 1.099f * powf(a, .45f) - .099f;
}

// Bilinear sampling at luma pixel centers.
__device__ float sampleChroma(const Byte* plane, int x, int y, int width, int height, int step) {
    const int cx = x / 2, cy = y / 2;
    const int nx = min(width / 2 - 1, max(0, cx + (x % 2 ? 1 : -1)));
    const int ny = min(height / 2 - 1, max(0, cy + (y % 2 ? 1 : -1)));
    const int row = width / 2 * step;
    return .75f * (.75f * plane[cy * row + cx * step] + .25f * plane[cy * row + nx * step])
         + .25f * (.75f * plane[ny * row + cx * step] + .25f * plane[ny * row + nx * step]);
}

extern "C" __global__ void inputToRgba(const Byte* input, Byte* output, int pitch, int width, int height,
                                       int layout, int full, int primaries, float kr, float kb) {
    const int x = blockIdx.x * blockDim.x + threadIdx.x;
    const int y = blockIdx.y * blockDim.y + threadIdx.y;
    if (x >= width || y >= height) return;
    auto* destination = reinterpret_cast<uchar4*>(output + y * pitch) + x;
    if (!layout) {
        destination->w = 255;
        return;
    }
    const auto* u = input + width * height;
    const auto* v = layout == 2 ? u + 1 : u + width * height / 4;
    const int step = layout == 2 ? 2 : 1;
    const float luma = (input[y * width + x] - (full ? 0 : 16)) / (full ? 255.0f : 219.0f);
    const float cb = (sampleChroma(u, x, y, width, height, step) - 128.0f) / (full ? 255.0f : 224.0f);
    const float cr = (sampleChroma(v, x, y, width, height, step) - 128.0f) / (full ? 255.0f : 224.0f);
    float red = luma + 2 * (1 - kr) * cr;
    float blue = luma + 2 * (1 - kb) * cb;
    float green = (luma - red * kr - blue * kb) / (1 - kr - kb);
    if (primaries) {
        const float r = linearLight(red), g = linearLight(green), b = linearLight(blue);
        if (primaries == 1) {
            red = nonlinearLight(.939542064f * r + .050181357f * g + .010276579f * b);
            green = nonlinearLight(.017772223f * r + .965792862f * g + .016434914f * b);
            blue = nonlinearLight(-.001621600f * r - .004369750f * g + 1.005991350f * b);
        } else {
            red = nonlinearLight(1.044043209f * r - .044043209f * g);
            green = nonlinearLight(g);
            blue = nonlinearLight(.011793378f * g + .988206622f * b);
        }
    }
    *destination = make_uchar4(quantize(red * 255), quantize(green * 255), quantize(blue * 255), 255);
}

__device__ float y709(uchar4 p) { return .2126f * p.x + .7152f * p.y + .0722f * p.z; }

extern "C" __global__ void rgbaToNv12(const Byte* input, int rgbPitch, Byte* output, int pitch,
                                       int width, int height) {
    const int x = 2 * (blockIdx.x * blockDim.x + threadIdx.x);
    const int y = 2 * (blockIdx.y * blockDim.y + threadIdx.y);
    if (x >= width || y >= height) return;
    const auto* top = reinterpret_cast<const uchar4*>(input + y * rgbPitch);
    const auto* bottom = reinterpret_cast<const uchar4*>(input + (y + 1) * rgbPitch);
    const auto a = top[x], b = top[x + 1], c = bottom[x], d = bottom[x + 1];
    output[y * pitch + x] = quantize(y709(a));
    output[y * pitch + x + 1] = quantize(y709(b));
    output[(y + 1) * pitch + x] = quantize(y709(c));
    output[(y + 1) * pitch + x + 1] = quantize(y709(d));

    // MPEG-2 left siting: horizontal [1, 2, 1] centered at x, vertical average across rows.
    const auto e = top[max(0, x - 1)], f = bottom[max(0, x - 1)];
    const float red = (2 * (a.x + c.x) + b.x + d.x + e.x + f.x) / 8.0f;
    const float green = (2 * (a.y + c.y) + b.y + d.y + e.y + f.y) / 8.0f;
    const float blue = (2 * (a.z + c.z) + b.z + d.z + e.z + f.z) / 8.0f;
    const float luma = .2126f * red + .7152f * green + .0722f * blue;
    auto* uv = output + (height + y / 2) * pitch + x;
    uv[0] = quantize(128 + (blue - luma) / (2 * (1 - .0722f)));
    uv[1] = quantize(128 + (red - luma) / (2 * (1 - .2126f)));
}
