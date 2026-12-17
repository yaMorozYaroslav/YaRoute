import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

import dot_dev_shell as worker


class DevShellTest(unittest.TestCase):
    def test_fixed_systemd_boundary(self):
        args = worker.unit_args(str(uuid4()))
        self.assertIn("--property=User=nyx-dev-shell", args)
        self.assertIn("--property=NoNewPrivileges=yes", args)
        self.assertIn("--property=KillMode=control-group", args)
        self.assertIn("--property=ProtectHome=yes", args)
        self.assertIn("--property=PrivateNetwork=yes", args)
        self.assertIn("--property=PrivateIPC=yes", args)
        self.assertIn("--property=SystemCallArchitectures=native", args)
        self.assertIn("--property=SystemCallErrorNumber=EPERM", args)
        self.assertIn(
            "--property=SystemCallFilter=~socket socketpair io_uring_setup io_uring_enter io_uring_register",
            args,
        )
        self.assertNotIn("--property=RestrictAddressFamilies=none", args)
        for property in ("PrivateNetwork", "PrivateIPC", "SystemCallArchitectures",
                         "SystemCallErrorNumber", "SystemCallFilter"):
            self.assertEqual(sum(arg.startswith(f"--property={property}=") for arg in args), 1)
        self.assertTrue(any("169.254.0.0/16" in arg for arg in args))
        with self.assertRaises(ValueError):
            worker.unit_args("--uid=0")

    def test_receipt_stdout_stderr_exit_code_and_cap(self):
        # Exercise the actual output capture locally, not the live systemd sandbox.
        with patch.object(worker, "unit_args", return_value=["/bin/bash", "-s"]):
            result = worker.execute({"id": str(uuid4()), "command":
                                     "printf hello; printf error >&2; head -c 9000 /dev/zero | tr '\\000' x; exit 7"})
        self.assertEqual(result["exitCode"], 7)
        self.assertTrue(result["stdout"].startswith("hello"))
        self.assertEqual(len(result["stdout"]), worker.OUTPUT_MAX)
        self.assertEqual(result["stderr"], "error")
        self.assertTrue(result["truncated"])

    def test_duplicate_run_tombstone(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"STATE_DIRECTORY": tmp}):
            job_id = str(uuid4())
            self.assertTrue(worker.reserve(job_id))
            self.assertFalse(worker.reserve(job_id))
            self.assertTrue((Path(tmp) / job_id).is_file())


if __name__ == "__main__":
    unittest.main()
