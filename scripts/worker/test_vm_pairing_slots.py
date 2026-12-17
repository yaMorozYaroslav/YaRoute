from contextlib import ExitStack
from hashlib import sha256
import json
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import vm_pairing_worker as worker

CONCURRENT = """
import json
from pathlib import Path
import sys
from unittest.mock import patch
from uuid import uuid4
import vm_pairing_worker as w

w.STATE_SLOTS = Path(sys.argv[1])
w.WORK_SLOTS = Path(sys.argv[2])
w.configure_slot(sys.argv[3])
Path(w.WORKDIR).mkdir(mode=0o700)
w.STATE.mkdir(mode=0o700)
fingerprint = w.prepare()
pending = w.load()
pairing = str(uuid4())
with patch.object(w, "self_test", return_value=True), patch.object(
    w, "request", side_effect=[{"accepted": True}, {"accepted": True, "canRunJobs": False}]
) as remote:
    w.enroll(pairing)
    assert remote.call_args_list[0].args[2] == pending["proof"]
    assert remote.call_args_list[1].args[2] == pending["worker"]
    assert w.load() == {"id": pairing, "worker": pending["worker"]}
# Do not print raw credentials even in the fixture.
print(json.dumps({"fingerprint": fingerprint, "pairing": pairing, "user": w.USER,
                  "workspace": w.WORKDIR, "worker_hash": w.digest(pending["worker"])}))
"""


class PairingSlotsTest(unittest.TestCase):
    def fixture_slot(self, slot):
        names = ("SELECTED_SLOT", "STATE", "STATE_SLOTS", "USER", "WORKDIR", "WORK_SLOTS")
        resets = self.enterContext(ExitStack())
        for name in names:
            resets.enter_context(patch.object(worker, name, getattr(worker, name)))
        worker.configure_slot(slot)

    def test_invalid_slot_aliases_never_select_a_worker_or_path(self):
        for name in ("", ".", "../other", "a/or-b", "a-b", "A", "1a", "a" * 17, "bad\n", "$(id)"):
            with self.subTest(name=name), self.assertRaises(worker.WorkerError):
                worker.configure_slot(name)
        self.assertIsNone(worker.SELECTED_SLOT)
        self.assertEqual(worker.USER, "nyx-vm-worker")

    def test_concurrent_slots_generate_distinct_proofs_credentials_and_pairings(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            states, work = path / "credentials", path / "work"
            states.mkdir(mode=0o700)
            work.mkdir(mode=0o711)
            procs = [subprocess.Popen([sys.executable, "-B", "-c", CONCURRENT, str(states), str(work), slot],
                                      cwd=Path(worker.__file__).parent, stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE, text=True) for slot in ("a", "b")]
            reported = []
            for slot, proc in zip(("a", "b"), procs):
                stdout, stderr = proc.communicate(timeout=10)
                self.assertEqual(proc.returncode, 0, stderr)
                info = json.loads(stdout)
                statefile = states / slot / "pairing.json"
                self.assertEqual(stat.S_IMODE(statefile.stat().st_mode), 0o600)
                self.assertEqual(stat.S_IMODE(statefile.parent.stat().st_mode), 0o700)
                state = json.loads(statefile.read_text())
                self.assertEqual(set(state), {"id", "worker"})
                self.assertEqual(info["pairing"], state["id"])
                self.assertEqual(info["workspace"], str(work / slot))
                self.assertEqual(info["user"], "nyx-vm-s-" + slot)
                self.assertEqual(info["worker_hash"], sha256(state["worker"].encode("ascii")).hexdigest())
                self.assertNotIn(state["worker"], stdout + stderr)
                reported.append(info)
            for field in ("fingerprint", "worker_hash", "pairing", "workspace", "user"):
                self.assertNotEqual(reported[0][field], reported[1][field])

    def test_slot_uses_fixed_isolation_and_cannot_reconfigure(self):
        self.fixture_slot("b")
        with self.assertRaisesRegex(worker.WorkerError, "cannot change"):
            worker.configure_slot("a")
        ident = SimpleNamespace(pw_uid=201, pw_gid=202, pw_shell="/usr/sbin/nologin", pw_name="nyx-vm-s-b")
        with patch.object(worker.pwd, "getpwnam", return_value=ident), patch.object(
            worker.pwd, "getpwall", return_value=[ident]
        ), patch.object(worker.os, "getgrouplist", return_value=[202]), patch.object(
            worker, "private_directory"
        ) as directory, patch.object(worker.subprocess, "run") as process:
            worker.run_transient("self-test")
            worker.run_transient("hostname")
            with self.assertRaisesRegex(worker.WorkerError, "Only fixed"):
                worker.run_transient("bash")
        directory.assert_any_call(worker.WORK_SLOTS, 0, 0o711, 0)
        directory.assert_any_call(Path(worker.WORKDIR), 201, 0o700, 202)
        probe, job = [invocation.args[0] for invocation in process.call_args_list]
        self.assertTrue(any(x.startswith("--unit=nyx-paired-slot-b-") for x in probe))
        self.assertTrue(any(x.startswith("--unit=nyx-paired-slot-b-") for x in job))
        self.assertNotEqual(next(x for x in probe if x.startswith("--unit=")), next(x for x in job if x.startswith("--unit=")))
        self.assertIn("--property=User=nyx-vm-s-b", job)
        self.assertIn("--working-directory=/var/lib/nyx-vm-worker-slots/b", job)
        self.assertIn("--property=PrivateNetwork=yes", job)
        self.assertIn("--property=SystemCallFilter=~socket socketpair io_uring_setup io_uring_enter io_uring_register", job)
        self.assertEqual(probe[-3:], ["--slot", "b", "_offline-self-test"])
        self.assertEqual(job[-1], "/usr/bin/hostname")

    def test_duplicate_uid_is_rejected(self):
        self.fixture_slot("b")
        b = SimpleNamespace(pw_uid=201, pw_gid=202, pw_shell="/usr/sbin/nologin", pw_name="nyx-vm-s-b")
        a = SimpleNamespace(pw_uid=201, pw_name="nyx-vm-s-a")
        with patch.object(worker.pwd, "getpwnam", return_value=b), patch.object(
            worker.pwd, "getpwall", return_value=[a, b]
        ), patch.object(worker.os, "getgrouplist", return_value=[202]):
            with self.assertRaisesRegex(worker.WorkerError, "account failed"):
                worker.worker_identity()

    def test_symlink_to_other_slots_state_is_rejected(self):
        self.fixture_slot("b")
        with tempfile.TemporaryDirectory() as temp:
            parent = Path(temp)
            (parent / "a").mkdir(mode=0o700)
            (parent / "b").symlink_to(parent / "a", target_is_directory=True)
            with patch.object(worker, "STATE_SLOTS", parent), patch.object(worker, "STATE", parent / "b"):
                with self.assertRaisesRegex(worker.WorkerError, "private and owned", msg="state link rejected"):
                    worker.prepare()
            self.assertFalse((parent / "a" / "pairing.json").exists())


if __name__ == "__main__":
    unittest.main()
