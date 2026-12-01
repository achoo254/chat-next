#!/usr/bin/env python3
"""Runs on the Mac every 5 minutes: pulls the new frames of the Knowledge Base privacy log over SSH.

The Mac opens the connection; the server has no way in. The Mac sends the last frame it holds (its mark);
the server answers with the frames after it, or with nothing when it does not hold that frame. The Mac
checks, without the key: the bytes and SHA-256 the server announced, that every frame is whole, that the
numbers follow its mark one by one and that every frame names the hash of the one before. Only then are
the frames written to a new file and made durable, the mark moved, and the pull acknowledged. A pull with
nothing new is acknowledged too, so the alert tells "nothing new" from "no pull".

Anything unexpected (the server lost frames the Mac holds, frames missing, out of order, repeated, damaged,
a hash that does not chain, the Mac's own copy damaged) stops the pull: nothing the Mac holds is changed or
removed, what arrived is kept under anomalies/, nothing is acknowledged, and the server is told (alarm).

After a legitimate restore that started a new chain on the server, the owner runs once
  privacy-log-pull.py --accept-reset <seq of the Mac's mark>
which keeps the old copy under chains/ and takes the new chain, whose first frame must be a reset frame
numbered after the old mark.

  PRIVACY_LOG_SSH   the command that reaches the server (default: ssh privacy-log)
  PRIVACY_LOG_DIR   where the copy lives (default: ~/backups/privacy-log)

  mark.json              {seq, hash, files: {name: [size, sha256]}}: the last frame held, and the files
  frames/<seq>.frames    the frames of one pull, from frame <seq>
"""
import argparse
import fcntl
import hashlib
import json
import os
import shlex
import subprocess
import sys
import time

from common import flush_disk, fsync_dir, sha256_file, write_file
from privacy_log import KIND_RESET, LogError, check_chain, parse

COPY = os.environ.get("PRIVACY_LOG_DIR", os.path.expanduser("~/backups/privacy-log"))
SSH = shlex.split(os.environ.get(
    "PRIVACY_LOG_SSH", "ssh -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 privacy-log"))
# A pull carries little: a few hundred bytes per change.
MAX_PULL = 64 << 20
INTEGRITY_EXIT = 3


class PullError(Exception):
    """A pull that failed for a reason that is not about integrity (network, disk): retried next time."""


class Anomaly(Exception):
    """Something that must not happen: stop, keep everything, alarm. local: the Mac's own copy."""

    def __init__(self, text, local=False):
        super().__init__(text)
        self.local = local


def log(text):
    print(f"{time.strftime('%FT%T%z')} {text}", flush=True)


def lock():
    """One pull at a time; the lock ends with the process."""
    handle = open(os.path.join(COPY, "pull.lock"), "w")
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return None
    return handle


def load_mark():
    try:
        with open(os.path.join(COPY, "mark.json")) as f:
            mark = json.load(f)
    except FileNotFoundError:
        return {"seq": 0, "hash": "", "files": {}}
    if not isinstance(mark.get("seq"), int) or not isinstance(mark.get("files"), dict):
        raise Anomaly("mark.json is not readable", local=True)
    return mark


def check_local(mark):
    """The files the mark lists are what was written. A frames file the mark does not list was written by
    a pull cut short before its mark moved: it is set aside, never removed."""
    frames_dir = os.path.join(COPY, "frames")
    for name, (size, digest) in mark["files"].items():
        path = os.path.join(frames_dir, name)
        if not os.path.isfile(path) or os.path.getsize(path) != size or sha256_file(path) != digest:
            raise Anomaly(f"the Mac's copy is damaged: {name}", local=True)
    for name in os.listdir(frames_dir):
        if name.endswith(".frames") and name not in mark["files"]:
            aside = os.path.join(COPY, "unconfirmed")
            os.makedirs(aside, mode=0o700, exist_ok=True)
            os.replace(os.path.join(frames_dir, name), os.path.join(aside, f"{name}.{int(time.time())}"))
            log(f"set aside {name}, written by a pull that did not finish")


def ask(*command, stdout=subprocess.PIPE):
    return subprocess.run([*SSH, *command], stdin=subprocess.DEVNULL, stdout=stdout, stderr=subprocess.PIPE)


def keep_anomaly(reason, data=b""):
    folder = os.path.join(COPY, "anomalies", time.strftime("%Y%m%d-%H%M%S"))
    os.makedirs(folder, mode=0o700, exist_ok=True)
    with open(os.path.join(folder, "received.bin"), "wb") as f:
        f.write(data)
    write_file(os.path.join(folder, "reason.txt"), reason + "\n")
    return folder


def fetch(seq, digest):
    """The announced head and the frames after the mark."""
    proc = ask("since", str(seq), digest or "-")
    if proc.returncode == INTEGRITY_EXIT:
        raise Anomaly(f"the server does not hold the Mac's frame {seq}: {proc.stderr.decode(errors='replace').strip()}")
    if proc.returncode != 0:
        raise PullError(f"since failed ({proc.returncode}): {proc.stderr.decode(errors='replace').strip()}")
    head_line, sep, data = proc.stdout.partition(b"\n")
    try:
        head = json.loads(head_line) if sep else None
    except ValueError:
        head = None
    if not isinstance(head, dict) or not all(k in head for k in ("frames", "bytes", "sha256", "last_seq", "last_hash")):
        raise Anomaly("the answer has no readable head")
    return head, data


def verify(head, data, seq, digest, first_reset_after=None):
    """Checks what arrived against the head and the mark; returns the frames."""
    if head["bytes"] > MAX_PULL or len(data) != head["bytes"]:
        raise Anomaly(f"{len(data)} bytes arrived, {head['bytes']} announced")
    if hashlib.sha256(data).hexdigest() != head["sha256"]:
        raise Anomaly("what arrived differs from its announced SHA-256")
    frames, good = parse(data)
    if good != len(data) or len(frames) != head["frames"]:
        raise Anomaly(f"{len(frames)} whole frames in {good} of {len(data)} bytes, {head['frames']} announced")
    if first_reset_after is not None:
        if not frames or frames[0].kind != KIND_RESET or frames[0].seq <= first_reset_after:
            raise Anomaly(f"the new chain does not start with a reset frame after frame {first_reset_after}")
    try:
        check_chain(frames, seq, bytes.fromhex(digest) if digest else b"")
    except LogError as error:
        raise Anomaly(str(error)) from None
    last_seq, last_hash = (frames[-1].seq, frames[-1].hash.hex()) if frames else (seq, digest or "-")
    if head["last_seq"] != last_seq or head["last_hash"] != last_hash:
        raise Anomaly("the announced last frame is not the last frame that arrived")
    return frames


def store(frames, data, mark):
    """Writes the frames to a new file, durably, then moves the mark."""
    name = f"{frames[0].seq:016d}.frames"
    frames_dir = os.path.join(COPY, "frames")
    path = os.path.join(frames_dir, name)
    if os.path.exists(path) or name in mark["files"]:
        raise Anomaly(f"frame {frames[0].seq} is held already")
    tmp = os.path.join(frames_dir, f".{name}.tmp")
    with open(tmp, "wb") as f:
        os.fchmod(f.fileno(), 0o600)
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    fsync_dir(frames_dir)
    flush_disk(path)
    files = {**mark["files"], name: [len(data), hashlib.sha256(data).hexdigest()]}
    return {"seq": frames[-1].seq, "hash": frames[-1].hash.hex(), "files": files}


def save_mark(mark):
    write_file(os.path.join(COPY, "mark.json"), json.dumps(mark, sort_keys=True))
    fsync_dir(COPY)
    flush_disk(COPY)


def set_old_chain_aside(seq):
    """--accept-reset: keeps the old copy, whole, under chains/."""
    folder = os.path.join(COPY, "chains", time.strftime("%Y%m%d-%H%M%S"))
    os.makedirs(folder, mode=0o700)
    for name in ("frames", "mark.json"):
        if os.path.exists(os.path.join(COPY, name)):
            os.replace(os.path.join(COPY, name), os.path.join(folder, name))
    os.makedirs(os.path.join(COPY, "frames"), mode=0o700)
    fsync_dir(COPY)
    log(f"kept the old chain (to frame {seq}) under {folder}")


def pull(accept_reset=None):
    mark = load_mark()
    check_local(mark)
    seq, digest, reset_after = mark["seq"], mark["hash"], None
    if accept_reset is not None:
        if mark["seq"] != accept_reset:
            raise PullError(f"the Mac's mark is frame {mark['seq']}, not {accept_reset}: nothing was changed")
        # The new chain from its start; checked before anything of the old copy moves.
        seq, digest, reset_after = 0, "", mark["seq"]
    data = b""
    try:
        head, data = fetch(seq, digest)
        frames = verify(head, data, seq, digest, reset_after)
    except Anomaly as error:
        folder = keep_anomaly(str(error), data)
        raise Anomaly(f"{error} (kept under {folder})") from None
    if accept_reset is not None:
        set_old_chain_aside(mark["seq"])
        mark = {"seq": 0, "hash": "", "files": {}}
    if frames:
        mark = store(frames, data, mark)
        save_mark(mark)
    proc = ask("ack", str(mark["seq"]), mark["hash"] or "-")
    if proc.returncode != 0:
        # Held durably; the next pull acks again.
        raise PullError(f"ack failed ({proc.returncode}): {proc.stderr.decode(errors='replace').strip()}")
    log(f"ok frames={len(frames)} mark={mark['seq']}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--accept-reset", type=int, metavar="SEQ",
                        help="take the server's new chain after a legitimate restore; SEQ is the Mac's present mark")
    args = parser.parse_args()
    os.umask(0o077)
    os.makedirs(os.path.join(COPY, "frames"), mode=0o700, exist_ok=True)
    os.chmod(COPY, 0o700)
    handle = lock()
    if handle is None:
        log("another pull is running: this one does nothing")
        return 0
    try:
        pull(args.accept_reset)
        return 0
    except Anomaly as error:
        log(f"ANOMALY, nothing acknowledged: {error}")
        alarm = ask("alarm", "local-copy" if error.local else "received", stdout=subprocess.DEVNULL)
        if alarm.returncode != 0:
            log("the server could not be told; the alert on late pulls fires instead")
        return INTEGRITY_EXIT
    except (PullError, OSError, ValueError, subprocess.SubprocessError) as error:
        log(f"pull failed: {error}")
        return 1
    finally:
        handle.close()


if __name__ == "__main__":
    sys.exit(main())
