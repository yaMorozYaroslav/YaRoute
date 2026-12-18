import subprocess
import unittest
from unittest.mock import patch
from uuid import uuid4

import vm_pairing_worker as worker


class MaintenanceWorkerTests(unittest.TestCase):
    def setUp(self):
        self.job = {"id": str(uuid4()), "operation": "inspect_worker_service"}
        self.state = {"id": str(uuid4()), "worker": "synthetic-credential-for-mock-only"}

    def test_only_reads_own_slot_state_using_fixed_arguments(self):
        with patch.object(worker, "SELECTED_SLOT", "personal"), patch.object(
            worker.subprocess, "run",
            return_value=subprocess.CompletedProcess([], 0, stdout=b"ActiveState=active\nSubState=running\n"),
        ) as process:
            self.assertEqual(worker.inspect_worker_service(self.job), {
                "id": self.job["id"], "activeState": "active", "subState": "running",
            })
        process.assert_called_once_with(
            ["/usr/bin/systemctl", "--no-pager", "show",
             "--property=ActiveState", "--property=SubState", "--",
             "nyx-vm-pairing-worker" + "@" + "personal.service"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env={"PATH": "/usr/bin:/bin", "LANG": "C"}, timeout=5, check=False,
        )

    def test_invalid_claims_and_slot_names_never_start_systemctl(self):
        with patch.object(worker.subprocess, "run") as process:
            for job in (dict(self.job, unit="ssh.service"), dict(self.job, operation="restart"),
                        dict(self.job, id="not-a-uuid"), dict(self.job, command="id")):
                with self.assertRaises(worker.WorkerError):
                    worker.inspect_worker_service(job)
            with patch.object(worker, "SELECTED_SLOT", "x/y"):
                with self.assertRaises(worker.WorkerError):
                    worker.inspect_worker_service(self.job)
            process.assert_not_called()

    def test_no_unrecognized_text_leaves_vm(self):
        with patch.object(worker, "SELECTED_SLOT", None), patch.object(
           worker.subprocess, "run",
           return_value=subprocess.CompletedProcess([], 0, stdout=b"ActiveState=unfamiliar\nSubState=unfamiliar\n"),
        ):
            self.assertEqual(worker.inspect_worker_service(self.job), {
                "id": self.job["id"], "activeState": "unknown", "subState": "unknown",
            })

    def test_rolling_upgrade_never_sends_new_field_to_old_server(self):
        old = {"accepted": True, "canRunJobs": True}
        offer = dict(old, maintenancePreview=True)
        ready = dict(offer, canInspectWorkerService=True)
        with patch.object(worker.os, "access", return_value=True), patch.object(
            worker, "request", side_effect=[old, offer, ready, ready,
                worker.WorkerError("heartbeat rejected (HTTP 400)."), old],
        ) as req, patch.object(worker.subprocess, "run") as process:
            self.assertEqual(worker.running_heartbeat(self.state, True, False), (old, False))
            self.assertEqual(worker.running_heartbeat(self.state, True, False), (ready, True))
            self.assertEqual(worker.running_heartbeat(self.state, True, True), (ready, True))
            self.assertEqual(worker.running_heartbeat(self.state, True, True), (old, False))
            self.assertEqual([x.args[-1].get("maintenanceReady") for x in req.call_args_list],
                             [None, None, True, True, True, None])
            process.assert_not_called()

    def test_only_negotiated_approved_jobs_can_reach_fixed_probe(self):
        with patch.object(worker, "request", return_value={"job": self.job}) as req, patch.object(
            worker, "inspect_worker_service", return_value={"id": self.job["id"]},
        ) as inspect:
            self.assertIsNone(worker.maintenance_tick(self.state, None, False))
            req.assert_not_called()
            self.assertEqual(worker.maintenance_tick(self.state, None, True), {"id": self.job["id"]})
            req.assert_called_once_with(self.state["id"], "maintenance/claim", self.state["worker"], {})
            inspect.assert_called_once_with(self.job)
            self.assertEqual(worker.maintenance_tick(self.state, {"id": self.job["id"]}, True),
                             {"id": self.job["id"]})
            self.assertIsNone(worker.maintenance_tick(self.state, {"id": self.job["id"]}, False))
            self.assertEqual(inspect.call_count, 1)
