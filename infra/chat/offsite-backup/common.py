"""Shared by the scripts of the off-server backup (docs/deployment-guide.md, "Sao lưu ra ngoài máy chủ")."""
import calendar
import fcntl
import hashlib
import json
import os
import re
import subprocess
import time

CHUNK = 1 << 20
SET_RE = re.compile(r"^\d{8}-\d{6}$")
BLOB_RE = re.compile(r"^[0-9a-f]{64}$")
SOURCE_RE = re.compile(r"^[a-z][a-z0-9]{0,15}$")
# Object keys are made by the servers (random names); no part is "." or "..".
KEY_RE = re.compile(r"^(?:[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}/)?[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$")


# Where the Mac keeps its copies.
COPIES = os.environ.get("OFFSITE_BACKUP_DIR", os.path.expanduser("~/backups/offsite"))

# A backup and a restore must write a row the same way: both use these settings
# and checksum_sql.
ROW_SETTINGS = ("SET TimeZone = 'UTC'; SET DateStyle = 'ISO'; SET IntervalStyle = 'postgres'; "
                "SET bytea_output = 'hex'; SET extra_float_digits = 1; SET search_path = ''")


def checksum_sql(table):
    """The row count of a table and a checksum of its rows that does not depend on their order.

    Rows go through JSON, not row::text: PostgreSQL quotes a value in row::text
    when the C library calls one of its bytes a space, and macOS says so of a
    byte of "à" where Linux does not.
    """
    return ("SELECT count(*), coalesce(sum(hashtextextended(row_to_json(backup_row)::text, 0)::numeric), 0) "
            f"FROM {table} backup_row")


class BackupError(Exception):
    """A backup, pull or restore that must not be trusted."""


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def blob_id(recipient, source, key, sha256):
    """The name of an object outside the server. It tells neither the object's
    key nor its content, and changes with the encryption key (recipient: the
    SHA-256 of the public key file), so sets of two keys share no object."""
    return hashlib.sha256("\0".join((recipient, source, key, sha256)).encode()).hexdigest()


def set_time(name):
    """When a set was made, from its name (UTC)."""
    return calendar.timegm(time.strptime(name, "%Y%m%d-%H%M%S"))


def flush_disk(path):
    """Makes what was written durable. On macOS fsync leaves it in the drive's cache."""
    fd = os.open(path, os.O_RDONLY)
    try:
        if hasattr(fcntl, "F_FULLFSYNC"):
            fcntl.fcntl(fd, fcntl.F_FULLFSYNC)
        else:
            os.fsync(fd)
    finally:
        os.close(fd)


def object_path(layout, key):
    """Where a store keeps an object, relative to its root."""
    if not KEY_RE.match(key):
        raise BackupError(f"unexpected object key {key!r}")
    if layout == "flat":
        if "/" in key:
            raise BackupError(f"unexpected object key {key!r}")
        return key
    if layout == "sharded":  # server/internal/media: objects/<prefix>/<xx>/<name>
        prefix, _, name = key.partition("/")
        if len(name) < 2:
            raise BackupError(f"unexpected object key {key!r}")
        return os.path.join(prefix, name[:2].lower(), name)
    raise BackupError(f"unknown layout {layout!r}")


def fsync_dir(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_file(path, data, mode=0o600):
    """Writes a file in one step: readers see the old content or the new one."""
    tmp = f"{path}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w") as f:
        os.fchmod(f.fileno(), mode)
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def read_blob_index(path):
    """Reads blobs.txt: "<blob id> <plaintext size>" per line."""
    blobs = {}
    with open(path) as f:
        for line in f:
            name, _, size = line.strip().partition(" ")
            if not BLOB_RE.match(name) or not size.isdigit():
                raise BackupError("unreadable blob index")
            blobs[name] = int(size)
    return blobs


def lock_copies():
    """Keeps a pull and a restore from running at once; the lock ends with the process."""
    lock = open(os.path.join(COPIES, "copies.lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise BackupError("another pull or restore is running") from None
    return lock


def find_blobs():
    """The objects on the Mac: their ids and files (blobs/<xx>/<id>-<SHA-256 of the file>)."""
    blobs = {}
    for folder, _, files in os.walk(os.path.join(COPIES, "blobs")):
        for file in files:
            blob, _, sha = file.partition("-")
            if BLOB_RE.match(blob) and BLOB_RE.match(sha):
                blobs.setdefault(blob, []).append(os.path.join(folder, file))
    return blobs


def load_config(path):
    with open(path) as f:
        config = json.load(f)
    env = {}
    if config.get("env_file"):
        with open(config["env_file"]) as f:
            for line in f:
                name, sep, value = line.rstrip("\n").partition("=")
                if sep:
                    env[name] = value
    for source in config["sources"]:
        if not SOURCE_RE.match(source["name"]):
            raise BackupError("unexpected source name")
        # ${NAME} in a directory comes from env_file, so the path is declared once.
        source["dir"] = re.sub(r"\$\{(\w+)\}", lambda m: env[m.group(1)], source["dir"])
        if not os.path.isabs(source["dir"]):
            raise BackupError(f"{source['name']}: the directory must be absolute")
    return config


def encrypt_command(recipient_file, gnupg_home):
    """gpg encrypting stdin to stdout for a public key; the server holds no other key."""
    return ["gpg", "--homedir", gnupg_home, "--batch", "--no-tty", "--quiet", "--trust-model", "always",
            "--compress-algo", "none", "--cipher-algo", "AES256",
            "--recipient-file", recipient_file, "--encrypt", "--output", "-"]


def encrypt(src, dst, recipient_file, gnupg_home):
    """Encrypts src into the new file dst and returns the SHA-256 of what was read."""
    digest = hashlib.sha256()
    with open(src, "rb") as reader, open(dst, "wb") as out:
        os.fchmod(out.fileno(), 0o600)
        proc = subprocess.Popen(encrypt_command(recipient_file, gnupg_home), stdin=subprocess.PIPE, stdout=out)
        try:
            for chunk in iter(lambda: reader.read(CHUNK), b""):
                digest.update(chunk)
                proc.stdin.write(chunk)
            proc.stdin.close()
        except BrokenPipeError:
            pass  # gpg ended early: its exit status tells
        if proc.wait() != 0:
            raise BackupError("encryption failed")
        out.flush()
        os.fsync(out.fileno())
    return digest.hexdigest()
