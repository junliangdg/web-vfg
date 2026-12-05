#include "frame_mp4.h"

#include <algorithm>
#include <format>
#include <stdexcept>
#include <string_view>

namespace {
class Boxes {
public:
    void number(std::uint64_t value, unsigned bytes = 4) {
        while (bytes) data.push_back(static_cast<std::uint8_t>(value >> (8 * --bytes)));
    }
    void zeros(std::size_t count) { data.resize(data.size() + count); }
    void text(std::string_view text) { data.insert(data.end(), text.begin(), text.end()); }
    void bytes(std::span<const std::uint8_t> bytes) { data.insert(data.end(), bytes.begin(), bytes.end()); }
    void replaceWord(std::size_t offset, std::uint32_t value) {
        for (unsigned byte = 0; byte < 4; ++byte) data[offset + byte] = static_cast<std::uint8_t>(value >> (24 - 8 * byte));
    }
    template<class Body>
    void box(std::string_view type, Body body) {
        const auto start = data.size();
        number(0);
        text(type);
        body();
        replaceWord(start, static_cast<std::uint32_t>(data.size() - start));
    }
    template<class Body>
    void full(std::string_view type, std::uint32_t flags, Body body) {
        box(type, [&] { number(flags); body(); });
    }
    void matrix() {
        for (const auto value : {65536, 0, 0, 0, 65536, 0, 0, 0, 0x40000000}) number(value);
    }
    FrameBytes data;
};

template<class Receive>
void annexB(std::span<const std::uint8_t> data, Receive receive) {
    constexpr std::array<std::uint8_t, 3> start{0, 0, 1};
    auto marker = std::search(data.begin(), data.end(), start.begin(), start.end());
    while (marker != data.end()) {
        const auto begin = marker + start.size();
        marker = std::search(begin, data.end(), start.begin(), start.end());
        auto end = marker;
        while (end != begin && end[-1] == 0) --end;
        if (end - begin >= 2) receive((begin[0] >> 1) & 63, std::span(begin, end));
    }
}

FrameBytes configuration(std::span<const std::uint8_t> sequence, std::string& mime) {
    std::array<std::span<const std::uint8_t>, 3> sets{};
    annexB(sequence, [&](int kind, auto nal) {
        if (kind >= 32 && kind <= 34) sets[kind - 32] = nal;
    });
    if (std::ranges::any_of(sets, [](auto nal) { return nal.empty(); })) {
        throw std::runtime_error("NVENC did not return HEVC VPS, SPS and PPS.");
    }
    FrameBytes sps;
    unsigned zeroBytes = 0;
    for (auto byte : sets[1].subspan(2)) {
        if (zeroBytes == 2 && byte == 3) {
            zeroBytes = 0;
            continue;
        }
        sps.push_back(byte);
        zeroBytes = byte == 0 ? zeroBytes + 1 : 0;
    }
    if (sps.size() < 13 || (sps[1] & 31) != 1) {
        throw std::runtime_error("NVENC did not produce the HEVC Main profile.");
    }
    const auto profile = std::span(sps).subspan(1, 12);
    std::uint32_t compatibility = 0;
    for (unsigned bit = 0; bit < 32; ++bit) {
        compatibility |= static_cast<std::uint32_t>((profile[1 + bit / 8] >> (7 - bit % 8)) & 1) << bit;
    }
    mime = std::format("video/mp4; codecs=\"hvc1.1.{:X}.{}{}", compatibility, profile[0] & 32 ? 'H' : 'L', profile[11]);
    auto constraints = profile.subspan(5, 6);
    while (!constraints.empty() && constraints.back() == 0) constraints = constraints.first(constraints.size() - 1);
    for (auto byte : constraints) mime += std::format(".{:02X}", byte);
    mime += '"';

    Boxes hvcc;
    hvcc.number(1, 1);
    hvcc.bytes(profile);
    constexpr std::array<std::uint8_t, 9> fields{0xF0, 0, 0xFC, 0xFD, 0xF8, 0xF8, 0, 0, 0};
    hvcc.bytes(std::span(fields).first(8));
    hvcc.number(((((sps[0] >> 1) & 7) + 1) << 3) | ((sps[0] & 1) << 2) | 3, 1);
    hvcc.number(sets.size(), 1);
    for (unsigned index = 0; index < sets.size(); ++index) {
        hvcc.number(0x80 | (32 + index), 1);
        hvcc.number(1, 2);
        hvcc.number(sets[index].size(), 2);
        hvcc.bytes(sets[index]);
    }
    return std::move(hvcc.data);
}
}

FrameMp4::FrameMp4(unsigned width, unsigned height, std::span<const std::uint8_t> sequence) {
    const auto hvcc = configuration(sequence, mime);
    Boxes mp4;
    mp4.box("ftyp", [&] { mp4.text("iso6"); mp4.number(1); mp4.text("iso6mp41hvc1"); });
    mp4.box("moov", [&] {
        mp4.full("mvhd", 0, [&] {
            mp4.zeros(8); mp4.number(timescale); mp4.number(0); mp4.number(65536);
            mp4.number(256, 2); mp4.zeros(10); mp4.matrix(); mp4.zeros(24); mp4.number(2);
        });
        mp4.box("trak", [&] {
            mp4.full("tkhd", 7, [&] {
                mp4.zeros(8); mp4.number(1); mp4.zeros(24); mp4.matrix();
                mp4.number(width << 16); mp4.number(height << 16);
            });
            mp4.box("mdia", [&] {
                mp4.full("mdhd", 0, [&] {
                    mp4.zeros(8); mp4.number(timescale); mp4.number(0); mp4.number(0x55C4, 2); mp4.zeros(2);
                });
                mp4.full("hdlr", 0, [&] {
                    mp4.number(0); mp4.text("vide"); mp4.zeros(12); mp4.text("VideoHandler"); mp4.zeros(1);
                });
                mp4.box("minf", [&] {
                    mp4.full("vmhd", 1, [&] { mp4.zeros(8); });
                    mp4.box("dinf", [&] {
                        mp4.full("dref", 0, [&] { mp4.number(1); mp4.full("url ", 1, [] {}); });
                    });
                    mp4.box("stbl", [&] {
                        mp4.full("stsd", 0, [&] {
                            mp4.number(1);
                            mp4.box("hvc1", [&] {
                                mp4.zeros(6); mp4.number(1, 2); mp4.zeros(16);
                                mp4.number(width, 2); mp4.number(height, 2);
                                mp4.number(72 << 16); mp4.number(72 << 16); mp4.zeros(4);
                                mp4.number(1, 2); mp4.zeros(32); mp4.number(24, 2); mp4.number(0xFFFF, 2);
                                mp4.box("hvcC", [&] { mp4.bytes(hvcc); });
                                mp4.box("colr", [&] {
                                    mp4.text("nclx"); mp4.number(1, 2); mp4.number(1, 2);
                                    mp4.number(1, 2); mp4.number(128, 1);
                                });
                            });
                        });
                        for (const auto box : {"stts", "stsc", "stsz", "stco"}) {
                            mp4.full(box, 0, [&] { mp4.zeros(std::string_view(box) == "stsz" ? 8 : 4); });
                        }
                    });
                });
            });
        });
        mp4.box("mvex", [&] {
            mp4.full("trex", 0, [&] { mp4.number(1); mp4.number(1); mp4.zeros(12); });
        });
    });
    initialization = std::move(mp4.data);
}

FrameBytes FrameMp4::fragment(std::span<const std::span<const std::uint8_t>> frames, std::uint32_t duration,
                              std::size_t prefixBytes) {
    Boxes mp4;
    auto capacity = prefixBytes + 96 + frames.size() * 12;
    for (const auto& frame : frames) capacity += frame.size();
    mp4.data.reserve(capacity);
    mp4.data.resize(prefixBytes);
    std::size_t dataOffset{}, entryOffset{};
    mp4.box("moof", [&] {
        mp4.full("mfhd", 0, [&] { mp4.number(++number_); });
        mp4.box("traf", [&] {
            mp4.full("tfhd", 0x020000, [&] { mp4.number(1); });
            mp4.full("tfdt", 0x01000000, [&] { mp4.number(time_, 8); });
            mp4.full("trun", 0x701, [&] {
                mp4.number(frames.size()); dataOffset = mp4.data.size(); mp4.number(0);
                entryOffset = mp4.data.size();
                mp4.zeros(frames.size() * 12);
            });
        });
    });
    mp4.replaceWord(dataOffset, static_cast<std::uint32_t>(mp4.data.size() - prefixBytes + 8));
    mp4.box("mdat", [&] {
        for (const auto& frame : frames) {
            const auto start = mp4.data.size();
            bool key = false;
            annexB(frame, [&](int kind, auto nal) {
                if (kind >= 32 && kind <= 34) return;
                key = key || (kind >= 16 && kind <= 23);
                mp4.number(nal.size());
                mp4.bytes(nal);
            });
            if (mp4.data.size() == start) throw std::runtime_error("Empty HEVC access unit.");
            mp4.replaceWord(entryOffset, duration);
            mp4.replaceWord(entryOffset + 4, static_cast<std::uint32_t>(mp4.data.size() - start));
            mp4.replaceWord(entryOffset + 8, key ? 0x02000000 : 0x01010000);
            entryOffset += 12;
        }
    });
    time_ += duration * frames.size();
    return std::move(mp4.data);
}
