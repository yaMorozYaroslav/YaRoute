#!/usr/bin/env python3
"""Private Dev poller; commands run as a separate user in a transient systemd service."""
import json
import os
from pathlib import Path
import re
import selectors
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

ORIGIN = "https://dev-nest-nyx-0df80c227630.herokuapp.com"
HOME = "/var/lib/nyx-dev-shell"
USER = "nyx-dev-shell"
OUTPUT_MAX = 8192
JOB_TIMEOUT = 105
UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", re.ASCII)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def request(opener, token, endpoint, body):
    req = urllib.request.Request(
        f"{ORIGIN}/dot-dev-shell-worker/{endpoint}",
        data=json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    with opener.open(req, timeout=10) as response:
        payload = response.read(65537)
        if len(payload) > 65536:
            raise ValueError("Oversized worker response")
        return json.loads(payload)


def unit_args(job_id):
    if not isinstance(job_id, str) or not UUID.fullmatch(job_id):
        raise ValueError("Invalid job ID")
    return [
        "/usr/bin/systemd-run", "--quiet", "--wait", "--pipe", "--collect",
        f"--unit=nyx-dev-shell-job-{job_id}.service", "--property=Type=exec",
        "--property=RuntimeMaxSec=90", "--property=TimeoutStopSec=3",
        "--property=KillMode=control-group", "--property=TasksMax=64",
        "--property=MemoryMax=512M", "--property=CPUQuota=100%",
        f"--property=User={USER}", f"--property=Group={USER}",
        f"--working-directory={HOME}", "--property=UMask=0077",
        "--property=NoNewPrivileges=yes", "--property=CapabilityBoundingSet=",
        "--property=PrivateTmp=yes", "--property=PrivateDevices=yes",
        "--property=PrivateNetwork=yes", "--property=PrivateIPC=yes",
        "--property=ProtectSystem=strict", "--property=ProtectHome=yes",
        "--property=ProtectProc=invisible", "--property=ProtectKernelTunables=yes",
        "--property=ProtectKernelModules=yes", "--property=ProtectControlGroups=yes",
        "--property=RestrictNamespaces=yes", "--property=RestrictSUIDSGID=yes",
        # The transient D-Bus API in systemd 255 rejects the unit-file literal "none".
        "--property=SystemCallArchitectures=native",
        "--property=SystemCallErrorNumber=EPERM",
        "--property=SystemCallFilter=~socket socketpair io_uring_setup io_uring_enter io_uring_register",
        "--property=IPAddressDeny=169.254.0.0/16 fd20:ce::254/128 fe80::/10",
        "--property=InaccessiblePaths=-/etc/nyx-dot -/run/credentials -/var/lib/google -/var/lib/cloud",
        f"--property=ReadWritePaths={HOME}",
        "--", "/usr/bin/env", "-i", f"HOME={HOME}", f"USER={USER}",
        "PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8",
        "/usr/bin/bash", "--noprofile", "--norc", "-s",
    ]


def execute(job):
    job_id, command = job["id"], job["command"]
    args = unit_args(job_id)
    if not isinstance(command, str) or not 1 <= len(command) <= 8192 or "\0" in command:
        raise ValueError("Invalid command")
    captured = {"stdout": bytearray(), "stderr": bytearray()}
    truncated = False
    # A separate, anonymous input file avoids blocking while draining subprocess pipes.
    with tempfile.TemporaryFile() as script:
        script.write(command.encode("utf-8") + b"\n")
        script.seek(0)
        with subprocess.Popen(args, stdin=script, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}) as child:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ, "stdout")
                selector.register(child.stderr, selectors.EVENT_READ, "stderr")
                deadline = time.monotonic() + JOB_TIMEOUT
                while selector.get_map() and time.monotonic() < deadline:
                    for key, _ in selector.select(max(0, deadline - time.monotonic())):
                        data = os.read(key.fd, OUTPUT_MAX)
                        if not data:
                            selector.unregister(key.fileobj)
                            continue
                        buf = captured[key.data]
                        room = OUTPUT_MAX - len(buf)
                        buf.extend(data[:room])
                        truncated |= len(data) > room
                try:
                    code = child.wait(timeout=max(0, deadline - time.monotonic()))
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
                    try:
                        subprocess.run(
                            ["/usr/bin/systemctl", "stop", f"nyx-dev-shell-job-{job_id}.service"],
                            timeout=8, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
                        )
                    except (OSError, subprocess.TimeoutExpired):
                        pass  # The transient service has its own independent runtime limit.
                    code = 124
                    truncated = True
    return {"id": job_id, "exitCode": code if code >= 0 else 128 - code,
            **{name: buf.decode("utf-8", errors="replace") for name, buf in captured.items()},
            "truncated": truncated}


def reserve(job_id):
    # This directory is owned by root and never mounted writable for jobs.
    if not isinstance(job_id, str) or not UUID.fullmatch(job_id):
        raise ValueError("Invalid job ID")
    path = Path(os.environ["STATE_DIRECTORY"]) / job_id
    try:
        with path.open("x") as marker:
            marker.write("claimed\n")
            marker.flush()
            os.fsync(marker.fileno())
        directory = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        return True
    except FileExistsError:
        return False


def main():
    if os.geteuid() != 0:
        raise SystemExit("The poller must start the isolated system service")
    token = (Path(os.environ["CREDENTIALS_DIRECTORY"]) / "worker-token").read_text().strip()
    if not re.fullmatch(r"[a-f0-9]{64}", token):
        raise SystemExit("Invalid worker credential")
    opener = urllib.request.build_opener(NoRedirect)
    pending = None
    while True:
        try:
            if pending is None:
                job = request(opener, token, "claim", {})["job"]
                if job:
                    if reserve(job["id"]):
                        pending = execute(job)
                    else:
                        pending = {"id": job["id"], "exitCode": 125, "stdout": "",
                                   "stderr": "Already claimed earlier; not executed again.",
                                   "truncated": False}
            if pending is not None:
                try:
                    response = request(opener, token, "complete", pending)
                    if response.get("accepted") is not True:
                        raise ValueError("Receipt not accepted")
                    pending = None
                except urllib.error.HTTPError as error:
                    if error.code == 404:
                        pending = None  # The server lost/expired the job. Never rerun it.
                    raise
        except (OSError, ValueError, KeyError) as error:
            print(f"Dev shell worker request or execution failed: {type(error).__name__}", flush=True)
        time.sleep(5)


if __name__ == "__main__":
    main()
