#include "snapshot.h"

#include <d3d11.h>
#include <DirectXPackedVector.h>

#include <algorithm>
#include <cmath>
#include <fstream>
#include <iomanip>
#include <sstream>
#include <stdexcept>

namespace {
struct DdsHeader {
    std::uint32_t size = 124;
    std::uint32_t flags = 0x100f;
    std::uint32_t height{};
    std::uint32_t width{};
    std::uint32_t pitch{};
    std::uint32_t depth{};
    std::uint32_t mipLevels{};
    std::uint32_t reserved[11]{};
    std::uint32_t pixelFormatSize = 32;
    std::uint32_t pixelFormatFlags = 4;
    std::uint32_t fourCc = 0x30315844;
    std::uint32_t masks[5]{};
    std::uint32_t caps = 0x1000;
    std::uint32_t extraCaps[4]{};
};

struct DdsDx10Header {
    std::uint32_t format = DXGI_FORMAT_R16G16B16A16_FLOAT;
    std::uint32_t dimension = D3D11_RESOURCE_DIMENSION_TEXTURE2D;
    std::uint32_t misc{};
    std::uint32_t arraySize = 1;
    std::uint32_t alphaMode{};
};

static_assert(sizeof(DdsHeader) == 124);
static_assert(sizeof(DdsDx10Header) == 20);

constexpr std::size_t channels = 4;

float Luminance(float red, float green, float blue) {
    return 0.2126f * red + 0.7152f * green + 0.0722f * blue;
}
}

void WriteDds(const std::filesystem::path& path, const Snapshot& snapshot) {
    DdsHeader header;
    header.width = snapshot.width;
    header.height = snapshot.height;
    header.pitch = snapshot.width * 8;
    constexpr std::uint32_t magic = 0x20534444;
    constexpr DdsDx10Header extension;
    std::ofstream output(path, std::ios::binary | std::ios::trunc);
    output.exceptions(std::ios::badbit | std::ios::failbit);
    output.write(reinterpret_cast<const char*>(&magic), sizeof(magic));
    output.write(reinterpret_cast<const char*>(&header), sizeof(header));
    output.write(reinterpret_cast<const char*>(&extension), sizeof(extension));
    output.write(reinterpret_cast<const char*>(snapshot.pixels.data()),
                 static_cast<std::streamsize>(snapshot.pixels.size() * sizeof(std::uint16_t)));
    output.close();
}

std::string DescribePixels(const Snapshot& snapshot, const Snapshot* reference) {
    using DirectX::PackedVector::XMConvertHalfToFloat;
    const bool comparable = reference && reference->width == snapshot.width && reference->height == snapshot.height;
    const auto pixelCount = snapshot.pixels.size() / channels;
    std::size_t brightCount = 0;
    std::size_t changedCount = 0;
    std::size_t comparedCount = 0;
    double differenceSum = 0;
    std::vector<float> luminance;
    luminance.reserve(pixelCount);

    for (std::size_t offset = 0; offset < snapshot.pixels.size(); offset += channels) {
        const float red = XMConvertHalfToFloat(snapshot.pixels[offset]);
        const float green = XMConvertHalfToFloat(snapshot.pixels[offset + 1]);
        const float blue = XMConvertHalfToFloat(snapshot.pixels[offset + 2]);
        const float luma = Luminance(red, green, blue);
        if (!std::isfinite(luma)) {
            continue;
        }
        luminance.push_back(luma);
        brightCount += luma > 1.0f;

        if (comparable) {
            const float redDiff = std::abs(red - XMConvertHalfToFloat(reference->pixels[offset]));
            const float greenDiff = std::abs(green - XMConvertHalfToFloat(reference->pixels[offset + 1]));
            const float blueDiff = std::abs(blue - XMConvertHalfToFloat(reference->pixels[offset + 2]));
            const float difference = (redDiff + greenDiff + blueDiff) / 3.0f;
            if (std::isfinite(difference)) {
                differenceSum += difference;
                ++comparedCount;
                changedCount += std::max({redDiff, greenDiff, blueDiff}) > 0.01f;
            }
        }
    }

    if (luminance.empty()) {
        return "No finite RGB pixels";
    }
    const auto percentileIndex = (luminance.size() - 1) * 999 / 1000;
    const auto percentile = luminance.begin() + static_cast<std::ptrdiff_t>(percentileIndex);
    std::nth_element(luminance.begin(), percentile, luminance.end());
    const auto peak = *std::max_element(luminance.begin(), luminance.end());
    std::ostringstream result;
    result << std::fixed << std::setprecision(4) << "linear scRGB Y: p99.9=" << *percentile << ", peak=" << peak
           << ", Y > 1: " << 100.0 * static_cast<double>(brightCount) / static_cast<double>(luminance.size()) << "%";
    if (comparedCount != 0) {
        result << "; vs reference: mean RGB abs diff=" << differenceSum / static_cast<double>(comparedCount)
               << ", max-channel diff > 0.01: " << 100.0 * static_cast<double>(changedCount) / static_cast<double>(comparedCount) << "%";
    } else if (reference) {
        result << "; no pixel comparison (different dimensions or no finite pixel pairs)";
    }
    return result.str();
}
