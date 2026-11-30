#!/usr/bin/env python3
"""The only thing the Mac's SSH key can run on the server (forced command with
`restrict` in authorized_keys): serve.py <config.json>. Everything it sends is
encrypted for a key the server does not have. SSH_ORIGINAL_COMMAND is one of:

  list                 one JSON line: the newest set and the size and SHA-256 of its files
  get <set> <file>     one file of a set
  blobs <set>          a tar stream of the encrypted objects whose ids come on stdin
  ack <set>            the Mac holds this complete set; for the alert on old copies
"""
import json
import os
import shlex
import sys
import tarfile
import tempfile
import time

from common import BLOB_RE, CHUNK, SET_RE, BackupError, encrypt, load_config, set_time, write_file

MAX_BLOBS = 2000


class Throttled:
    """Writes to a stream no faster than a rate, so a first pull leaves bandwidth to the apps."""

    def __init__(self, out, bytes_per_second):
        self.out, self.rate, self.sent, self.start = out, bytes_per_second, 0, time.monotonic()

    def write(self, data):
        self.out.write(data)
        self.sent += len(data)
        ahead = self.sent / self.rate - (time.monotonic() - self.start)
        if ahead > 0:
            time.sleep(ahead)
        return len(data)


def send_blobs(config, folder, out):
    wanted = [line.strip() for line in sys.stdin]
    if not 0 < len(wanted) <= MAX_BLOBS or len(set(wanted)) != len(wanted):
        raise BackupError("bad request")
    with open(os.path.join(folder, "private", "blobs.json")) as f:
        blobs = json.load(f)
    if any(not BLOB_RE.match(b) or b not in blobs for b in wanted):
        raise BackupError("bad request")
    with tempfile.TemporaryDirectory() as gnupg_home, \
            tempfile.TemporaryDirectory(prefix="send.", dir=config["root"]) as tmp, \
            tarfile.open(fileobj=out, mode="w|") as tar:
        sealed = os.path.join(tmp, "sealed")
        for blob in wanted:
            entry = blobs[blob]
            if encrypt(os.path.join(folder, entry["path"]), sealed, os.path.join(folder, "private", "recipient.asc"),
                       gnupg_home) != entry["sha256"]:
                raise BackupError("an object changed in its set")
            info = tarfile.TarInfo(blob)
            info.size = os.path.getsize(sealed)
            with open(sealed, "rb") as f:
                tar.addfile(info, f)
            os.unlink(sealed)


def main(config_path, command):
    config = load_config(config_path)
    os.umask(0o077)
    root = os.path.join(config["root"], "sets")
    names = sorted(d for d in os.listdir(root) if SET_RE.match(d))
    args = shlex.split(command)
    out = Throttled(sys.stdout.buffer, config["bytes_per_second"])

    if args == ["list"]:
        if not names:
            raise BackupError("no set yet")
        with open(os.path.join(root, names[-1], "private", "files.json")) as f:
            out.write(json.dumps({"set": names[-1], "files": json.load(f)}).encode() + b"\n")
        return
    if len(args) < 2 or args[1] not in names:
        raise BackupError("bad request")
    folder = os.path.join(root, args[1])
    if len(args) == 3 and args[0] == "get" and args[2] in os.listdir(os.path.join(folder, "public")):
        with open(os.path.join(folder, "public", args[2]), "rb") as f:
            for chunk in iter(lambda: f.read(CHUNK), b""):
                out.write(chunk)
    elif args == ["blobs", args[1]]:
        send_blobs(config, folder, out)
    elif args == ["ack", args[1]]:
        # The age of the copy, not of the pull: pulling an old set again must not hide that it is old.
        if config.get("metrics"):
            write_file(os.path.join(config["metrics"], "offsite-backup-pull.prom"),
                       "# TYPE offsite_backup_last_pulled_set_timestamp_seconds gauge\n"
                       f"offsite_backup_last_pulled_set_timestamp_seconds {set_time(args[1])}\n", 0o644)
    else:
        raise BackupError("bad request")


if __name__ == "__main__":
    try:
        main(sys.argv[1], os.environ.get("SSH_ORIGINAL_COMMAND", ""))
        sys.stdout.flush()
    except (BackupError, OSError, ValueError) as error:
        sys.exit(f"serve: {error}")
