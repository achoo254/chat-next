#!/usr/bin/env python3
"""The only thing the Mac's privacy log key can run on the server (forced command with `restrict` in
authorized_keys): privacy-log-serve.py <config.json>. It only reads the Knowledge Base privacy log
(config "privacy_log_dir"), whose events are encrypted for a key the server does not have, and writes the
numbers the alerts read (config "metrics"). SSH_ORIGINAL_COMMAND is one of:

  since <seq> <hash|->   the frames after frame <seq> whose hash is <hash> (0 -: from the start): one JSON
                         line {frames, bytes, sha256, last_seq, last_hash}, then the frames as they are.
                         A mark the log does not hold sends nothing and fails (exit 3).
  ack <seq> <hash|->     the Mac holds the log up to that frame, durably; an empty pull acks its mark too
  alarm <reason>         the Mac found what it received, or its own copy, not whole

Exit 3 is an integrity failure (also counted for the alert); anything else that fails exits 1.
"""
import hashlib
import json
import os
import re
import shlex
import sys
import time

from common import BackupError, load_config, write_file
from privacy_log import LogError, read_dir

METRICS_FILE = "kb-privacy-log-pull.prom"
HASH_RE = re.compile(r"^(?:[0-9a-f]{64}|-)$")
SEQ_RE = re.compile(r"^[0-9]{1,18}$")
ALARMS = ("received", "local-copy")


class IntegrityError(Exception):
    """The log and the Mac's mark disagree, or the log is damaged."""


def read_metrics(path):
    values = {"last_ack_timestamp_seconds": 0, "acked_seq": 0, "integrity_failure_timestamp_seconds": 0}
    try:
        with open(path) as f:
            for line in f:
                name, _, value = line.strip().partition(" ")
                key = name.removeprefix("kb_privacy_log_")
                if key in values and value.isdigit():
                    values[key] = int(value)
    except FileNotFoundError:
        pass
    return values


def write_metrics(config, **changes):
    """Updates the numbers of the alerts; the others keep their last value."""
    if not config.get("metrics"):
        return
    path = os.path.join(config["metrics"], METRICS_FILE)
    values = read_metrics(path)
    values.update(changes)
    write_file(path, "".join(f"# TYPE kb_privacy_log_{k} gauge\nkb_privacy_log_{k} {v}\n" for k, v in values.items()), 0o644)


def after_mark(frames, seq, digest):
    """The frames after the mark; IntegrityError when the log does not hold the mark."""
    if seq == 0:
        if digest is not None:
            raise IntegrityError("mark 0 has no hash")
        return frames
    for i, frame in enumerate(frames):
        if frame.seq == seq:
            if frame.hash != digest:
                raise IntegrityError(f"frame {seq} of the log is not the Mac's frame {seq}")
            return frames[i + 1:]
    raise IntegrityError(f"the log does not hold frame {seq} (it ends at {frames[-1].seq if frames else 0})")


def parse_mark(args):
    if len(args) != 2 or not SEQ_RE.match(args[0]) or not HASH_RE.match(args[1]):
        raise BackupError("bad request")
    seq = int(args[0])
    digest = None if args[1] == "-" else bytes.fromhex(args[1])
    if (seq == 0) != (digest is None):
        raise BackupError("bad request")
    return seq, digest


def main(config_path, command, out):
    config = load_config(config_path)
    os.umask(0o077)
    args = shlex.split(command)
    if not args:
        raise BackupError("bad request")
    if args[0] == "alarm":
        if len(args) != 2 or args[1] not in ALARMS:
            raise BackupError("bad request")
        write_metrics(config, integrity_failure_timestamp_seconds=int(time.time()))
        return
    if args[0] not in ("since", "ack"):
        raise BackupError("bad request")
    seq, digest = parse_mark(args[1:])
    try:
        frames = after_mark(read_dir(config["privacy_log_dir"]), seq, digest)
    except (LogError, IntegrityError) as error:
        write_metrics(config, integrity_failure_timestamp_seconds=int(time.time()))
        raise IntegrityError(str(error)) from None
    if args[0] == "ack":
        # The log holds the acked frame; frames written since are for the next pull.
        write_metrics(config, last_ack_timestamp_seconds=int(time.time()), acked_seq=seq)
        return
    data = b"".join(f.raw for f in frames)
    head = {"frames": len(frames), "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
            "last_seq": frames[-1].seq if frames else seq, "last_hash": frames[-1].hash.hex() if frames else args[2]}
    out.write(json.dumps(head).encode() + b"\n")
    out.write(data)


if __name__ == "__main__":
    try:
        main(sys.argv[1], os.environ.get("SSH_ORIGINAL_COMMAND", ""), sys.stdout.buffer)
        sys.stdout.flush()
    except IntegrityError as error:
        print(f"privacy-log-serve: integrity: {error}", file=sys.stderr)
        sys.exit(3)
    except (BackupError, OSError, ValueError, KeyError) as error:
        sys.exit(f"privacy-log-serve: {error}")
