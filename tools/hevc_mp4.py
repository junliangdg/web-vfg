"""Minimal fragmented MP4 writer for an NVENC HEVC Main stream without B frames."""

import re
import struct


TIMESCALE = 90000
MATRIX = struct.pack(">9I", 65536, 0, 0, 0, 65536, 0, 0, 0, 0x40000000)
START_CODE = re.compile(b"\x00\x00(?:\x00)?\x01")


def box(kind, *parts):
    return struct.pack(">I4s", 8 + sum(map(len, parts)), kind) + b"".join(parts)


def full(kind, flags, *parts):
    return box(kind, struct.pack(">I", flags), *parts)


def units(annex_b):
    for nal in START_CODE.split(annex_b)[1:]:
        nal = nal.rstrip(b"\x00")
        if len(nal) >= 2:
            yield (nal[0] >> 1) & 63, nal


def configuration(sequence):
    sets = {kind: nal for kind, nal in units(sequence) if 32 <= kind <= 34}
    if set(sets) != {32, 33, 34}:
        raise ValueError("NVENC did not return HEVC VPS, SPS and PPS.")
    sps = sets[33][2:].replace(b"\x00\x00\x03", b"\x00\x00")
    profile = sps[1:13]
    if len(profile) != 12 or (profile[0] & 31) != 1:
        raise ValueError("NVENC did not produce the HEVC Main profile.")
    compat = int(f"{int.from_bytes(profile[1:5], 'big'):032b}"[::-1], 2)
    tier = "H" if profile[0] & 32 else "L"
    constraints = "".join(f".{value:02X}" for value in profile[5:11].rstrip(b"\x00"))
    mime = f'video/mp4; codecs="hvc1.1.{compat:X}.{tier}{profile[-1]}{constraints}"'
    temporal = ((((sps[0] >> 1) & 7) + 1) << 3) | ((sps[0] & 1) << 2) | 3
    arrays = b"".join(struct.pack(">BHH", 0x80 | kind, 1, len(sets[kind])) + sets[kind] for kind in (32, 33, 34))
    hvcc = b"\x01" + profile + bytes((0xF0, 0, 0xFC, 0xFD, 0xF8, 0xF8, 0, 0, temporal, 3)) + arrays
    return mime, hvcc


class HevcMp4:
    def __init__(self, width, height, sequence):
        self.mime, hvcc = configuration(sequence)
        visual = struct.pack(">6xH16xHHII4xH32xHh", 1, width, height, 65536 * 72, 65536 * 72, 1, 24, -1)
        color = box(b"colr", struct.pack(">4sHHHB", b"nclx", 1, 1, 1, 128))
        entry = box(b"hvc1", visual, box(b"hvcC", hvcc), color)
        stbl = box(b"stbl", full(b"stsd", 0, struct.pack(">I", 1), entry), full(b"stts", 0, bytes(4)),
                   full(b"stsc", 0, bytes(4)), full(b"stsz", 0, bytes(8)), full(b"stco", 0, bytes(4)))
        dinf = box(b"dinf", full(b"dref", 0, struct.pack(">I", 1), full(b"url ", 1)))
        minf = box(b"minf", full(b"vmhd", 1, bytes(8)), dinf, stbl)
        mdhd = full(b"mdhd", 0, struct.pack(">IIIIHH", 0, 0, TIMESCALE, 0, 0x55C4, 0))
        hdlr = full(b"hdlr", 0, struct.pack(">I4s12x", 0, b"vide"), b"VideoHandler\x00")
        tkhd = full(b"tkhd", 7, struct.pack(">IIIII16x", 0, 0, 1, 0, 0), MATRIX,
                    struct.pack(">II", width << 16, height << 16))
        trak = box(b"trak", tkhd, box(b"mdia", mdhd, hdlr, minf))
        mvhd = full(b"mvhd", 0, struct.pack(">IIIIIH10x", 0, 0, TIMESCALE, 0, 65536, 256), MATRIX,
                    bytes(24), struct.pack(">I", 2))
        mvex = box(b"mvex", full(b"trex", 0, struct.pack(">IIIII", 1, 1, 0, 0, 0)))
        self.init = box(b"ftyp", b"iso6\x00\x00\x00\x01iso6mp41hvc1") + box(b"moov", mvhd, trak, mvex)
        self.number = 0
        self.time = 0

    def fragment(self, frames, duration):
        samples = []
        entries = []
        for frame in frames:
            nals = list(units(frame))
            sample = b"".join(struct.pack(">I", len(nal)) + nal for kind, nal in nals if not 32 <= kind <= 34)
            if not sample:
                raise ValueError("Empty HEVC access unit.")
            key = any(16 <= kind <= 23 for kind, _ in nals)
            samples.append(sample)
            entries.append(struct.pack(">III", duration, len(sample), 0x02000000 if key else 0x01010000))
        self.number += 1
        mfhd = full(b"mfhd", 0, struct.pack(">I", self.number))
        tfhd = full(b"tfhd", 0x020000, struct.pack(">I", 1))
        tfdt = full(b"tfdt", 0x01000000, struct.pack(">Q", self.time))
        self.time += duration * len(frames)
        # Sizes including the headers for moof, traf and trun, and the following mdat.
        offset = 8 + len(mfhd) + 8 + len(tfhd) + len(tfdt) + 20 + sum(map(len, entries)) + 8
        trun = full(b"trun", 0x701, struct.pack(">Ii", len(entries), offset), *entries)
        return box(b"moof", mfhd, box(b"traf", tfhd, tfdt, trun)) + box(b"mdat", *samples)
