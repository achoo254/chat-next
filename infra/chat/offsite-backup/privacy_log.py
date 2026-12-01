"""Frames of the Knowledge Base privacy log (server/internal/kb/privacy_log.go), read without the key.

A frame is  magic(4) kind(1) seq(8) base(8) prev(32) key(8) size(4) body(size) hash(32), big-endian, where
hash is the SHA-256 of everything before it and prev the hash of the frame before (zero for the first frame
of a chain). Kind 3 starts a new chain after a loss, past every number used before.

  python3 privacy_log.py check <dir>   checks the chain of a log folder and prints its last frame
"""
import glob
import hashlib
import json
import os
import struct
import sys

MAGIC = b"KBP1"
HEADER = 4 + 1 + 8 + 8 + 32 + 8 + 4
MAX_BODY = 8 << 10
ZERO = bytes(32)
KIND_EVENT, KIND_COMMIT, KIND_RESET = 1, 2, 3


class LogError(Exception):
    """Frames that are not one whole chain."""


class Frame:
    __slots__ = ("kind", "seq", "base", "prev", "hash", "raw")

    def __init__(self, kind, seq, base, prev, digest, raw):
        self.kind, self.seq, self.base, self.prev, self.hash, self.raw = kind, seq, base, prev, digest, raw


def parse(data):
    """The whole frames at the start of data, and how many bytes they take; what follows is torn or damaged."""
    frames, good = [], 0
    while good < len(data):
        rest = data[good:]
        if len(rest) < HEADER or rest[:4] != MAGIC:
            break
        kind, seq, base = rest[4], *struct.unpack(">QQ", rest[5:21])
        size = struct.unpack(">I", rest[HEADER - 4:HEADER])[0]
        end = HEADER + size
        if size > MAX_BODY or len(rest) < end + 32:
            break
        digest = hashlib.sha256(rest[:end]).digest()
        if digest != rest[end:end + 32]:
            break
        frames.append(Frame(kind, seq, base, bytes(rest[21:53]), digest, bytes(rest[:end + 32])))
        good += end + 32
    return frames, good


def follows(before, frame):
    """Why frame does not continue the chain ending in before (None for an empty chain), or None."""
    if frame.kind == KIND_RESET:
        if frame.prev != ZERO or (before is not None and frame.seq <= before.seq):
            return f"reset frame {frame.seq} does not start a new chain"
        return None
    if before is None:
        return None if frame.seq == 1 and frame.prev == ZERO else f"the log starts at frame {frame.seq}"
    if frame.seq != before.seq + 1:
        return f"frame {frame.seq} comes after frame {before.seq}"
    if frame.prev != before.hash:
        return f"frame {frame.seq} does not name the hash of frame {before.seq}"
    return None


def read_dir(path):
    """Every frame of a log folder, in order. A torn end of the last file is left out (an append in
    progress or cut by a crash); damage anywhere else, or a broken chain, raises LogError."""
    names = sorted(glob.glob(os.path.join(path, "*.log")))
    frames = []
    for i, name in enumerate(names):
        with open(name, "rb") as f:
            data = f.read()
        found, good = parse(data)
        if good != len(data) and i != len(names) - 1:
            raise LogError(f"{os.path.basename(name)} is damaged at byte {good}")
        for frame in found:
            why = follows(frames[-1] if frames else None, frame)
            if why:
                raise LogError(why)
            frames.append(frame)
    return frames


def check_chain(frames, seq, digest):
    """Checks that frames continue the chain from the frame seq whose hash is digest (seq 0: from nothing)."""
    before = None if seq == 0 else Frame(0, seq, 0, ZERO, digest, b"")
    for frame in frames:
        why = follows(before, frame)
        if why:
            raise LogError(why)
        before = frame


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] != "check":
        sys.exit(__doc__)
    try:
        log = read_dir(sys.argv[2])
    except (LogError, OSError) as error:
        sys.exit(f"privacy log: {error}")
    last = log[-1] if log else None
    print(json.dumps({"frames": len(log), "last_seq": last.seq if last else 0, "last_hash": last.hash.hex() if last else ""}))
