#!/usr/bin/env python3
"""Makes one backup set on the server: make-set.py <config.json>.

For each source it takes one database snapshot and, from that same snapshot,
the list of every object the database references, the dump, and the row count
and checksum of every table. The objects are hard-linked into the set at once
(an object is replaced by a new file, never changed in place) and hashed. A
missing object, or one whose file is the same but whose content is not, fails
the set: nothing is published.

With "removal_lock" the source's server deletes no object meanwhile: the
session that owns the snapshot holds an advisory lock first. The lock ends with
the session, at the latest "hold_seconds" after it was taken, whether or not
this script is alive. A lock that ended early fails the set.

"run" must connect as the role that owns the source's tables, never as a
superuser: the owner decides what code a query on its tables runs.

Dumps and the manifest are encrypted here; objects when the Mac asks for them
(serve.py). Only ciphertext leaves the server.
"""
import fcntl
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time

from common import (BackupError, blob_id, encrypt, fsync_dir, load_config, object_path, sha256_file,
                    write_file, SET_RE)

# How long to wait for the removal lock.
WAIT_SECONDS = 300
LOCK_SQL = "hashtextextended('media:object-removal', 0)"
TABLES_SQL = """SELECT format('%I.%I', n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r' AND c.relpersistence = 'p'
  AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' ORDER BY 1"""


class Session:
    """One psql session, answering a statement at a time."""

    def __init__(self, run):
        # Random, so no value in the database can pass for it.
        self.end = f"end-{secrets.token_hex(16)}"
        self.proc = subprocess.Popen([*run, "psql", "-XAtq", "-v", "ON_ERROR_STOP=1"],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)

    def query(self, sql):
        try:
            self.proc.stdin.write(f"{sql};\n\\echo {self.end}\n")
            self.proc.stdin.flush()
        except BrokenPipeError:
            raise BackupError("the database session ended") from None
        rows = []
        for line in self.proc.stdout:
            if line.rstrip("\n") == self.end:
                return rows
            rows.append(line.rstrip("\n"))
        raise BackupError("the database session ended")

    def close(self):
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.wait()
        for pipe in (self.proc.stdin, self.proc.stdout):
            try:
                pipe.close()
            except BrokenPipeError:
                pass


def make_source(source, work, hold_seconds, previous):
    """Dumps one source and links its objects; returns its part of the manifest."""
    name, run = source["name"], source["run"]
    hold = Session(run)
    try:
        hold.query("SET TimeZone = 'UTC'; SET DateStyle = 'ISO'; SET IntervalStyle = 'postgres'; "
                   "SET bytea_output = 'hex'; SET extra_float_digits = 1; SET search_path = ''; "
                   f"SET idle_session_timeout = '{hold_seconds}s'; SET statement_timeout = 0; "
                   f"SET lock_timeout = '{WAIT_SECONDS}s'")
        superuser = hold.query("SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = session_user")
        if superuser != ["f"]:
            raise BackupError(f"{name}: refusing to read a source as a superuser")
        if source["removal_lock"]:
            # Before the snapshot: a removal in progress ends first, and no other starts.
            hold.query(f"SELECT pg_advisory_lock({LOCK_SQL})")
        deadline = time.monotonic() + hold_seconds

        def time_left():
            left = int((deadline - time.monotonic()) * 1000)
            if left <= 0:
                raise BackupError(f"{name}: out of time")
            return left

        def ask(sql):
            """Asks within the time left. The server enforces it too, busy or idle, if this script hangs."""
            hold.query(f"SET statement_timeout = {time_left()}")
            rows = hold.query(sql)
            hold.query(f"SET idle_in_transaction_session_timeout = {time_left()}")
            return rows

        ask("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
        snapshot = ask("SELECT pg_export_snapshot()")[0]

        # An optional second column holds the SHA-256 the database knows.
        listed = {}
        for row in ask(source["objects_sql"]):
            key, _, known = row.partition("|")
            if listed.setdefault(key, known) != known:
                raise BackupError(f"{name}: two hashes for one object")
        root = os.path.join(work, "objects", name)
        missing = 0
        for key in listed:
            relative = object_path(source["layout"], key)
            target = os.path.join(root, relative)
            os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)
            try:
                os.link(os.path.join(source["dir"], relative), target, follow_symlinks=False)
            except FileNotFoundError:
                missing += 1
        if missing:
            raise BackupError(f"{name}: {missing} of {len(listed)} referenced objects are missing")

        dump = os.path.join(work, f"{name}.dump")
        with open(dump, "wb") as out:
            os.fchmod(out.fileno(), 0o600)
            # The role needs no access to the folder: pg_dump writes to stdout.
            subprocess.run([*run, "pg_dump", "--format=custom", "--no-owner", "--no-privileges",
                            f"--snapshot={snapshot}"], stdout=out, check=True,
                           timeout=time_left() / 1000)

        tables = {}
        for table in ask(TABLES_SQL):
            count, checksum = ask(
                f"SELECT count(*), coalesce(sum(hashtextextended(t::text, 0)::numeric), 0) FROM {table} t")[0].split("|")
            tables[table] = {"rows": int(count), "checksum": checksum}

        if source["removal_lock"] and ask(
                "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() "
                "AND mode = 'ExclusiveLock' AND granted") != ["1"]:
            raise BackupError(f"{name}: the removal lock was lost")
        ask("COMMIT")
    finally:
        hold.close()

    objects = {}
    for key, known in sorted(listed.items()):
        path = os.path.join(root, object_path(source["layout"], key))
        if os.path.islink(path) or not os.path.isfile(path):
            raise BackupError(f"{name}: an object is not a regular file")
        digest = sha256_file(path)
        if known and known != digest:
            raise BackupError(f"{name}: an object differs from its hash in the database")
        before = previous["sources"].get(name, {}).get("objects", {}).get(key) if previous else None
        if before and before["sha256"] != digest and os.path.samefile(
                path, os.path.join(previous["folder"], "objects", name, object_path(source["layout"], key))):
            # A replaced object is another file; the same file with other bytes is damage.
            raise BackupError(f"{name}: an object was damaged since the previous set")
        objects[key] = {"sha256": digest, "size": os.path.getsize(path)}
    return {"layout": source["layout"], "dump_sha256": sha256_file(dump), "tables": tables, "objects": objects}


def metric(config, lines):
    if config.get("metrics"):
        write_file(os.path.join(config["metrics"], "offsite-backup-set.prom"), lines, 0o644)


def sets(root):
    return sorted(d for d in os.listdir(root) if SET_RE.match(d))


def main(config_path):
    config = load_config(config_path)
    os.umask(0o077)
    root = os.path.join(config["root"], "sets")
    os.makedirs(root, mode=0o700, exist_ok=True)
    lock = open(os.path.join(config["root"], "make-set.lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise BackupError("another backup is running") from None
    for leftover in os.listdir(config["root"]):
        path = os.path.join(config["root"], leftover)
        # "work." is of a run that died (the lock above is ours); "send." of a
        # transfer (serve.py), dead when a day old.
        if leftover.startswith("work.") or (
                leftover.startswith("send.") and time.time() - os.path.getmtime(path) > 86400):
            shutil.rmtree(path)
    if shutil.disk_usage(config["root"]).free < config["min_free_bytes"]:
        raise BackupError("too little free disk space")

    name = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
    previous = None
    if sets(root):
        newest = sets(root)[-1]
        if name <= newest:
            # It would hide every later set from the Mac.
            raise BackupError(f"the newest set ({newest}) is not older than now ({name}): check the clock, "
                              "then move that set away")
        folder = os.path.join(root, newest)
        with open(os.path.join(folder, "private", "manifest.json")) as f:
            previous = {"folder": folder, "sources": json.load(f)["sources"]}

    work = tempfile.mkdtemp(prefix="work.", dir=config["root"])
    try:
        private, public = os.path.join(work, "private"), os.path.join(work, "public")
        os.mkdir(private)
        os.mkdir(public)
        # The set keeps its own copy of the public key, so all of it is encrypted for one key.
        recipient_file = os.path.join(private, "recipient.asc")
        shutil.copyfile(config["recipient"], recipient_file)
        recipient = sha256_file(recipient_file)
        manifest = {"set": name, "recipient": recipient,
                    "sources": {s["name"]: make_source(s, work, config["hold_seconds"], previous)
                                for s in config["sources"]}}
        blobs = {}
        for source, part in manifest["sources"].items():
            for key, entry in part["objects"].items():
                blobs[blob_id(recipient, source, key, entry["sha256"])] = {
                    "path": os.path.join("objects", source, object_path(part["layout"], key)), **entry}

        manifest_path = os.path.join(private, "manifest.json")
        write_file(manifest_path, json.dumps(manifest, sort_keys=True))
        write_file(os.path.join(private, "blobs.json"), json.dumps(blobs))
        write_file(os.path.join(public, "blobs.txt"),
                   "".join(f"{b} {e['size']}\n" for b, e in sorted(blobs.items())))
        with tempfile.TemporaryDirectory() as gnupg_home:
            encrypt(manifest_path, os.path.join(public, "manifest.json.gpg"), recipient_file, gnupg_home)
            for source, part in manifest["sources"].items():
                dump = os.path.join(work, f"{source}.dump")
                sealed = encrypt(dump, os.path.join(public, f"{source}.dump.gpg"), recipient_file, gnupg_home)
                if sealed != part["dump_sha256"]:
                    raise BackupError(f"{source}: the dump changed while it was encrypted")
                os.unlink(dump)
        write_file(os.path.join(private, "files.json"), json.dumps(
            {f: [sha256_file(os.path.join(public, f)), os.path.getsize(os.path.join(public, f))]
             for f in sorted(os.listdir(public))}))
        os.rename(work, os.path.join(root, name))
        fsync_dir(root)
    except BaseException:
        shutil.rmtree(work, ignore_errors=True)
        raise

    for old in sets(root)[:-config["keep"]]:
        shutil.rmtree(os.path.join(root, old))
    size = sum(e["size"] for e in blobs.values())
    metric(config, "# TYPE offsite_backup_last_set_timestamp_seconds gauge\n"
           f"offsite_backup_last_set_timestamp_seconds {int(time.time())}\n"
           "# TYPE offsite_backup_objects gauge\n"
           f"offsite_backup_objects {len(blobs)}\n"
           "# TYPE offsite_backup_objects_bytes gauge\n"
           f"offsite_backup_objects_bytes {size}\n")
    print(f"{time.strftime('%FT%T%z')} set {name} ok objects={len(blobs)} bytes={size}")


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except (BackupError, OSError, subprocess.SubprocessError) as error:
        sys.exit(f"{time.strftime('%FT%T%z')} backup failed: {error}")
