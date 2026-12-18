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

    def test_workspace_uses_fresh_root_and_cleans_after_each_job(self):
        from pathlib import Path
        import tempfile
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as temp:
            def check(root,user,cmd):
                self.assertEqual(root.stat().st_mode & 0o777, 0o755)
                for name in ('work','tmp','proc','dev','run','usr'):
                    self.assertTrue((root/name).is_dir())
                    self.assertFalse(any((root/name).iterdir()))
                self.assertEqual((root/'bin').readlink(), Path('usr/bin'))
                # Some systemd releases leave these empty mount points.
                (root/'etc').mkdir()
                (root/'var').mkdir()
                return 0,b'ok',b''
            with patch.object(worker,'workspace_runtime',return_value=Path(temp)) as runtime, \
                 patch.object(worker,'worker_identity',return_value=SimpleNamespace(pw_uid=999,pw_gid=999)), \
                 patch.object(worker,'run_workspace_unit',side_effect=check) as run:
                self.assertEqual(worker.workspace_process(), (0,b'ok',b''))
                self.assertFalse(any(Path(temp).iterdir()))
                self.assertEqual(worker.workspace_process('printf ok'), (0,b'ok',b''))
                self.assertFalse(any(Path(temp).iterdir()))
                self.assertNotEqual(run.call_args_list[0].args[0],run.call_args_list[1].args[0])
                self.assertEqual(runtime.call_args.kwargs, {'require_opt_in':True})

    def test_commands_cannot_bypass_same_unit_guard(self):
        from types import SimpleNamespace
        import subprocess
        command='printf arbitrary-owner-work'
        def inspect(argv,**kwargs):
            self.assertIn('--property=ProtectSystem=strict', argv)
            self.assertIn('--property=PrivateNetwork=yes', argv)
            self.assertIn('--property=NoNewPrivileges=yes', argv)
            self.assertFalse(any(x.startswith('--property=ReadWritePaths=') for x in argv))
            mounts=next(x for x in argv if x.startswith('--property=TemporaryFileSystem='))
            self.assertIn('/work:rw,nosuid,nodev', mounts)
            self.assertIn('/etc:ro,nosuid,nodev,noexec,size=1M,mode=000', mounts)
            self.assertIn('/var:ro,nosuid,nodev,noexec,size=1M,mode=000', mounts)
            self.assertEqual(argv[-1],'execute')
            self.assertIn(worker.WORKSPACE_PROBE, argv)
            self.assertNotIn(command, argv)
            self.assertEqual(kwargs['stdin'].read(),(command+'\n').encode())
            raise subprocess.SubprocessError("intentional fixture stop")
        with patch.object(worker.subprocess, 'Popen', side_effect=inspect), \
             self.assertRaisesRegex(subprocess.SubprocessError, 'fixture stop'):
            worker.run_workspace_unit('/test/root',SimpleNamespace(pw_uid=999,pw_gid=999),command)
