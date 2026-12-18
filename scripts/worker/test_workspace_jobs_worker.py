import unittest
from unittest.mock import patch
from uuid import uuid4

import vm_pairing_worker as worker


class WorkspaceJobsWorkerTests(unittest.TestCase):
    def setUp(self):
        self.state = {"id": str(uuid4()), "worker": "mock"}
        self.offer = {"workspacePreview": True}
        self.job = {"id": str(uuid4()), "operation": "workspace_shell",
                    "command": "printf workspace-ready"}

    def test_requires_an_offer_and_real_preflight(self):
        with patch.object(worker, "workspace_process", return_value=(1, b"", b"")) as proc, \
                patch.object(worker, "request") as req:
            self.assertIsNone(worker.workspace_tick(self.state, None, {}, False))
            proc.assert_not_called()
            self.assertIsNone(worker.workspace_tick(self.state, None, self.offer, False))
            proc.assert_called_once_with()
            req.assert_not_called()

    def test_fixed_dispatch_and_delivery_only_retry(self):
        args = [(0,b"NYX_WORKSPACE_ISOLATION_OK\n",b""), (0,b"workspace-ready",b"")]
        with patch.object(worker, "workspace_process", side_effect=args) as proc, \
                patch.object(worker, "heartbeat_response", return_value=self.offer) as heartbeat, \
                patch.object(worker, "request", side_effect=[{"job":self.job}, OSError(), {"accepted":True}]) as req:
            pending = worker.workspace_tick(self.state, None, self.offer, True)
            self.assertEqual(pending, {"id":self.job["id"], "exitCode":0,
                                       "stdout":"workspace-ready", "stderr":""})
            self.assertIsNone(worker.workspace_tick(self.state, pending, self.offer, True))
            self.assertEqual(proc.call_count, 2)
            heartbeat.assert_called_once_with(self.state["id"], "mock", True,
                                              maintenance_ready=True, workspace_ready=True)
            self.assertEqual(req.call_args.args[1], "workspace/complete")

    def test_rejects_nonworkspace_job_shape(self):
        with patch.object(worker, "workspace_process", return_value=(0,b"NYX_WORKSPACE_ISOLATION_OK\n",b"")) as proc, \
                patch.object(worker, "heartbeat_response", return_value=self.offer), \
                patch.object(worker, "request", return_value={"job":dict(self.job, unit="docker.service")}):
            with self.assertRaises(worker.WorkerError):
                worker.workspace_tick(self.state, None, self.offer, False)
            proc.assert_called_once_with()
