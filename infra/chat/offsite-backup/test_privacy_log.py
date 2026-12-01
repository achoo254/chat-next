#!/usr/bin/env python3
"""Runs the pull of the Knowledge Base privacy log (privacy-log-serve.py on the server, privacy-log-pull.py on
the Mac) against real files, without a network: python3 test_privacy_log.py"""
import fcntl
import glob
import hashlib
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from privacy_log import KIND_COMMIT, KIND_EVENT, KIND_RESET, MAGIC, ZERO, parse  # noqa: E402


def frame(kind, seq, base, prev, body=b""):
    head = MAGIC + bytes([kind]) + struct.pack(">QQ", seq, base) + prev + b"k" * 8 + struct.pack(">I", len(body))
    return head + body + hashlib.sha256(head + body).digest()


def chain(count, start=1, prev=ZERO, first_kind=None):
    """count frames from seq start: events and their commits, like the server writes them."""
    out = []
    for i in range(count):
        seq = start + i
        kind = first_kind if (i == 0 and first_kind) else (KIND_EVENT if seq % 2 else KIND_COMMIT)
        data = frame(kind, seq, seq - 1, prev, os.urandom(300) if kind == KIND_EVENT else b"")
        prev = data[-32:]
        out.append(data)
    return out


class PrivacyLogPullTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="plt.")
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        self.log = os.path.join(self.dir, "server-log")
        self.metrics = os.path.join(self.dir, "metrics")
        self.mac = os.path.join(self.dir, "mac")
        for d in (self.log, self.metrics):
            os.makedirs(d)
        self.config = os.path.join(self.dir, "config.json")
        with open(self.config, "w") as f:
            json.dump({"root": self.dir, "metrics": self.metrics, "privacy_log_dir": self.log, "sources": []}, f)
        self.fake = os.path.join(self.dir, "fake-since")
        # Stands for SSH with the forced command; a prepared answer to "since" stands for a bad server or line.
        self.ssh = self.script("ssh", f"""if [ "$1" = since ] && [ -e "{self.fake}" ]; then
  cat "{self.fake}"; exit "$(cat "{self.fake}.status" 2>/dev/null || echo 0)"
fi
SSH_ORIGINAL_COMMAND="$*" exec {sys.executable} -B {HERE}/privacy-log-serve.py {self.config}""")
        self.frames = []

    def script(self, name, body):
        path = os.path.join(self.dir, name)
        with open(path, "w") as f:
            f.write(f"#!/bin/bash\n{body}\n")
        os.chmod(path, 0o700)
        return path

    def write_log(self, frames, name="0000000000000001.log"):
        with open(os.path.join(self.log, name), "wb") as f:
            f.write(b"".join(frames))

    def append(self, count):
        prev = self.frames[-1][-32:] if self.frames else ZERO
        self.frames += chain(count, len(self.frames) + 1, prev)
        self.write_log(self.frames)

    def pull(self, *args):
        env = {**os.environ, "PRIVACY_LOG_SSH": self.ssh, "PRIVACY_LOG_DIR": self.mac}
        return subprocess.run([sys.executable, "-B", os.path.join(HERE, "privacy-log-pull.py"), *args], env=env, text=True,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    def serve(self, command):
        env = {**os.environ, "SSH_ORIGINAL_COMMAND": command}
        return subprocess.run([sys.executable, "-B", os.path.join(HERE, "privacy-log-serve.py"), self.config], env=env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def metric(self, name):
        try:
            with open(os.path.join(self.metrics, "kb-privacy-log-pull.prom")) as f:
                for line in f:
                    if line.startswith(f"kb_privacy_log_{name} "):
                        return int(line.split()[1])
        except FileNotFoundError:
            pass
        return 0

    def mark(self):
        try:
            with open(os.path.join(self.mac, "mark.json")) as f:
                return json.load(f)
        except FileNotFoundError:
            return {"seq": 0, "hash": ""}

    def held(self):
        """Every frame the Mac holds, in order."""
        data = b""
        for name in sorted(glob.glob(os.path.join(self.mac, "frames", "*.frames"))):
            with open(name, "rb") as f:
                data += f.read()
        return parse(data)[0]

    def mac_state(self):
        files = {}
        for path in glob.glob(os.path.join(self.mac, "frames", "*")) + [os.path.join(self.mac, "mark.json")]:
            if os.path.exists(path):
                with open(path, "rb") as f:
                    files[path] = f.read()
        return files

    def ok(self, *args):
        result = self.pull(*args)
        self.assertEqual(result.returncode, 0, result.stdout)
        return result

    def set_fake(self, data, status=0):
        with open(self.fake, "wb") as f:
            f.write(data)
        with open(f"{self.fake}.status", "w") as f:
            f.write(str(status))

    def fake_answer(self, items, **head_changes):
        data = b"".join(items)
        parsed = parse(data)[0]
        head = {"frames": len(parsed), "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
                "last_seq": parsed[-1].seq if parsed else 0, "last_hash": parsed[-1].hash.hex() if parsed else "-"}
        head.update(head_changes)
        self.set_fake(json.dumps(head).encode() + b"\n" + data)

    def assert_refused(self, before_state, before_ack):
        # A recognisable last ack: any ack of this pull would replace it.
        with open(os.path.join(self.metrics, "kb-privacy-log-pull.prom"), "w") as f:
            f.write("kb_privacy_log_last_ack_timestamp_seconds 1\nkb_privacy_log_acked_seq 0\n"
                    "kb_privacy_log_integrity_failure_timestamp_seconds 0\n")
        result = self.pull()
        self.assertEqual(result.returncode, 3, result.stdout)
        self.assertIn("ANOMALY", result.stdout)
        self.assertEqual(self.mac_state(), before_state, "the Mac's copy changed")
        self.assertEqual(self.metric("last_ack_timestamp_seconds"), 1, "an anomaly was acknowledged")
        self.assertGreater(before_ack, 0)
        self.assertGreater(self.metric("integrity_failure_timestamp_seconds"), 0)
        self.assertTrue(glob.glob(os.path.join(self.mac, "anomalies", "*", "reason.txt")), "nothing was kept for the owner")
        return result

    def test_pulls_only_new_frames_and_acks_empty_pulls(self):
        self.ok()
        self.assertEqual(self.mark()["seq"], 0)
        first_ack = self.metric("last_ack_timestamp_seconds")
        self.assertGreater(first_ack, 0)
        self.append(3)
        self.ok()
        self.assertEqual(self.mark()["seq"], 3)
        self.assertEqual([f.raw for f in self.held()], self.frames)
        self.assertEqual(self.metric("acked_seq"), 3)
        # Nothing new: acknowledged, nothing written.
        before = self.mac_state()
        os.utime(os.path.join(self.metrics, "kb-privacy-log-pull.prom"), (0, 0))
        result = self.ok()
        self.assertIn("frames=0", result.stdout)
        self.assertEqual(self.mac_state(), before)
        self.assertEqual(self.metric("acked_seq"), 3)
        self.assertGreater(os.path.getmtime(os.path.join(self.metrics, "kb-privacy-log-pull.prom")), 0)
        self.append(2)
        self.ok()
        self.assertEqual(self.mark()["seq"], 5)
        self.assertEqual(len(glob.glob(os.path.join(self.mac, "frames", "*.frames"))), 2)
        self.assertEqual([f.raw for f in self.held()], self.frames)
        self.assertEqual(self.metric("integrity_failure_timestamp_seconds"), 0)

    def test_server_answers_nothing_for_a_mark_it_does_not_hold(self):
        self.append(4)
        last = parse(b"".join(self.frames))[0][-1]
        for command in (f"since 9 {last.hash.hex()}", f"since 4 {'0' * 64}", "since 0 " + "1" * 64, f"since 3 {last.hash.hex()}"):
            result = self.serve(command)
            self.assertNotEqual(result.returncode, 0, command)
            self.assertEqual(result.stdout, b"", command)
        self.assertGreater(self.metric("integrity_failure_timestamp_seconds"), 0)
        good = self.serve(f"since 4 {last.hash.hex()}")
        self.assertEqual(good.returncode, 0)
        self.assertEqual(json.loads(good.stdout)["frames"], 0)
        for command in ("", "since", "since x -", "since 1 -", "ack 0 zz", "alarm whatever", "list", "get a b", "cat /etc/passwd"):
            result = self.serve(command)
            self.assertEqual(result.returncode, 1, command)
            self.assertEqual(result.stdout, b"", command)

    def test_server_shorter_than_the_mac_stops(self):
        self.append(4)
        self.ok()
        before, ack = self.mac_state(), self.metric("last_ack_timestamp_seconds")
        self.write_log(self.frames[:2])
        self.assert_refused(before, ack)

    def test_server_log_replaced_by_another_chain_stops(self):
        self.append(4)
        self.ok()
        before, ack = self.mac_state(), self.metric("last_ack_timestamp_seconds")
        self.write_log(chain(6))
        self.assert_refused(before, ack)

    def test_bad_answers_are_refused(self):
        self.append(2)
        self.ok()
        prev = self.frames[-1][-32:]
        good = chain(3, 3, prev)
        flipped = bytearray(good[1])
        flipped[70] ^= 1
        cases = {
            "a frame changed in transit": [good[0], bytes(flipped), good[2]],
            "a frame missing": [good[0], good[2]],
            "a frame repeated": [good[0], good[0], good[1]],
            "frames swapped": [good[1], good[0], good[2]],
            "an old frame again": [self.frames[-1], *good],
            "a frame of another chain": [good[0], chain(2, 4)[0]],
        }
        for name, frames in cases.items():
            with self.subTest(name):
                before, ack = self.mac_state(), self.metric("last_ack_timestamp_seconds")
                self.fake_answer(frames)
                self.assert_refused(before, ack)
        for name, head in {"fewer bytes announced": {"bytes": 10}, "another SHA-256": {"sha256": "0" * 64},
                           "more frames announced": {"frames": 4}, "another last frame": {"last_seq": 9}}.items():
            with self.subTest(name):
                before, ack = self.mac_state(), self.metric("last_ack_timestamp_seconds")
                self.fake_answer(good, **head)
                self.assert_refused(before, ack)
        os.unlink(self.fake)
        self.ok()
        self.assertEqual(self.mark()["seq"], 2, "a refused answer moved the mark")

    def test_cut_connection_and_crash_are_pulled_again(self):
        self.append(2)
        self.ok()
        self.append(3)
        # The line drops half way: SSH fails, nothing is kept, no alarm.
        whole = self.serve(f"since 2 {self.mark()['hash']}").stdout
        self.set_fake(whole[:len(whole) // 2], status=255)
        before = self.mac_state()
        result = self.pull()
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertEqual(self.mac_state(), before)
        self.assertEqual(self.metric("integrity_failure_timestamp_seconds"), 0)
        os.unlink(self.fake)
        # A pull that wrote its file and died before its mark moved.
        stray = os.path.join(self.mac, "frames", "0000000000000003.frames")
        with open(stray, "wb") as f:
            f.write(b"".join(self.frames[2:4]))
        self.ok()
        self.assertEqual(self.mark()["seq"], 5)
        self.assertEqual([f.raw for f in self.held()], self.frames)
        self.assertEqual(len(glob.glob(os.path.join(self.mac, "unconfirmed", "*"))), 1, "the stray file was not kept")

    def test_overlapping_runs_are_blocked(self):
        self.append(2)
        os.makedirs(self.mac, exist_ok=True)
        with open(os.path.join(self.mac, "pull.lock"), "w") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            result = self.ok()
            self.assertIn("another pull is running", result.stdout)
            self.assertFalse(os.path.exists(os.path.join(self.mac, "mark.json")))
            self.assertEqual(self.metric("last_ack_timestamp_seconds"), 0)
        self.ok()
        self.assertEqual(self.mark()["seq"], 2)

    def test_damaged_local_copy_stops(self):
        self.append(2)
        self.ok()
        self.append(2)
        path = glob.glob(os.path.join(self.mac, "frames", "*.frames"))[0]
        with open(path, "r+b") as f:
            f.seek(70)
            byte = f.read(1)
            f.seek(70)
            f.write(bytes([byte[0] ^ 1]))
        before, ack = self.mac_state(), self.metric("last_ack_timestamp_seconds")
        result = self.pull()
        self.assertEqual(result.returncode, 3, result.stdout)
        self.assertEqual(self.mac_state(), before)
        self.assertEqual(self.metric("last_ack_timestamp_seconds"), ack)
        self.assertGreater(self.metric("integrity_failure_timestamp_seconds"), 0)

    def test_accept_reset_after_a_restore(self):
        self.append(4)
        self.ok()
        old = self.mac_state()
        # The server's replay started a new chain past every number used.
        self.write_log(chain(3, 5, first_kind=KIND_RESET), "0000000000000005.log")
        os.unlink(os.path.join(self.log, "0000000000000001.log"))
        before, ack = self.mac_state(), self.metric("last_ack_timestamp_seconds")
        self.assert_refused(before, ack)
        result = self.pull("--accept-reset", "3")
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertEqual(self.mac_state(), before)
        self.ok("--accept-reset", "4")
        self.assertEqual(self.mark()["seq"], 7)
        kept = glob.glob(os.path.join(self.mac, "chains", "*", "frames", "*.frames"))
        self.assertEqual(len(kept), 1)
        with open(kept[0], "rb") as f:
            self.assertEqual(f.read(), b"".join(self.frames))
        self.assertNotEqual(self.mac_state(), old)
        self.ok()

    def test_accept_reset_refuses_a_chain_that_reuses_numbers(self):
        self.append(4)
        self.ok()
        self.write_log(chain(3, 3, first_kind=KIND_RESET), "0000000000000003.log")
        os.unlink(os.path.join(self.log, "0000000000000001.log"))
        before = self.mac_state()
        result = self.pull("--accept-reset", "4")
        self.assertEqual(result.returncode, 3, result.stdout)
        self.assertEqual(self.mac_state(), before)
        self.assertFalse(glob.glob(os.path.join(self.mac, "chains", "*")))

    def test_torn_end_on_the_server_is_not_sent(self):
        self.append(3)
        with open(os.path.join(self.log, "0000000000000001.log"), "ab") as f:
            f.write(chain(1, 4, self.frames[-1][-32:])[0][:40])
        self.ok()
        self.assertEqual(self.mark()["seq"], 3)


if __name__ == "__main__":
    unittest.main()
