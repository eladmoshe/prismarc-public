#!/usr/bin/env python3
"""Write bounded, local PrismArc developer traces using Chrome native messaging."""

import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import struct
import sys


MAX_FRAME = 16384
MAX_LOG_BYTES = 512 * 1024
LOG_NAME = "developer-diagnostics.jsonl"
VOCABULARY = Path(__file__).with_name("developer-diagnostics-events.json")
TRACE_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")


def validated_lines(message, events):
    if type(message) is not dict or message.keys() != {"records"}:
        raise ValueError("Invalid envelope")
    records = message["records"]
    if type(records) is not list or not 1 <= len(records) <= 32:
        raise ValueError("Invalid batch")
    lines = []
    for record in records:
        if type(record) is not dict or record.keys() != {"feature", "trace", "event", "at"}:
            raise ValueError("Invalid record")
        if type(record["feature"]) is not str or record["feature"] not in events:
            raise ValueError("Unknown feature")
        if type(record["event"]) is not str or record["event"] not in events[record["feature"]]:
            raise ValueError("Unknown event")
        if type(record["trace"]) is not str or not TRACE_ID.fullmatch(record["trace"]):
            raise ValueError("Invalid trace ID")
        at = record["at"]
        if type(at) is not int or not 0 <= at < 253402300800000:
            raise ValueError("Invalid timestamp")
        seconds, millis = divmod(at, 1000)
        when = datetime.datetime.fromtimestamp(seconds, datetime.timezone.utc)
        stamp = when.strftime("%Y-%m-%dT%H:%M:%S") + f".{millis:03}Z"
        lines.append(json.dumps({"time": stamp, **record}, separators=(",", ":")))
    return ("\n".join(lines) + "\n").encode("ascii")


def private_append_file(path):
    fd = os.open(path, os.O_CREAT | os.O_APPEND | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    return os.fdopen(fd, "ab")


def append_lines(directory, lines):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    active = directory / LOG_NAME
    previous = directory / (LOG_NAME + ".1")
    # Keep the lock on a different inode so it survives rotation.
    with private_append_file(directory / ".developer-diagnostics.lock") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for existing in (active, previous):
            try:
                os.chmod(existing, 0o600, follow_symlinks=False)
            except FileNotFoundError:
                pass
        if active.exists() and active.stat().st_size + len(lines) > MAX_LOG_BYTES:
            active.replace(previous)
        with private_append_file(active) as log:
            log.write(lines)


def read_message(stream):
    header = stream.read(4)
    if not header:
        return None
    if len(header) != 4:
        raise ValueError("Truncated length")
    length = struct.unpack("=I", header)[0]
    if not 0 < length <= MAX_FRAME:
        raise ValueError("Invalid length")
    body = stream.read(length)
    if len(body) != length:
        raise ValueError("Truncated body")
    return body


def reply(ok):
    body = json.dumps({"ok": ok}).encode("ascii")
    sys.stdout.buffer.write(struct.pack("=I", len(body)) + body)
    sys.stdout.buffer.flush()


def main():
    os.umask(0o077)
    events = json.loads(VOCABULARY.read_text(encoding="utf-8"))
    directory = Path.home() / "Library" / "Logs" / "PrismArc"
    while True:
        try:
            body = read_message(sys.stdin.buffer)
        except ValueError:
            reply(False)
            return
        if body is None:
            return
        try:
            lines = validated_lines(json.loads(body), events)
            append_lines(directory, lines)
        except (OSError, UnicodeError, ValueError, RecursionError):
            reply(False)
        else:
            reply(True)


if __name__ == "__main__":
    main()
