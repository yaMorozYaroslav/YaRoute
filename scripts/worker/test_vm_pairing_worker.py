from pathlib import Path
import os
import stat
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from uuid import uuid4

import vm_pairing_worker as worker


class PairingWorkerTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        patcher = patch.object(worker, "STATE", self.directory)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.ident = str(uuid4())

    def test_prepare_only_returns_digest_and_never_replaces(self):
        fingerprint = worker.prepare()
        saved = worker.load()
        self.assertEqual(fingerprint, worker.digest(saved["proof"]))
        self.assertNotEqual(saved["proof"], saved["worker"])
        self.assertNotIn(fingerprint, saved.values())
        self.assertEqual(stat.S_IMODE(worker.state_path().stat().st_mode), 0o600)
        with self.assertRaises(FileExistsError):
            worker.prepare()
        self.assertEqual(worker.load(), saved)

    def test_enrollment_fail_closed_before_any_http(self):
        worker.prepare()
        with patch.object(worker, "self_test", return_value=False), patch.object(worker, "request") as http:
            with self.assertRaisesRegex(worker.WorkerError, "self-test failed"):
                worker.enroll(self.ident)
            http.assert_not_called()
        self.assertNotIn("id", worker.load())

    def test_enrollment_consumes_local_proof_and_uses_independent_worker_credential(self):
        worker.prepare()
        saved = worker.load()
        with patch.object(worker, "self_test", return_value=True), patch.object(
            worker, "request", side_effect=[{"accepted": True}, {"accepted": True, "canRunJobs": False}]
        ) as http:
            worker.enroll(self.ident)
        self.assertEqual(http.call_args_list[0].args, (
            self.ident, "enroll", saved["proof"], {"workerCredentialDigest": worker.digest(saved["worker"])}
        ))
        self.assertEqual(http.call_args_list[1].args, (
            self.ident, "heartbeat", saved["worker"], {"offlineSelfTestPassed": True}
        ))
        self.assertEqual(worker.load(), {"id": self.ident, "worker": saved["worker"]})

    def test_recover_consumed_enrollment_without_releasing_command_access_first(self):
        worker.prepare()
        with patch.object(worker, "self_test", return_value=True), patch.object(
            worker, "request", side_effect=[
                worker.WorkerError("enroll rejected (HTTP 401)."),
                {"accepted": True, "canRunJobs": False},
                {"accepted": True, "canRunJobs": False},
            ],
        ) as http:
            worker.enroll(self.ident)
        self.assertIs(http.call_args_list[1].args[-1]["offlineSelfTestPassed"], False)
        self.assertIs(http.call_args_list[2].args[-1]["offlineSelfTestPassed"], True)
        self.assertNotIn("proof", worker.load())

    def test_invalid_claim_never_executes(self):
        with patch.object(worker, "run_transient") as run:
            for job in (
                {"id": self.ident, "operation": "bash"},
                {"id": self.ident, "operation": "hostname", "command": "ls"},
                {"id": "../etc", "operation": "hostname"},
            ):
                with self.assertRaises(worker.WorkerError):
                    worker.diagnostic(job)
            run.assert_not_called()

    def test_pairing_only_or_failed_check_cannot_claim(self):
        state = {"id": self.ident, "worker": "a" * 64}
        for passed, allowed in ((True, False), (False, True), (False, False)):
            with patch.object(worker, "request", return_value={"accepted": True, "canRunJobs": allowed}) as http:
                self.assertEqual(worker.tick(state, None, validate=lambda: passed), (None, False))
                http.assert_called_once_with(self.ident, "heartbeat", state["worker"], {"offlineSelfTestPassed": passed})

    def test_claim_only_dispatches_a_fixed_hostname(self):
        state = {"id": self.ident, "worker": "a" * 64}
        job = {"id": str(uuid4()), "operation": "hostname"}
        with patch.object(worker, "run_transient", return_value=subprocess.CompletedProcess(
            [], 0, stdout=b"nyx-example\n", stderr=b""
        )) as run, patch.object(worker, "request", side_effect=[
            {"accepted": True, "canRunJobs": True}, {"job": job},
        ]) as http:
            receipt, claimed = worker.tick(state, None, validate=lambda: True)
        run.assert_called_once_with("hostname")
        self.assertEqual(http.call_args_list[1].args, (self.ident, "claim", state["worker"], {}))
        self.assertTrue(claimed)
        self.assertEqual(receipt, {"id": job["id"], "stdout": "nyx-example\n", "stderr": "", "exitCode": 0})

    def test_transient_arguments_include_socket_and_privilege_boundaries(self):
        info = SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=111, st_gid=122)
        user = SimpleNamespace(pw_uid=111, pw_gid=122, pw_shell="/usr/sbin/nologin")
        with patch.object(worker.pwd, "getpwnam", return_value=user), patch.object(
            worker.os, "getgrouplist", return_value=[122]
        ), patch.object(Path, "lstat", return_value=info), patch.object(worker.subprocess, "run") as process:
            worker.run_transient("hostname")
        args, kwargs = process.call_args
        cmd = args[0]
        self.assertEqual(cmd[-6:], ["--", "/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "LANG=C.UTF-8", "/usr/bin/hostname"])
        self.assertIn("--property=PrivateNetwork=yes", cmd)
        self.assertIn("--property=NoNewPrivileges=yes", cmd)
        self.assertIn("--property=SystemCallFilter=~socket socketpair io_uring_setup io_uring_enter io_uring_register", cmd)
        self.assertNotIn("/usr/bin/bash", cmd)
        self.assertEqual(kwargs["env"], {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"})

    def test_state_refuses_symlink_and_insecure_mode(self):
        path = self.directory / "pairing.json"
        path.symlink_to("/etc/passwd")
        with self.assertRaises(OSError):
            worker.load()
        path.unlink()
        worker.prepare()
        os.chmod(path, 0o644)
        with self.assertRaisesRegex(worker.WorkerError, "permissions"):
            worker.load()


if __name__ == "__main__":
    unittest.main()
