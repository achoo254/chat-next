#!/usr/bin/env python3
"""Runs on the Mac: pulls the newest backup set from the server over SSH.

The Mac opens the connection; the server has no way in. Every object is
fetched once, encrypted, and shared by the sets that need it. A set appears
under sets/ only when all of it is here.

Every run reads all copies again and compares them with the SHA-256 taken when
they arrived. What the newest set needs and is damaged or gone is fetched
again. Damage to an older set cannot be repaired: it stops the run before
anything is removed. Only a run that found every kept set whole acknowledges
the newest one, so any problem makes the alert on old copies fire.

Sets older than KEEP_DAYS go, except the newest, and objects no kept set
needs go with them. Too little free disk space stops the pull: nothing is
thinned out to make room.

  OFFSITE_BACKUP_SSH   the command that reaches the server (default: ssh offsite-backup)
  OFFSITE_BACKUP_DIR   where the copies live (default: ~/backups/offsite)

  sets/<name>/            files.json (size and SHA-256 of each file), blobs.txt, *.gpg
  blobs/<xx>/<id>-<sha>   an encrypted object; <sha> is the SHA-256 of the file
"""
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import time

from common import (BLOB_RE, CHUNK, COPIES, SET_RE, BackupError, find_blobs, flush_disk, fsync_dir, lock_copies,
                    read_blob_index, set_time, sha256_file, write_file)

# Pulls run daily, so nothing deleted in the apps stays past the 14 days that the
# privacy page promises, as long as the pulls work (an alert tells when they do not).
KEEP_DAYS = 13
# A set from the future would stay the newest and hide the real ones.
CLOCK_SKEW = 300
# Left free on the disk after a pull.
RESERVE_BYTES = int(os.environ.get("OFFSITE_BACKUP_RESERVE_BYTES", 15 << 30))
BATCH_BLOBS = 1000
BATCH_BYTES = 256 << 20
# gpg adds a few hundred bytes to each object, and the disk rounds up to 4 KiB.
BLOB_OVERHEAD = 8192
FILE_RE = re.compile(r"^(?:manifest\.json|[a-z][a-z0-9]{0,15}\.dump)\.gpg$|^blobs\.txt$")

SSH = shlex.split(os.environ.get(
    "OFFSITE_BACKUP_SSH",
    "ssh -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=30 -o ServerAliveCountMax=4 offsite-backup"))
SETS = os.path.join(COPIES, "sets")


def log(text):
    print(f"{time.strftime('%FT%T%z')} {text}", flush=True)


def save(reader, path):
    """Copies a stream to a new file; returns its SHA-256 and size."""
    digest, size = hashlib.sha256(), 0
    with open(path, "wb") as f:
        for chunk in iter(lambda: reader.read(CHUNK), b""):
            digest.update(chunk)
            size += len(chunk)
            f.write(chunk)
        f.flush()
        os.fsync(f.fileno())
    return digest.hexdigest(), size


def ask(*command):
    return subprocess.run([*SSH, *command], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, check=True).stdout


def pull_file(name, file, expected, target):
    proc = subprocess.Popen([*SSH, "get", name, file], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
    got = save(proc.stdout, target)
    proc.stdout.close()
    if proc.wait() != 0 or list(got) != expected:
        raise BackupError(f"{file} did not arrive whole")


def batches(missing):
    batch, size = [], 0
    for blob, plain in missing.items():
        if batch and (len(batch) == BATCH_BLOBS or size + plain > BATCH_BYTES):
            yield batch
            batch, size = [], 0
        batch.append(blob)
        size += plain
    if batch:
        yield batch


def pull_blobs(name, batch, incoming):
    """Fetches a batch; an object counts only once the whole batch arrived."""
    proc = subprocess.Popen([*SSH, "blobs", name], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    wanted, arrived = set(batch), {}
    try:
        proc.stdin.write("".join(f"{b}\n" for b in batch).encode())
        proc.stdin.close()
        with tarfile.open(fileobj=proc.stdout, mode="r|") as tar:
            for member in tar:
                if not member.isfile() or member.name not in wanted:
                    raise BackupError("an unexpected object arrived")
                wanted.remove(member.name)
                sha, size = save(tar.extractfile(member), os.path.join(incoming, member.name))
                if size != member.size or size == 0:
                    raise BackupError("an object did not arrive whole")
                arrived[member.name] = sha
        # Padding after the end of the archive; the sender ends only once it is read.
        while proc.stdout.read(CHUNK):
            pass
    except (tarfile.TarError, BrokenPipeError) as error:
        raise BackupError(f"the objects did not arrive whole: {error}") from None
    finally:
        proc.stdout.close()
        status = proc.wait()
    if status != 0 or wanted:
        raise BackupError("the objects did not arrive whole")
    folders = set()
    for blob, sha in arrived.items():
        folder = os.path.join(COPIES, "blobs", blob[:2])
        os.makedirs(folder, mode=0o700, exist_ok=True)
        os.replace(os.path.join(incoming, blob), os.path.join(folder, f"{blob}-{sha}"))
        folders.add(folder)
    for folder in folders:
        fsync_dir(folder)


def whole_blobs():
    """Reads every object again: the ids of the whole ones, and the files of the damaged ones."""
    whole, damaged = set(), []
    for blob, files in find_blobs().items():
        for path in files:
            if sha256_file(path) == path[-64:]:
                whole.add(blob)
            else:
                damaged.append(path)
    return whole, damaged


def set_files_whole(folder):
    """Whether every file of a set is what arrived."""
    try:
        with open(os.path.join(folder, "files.json")) as f:
            files = json.load(f)
        return "blobs.txt" in files and all(
            [sha256_file(os.path.join(folder, file)), os.path.getsize(os.path.join(folder, file))] == expected
            for file, expected in files.items())
    except (FileNotFoundError, ValueError, AttributeError):
        return False


def drop_expired(whole):
    """Checks every set that stays, then drops the expired sets, then the objects no kept set needs."""
    names = sorted(d for d in os.listdir(SETS) if SET_RE.match(d))
    limit = time.time() - KEEP_DAYS * 86400
    expired = [name for name in names[:-1] if set_time(name) < limit]
    needed = set()
    for name in names[len(expired):]:
        folder = os.path.join(SETS, name)
        if not set_files_whole(folder):
            raise BackupError(f"set {name} is damaged; nothing was removed")
        needed.update(read_blob_index(os.path.join(folder, "blobs.txt")))
        lost = len(needed - whole)
        if lost:
            raise BackupError(f"set {name} lost {lost} objects; nothing was removed")
    for name in expired:
        shutil.rmtree(os.path.join(SETS, name))
        log(f"dropped set {name}")
    dropped = 0
    for blob, files in find_blobs().items():
        for path in files:
            # A needed object may also have a damaged copy next to the whole one.
            if blob not in needed or (len(files) > 1 and sha256_file(path) != path[-64:]):
                os.unlink(path)
                dropped += 1
    if dropped:
        log(f"dropped {dropped} objects")


def main():
    os.umask(0o077)
    os.makedirs(SETS, mode=0o700, exist_ok=True)
    os.chmod(COPIES, 0o700)
    lock = lock_copies()
    incoming = os.path.join(COPIES, "incoming")
    shutil.rmtree(incoming, ignore_errors=True)
    os.mkdir(incoming)

    listing = json.loads(ask("list"))
    name, files = listing["set"], listing["files"]
    if not SET_RE.match(name) or "blobs.txt" not in files or any(not FILE_RE.match(f) for f in files):
        raise BackupError("unexpected listing")
    if set_time(name) > time.time() + CLOCK_SKEW:
        raise BackupError(f"set {name} is from the future: check the clocks")
    if any(SET_RE.match(d) and d > name for d in os.listdir(SETS)):
        raise BackupError(f"a newer set than the server's newest ({name}) is here already")
    target, staged = os.path.join(SETS, name), os.path.join(incoming, "set")
    os.mkdir(staged)
    pull_file(name, "blobs.txt", files["blobs.txt"], os.path.join(staged, "blobs.txt"))
    blobs = read_blob_index(os.path.join(staged, "blobs.txt"))

    whole, damaged = whole_blobs()
    if damaged:
        log(f"{len(damaged)} objects are damaged")
    missing = {blob: size for blob, size in blobs.items() if blob not in whole}
    need = sum(missing.values()) + len(missing) * BLOB_OVERHEAD + sum(size for _, size in files.values())
    free = shutil.disk_usage(COPIES).free
    if free - need < RESERVE_BYTES:
        raise BackupError(f"not enough disk space: {need} bytes to fetch, {free} free, {RESERVE_BYTES} kept free")
    for batch in batches(missing):
        pull_blobs(name, batch, incoming)
        whole.update(batch)

    if not (os.path.isdir(target) and set_files_whole(target)):
        for file, expected in files.items():
            if file != "blobs.txt":
                pull_file(name, file, expected, os.path.join(staged, file))
        write_file(os.path.join(staged, "files.json"), json.dumps(files))
        fsync_dir(staged)
        if os.path.isdir(target):
            log(f"set {name} was damaged: fetched again")
            shutil.rmtree(target)
        os.rename(staged, target)
        fsync_dir(SETS)

    drop_expired(whole)
    flush_disk(SETS)
    ask("ack", name)
    log(f"ok set={name} objects={len(blobs)} fetched={len(missing)}")
    lock.close()


if __name__ == "__main__":
    try:
        main()
    except (BackupError, OSError, ValueError, subprocess.SubprocessError) as error:
        log(f"pull failed: {error}")
        sys.exit(1)
