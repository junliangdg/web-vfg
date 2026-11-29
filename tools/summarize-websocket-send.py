import argparse
import bisect
import json
from collections import Counter, defaultdict
from pathlib import Path


def source(event):
    return event["pid"], event["tid"], event["id2"]["local"]


def params(event):
    return event.get("args", {}).get("params", {})


def stats(values):
    ordered = sorted(values)
    return [round(ordered[int((len(ordered) - 1) * quantile)] / 1000, 3) for quantile in (0.5, 0.95, 0.99)]


def wire_size(header):
    if not header["masked"] or header["reserved1"]:
        raise ValueError("Expected uncompressed client WebSocket fragments")
    size = header["payload_length"]
    return size + (6 if size < 126 else 8 if size < 65536 else 14)


def framings(events, target_bytes):
    headers_by_source, writes_by_source = defaultdict(list), defaultdict(list)
    for event in events:
        if event.get("cat") != "netlog":
            continue
        if event.get("name") == "WEBSOCKET_SENT_FRAME_HEADER" and "payload_length" in params(event):
            headers_by_source[source(event)].append(event)
        elif event.get("name") == "SOCKET_BYTES_SENT" and "byte_count" in params(event):
            writes_by_source[source(event)].append(event)

    def contains_frame(headers):
        size = 0
        for header in sorted(headers, key=lambda event: event["ts"]):
            data = params(header)
            if data["opcode"] == 2:
                size = data["payload_length"]
            elif data["opcode"] == 0 and size:
                size += data["payload_length"]
            else:
                continue
            if data["final"]:
                if size == target_bytes:
                    return True
                size = 0
        return False

    streams = [(key, sorted(headers, key=lambda event: event["ts"])) for key, headers in headers_by_source.items()
               if contains_frame(headers)]
    if len(streams) != 1:
        raise ValueError(f"Expected exactly one WebSocket stream carrying {target_bytes}-byte messages, found {len(streams)}")
    stream, headers = streams[0]
    candidates = []
    for key, writes in writes_by_source.items():
        if key[:2] != stream[:2]:
            continue
        writes.sort(key=lambda event: event["ts"])
        stamps = [write["ts"] for write in writes]
        offset = bisect.bisect_left(stamps, headers[0]["ts"])
        for start in range(max(0, offset - 1), min(len(writes), offset + 2)):
            matched = writes[start:start + len(headers)]
            if len(matched) == len(headers) and all(
                params(write)["byte_count"] == wire_size(params(header)) and write["ts"] >= header["ts"]
                and (index + 1 == len(headers) or write["ts"] <= headers[index + 1]["ts"])
                for index, (header, write) in enumerate(zip(headers, matched))
            ):
                candidates.append(matched)
                break
    if len(candidates) != 1:
        raise ValueError("Could not uniquely match a serialized one-write-per-fragment socket stream")
    return stream[:2], zip(headers, candidates[0])


def watcher_tag(event):
    return event.get("args", {}).get("chrome_mojo_event_info", {}).get("watcher_notify_interface_tag", "").replace("\\", "/")


def summarize(events, target_bytes):
    thread, fragments = framings(events, target_bytes)
    watchers = sorted((row["ts"], row["ts"] + row.get("dur", 0)) for row in events
                      if (row.get("pid"), row.get("tid")) == thread and row.get("name") == "SimpleWatcher::OnHandleReady"
                      and watcher_tag(row) == "services/network/websocket.cc")
    watcher_starts = [span[0] for span in watchers]
    counts = Counter()
    pending, totals = [], []
    for header, write in fragments:
        data = params(header)
        if data["opcode"] == 2:
            pending = []
        elif data["opcode"] != 0 or not pending:
            continue
        header_at = header["ts"]
        index = bisect.bisect_right(watcher_starts, header_at) - 1
        watcher = watchers[index] if index >= 0 and watchers[index][1] >= header_at else None
        pending.append((data["payload_length"], header_at, write["ts"], watcher))
        if not data["final"]:
            continue
        if sum(row[0] for row in pending) != target_bytes:
            pending = []
            continue

        measurements = dict(header_to_last_write=pending[-1][2] - pending[0][1],
                            header_to_write_sum=sum(row[2] - row[1] for row in pending),
                            write_to_watcher_sum=0, watcher_to_next_header_sum=0, unclassified_gap_sum=0,
                            write_to_next_header_sum=0)
        counts["fragments"] += len(pending)
        counts["writes_within_header_watcher"] += sum(watcher is not None and written <= watcher[1]
                                                     for _, _, written, watcher in pending)
        for previous, current in zip(pending, pending[1:]):
            _, header_at, _, watcher = current
            last_write = previous[2]
            measurements["write_to_next_header_sum"] += header_at - last_write
            counts["inter_fragment_gaps"] += 1
            if watcher is None:
                measurements["unclassified_gap_sum"] += header_at - last_write
                continue
            counts["watcher_tagged_gaps"] += 1
            boundary = max(last_write, watcher[0])
            measurements["write_to_watcher_sum"] += boundary - last_write
            measurements["watcher_to_next_header_sum"] += header_at - boundary
        if measurements["header_to_write_sum"] + measurements["write_to_next_header_sum"] != measurements["header_to_last_write"]:
            raise ValueError("WebSocket fragment timing does not cover the whole message")
        totals.append(measurements)
        pending = []

    print(f"Chrome network pid/thread {thread}, {len(totals)} complete messages, {dict(counts)}")
    if not totals:
        raise ValueError("No complete frames matched")
    for key in totals[0]:
        print(key, stats(row[key] for row in totals), "ms (P50 / P95 / P99)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Split stock Chrome WebSocket sends using netlog,toplevel CDP trace events.")
    parser.add_argument("trace", type=Path)
    parser.add_argument("--message-bytes", type=int, default=3110412)
    args = parser.parse_args()
    summarize(json.loads(args.trace.read_bytes())["traceEvents"], args.message_bytes)
