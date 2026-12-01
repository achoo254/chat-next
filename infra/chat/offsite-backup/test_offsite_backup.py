#!/usr/bin/env python3
"""Runs the whole chain (make-set, serve, pull, restore) on a real PostgreSQL
and real gpg keys, without a network: python3 test_offsite_backup.py
PG_BIN is the folder of the PostgreSQL 16 tools (default: Homebrew's)."""
import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PG_BIN = os.environ.get("PG_BIN", "/opt/homebrew/opt/postgresql@16/bin")
CHAT_SQL = """CREATE TABLE files (object_key text, sizes jsonb);
CREATE SCHEMA kb; CREATE TABLE kb.files (object_key text, sha256 text, state text);
CREATE TABLE messages (id bigint PRIMARY KEY, body text, data bytea, at timestamptz DEFAULT now());
CREATE SCHEMA other; CREATE TABLE other.notes (id int, score float8);
INSERT INTO messages SELECT n, 'tin nhắn ' || n, decode('00ff', 'hex') FROM generate_series(1, 500) n;
INSERT INTO other.notes SELECT n, n / 3.0 FROM generate_series(1, 20) n"""
LOCK = "hashtextextended('media:object-removal', 0)"
with open(os.path.join(HERE, "config.json")) as config_file:
    # The chat's list of objects as deployed: its media and the Knowledge Base files in it.
    CHAT_OBJECTS_SQL = next(s for s in json.load(config_file)["sources"] if s["name"] == "chat")["objects_sql"]
KB_SQL = "CREATE TABLE files (storage_key text, sha256 text)"


def python(script, *args, env=None, **kwargs):
    return subprocess.run([sys.executable, "-B", os.path.join(HERE, script), *args], text=True,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, **kwargs)


class OffsiteBackupTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = tempfile.mkdtemp(prefix="obt.", dir="/tmp")  # sockets need a short path
        cls.addClassCleanup(shutil.rmtree, cls.base, ignore_errors=True)
        cls.env = {**os.environ, "PATH": f"{PG_BIN}:{os.environ['PATH']}", "PGHOST": cls.base, "PGUSER": "test",
                   "PG_BIN": PG_BIN}
        data = f"{cls.base}/pg"
        subprocess.run(["initdb", "-D", data, "-U", "test", "-E", "UTF8", "--auth=trust"], env=cls.env, check=True,
                       stdout=subprocess.DEVNULL)
        subprocess.run(["pg_ctl", "-D", data, "-w", "-l", f"{cls.base}/log", "-o",
                        f"-c listen_addresses='' -c unix_socket_directories={cls.base}", "start"],
                       env=cls.env, check=True, stdout=subprocess.DEVNULL)
        cls.addClassCleanup(subprocess.run, ["pg_ctl", "-D", data, "-m", "immediate", "stop"], env=cls.env,
                            stdout=subprocess.DEVNULL)
        for role in ("chat", "kb"):  # as on the server: each owns its database, neither is a superuser
            subprocess.run(["createuser", role], env=cls.env, check=True)
        cls.key, cls.recipient = cls.make_key("right")
        cls.other_key, cls.other_recipient = cls.make_key("other")

    @classmethod
    def make_key(cls, name):
        home = f"{cls.base}/gpg-{name}"
        os.mkdir(home, 0o700)
        gpg = ["gpg", "--homedir", home, "--batch", "--quiet", "--pinentry-mode", "loopback", "--passphrase", ""]
        subprocess.run([*gpg, "--quick-generate-key", f"{name} backup", "rsa2048", "encrypt,sign,cert", "never"],
                       check=True, stderr=subprocess.DEVNULL)
        subprocess.run([*gpg, "--armor", "--output", f"{home}.pub", "--export"], check=True)
        subprocess.run([*gpg, "--armor", "--output", f"{home}.sec", "--export-secret-keys"], check=True)
        subprocess.run(["gpgconf", "--homedir", home, "--kill", "all"], check=False)
        return f"{home}.sec", f"{home}.pub"

    def setUp(self):
        self.dir = tempfile.mkdtemp(dir=self.base)
        for folder in ("server", "metrics", "chat/objects", "kb"):
            os.makedirs(f"{self.dir}/{folder}")
        for db, sql in (("chat", CHAT_SQL), ("kb", KB_SQL)):
            self.sql("postgres", f"DROP DATABASE IF EXISTS {db} WITH (FORCE)")
            self.sql("postgres", f"CREATE DATABASE {db} OWNER {db}")
            self.sql(db, sql)
        # Stands for the shell that sets the connection; it can hold a dump back.
        self.runner = runner = self.script("runner", f"""export PGDATABASE="$1" PGUSER="$1"; shift
wait_here() {{ touch "{self.dir}/$2"; while [ -e "{self.dir}/$1" ]; do sleep 0.05; done; }}
[ "$1" = pg_dump ] || exec "$@"
[ ! -e "{self.dir}/hold" ] || wait_here hold dumping
"$@" || exit
[ ! -e "{self.dir}/hold-after" ] || wait_here hold-after dumped""")
        with open(f"{self.dir}/env", "w") as f:
            f.write(f"OTHER=1\nSTORE={self.dir}/chat\n")
        self.config = f"{self.dir}/config.json"
        with open(self.config, "w") as f:
            json.dump({
                "root": f"{self.dir}/server", "recipient": self.recipient, "metrics": f"{self.dir}/metrics",
                "env_file": f"{self.dir}/env", "keep": 2, "hold_seconds": 60, "min_free_bytes": 0, "bytes_per_second": 1 << 30,
                "sources": [
                    {"name": "chat", "run": [runner, "chat"], "dir": "${STORE}/objects", "layout": "sharded",
                     "removal_lock": True, "objects_sql": CHAT_OBJECTS_SQL},
                    {"name": "kb", "run": [runner, "kb"], "dir": f"{self.dir}/kb", "layout": "flat",
                     "removal_lock": False, "objects_sql": "SELECT storage_key, sha256 FROM public.files"},
                ]}, f)
        ssh = self.script("ssh", f'SSH_ORIGINAL_COMMAND="$*" exec {sys.executable} -B {HERE}/serve.py {self.config}')
        self.mac = f"{self.dir}/mac"
        self.pull_env = {**self.env, "OFFSITE_BACKUP_SSH": ssh, "OFFSITE_BACKUP_DIR": self.mac,
                         "OFFSITE_BACKUP_RESERVE_BYTES": "0"}
        self.add_chat("f/Aa-first", b"first")
        self.put("chat/objects/f/aa/Aa-first.s", b"small")
        self.sql("chat", "UPDATE files SET sizes = '[{\"k\": \"f/Aa-first.s\"}]'")
        self.put("kb/Doc_1", b"document")
        self.sql("kb", "INSERT INTO files VALUES ('Doc_1', encode(sha256('document'), 'hex'))")

    def script(self, name, body):
        path = f"{self.dir}/{name}"
        with open(path, "w") as f:
            f.write(f"#!/bin/bash\n{body}\n")
        os.chmod(path, 0o700)
        return path

    def sql(self, db, sql):
        role = "test" if db == "postgres" else db
        return subprocess.run(["psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-U", role, "-d", db, "-c", sql], env=self.env,
                              check=True, text=True, stdout=subprocess.PIPE).stdout.strip()

    def put(self, path, data):
        path = f"{self.dir}/{path}"
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(data)

    def add_chat(self, key, data):
        prefix, name = key.split("/")
        self.put(f"chat/objects/{prefix}/{name[:2].lower()}/{name}", data)
        self.sql("chat", f"INSERT INTO files VALUES ('{key}', '[]')")

    def sets(self, root=None):
        root = root or f"{self.dir}/server/sets"
        return sorted(os.listdir(root)) if os.path.isdir(root) else []

    def make(self):
        # Set names have a one-second clock.
        while self.sets() and time.strftime("%Y%m%d-%H%M%S", time.gmtime()) <= self.sets()[-1]:
            time.sleep(0.1)
        done = python("make-set.py", self.config, env=self.env)
        left = [d for d in os.listdir(f"{self.dir}/server") if d.startswith("work.")]
        self.assertEqual(left, [], "a run leaves no work folder")
        return done

    def make_ok(self):
        done = self.make()
        self.assertEqual(done.returncode, 0, done.stderr)
        return self.sets()[-1]

    def pull(self, **env):
        return python("pull.py", env={**self.pull_env, **env})

    def pull_ok(self):
        done = self.pull()
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        return done.stdout

    def restore(self, *args, key=None):
        return python("restore.py", "--key", key or self.key, *args, env=self.pull_env)

    def lock_free(self):
        return self.sql("chat", f"SELECT pg_try_advisory_xact_lock_shared({LOCK})") == "t"

    def wait(self, ready, what):
        deadline = time.monotonic() + 15
        while not ready():
            self.assertLess(time.monotonic(), deadline, what)
            time.sleep(0.05)

    def start(self):
        proc = subprocess.Popen([sys.executable, "-B", f"{HERE}/make-set.py", self.config], env=self.env, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)

        def finish():
            for hold in ("hold", "hold-after"):
                self.release(hold)
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            proc.stdout.close()
            proc.stderr.close()
        self.addCleanup(finish)
        return proc

    def start_held(self, hold="hold", sign="dumping"):
        """Starts a backup and returns once its dump of chat waits (before or after its work)."""
        open(f"{self.dir}/{hold}", "w").close()
        proc = self.start()
        self.wait(lambda: os.path.exists(f"{self.dir}/{sign}"), "the dump waits")
        return proc

    def release(self, hold="hold"):
        if os.path.exists(f"{self.dir}/{hold}"):
            os.unlink(f"{self.dir}/{hold}")

    def fails(self, proc, message):
        _, err = proc.communicate(timeout=60)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn(message, err)
        self.assertEqual(self.sets(), [])

    def configure(self, change):
        with open(self.config) as f:
            config = json.load(f)
        change(config)
        with open(self.config, "w") as f:
            json.dump(config, f)

    def blobs(self):
        return [os.path.join(d, f) for d, _, files in os.walk(f"{self.mac}/blobs") for f in files]

    def blob(self, source, key, content, recipient=None):
        """The file of an object on the Mac."""
        def sha(data):
            return hashlib.sha256(data).hexdigest()
        with open(recipient or self.recipient, "rb") as f:
            name = sha("\0".join((sha(f.read()), source, key, sha(content))).encode())
        return next((path for path in self.blobs() if os.path.basename(path).startswith(name)), None)

    def seal(self, data, path):
        """Encrypts like the server does: a copy that decrypts well but holds something else."""
        home = tempfile.mkdtemp(dir=self.base)
        done = subprocess.run(["gpg", "--homedir", home, "--batch", "--quiet", "--trust-model", "always",
                               "--recipient-file", self.recipient, "--encrypt"], input=data, check=True,
                              stdout=subprocess.PIPE)
        with open(path, "wb") as f:
            f.write(done.stdout)

    def change_manifest(self, name, change):
        home = tempfile.mkdtemp(dir=self.base)
        path = f"{self.mac}/sets/{name}/manifest.json.gpg"
        subprocess.run(["gpg", "--homedir", home, "--batch", "--quiet", "--import", self.key], check=True)
        done = subprocess.run(["gpg", "--homedir", home, "--batch", "--quiet", "--decrypt", path], check=True,
                              stdout=subprocess.PIPE)
        subprocess.run(["gpgconf", "--homedir", home, "--kill", "all"], check=False)
        manifest = json.loads(done.stdout)
        change(manifest)
        self.seal(json.dumps(manifest).encode(), path)

    def acked(self):
        path = f"{self.dir}/metrics/offsite-backup-pull.prom"
        if not os.path.exists(path):
            return None
        with open(path) as f:
            return time.strftime("%Y%m%d-%H%M%S", time.gmtime(int(f.read().split()[-1])))

    def restore_fails(self, message):
        done = self.restore()
        self.assertNotEqual(done.returncode, 0)
        self.assertIn(message, done.stderr)
        self.assertNotIn("PASS", done.stdout)
        self.assertEqual(self.scratch(), [])

    def scratch(self):
        return [d for d in os.listdir(self.mac) if d.startswith("restore.")]

    def test_restores_from_the_pulled_copy_alone(self):
        name = self.make_ok()
        self.assertIn("fetched=3", self.pull_ok())
        self.assertEqual(self.acked(), name)
        shutil.rmtree(f"{self.dir}/server")
        shutil.rmtree(f"{self.dir}/chat")
        self.sql("postgres", "DROP DATABASE chat WITH (FORCE)")

        kept = f"{self.dir}/restored"
        done = self.restore("--keep", kept, "--report", f"{self.dir}/report.json")
        self.assertEqual(done.returncode, 0, done.stderr)
        with open(f"{kept}/objects/chat/f/aa/Aa-first", "rb") as f:
            self.assertEqual(f.read(), b"first")
        with open(f"{self.dir}/report.json") as f:
            report = json.load(f)["sources"]
        self.assertEqual((report["chat"]["tables"], report["chat"]["rows"], report["chat"]["objects"]), (4, 521, 2))
        self.assertEqual((report["kb"]["rows"], report["kb"]["objects"]), (1, 1))
        self.assertNotIn("Aa-first", json.dumps(report))
        # Without --keep nothing restored stays behind.
        self.assertEqual(self.restore().returncode, 0)
        self.assertEqual(self.scratch(), [])
        with open(self.key, "rb") as f:
            piped = subprocess.run([sys.executable, "-B", f"{HERE}/restore.py", "--key", "-"], input=f.read(),
                                   env=self.pull_env, stdout=subprocess.PIPE)
        self.assertIn(b"PASS", piped.stdout)

    def test_copies_hold_only_ciphertext_and_need_the_key(self):
        self.make_ok()
        self.pull_ok()
        for folder, _, files in os.walk(self.mac):
            for file in files:
                with open(os.path.join(folder, file), "rb") as f:
                    content = f.read()
                for plain in (b"first", b"document", b"Aa-first", b"Doc_1", "tin nhắn".encode()):
                    self.assertNotIn(plain, content, file)
        done = self.restore(key=self.other_key)
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("cannot decrypt", done.stderr)

    def test_a_new_encryption_key_shares_no_object_with_the_old_one(self):
        self.make_ok()
        self.pull_ok()
        self.configure(lambda c: c.update(recipient=self.other_recipient))
        self.make_ok()
        self.assertIn("fetched=3", self.pull_ok())
        self.assertEqual(self.restore(key=self.other_key).returncode, 0)
        self.assertEqual(self.restore("--set", self.sets(f"{self.mac}/sets")[0]).returncode, 0)

    def test_a_set_keeps_one_key_while_the_key_changes(self):
        self.make_ok()
        self.configure(lambda c: c.update(recipient=self.other_recipient))
        self.pull_ok()
        self.assertEqual(self.restore().returncode, 0)

    def test_a_source_is_never_read_as_a_superuser(self):
        self.configure(lambda c: c["sources"][1].update(run=["env", "PGDATABASE=kb"]))
        self.fails(self.start(), "kb: refusing to read a source as a superuser")

    def test_code_planted_in_a_source_gets_no_server_rights(self):
        self.sql("kb", "ALTER TABLE files RENAME TO real_files")
        self.sql("kb", "CREATE FUNCTION planted() RETURNS text LANGUAGE plpgsql AS $$ BEGIN "
                       f"COPY (SELECT 1) TO PROGRAM 'touch {self.dir}/planted'; RETURN 'Doc_1'; END $$")
        self.sql("kb", "CREATE VIEW files AS SELECT public.planted() AS storage_key, sha256 FROM real_files")
        self.fails(self.start(), "backup failed")
        self.assertFalse(os.path.exists(f"{self.dir}/planted"))

    def test_ready_knowledge_base_files_travel_with_the_chat(self):
        kb = hashlib.sha256(b"kb file").hexdigest()
        self.put("chat/objects/kb/ab/ab12-ready", b"kb file")
        self.sql("chat", f"INSERT INTO kb.files VALUES ('kb/ab12-ready', '{kb}', 'ready'), "
                         f"('kb/cd34-pending', '{kb}', 'pending')")
        name = self.make_ok()
        self.assertTrue(os.path.isfile(f"{self.dir}/server/sets/{name}/objects/chat/kb/ab/ab12-ready"))
        # A file still being written is not in the set, and its missing object fails nothing.
        self.assertFalse(os.path.exists(f"{self.dir}/server/sets/{name}/objects/chat/kb/cd"))
        self.put("chat/objects/kb/ab/ab12-ready", b"kb fiIe")
        self.assertIn("differs from its hash in the database", self.make().stderr)

    def test_a_missing_object_fails_the_set(self):
        self.sql("chat", "INSERT INTO files VALUES ('f/Bb-gone', '[]')")
        done = self.make()
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("1 of 3 referenced objects are missing", done.stderr)
        self.assertEqual(self.sets(), [])
        self.assertFalse(os.path.exists(f"{self.dir}/metrics/offsite-backup-set.prom"))

    def test_a_damaged_object_fails_the_set_and_a_replaced_one_does_not(self):
        self.make_ok()
        # The server writes a rendition again: a new file takes the name.
        self.put("new", b"smaller")
        os.replace(f"{self.dir}/new", f"{self.dir}/chat/objects/f/aa/Aa-first.s")
        self.make_ok()
        self.pull_ok()
        self.assertEqual(self.restore().returncode, 0)
        self.put("chat/objects/f/aa/Aa-first", b"frist")  # in place
        self.assertIn("damaged since the previous set", self.make().stderr)
        self.assertEqual(len(self.sets()), 2)

    def test_an_object_damaged_in_its_set_is_not_sent(self):
        name = self.make_ok()
        self.put(f"server/sets/{name}/objects/chat/f/aa/Aa-first", b"frist")
        done = self.pull()
        self.assertIn("the objects did not arrive whole", done.stdout)
        self.assertIn("an object changed in its set", done.stderr)
        self.assertIsNone(self.acked())

    def test_a_wrong_clock_never_hides_the_newer_sets(self):
        name = self.make_ok()
        future = "20990101-000000"
        os.rename(f"{self.dir}/server/sets/{name}", f"{self.dir}/server/sets/{future}")
        done = python("make-set.py", self.config, env=self.env)
        self.assertIn("check the clock", done.stderr)
        self.assertEqual(self.sets(), [future])
        self.assertIn("from the future", self.pull().stdout)
        self.assertIsNone(self.acked())

    def test_an_object_unlike_its_database_hash_fails_the_set(self):
        self.put("kb/Doc_1", b"damaged!")
        self.assertIn("differs from its hash in the database", self.make().stderr)

    def test_the_set_is_the_snapshot_while_people_upload_and_delete(self):
        proc = self.start_held()
        self.assertFalse(self.lock_free(), "no object is removed during a backup")
        self.add_chat("f/Cc-new", b"new")
        self.sql("chat", "DELETE FROM files WHERE object_key = 'f/Aa-first'")
        self.sql("chat", "INSERT INTO messages VALUES (501, 'sau', '')")
        # The Knowledge Base has no lock; its files are linked before its dump, too.
        self.release()
        _, err = proc.communicate(timeout=60)
        self.assertEqual(proc.returncode, 0, err)
        self.assertTrue(self.lock_free())
        # The server may now remove the object: the set still has it.
        os.unlink(f"{self.dir}/chat/objects/f/aa/Aa-first")
        self.pull_ok()
        done = self.restore("--keep", f"{self.dir}/restored")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(sorted(os.listdir(f"{self.dir}/restored/objects/chat/f/aa")), ["Aa-first", "Aa-first.s"])
        self.assertFalse(os.path.exists(f"{self.dir}/restored/objects/chat/f/cc"))
        self.assertIn('"rows": 521', done.stdout)

    def test_a_killed_backup_frees_the_lock(self):
        proc = self.start_held()
        proc.send_signal(signal.SIGKILL)
        proc.wait()  # not communicate(): the held dump still has its stderr
        self.wait(self.lock_free, "the lock of a dead backup is released")
        self.release()
        self.assertEqual(self.sets(), [])
        self.make_ok()  # and its work folder is cleared

    def test_a_lost_lock_fails_the_set(self):
        proc = self.start_held()
        self.sql("chat", "SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory'")
        self.release()
        self.fails(proc, "backup failed")

    def test_a_lock_lost_after_the_dump_fails_the_set(self):
        proc = self.start_held("hold-after", "dumped")
        self.sql("chat", "SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory'")
        self.release("hold-after")
        self.fails(proc, "the database session ended")

    def test_a_lock_given_up_early_fails_the_set(self):
        self.configure(lambda c: c["sources"][0].update(
            objects_sql="SELECT object_key FROM public.files WHERE pg_advisory_unlock_all() IS NOT NULL"))
        self.fails(self.start(), "the removal lock was lost")

    def test_the_lock_ends_on_time_during_a_long_query(self):
        self.configure(lambda c: (c.update(hold_seconds=3), c["sources"][0].update(
            objects_sql="SELECT object_key FROM public.files, pg_sleep(60)")))
        started = time.monotonic()
        killed = self.start()
        self.wait(lambda: not self.lock_free(), "the lock is taken")
        killed.kill()
        killed.wait()
        self.wait(self.lock_free, "a dead script's query ends with its time")
        self.assertLess(time.monotonic() - started, 8)
        self.fails(self.start(), "backup failed")
        self.assertTrue(self.lock_free())

    def test_the_lock_ends_on_time_when_the_script_hangs(self):
        self.configure(lambda c: c.update(hold_seconds=3))
        proc = self.start_held("hold-after", "dumped")
        proc.send_signal(signal.SIGSTOP)
        try:
            self.assertFalse(self.lock_free())
            started = time.monotonic()
            self.wait(self.lock_free, "the server ends the idle session")
            self.assertLess(time.monotonic() - started, 5)
        finally:
            proc.send_signal(signal.SIGCONT)
        self.release("hold-after")
        self.fails(proc, "backup failed")

    def test_a_backup_waits_for_a_removal_in_progress(self):
        removal = subprocess.Popen(["psql", "-XAtq", "-U", "chat", "-d", "chat"], env=self.env, text=True, stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE)
        removal.stdin.write(f"SELECT pg_advisory_lock_shared({LOCK});\n\\echo locked\n")
        removal.stdin.flush()
        while removal.stdout.readline().strip() != "locked":
            pass
        proc = self.start()
        time.sleep(1.5)
        self.assertIsNone(proc.poll(), "the backup waits")
        removal.communicate("")
        self.assertEqual(proc.wait(timeout=60), 0)

    def test_only_new_objects_travel_and_unneeded_ones_go(self):
        self.make_ok()
        self.pull_ok()
        self.add_chat("f/Dd-second", b"second")
        self.sql("chat", "DELETE FROM files WHERE object_key = 'f/Aa-first'")
        self.make_ok()
        self.assertIn("fetched=1", self.pull_ok())
        self.assertEqual(len(self.blobs()), 4)
        self.assertEqual(len(self.sets(f"{self.mac}/sets")), 2)
        self.assertEqual(self.restore().returncode, 0)

        def pull_keeping(days):
            # The same run with another number of days.
            run = f"import sys; sys.path.insert(0, {HERE!r}); import pull; pull.KEEP_DAYS = {days}; pull.main()"
            done = subprocess.run([sys.executable, "-B", "-c", run], env=self.pull_env, text=True,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            self.assertEqual(done.returncode, 0, done.stdout)

        pull_keeping(1)
        self.assertEqual(len(self.sets(f"{self.mac}/sets")), 2, "recent sets stay")
        pull_keeping(-1)
        self.assertEqual(len(self.sets(f"{self.mac}/sets")), 1, "the newest set stays whatever its age")
        self.assertEqual(len(self.blobs()), 2)
        self.assertEqual(self.restore().returncode, 0)

        # The server keeps two sets.
        self.make_ok()
        self.assertEqual(len(self.sets()), 2)

    def test_too_little_space_stops_the_pull_without_an_ack(self):
        self.make_ok()
        done = self.pull(OFFSITE_BACKUP_RESERVE_BYTES=str(1 << 60))
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("not enough disk space", done.stdout)
        self.assertEqual((self.sets(f"{self.mac}/sets"), self.blobs()), ([], []))
        self.assertIsNone(self.acked())

    def test_a_cut_transfer_is_not_a_copy_and_the_next_pull_finishes(self):
        self.make_ok()
        cut = self.script("cut", f'if [ "$1" = blobs ]; then {self.dir}/ssh "$@" | head -c 700; exit 1; fi\n'
                                 f'exec {self.dir}/ssh "$@"')
        # These two end their archive well, but send one object, or report an error.
        short = self.script("short", f'if [ "$1" = blobs ]; then head -n 1 | {self.dir}/ssh "$@"; exit; fi\n'
                                     f'exec {self.dir}/ssh "$@"')
        failed = self.script("failed", f'{self.dir}/ssh "$@"; [ "$1" != blobs ]')
        for ssh in (cut, short, failed):
            done = self.pull(OFFSITE_BACKUP_SSH=ssh)
            self.assertNotEqual(done.returncode, 0)
            self.assertIn("the objects did not arrive whole", done.stdout)
            self.assertEqual((self.sets(f"{self.mac}/sets"), self.blobs()), ([], []))
        self.assertIsNone(self.acked())
        self.pull_ok()
        self.assertEqual(self.restore().returncode, 0)

    def test_a_damaged_copy_of_the_newest_set_is_fetched_again(self):
        name = self.make_ok()
        self.pull_ok()
        folder = f"{self.mac}/sets/{name}"
        for path in self.blobs():
            with open(path, "r+b") as f:
                f.truncate(10)
        os.unlink(f"{folder}/chat.dump.gpg")
        self.restore_fails("missing or damaged")
        self.assertIn("fetched=3", self.pull_ok())
        self.assertEqual(len(self.blobs()), 3)
        self.assertEqual(self.restore().returncode, 0)
        with open(f"{folder}/manifest.json.gpg", "ab") as f:
            f.write(b"x")
        self.assertIn("was damaged", self.pull_ok())
        self.assertEqual(self.restore().returncode, 0)

    def test_damage_to_an_older_set_stops_before_anything_is_removed(self):
        old = self.make_ok()
        self.pull_ok()
        first = self.blob("chat", "f/Aa-first", b"first")
        self.sql("chat", "DELETE FROM files WHERE object_key = 'f/Aa-first'")
        for damage, message in ((lambda: open(f"{self.mac}/sets/{old}/blobs.txt", "w").close(), f"set {old} is damaged"),
                                (lambda: os.unlink(first), f"set {old} lost 1 objects")):
            with open(f"{self.mac}/sets/{old}/blobs.txt") as f:
                index = f.read()
            damage()
            new = self.make_ok()
            before = set(self.blobs())
            done = self.pull()
            self.assertNotEqual(done.returncode, 0)
            self.assertIn(message, done.stdout)
            self.assertEqual(before - set(self.blobs()), set())
            self.assertIn(new, self.sets(f"{self.mac}/sets"), "the new set is safe all the same")
            self.assertEqual(self.acked(), old)
            with open(f"{self.mac}/sets/{old}/blobs.txt", "w") as f:
                f.write(index)

    def test_a_copy_that_decrypts_but_holds_something_else_fails_the_restore(self):
        name = self.make_ok()
        self.pull_ok()
        saved = f"{self.dir}/saved"
        shutil.copytree(self.mac, saved)

        def again():
            shutil.rmtree(self.mac)
            shutil.copytree(saved, self.mac)

        with self.subTest("object"):
            path = self.blob("chat", "f/Aa-first", b"first")
            os.unlink(path)
            self.seal(b"frist", path)
            with open(path, "rb") as f:
                sealed = hashlib.sha256(f.read()).hexdigest()
            os.rename(path, path[:-64] + sealed)
            self.restore_fails("an object differs from the manifest")
            again()
        with self.subTest("dump"):
            # A real dump, of another state of the database.
            self.sql("chat", "DELETE FROM messages WHERE id = 1")
            dump = subprocess.run(["pg_dump", "-U", "chat", "-d", "chat", "--format=custom"], env=self.env, check=True,
                                  stdout=subprocess.PIPE).stdout
            self.seal(dump, f"{self.mac}/sets/{name}/chat.dump.gpg")
            self.restore_fails("the dump differs from the manifest")
            again()
        with self.subTest("row count"):
            self.change_manifest(name, lambda m: m["sources"]["chat"]["tables"]["public.messages"].update(rows=499))
            self.restore_fails("chat: 1 tables differ from the snapshot: public.messages")
            again()
        with self.subTest("row content"):
            self.change_manifest(name, lambda m: m["sources"]["chat"]["tables"]["other.notes"].update(checksum="1"))
            self.restore_fails("chat: 1 tables differ from the snapshot: other.notes")
            again()
        with self.subTest("object list"):
            self.change_manifest(name, lambda m: m["sources"]["chat"]["objects"].pop("f/Aa-first"))
            self.restore_fails("the list of objects differs from the manifest")
            again()
        self.assertEqual(self.restore().returncode, 0)

    def test_a_stopped_restore_leaves_nothing_readable(self):
        self.make_ok()
        self.pull_ok()
        # A pg_restore that never ends, at the point where everything is decrypted.
        tools = f"{self.dir}/bin"
        os.mkdir(tools)
        for tool in os.listdir(PG_BIN):
            os.symlink(f"{PG_BIN}/{tool}", f"{tools}/{tool}")
        os.unlink(f"{tools}/pg_restore")
        with open(f"{tools}/pg_restore", "w") as f:
            f.write(f'#!/bin/bash\necho $$ > "{self.dir}/restoring"\nexec sleep 60\n')
        os.chmod(f"{tools}/pg_restore", 0o700)

        def start():
            if os.path.exists(f"{self.dir}/restoring"):
                os.unlink(f"{self.dir}/restoring")
            proc = subprocess.Popen([sys.executable, "-B", f"{HERE}/restore.py", "--key", self.key],
                                    env={**self.pull_env, "PG_BIN": tools}, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL)
            self.addCleanup(lambda: proc.poll() is None and proc.kill())
            self.wait(lambda: os.path.exists(f"{self.dir}/restoring"), "the restore started")
            self.assertEqual(len(self.scratch()), 1)
            return proc

        proc = start()
        self.assertIn("another pull or restore", self.pull().stdout)
        with open(f"{self.mac}/{self.scratch()[0]}/pgdata/postmaster.pid") as f:
            postgres = int(f.readline())
        proc.terminate()
        self.assertNotEqual(proc.wait(timeout=30), 0)
        self.assertEqual(self.scratch(), [])
        with self.assertRaises(ProcessLookupError):
            os.kill(postgres, 0)

        proc = start()
        proc.kill()
        proc.wait()
        with open(f"{self.dir}/restoring") as f:
            os.kill(int(f.read()), signal.SIGKILL)
        self.assertEqual(len(self.scratch()), 1)
        self.assertEqual(self.restore().returncode, 0)
        self.assertEqual(self.scratch(), [])

    def test_the_checksum_is_the_same_on_linux_and_macos(self):
        # The numbers are fixed: this test runs on both systems (CI and the Mac).
        self.sql("chat", "CREATE TABLE words (word text, data bytea, at timestamptz, score float8, tags text[], "
                         "extra jsonb)")
        self.sql("chat", "INSERT INTO words SELECT word, convert_to(word, 'UTF8'), '2026-12-01 06:30:00.5+07', 0.1, "
                         "ARRAY[word, ''], jsonb_build_object('a', word) "
                         "FROM unnest(ARRAY['là', 'đà', 'Å', 'có dấu', 'x', '', 'a\"b\\c', NULL]) word")
        out = subprocess.run(
            [sys.executable, "-B", "-c", f"import sys; sys.path.insert(0, {HERE!r}); import common; "
             "print(common.ROW_SETTINGS + '; ' + common.checksum_sql('public.words'))"],
            check=True, text=True, stdout=subprocess.PIPE).stdout
        self.assertEqual(self.sql("chat", out).splitlines()[-1], "8|2450195375014360340")

    def test_a_hung_gpg_agent_fails_the_restore_and_is_stopped(self):
        self.make_ok()
        self.pull_ok()
        # gpg is replaced by one that freezes its agent before it decrypts the first object.
        tools = f"{self.dir}/tools"
        os.mkdir(tools)
        with open(f"{tools}/gpg", "w") as f:
            f.write(f"""#!/bin/bash
case "$*" in *--decrypt*/blobs/*)
  cp "$2/../agent.pid" "{self.dir}/agent.pid"; cp "$2/gpg-agent.conf" "{self.dir}/agent.conf"
  kill -STOP "$(cat "$2/../agent.pid")";;
esac
exec {shutil.which("gpg")} "$@"
""")
        os.chmod(f"{tools}/gpg", 0o700)
        started = time.monotonic()
        done = python("restore.py", "--key", self.key, env={
            **self.pull_env, "PATH": f"{tools}:{self.env['PATH']}", "RESTORE_GPG_SECONDS": "3"})
        self.assertLess(time.monotonic() - started, 30)
        self.assertIn("FAIL: gpg hung on", done.stderr)
        self.assertNotIn("PASS", done.stdout)
        self.assertEqual(self.scratch(), [])
        with open(f"{self.dir}/agent.pid") as f:
            agent = int(f.read())

        def gone():
            try:
                os.kill(agent, 0)
            except ProcessLookupError:
                return True
            return False
        self.wait(gone, "the hung agent is stopped")
        with open(f"{self.dir}/agent.conf") as f:
            self.assertIn("disable-scdaemon", f.read(), "no smart card is looked for")

    def test_the_ssh_key_reaches_nothing_else(self):
        name = self.make_ok()
        for command in ("", "bash", "list extra", f"get {name}", f"get {name} ../private/manifest.json",
                        f"get {name} manifest.json", f"get ../sets/{name} blobs.txt", f"get {name} /etc/passwd",
                        "get . blobs.txt", "ack 20000101-000000", f"blobs {name} x"):
            done = python("serve.py", self.config, env={**self.env, "SSH_ORIGINAL_COMMAND": command})
            self.assertNotEqual(done.returncode, 0, command)
            self.assertEqual(done.stdout, "", command)
        for ids in ("", "../private/manifest.json\n", "0" * 64 + "\n"):
            done = python("serve.py", self.config, env={**self.env, "SSH_ORIGINAL_COMMAND": f"blobs {name}"},
                          input=ids)
            self.assertNotEqual(done.returncode, 0, ids)


if __name__ == "__main__":
    unittest.main()
