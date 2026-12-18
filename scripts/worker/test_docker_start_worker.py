import datetime
import hashlib
import hmac
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import vm_pairing_worker as worker


class DockerStartTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        loc = Path(directory.name)
        os.chmod(loc, 0o700)
        key = loc / "docker-approval-key"
        self.key = os.urandom(32)
        key.write_text(self.key.hex() + "\n")
        key.chmod(0o600)
        (loc / "docker-approval-used").mkdir(mode=0o700)
        self.pair = str(uuid4())
        expiry = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=180)
        self.job = {"id": str(uuid4()), "operation": "start_docker_service",
                    "expiresAt": expiry.isoformat(timespec="milliseconds").replace("+00:00", "Z")}
        self.job["proof"] = self.sign(self.job)
        fstat = os.fstat
        uid = os.geteuid()
        def fstat_as_root(fd):
            st = fstat(fd)
            return SimpleNamespace(st_mode=st.st_mode, st_uid=0 if st.st_uid == uid else st.st_uid)
        for obj, name, value in ((worker, "SELECTED_SLOT", "personal"),
                                 (worker, "STATE", loc), (worker, "state_path", lambda: None),
                                 (worker, "private_directory", lambda *_: None),
                                 (os, "geteuid", lambda: 0), (os, "fstat", fstat_as_root)):
            mock = patch.object(obj, name, value)
            mock.start()
            self.addCleanup(mock.stop)

    def sign(self, job):
        raw = f"nestnyx-dev/admin/v1\nstart_docker_service\n{self.pair}\n{job['id']}\n{job['expiresAt']}\n"
        return hmac.new(self.key, raw.encode("ascii"), hashlib.sha256).hexdigest()

    def test_only_exact_approved_action_is_one_shot(self):
        with patch.object(worker, "service_state", side_effect=[
            {"activeState": "inactive", "subState": "dead"}, {"activeState": "active", "subState": "running"},
        ]) as show, patch.object(worker.subprocess, "run",
                                 return_value=subprocess.CompletedProcess([], 0)) as run:
            self.assertEqual(worker.start_docker_service(self.job, self.pair)["activeState"], "active")
            with self.assertRaises(worker.WorkerError):
                worker.start_docker_service(self.job, self.pair)
        self.assertEqual(run.call_args.args[0],
                         ["/usr/bin/systemctl", "--no-ask-password", "start", "--", "docker.service"])
        self.assertEqual(run.call_count, 1)
        self.assertEqual([x.args[1] for x in show.call_args_list], ["docker.service"] * 2)

    def test_bad_pair_proof_expiry_or_arguments_never_touch_service(self):
        expired = dict(self.job, expiresAt="2000-01-01T00:00:00.000Z")
        expired["proof"] = self.sign(expired)
        with patch.object(worker, "service_state") as show:
            for job, pair in ((self.job, str(uuid4())), (dict(self.job, proof="0"*64), self.pair),
                              (dict(self.job, id=str(uuid4())), self.pair), (expired, self.pair),
                              (dict(self.job, unit="ssh.service"), self.pair)):
                with self.assertRaises(worker.WorkerError):
                    worker.start_docker_service(job, pair)
            show.assert_not_called()

    def test_running_docker_is_not_restarted(self):
        with patch.object(worker, "service_state", return_value={"activeState": "active", "subState": "running"}):
            with patch.object(worker.subprocess, "run") as process:
                worker.start_docker_service(self.job, self.pair)
                process.assert_not_called()
