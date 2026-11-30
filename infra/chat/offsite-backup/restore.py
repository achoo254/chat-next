#!/usr/bin/env python3
"""Restores a pulled backup set into a new folder and proves it is whole.

  restore.py --key <secret key file> [--set <name>] [--keep <new folder>] [--report <file>]

It needs only the pulled copies, the secret key and the PostgreSQL 16 tools
(PG_BIN, default Homebrew's); it never contacts the server. Every object is
decrypted and compared with the manifest, every dump is restored into a
throwaway PostgreSQL with no network address, and every table must have the
row count and checksum recorded in the snapshot the dump came from. The report
holds numbers only. Without --keep everything restored is removed, also when
the script is told to stop. A run that was killed outright is cleaned up by
the next one.

--key - reads the key from standard input, so it needs no file.
"""
import argparse
import concurrent.futures
import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile

from common import (COPIES, SET_RE, BackupError, blob_id, find_blobs, lock_copies, object_path, read_blob_index,
                    sha256_file, write_file)

PG_BIN = os.environ.get("PG_BIN", "/opt/homebrew/opt/postgresql@16/bin")
# The locale the databases were made with (a system without it needs another one).
LOCALE = os.environ.get("RESTORE_LOCALE", "en_US.UTF-8")
# Same as make-set.py: the text of a row depends on them.
SETTINGS = ("SET TimeZone = 'UTC'; SET DateStyle = 'ISO'; SET IntervalStyle = 'postgres'; "
            "SET bytea_output = 'hex'; SET extra_float_digits = 1; SET search_path = '';")


def decrypt(gnupg_home, src, dst):
    done = subprocess.run(["gpg", "--homedir", gnupg_home, "--batch", "--no-tty", "--quiet",
                           "--output", dst, "--decrypt", src], stderr=subprocess.PIPE)
    if done.returncode != 0:
        raise BackupError(f"cannot decrypt {os.path.basename(src)}")


def restore_objects(gnupg_home, recipient, source, part, copies, out):
    def one(item):
        key, entry = item
        files = copies.get(blob_id(recipient, source, key, entry["sha256"]), [])
        whole = [path for path in files if sha256_file(path) == path[-64:]]
        if not whole:
            raise BackupError(f"{source}: the copy of an object is missing or damaged")
        target = os.path.join(out, object_path(part["layout"], key))
        os.makedirs(os.path.dirname(target), exist_ok=True)
        decrypt(gnupg_home, whole[0], target)
        if os.path.getsize(target) != entry["size"] or sha256_file(target) != entry["sha256"]:
            raise BackupError(f"{source}: an object differs from the manifest")

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        for _ in pool.map(one, part["objects"].items()):
            pass


def stop_postgres(data):
    if os.path.exists(os.path.join(data, "postmaster.pid")):
        subprocess.run([os.path.join(PG_BIN, "pg_ctl"), "-D", data, "-m", "immediate", "stop"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def remove_scratch(folder):
    """Stops what a run started in its folder, then removes it."""
    stop_postgres(os.path.join(folder, "pgdata"))
    subprocess.run(["gpgconf", "--homedir", os.path.join(folder, "g"), "--kill", "all"], stderr=subprocess.DEVNULL)
    shutil.rmtree(folder, ignore_errors=True)


def stop(number, _):
    raise SystemExit(f"FAIL: stopped by signal {number}")


class Postgres:
    """A throwaway cluster reached through a socket in a private folder."""

    def __init__(self, folder):
        self.data = os.path.join(folder, "pgdata")
        self.socket = folder
        self.env = {**os.environ, "PGHOST": self.socket, "PGUSER": "restore", "PGDATABASE": "postgres"}

    def run(self, tool, *args, **kwargs):
        return subprocess.run([os.path.join(PG_BIN, tool), *args], env=self.env, check=True, text=True, **kwargs)

    def __enter__(self):
        self.run("initdb", "-D", self.data, "-U", "restore", "-E", "UTF8", f"--locale={LOCALE}",
                 "--auth=trust", stdout=subprocess.DEVNULL)
        self.run("pg_ctl", "-D", self.data, "-w", "-l", os.path.join(self.socket, "log"), "-o",
                 f"-c listen_addresses='' -c unix_socket_directories={self.socket} "
                 "-c fsync=off -c shared_buffers=128MB", "start", stdout=subprocess.DEVNULL)
        return self

    def __exit__(self, *_):
        stop_postgres(self.data)

    def query(self, database, sql):
        return self.run("psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-d", database, input=f"{SETTINGS}\n{sql};\n",
                        stdout=subprocess.PIPE).stdout.splitlines()


def restore_database(postgres, source, part, dump):
    if sha256_file(dump) != part["dump_sha256"]:
        raise BackupError(f"{source}: the dump differs from the manifest")
    database = f"restored_{source}"
    postgres.run("createdb", database)
    postgres.run("pg_restore", "--no-owner", "--no-privileges", "--exit-on-error", "--dbname", database, dump)
    wrong = []
    for table, expected in part["tables"].items():
        count, checksum = postgres.query(
            database,
            f"SELECT count(*), coalesce(sum(hashtextextended(t::text, 0)::numeric), 0) FROM {table} t")[0].split("|")
        if int(count) != expected["rows"] or checksum != expected["checksum"]:
            wrong.append(table)
    if wrong:
        raise BackupError(f"{source}: {len(wrong)} tables differ from the snapshot: {', '.join(wrong[:10])}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--key", required=True)
    parser.add_argument("--set", dest="name")
    parser.add_argument("--keep")
    parser.add_argument("--report")
    args = parser.parse_args()
    os.umask(0o077)

    for number in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(number, stop)
    key = sys.stdin.buffer.read() if args.key == "-" else open(args.key, "rb").read()

    lock = lock_copies()
    for leftover in os.listdir(COPIES):  # of a run that was killed: the lock above is ours
        if leftover.startswith("restore."):
            remove_scratch(os.path.join(COPIES, leftover))
    root = os.path.join(COPIES, "sets")
    name = args.name or max((d for d in os.listdir(root) if SET_RE.match(d)), default="")
    if not SET_RE.match(name):
        raise BackupError("no such set")
    folder = os.path.join(root, name)
    index = read_blob_index(os.path.join(folder, "blobs.txt"))
    # Short names: sockets live here, and their path has a short length limit.
    scratch = tempfile.mkdtemp(prefix="restore.", dir=COPIES)
    gnupg_home, work = os.path.join(scratch, "g"), args.keep or os.path.join(scratch, "out")
    report = {"set": name, "sources": {}}
    try:
        os.mkdir(gnupg_home)
        os.mkdir(work)
        if shutil.disk_usage(work).free < 2 * sum(index.values()):
            raise BackupError("not enough disk space to restore")
        if subprocess.run(["gpg", "--homedir", gnupg_home, "--batch", "--quiet", "--import"], input=key,
                          stderr=subprocess.DEVNULL).returncode != 0:
            raise BackupError("cannot read the secret key")
        manifest_path = os.path.join(work, "manifest.json")
        decrypt(gnupg_home, os.path.join(folder, "manifest.json.gpg"), manifest_path)
        with open(manifest_path) as f:
            manifest = json.load(f)
        recipient = manifest["recipient"]
        if manifest["set"] != name:
            raise BackupError("the manifest is of another set")
        if set(index) != {blob_id(recipient, source, object_key, entry["sha256"])
                          for source, part in manifest["sources"].items()
                          for object_key, entry in part["objects"].items()}:
            raise BackupError("the list of objects differs from the manifest")
        copies = find_blobs()
        with Postgres(scratch) as postgres:
            for source, part in manifest["sources"].items():
                restore_objects(gnupg_home, recipient, source, part, copies, os.path.join(work, "objects", source))
                dump = os.path.join(work, f"{source}.dump")
                decrypt(gnupg_home, os.path.join(folder, f"{source}.dump.gpg"), dump)
                restore_database(postgres, source, part, dump)
                report["sources"][source] = {
                    "tables": len(part["tables"]),
                    "rows": sum(t["rows"] for t in part["tables"].values()),
                    "tables_checksum": hashlib.sha256(json.dumps(part["tables"], sort_keys=True).encode()).hexdigest(),
                    "objects": len(part["objects"]),
                    "object_bytes": sum(o["size"] for o in part["objects"].values()),
                    "objects_checksum": hashlib.sha256(
                        json.dumps(part["objects"], sort_keys=True).encode()).hexdigest(),
                    "dump_sha256": part["dump_sha256"],
                }
    finally:
        for number in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(number, signal.SIG_IGN)  # a second signal must not stop the cleanup
        remove_scratch(scratch)
        lock.close()
    text = json.dumps(report, indent=2) + "\n"
    if args.report:
        write_file(args.report, text, 0o644)
    print(text, end="")
    print(f"PASS: set {name} restores from the off-server copy")


if __name__ == "__main__":
    try:
        main()
    except (BackupError, OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"FAIL: {error}")
