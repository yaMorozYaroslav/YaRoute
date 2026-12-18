#!/usr/bin/env python3
"""Opt-in Dev pairing worker with fixed offline diagnostics and read-only maintenance."""
import argparse
import fcntl
import hashlib
import hmac
import datetime
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import selectors
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from uuid import uuid4

ORIGIN = "https://dev-nest-nyx-0df80c227630.herokuapp.com"
STATE = Path("/var/lib/nyx-vm-pairing")
USER = "nyx-vm-worker"
WORKDIR = "/var/lib/nyx-vm-worker"
WORKER_FILE = "/opt/nyx-vm-pairing/vm_pairing_worker.py"
STATE_SLOTS = Path("/var/lib/nyx-vm-pairing-slots")
WORK_SLOTS = Path("/var/lib/nyx-vm-worker-slots")
SLOT = re.compile(r"[a-z][a-z0-9]{0,15}", re.ASCII)
SELECTED_SLOT = None
UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", re.ASCII)
SECRET = re.compile(r"[a-f0-9]{64}", re.ASCII)
MAINTENANCE_ACTION = "inspect_worker_service"
DOCKER_START_ACTION = "start_docker_service"
NAMED_START_ACTION = "start_named_service"
NAMED_UNITS = frozenset({"docker.service", "containerd.service"})
ACTIVE_STATES = frozenset({
    "active", "reloading", "inactive", "failed", "activating", "deactivating",
    "maintenance", "refreshing", "unknown",
})
SUB_STATES = frozenset({
    "start-pre", "start", "start-post", "running", "exited", "reload", "stop",
    "stop-watchdog", "stop-sigterm", "stop-sigkill", "stop-post", "final-watchdog",
    "final-sigterm", "final-sigkill", "failed", "dead", "dead-before-auto-restart",
    "failed-before-auto-restart", "auto-restart", "auto-restart-queued", "cleaning",
    "condition", "unknown",
})


class WorkerError(Exception):
    """Only these fixed, nonsecret notices may be printed."""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def digest(secret):
    return hashlib.sha256(secret.encode("ascii")).hexdigest()


def validate_id(value):
    if not isinstance(value, str) or not UUID.fullmatch(value):
        raise WorkerError("Invalid pairing or job ID.")
    return value


def configure_slot(slot):
    # A worker process is tied to one immutable slot, before reading credentials.
    global STATE, USER, WORKDIR, SELECTED_SLOT
    if not isinstance(slot, str) or not SLOT.fullmatch(slot):
        raise WorkerError("Invalid local worker slot; use 1–16 lowercase letters and digits, starting with a letter.")
    if SELECTED_SLOT is not None and SELECTED_SLOT != slot:
        raise WorkerError("A worker process cannot change slots.")
    SELECTED_SLOT = slot
    STATE = STATE_SLOTS / slot
    USER = "nyx-vm-s-" + slot
    WORKDIR = str(WORK_SLOTS / slot)


def private_directory(path, owner, mode, group=None):
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != owner
            or stat.S_IMODE(info.st_mode) != mode or (group is not None and info.st_gid != group)):
        raise WorkerError("Unexpected ownership or permissions on a worker directory.")


def worker_identity():
    ident = pwd.getpwnam(USER)
    if (ident.pw_uid == 0 or ident.pw_gid == 0 or ident.pw_shell != "/usr/sbin/nologin"
            or os.getgrouplist(USER, ident.pw_gid) != [ident.pw_gid]
            or (SELECTED_SLOT and any(entry.pw_name != USER and entry.pw_uid == ident.pw_uid
                                     for entry in pwd.getpwall()))):
        raise WorkerError("Dedicated worker account failed verification.")
    return ident


def provision():
    if SELECTED_SLOT is None:
        raise WorkerError("Provisioning requires a named --slot.")
    for parent, mode in ((STATE_SLOTS, 0o700), (WORK_SLOTS, 0o711)):
        try:
            parent.mkdir(mode=mode)
        except FileExistsError:
            pass
        else:
            # Sudo callers may use a restrictive umask; do not make a newly
            # installed workspace parent unsearchable by its children.
            parent.chmod(mode, follow_symlinks=False)
        private_directory(parent, 0, mode, 0)
    try:
        pwd.getpwnam(USER)
    except KeyError:
        subprocess.run(["/usr/sbin/useradd", "--system", "--user-group",
                        "--home-dir", WORKDIR, "--no-create-home",
                        "--shell", "/usr/sbin/nologin", USER],
                       check=True, env={"PATH": "/usr/sbin:/usr/bin:/bin", "LANG": "C.UTF-8"})
    ident = worker_identity()
    STATE.mkdir(mode=0o700, exist_ok=True)
    private_directory(STATE, 0, 0o700, 0)
    work = Path(WORKDIR)
    try:
        work.mkdir(mode=0o700)
    except FileExistsError:
        pass
    else:
        os.chown(work, ident.pw_uid, ident.pw_gid, follow_symlinks=False)
    private_directory(work, ident.pw_uid, 0o700, ident.pw_gid)


def state_path():
    if SELECTED_SLOT is not None:
        private_directory(STATE_SLOTS, os.geteuid(), 0o700)
    info = STATE.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise WorkerError("Pairing state directory must be private and owned by the installer.")
    return STATE / "pairing.json"


def save(state, *, exclusive=False):
    target = state_path()
    with tempfile.NamedTemporaryFile(mode="w", dir=STATE, prefix=".pairing-", delete=False) as f:
        name = f.name
        try:
            os.fchmod(f.fileno(), 0o600)
            json.dump(state, f)
            f.flush()
            os.fsync(f.fileno())
            if exclusive:
                os.link(name, target)
            else:
                os.replace(name, target)
            fd = os.open(STATE, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            Path(name).unlink(missing_ok=True)


def load():
    with os.fdopen(os.open(state_path(), os.O_RDONLY | os.O_NOFOLLOW)) as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600:
            raise WorkerError("Unsafe credential file permissions.")
        state = json.loads(f.read(4096))
    if (not isinstance(state, dict) or set(state) - {"proof", "worker", "id"}
            or not isinstance(state.get("worker"), str) or not SECRET.fullmatch(state["worker"])):
        raise WorkerError("Unexpected pairing state.")
    if "proof" in state and (not isinstance(state["proof"], str) or not SECRET.fullmatch(state["proof"])):
        raise WorkerError("Unexpected enrollment state.")
    if "id" in state:
        validate_id(state["id"])
    return state


def prepare():
    proof, worker = secrets.token_hex(32), secrets.token_hex(32)
    if proof == worker:
        raise WorkerError("Independent credentials were not generated.")
    save({"proof": proof, "worker": worker}, exclusive=True)
    return digest(proof)


def request(pairing, operation, secret, body):
    validate_id(pairing)
    if (operation not in {"enroll", "heartbeat", "claim", "complete",
                          "maintenance/claim", "maintenance/complete", "workspace/claim", "workspace/complete"}
            or not SECRET.fullmatch(secret)):
        raise WorkerError("Invalid worker operation or credential.")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)
    req = urllib.request.Request(
        f"{ORIGIN}/vm-pairing-worker/{pairing}/{operation}",
        data=json.dumps(body).encode("ascii"),
        headers={"Authorization": f"Bearer {secret}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with opener.open(req, timeout=10) as response:
            payload = response.read(16385)
    except urllib.error.HTTPError as error:
        # Never forward a server response body, request headers, or secrets.
        raise WorkerError(f"{operation} rejected (HTTP {error.code}).") from None
    if len(payload) > 16384:
        raise WorkerError("Oversized worker response.")
    result = json.loads(payload)
    if not isinstance(result, dict):
        raise WorkerError("Unexpected worker response.")
    return result


def heartbeat_response(pairing, secret, passed, *, maintenance_ready=False, workspace_ready=False):
    body = {"offlineSelfTestPassed": passed}
    if maintenance_ready:
        body["maintenanceReady"] = True
    if workspace_ready:
        body["workspaceReady"] = True
    result = request(pairing, "heartbeat", secret, body)
    if result.get("accepted") is not True or type(result.get("canRunJobs")) is not bool:
        raise WorkerError("Heartbeat was not accepted.")
    return result


def heartbeat(pairing, secret, passed):
    return heartbeat_response(pairing, secret, passed)["canRunJobs"]


def run_transient(operation):
    # Neither the broker nor the remote API chooses an executable or arguments.
    worker_args = [] if SELECTED_SLOT is None else ["--slot", SELECTED_SLOT]
    fixed = {
        "self-test": ["/usr/bin/python3", "-I", WORKER_FILE, *worker_args, "_offline-self-test"],
        "hostname": ["/usr/bin/hostname"],
    }
    if operation not in fixed:
        raise WorkerError("Only fixed diagnostics are permitted.")
    ident = worker_identity()
    if SELECTED_SLOT is not None:
        private_directory(WORK_SLOTS, 0, 0o711, 0)
    private_directory(Path(WORKDIR), ident.pw_uid, 0o700, ident.pw_gid)
    prefix = "nyx-paired-diagnostic" if SELECTED_SLOT is None else "nyx-paired-slot-" + SELECTED_SLOT
    unit = f"{prefix}-{uuid4()}.service"
    args = [
        "/usr/bin/systemd-run", "--quiet", "--wait", "--pipe", "--collect",
        f"--unit={unit}", "--property=Type=exec", "--property=RuntimeMaxSec=15",
        "--property=TimeoutStopSec=3", "--property=KillMode=control-group",
        "--property=TasksMax=16", "--property=MemoryMax=128M",
        f"--property=User={USER}", f"--property=Group={USER}", f"--working-directory={WORKDIR}",
        "--property=UMask=0077", "--property=NoNewPrivileges=yes", "--property=CapabilityBoundingSet=",
        "--property=PrivateNetwork=yes", "--property=PrivateIPC=yes",
        "--property=PrivateTmp=yes", "--property=PrivateDevices=yes",
        "--property=ProtectSystem=strict", "--property=ProtectHome=yes",
        "--property=ProtectProc=invisible", "--property=ProtectKernelTunables=yes",
        "--property=ProtectKernelModules=yes", "--property=ProtectControlGroups=yes",
        "--property=RestrictNamespaces=yes", "--property=RestrictSUIDSGID=yes",
        "--property=SystemCallArchitectures=native", "--property=SystemCallErrorNumber=EPERM",
        "--property=SystemCallFilter=~socket socketpair io_uring_setup io_uring_enter io_uring_register",
        "--property=IPAddressDeny=any",
        "--property=InaccessiblePaths=-/etc/nyx-dot -/run/credentials -/var/lib/google -/var/lib/cloud -/var/lib/nyx-vm-pairing -/var/lib/nyx-vm-pairing-slots",
        "--", "/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "LANG=C.UTF-8", *fixed[operation],
    ]
    try:
        return subprocess.run(
            args, stdin=subprocess.DEVNULL, capture_output=True, timeout=25,
            env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}, check=False,
        )
    except subprocess.TimeoutExpired:
        subprocess.run(["/usr/bin/systemctl", "stop", unit], capture_output=True, timeout=8, check=False)
        raise WorkerError("Local diagnostic timed out.") from None


def offline_self_test():
    import errno
    import socket
    if os.geteuid() == 0 or pwd.getpwuid(os.geteuid()).pw_name != USER:
        return 1
    if any(os.access(path, os.X_OK) for path in (str(STATE), str(STATE_SLOTS), "/var/lib/nyx-vm-pairing", "/etc/nyx-dot", "/run/credentials")):
        return 1
    if os.access("/run/docker.sock", os.W_OK):
        return 1
    for factory in (lambda: socket.socket(socket.AF_INET), lambda: socket.socket(socket.AF_INET6),
                    lambda: socket.socket(socket.AF_UNIX), socket.socketpair):
        try:
            opened = factory()
        except OSError as error:
            if error.errno not in (errno.EPERM, errno.EACCES):
                return 1
        else:
            for item in opened if isinstance(opened, tuple) else (opened,):
                item.close()
            return 1
    print("PAIRING_OFFLINE_CHECK_OK")
    return 0


def self_test():
    try:
        result = run_transient("self-test")
        return (result.returncode == 0 and result.stdout == b"PAIRING_OFFLINE_CHECK_OK\n"
                and not result.stderr)
    except (WorkerError, OSError, subprocess.SubprocessError):
        return False


def enroll(pairing):
    validate_id(pairing)
    claim = load()
    if claim.get("id") not in (None, pairing):
        raise WorkerError("This worker is already tied to a different pairing ID.")
    if not self_test():
        raise WorkerError("Offline VM isolation self-test failed; not enrolled or marked ready.")
    if "proof" in claim:
        claim["id"] = pairing
        save(claim)
        try:
            result = request(pairing, "enroll", claim["proof"], {"workerCredentialDigest": digest(claim["worker"])})
            if result.get("accepted") is not True:
                raise WorkerError("Enrollment was not accepted.")
        except WorkerError as error:
            # One-time proof can have been consumed before its response reached the VM.
            # Only a successful authenticated, NOT-ready heartbeat proves recovery.
            if str(error) != "enroll rejected (HTTP 401).":
                raise
            heartbeat(pairing, claim["worker"], False)
        save({"id": pairing, "worker": claim["worker"]})
    elif claim.get("id") != pairing:
        raise WorkerError("Enrollment is not initialized.")
    heartbeat(pairing, claim["worker"], True)


def bounded_output(data):
    return data[:1024].decode("utf-8", "replace")


def diagnostic(job):
    if not isinstance(job, dict) or set(job) != {"id", "operation"} or job.get("operation") != "hostname":
        raise WorkerError("Unexpected diagnostic; not executed.")
    ident = validate_id(job["id"])
    try:
        result = run_transient("hostname")
        return {"id": ident, "stdout": bounded_output(result.stdout), "stderr": bounded_output(result.stderr),
                "exitCode": result.returncode if result.returncode >= 0 else 128 - result.returncode}
    except (WorkerError, OSError, subprocess.SubprocessError):
        return {"id": ident, "stdout": "", "stderr": "Local hostname check failed.", "exitCode": 125}


def tick(state, pending, *, validate=self_test):
    pairing, key = state["id"], state["worker"]
    passed = validate()
    allow_jobs = heartbeat(pairing, key, passed)
    return diagnostic_tick(state, pending, passed and allow_jobs)


def diagnostic_tick(state, pending, allowed):
    pairing, key = state["id"], state["worker"]
    if pending is not None:
        return pending, False
    if not allowed:
        return None, False
    claim = request(pairing, "claim", key, {})
    if set(claim) != {"job"}:
        raise WorkerError("Unexpected diagnostic claim.")
    return (None if claim["job"] is None else diagnostic(claim["job"])), True



def local_maintenance_unit():
    # The slot is a local installer setting. No broker value selects a unit.
    if SELECTED_SLOT is None:
        return "nyx-vm-pairing-worker.service"
    if not SLOT.fullmatch(SELECTED_SLOT):
        raise WorkerError("Invalid local worker slot.")
    return f"nyx-vm-pairing-worker@{SELECTED_SLOT}.service"


def inspect_worker_service(job):
    if (not isinstance(job, dict) or set(job) != {"id", "operation"}
            or job.get("operation") != MAINTENANCE_ACTION):
        raise WorkerError("Unexpected maintenance job; not executed.")
    ident = validate_id(job["id"])
    return service_state(ident, local_maintenance_unit())


def service_state(ident, unit):
    receipt = {"id": ident, "activeState": "unknown", "subState": "unknown"}
    try:
        # Fixed read only. No shell, sudo, restart, arbitrary unit, logs, or output upload.
        result = subprocess.run(
            ["/usr/bin/systemctl", "--no-pager", "show",
             "--property=ActiveState", "--property=SubState", "--", unit],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env={"PATH": "/usr/bin:/bin", "LANG": "C"}, timeout=5, check=False,
        )
        if result.returncode or len(result.stdout) > 1024:
            return receipt
        states = {}
        for line in result.stdout.decode("ascii").splitlines():
            name, sep, value = line.partition("=")
            if not sep or name in states or name not in {"ActiveState", "SubState"}:
                return receipt
            states[name] = value
        active, sub = states.get("ActiveState"), states.get("SubState")
        if active in ACTIVE_STATES:
            receipt["activeState"] = active
        if sub in SUB_STATES:
            receipt["subState"] = sub
    except (OSError, UnicodeError, subprocess.SubprocessError):
        pass
    return receipt


def owner_action_catalog():
    """The owner installs a private per-slot manifest. No remote writes to it."""
    if SELECTED_SLOT is None or os.geteuid() != 0:
        return []
    def strict_object(entries):
        value = dict(entries)
        if len(value) != len(entries):
            raise ValueError("Duplicate manifest key")
        return value
    try:
        state_path()
        with os.fdopen(os.open(STATE / "owner-actions.json", os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), "rb") as f:
            info = os.fstat(f.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_gid != 0
                    or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 2048):
                return []
            raw = f.read(2049)
        data = json.loads(raw.decode("ascii"), object_pairs_hook=strict_object)
        if len(raw) > 2048 or not isinstance(data, dict) or set(data) != {"version", "starts"}:
            return []
        entries = data["starts"]
        if type(data["version"]) is not int or data["version"] != 1 or not isinstance(entries, dict) or len(entries) > 8:
            return []
        if any(not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", name) or not isinstance(unit, str)
               or unit not in NAMED_UNITS for name, unit in entries.items()):
            return []
        digest = hashlib.sha256(raw).hexdigest()
        return [{"name": name, "unit": unit, "manifestDigest": digest} for name, unit in sorted(entries.items())]
    except (OSError, UnicodeError, ValueError, WorkerError):
        return []


def start_named_service(job, pairing):
    """Dispatched only for exact locally registered manifest and proof."""
    return start_docker_service(job, pairing, job.get("action"), named=True)


def approval_key_matches(filename, message, proof):
    try:
        with os.fdopen(os.open(STATE / filename, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)) as handle:
            info = os.fstat(handle.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_gid != 0
                    or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size not in (64, 65)):
                return False
            key = handle.read(66).strip()
            if not SECRET.fullmatch(key):
                return False
        expected = hmac.new(bytes.fromhex(key), message.encode("ascii"), hashlib.sha256).hexdigest()
        return hmac.compare_digest(proof, expected)
    except (OSError, UnicodeError, ValueError):
        return False


def start_docker_service(job, pairing, action=None, *, named=False):
    """Bounded admin action; validate and durably consume the owner's proof first."""
    fields = {"id", "operation", "expiresAt", "proof"} | ({"action"} if named else set())
    operation = NAMED_START_ACTION if named else DOCKER_START_ACTION
    if (SELECTED_SLOT is None or os.geteuid() != 0 or not isinstance(job, dict)
            or set(job) != fields or job.get("operation") != operation):
        raise WorkerError("Docker start is not authorized.")
    if named and (not isinstance(action, dict) or action not in owner_action_catalog()):
        raise WorkerError("Owner action is no longer installed.")
    unit = action["unit"] if named else "docker.service"
    ident = validate_id(job["id"])
    pairing = validate_id(pairing)
    expires = job["expiresAt"]
    proof = job["proof"]
    if (not isinstance(expires, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", expires)
            or not isinstance(proof, str) or not SECRET.fullmatch(proof)):
        raise WorkerError("Invalid Docker approval.")
    until = datetime.datetime.fromisoformat(expires).timestamp()
    if not 0 < until - time.time() <= 600:
        raise WorkerError("Docker approval expired or invalid.")
    state_path()
    message = f"nestnyx-dev/admin/v1\n{DOCKER_START_ACTION}\n{pairing}\n{ident}\n{expires}\n"
    if named:
        message = (f"nestnyx-dev/admin/manifest/v1\n{action['name']}\n{unit}\n{action['manifestDigest']}\n"
                   f"{pairing}\n{ident}\n{expires}\n")
    verified = approval_key_matches("docker-approval-key", message, proof)
    if not verified:
        # Optional separate delegate, provisioned only by the VM administrator.
        # It is scoped to the same fixed operations and exact pairing/request.
        prefix = "nestnyx-dev/admin/manifest-totp/v1" if named else "nestnyx-dev/admin/totp/v1"
        verified = approval_key_matches("docker-totp-delegate-key", prefix+"\n"+message.split("\n",1)[1], proof)
    if not verified:
        raise WorkerError("Docker approval was not verified.")
    used = STATE / "docker-approval-used"
    private_directory(used, 0, 0o700, 0)
    fd = os.open(used, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            marker = os.open(ident, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW,
                             0o600, dir_fd=fd)
        except FileExistsError as error:
            raise WorkerError("Docker approval already consumed.") from error
        try:
            os.fsync(marker)
        finally:
            os.close(marker)
        os.fsync(fd)
    finally:
        os.close(fd)
    if time.time() >= until:
        raise WorkerError("Docker approval expired.")
    receipt = service_state(ident, unit)
    if receipt["activeState"] not in {"inactive", "failed"}:
        return receipt
    if time.time() >= until:
        raise WorkerError("Docker approval expired.")
    if named and action not in owner_action_catalog():
        raise WorkerError("Owner action was changed before execution.")
    result = subprocess.run(
        ["/usr/bin/systemctl", "--no-ask-password", "start", "--", unit],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        env={"PATH": "/usr/bin:/bin", "LANG": "C"}, timeout=30, check=False,
    )
    if result.returncode:
        # A nonzero start is not a successful receipt.
        return {"id": ident, "activeState": "unknown", "subState": "unknown"}
    return service_state(ident, unit)


def running_heartbeat(state, passed, negotiated):
    pairing, key = state["id"], state["worker"]
    capable = passed and os.access("/usr/bin/systemctl", os.X_OK)
    ready = bool(capable and negotiated)
    try:
        reply = heartbeat_response(pairing, key, passed, maintenance_ready=ready)
    except WorkerError as error:
        # An older server rejects the new optional property. Fall back only to
        # an old-format read-only heartbeat, never to a maintenance claim.
        if not ready or str(error) != "heartbeat rejected (HTTP 400).":
            raise
        ready = False
        reply = heartbeat_response(pairing, key, passed)
    offer = reply.get("maintenancePreview") is True
    if capable and offer and not ready:
        # First opt-in: the old-format request proved the broker supports it.
        reply = heartbeat_response(pairing, key, True, maintenance_ready=True)
        offer = reply.get("maintenancePreview") is True
    return reply, bool(capable and offer)


def maintenance_tick(state, pending, allowed, docker_offered=False, named_offered=False):
    if not allowed:
        return None  # Discard a receipt if the pairing/preview is no longer authorized.
    if pending is not None:
        return pending
    locally_ready = bool(SELECTED_SLOT and os.geteuid() == 0
                        and ((STATE / "docker-approval-key").is_file() or (STATE / "docker-totp-delegate-key").is_file())
                        and (STATE / "docker-approval-used").is_dir())
    docker_ready = bool(docker_offered and locally_ready)
    registered = owner_action_catalog() if named_offered and locally_ready else []
    options = {"dockerStartReady": True} if docker_ready else {}
    if named_offered:
        options["ownerActions"] = registered
    claim = request(state["id"], "maintenance/claim", state["worker"], options)
    if set(claim) != {"job"}:
        raise WorkerError("Unexpected maintenance claim.")
    job = claim["job"]
    if isinstance(job, dict) and job.get("operation") == DOCKER_START_ACTION:
        if not docker_ready:
            raise WorkerError("Unnegotiated Docker start; not executed.")
        try:
            return start_docker_service(job, state["id"])
        except (WorkerError, ValueError, OSError, subprocess.SubprocessError):
            # Report unknown rather than retry an uncertain start or expose details.
            return {"id": validate_id(job.get("id")), "activeState": "unknown", "subState": "unknown"}
    if isinstance(job, dict) and job.get("operation") == NAMED_START_ACTION:
        if not named_offered or job.get("action") not in registered:
            raise WorkerError("Unnegotiated owner action; not executed.")
        try:
            return start_named_service(job, state["id"])
        except (WorkerError, ValueError, OSError, subprocess.SubprocessError):
            return {"id": validate_id(job.get("id")), "activeState": "unknown", "subState": "unknown"}
    return None if job is None else inspect_worker_service(job)


WORKSPACE_PROBE = r"""
import errno, os, socket, stat, sys

def require(condition, label):
    if not condition:
        raise SystemExit('FAIL: ' + label)

uid, gid, host_run = map(int, sys.argv[1:4])
require(uid != 0 and os.getuid() == os.geteuid() == uid, 'dedicated non-root UID')
require(gid != 0 and os.getgid() == os.getegid() == gid, 'dedicated non-root GID')
require(set(os.getgroups()) <= {gid}, 'no extra groups')
require(os.getcwd() == '/work', 'working directory')
with open('/proc/self/status') as handle:
    status = dict(line.split(':', 1) for line in handle if ':' in line)
require(status.get('NoNewPrivs', '').strip() == '1', 'no new privileges')
for field in ('CapEff', 'CapPrm', 'CapBnd', 'CapAmb'):
    require(int(status.get(field, '1').strip(), 16) == 0, field + ' is not empty')
require(status.get('Seccomp', '').strip() == '2', 'syscall filter active')
with open('/proc/self/mountinfo') as handle:
    mounts = [line.split() for line in handle]
def mount_at(path):
    selected = [line for line in mounts if line[4] == path]
    require(len(selected) == 1, path + ' mount count: ' + str(len(selected)))
    return selected[0]
devices = set()
for path in ('/run', '/etc', '/var', '/work', '/tmp'):
    mount = mount_at(path)
    fstype = mount[mount.index('-')+1]
    require(mount[3] == '/' and fstype == 'tmpfs',
            path + ' must be its own tmpfs; observed type=' + fstype)
    device = os.stat(path).st_dev
    require(device not in devices and device not in (host_run, os.stat('/').st_dev),
            path + ' shares an unexpected filesystem')
    devices.add(device)
    flags = set(mount[5].split(','))
    if path in ('/etc', '/var'):
        require({'ro', 'nosuid', 'nodev', 'noexec'} <= flags, path + ' mount flags')
    if path in ('/work', '/tmp'):
        require({'rw', 'nosuid', 'nodev'} <= flags, path + ' scratch flags')
for path in ('/etc', '/var'):
    require(stat.S_IMODE(os.stat(path).st_mode) == 0, path + ' mount must be mode 000')
for path in ('/home', '/root', '/etc', '/var', '/run/docker.sock', '/run/credentials',
             '/var/lib/nyx-vm-worker-slots', '/var/lib/nyx-vm-pairing-slots', '/usr/local'):
    require(not os.access(path, os.R_OK) and not os.access(path, os.X_OK), path + ' accessible')
for path in ('/run/systemd/private', '/run/systemd/journal/socket',
             '/run/systemd/journal/stdout', '/run/dbus/system_bus_socket'):
    require(not os.path.lexists(path), path + ' exposed')
for label, make in (
    ('IPv4', lambda: socket.socket(socket.AF_INET)),
    ('IPv6', lambda: socket.socket(socket.AF_INET6)),
    ('Unix', lambda: socket.socket(socket.AF_UNIX)),
    ('socketpair', socket.socketpair),
):
    try:
        sockets = make()
    except OSError as exc:
        require(exc.errno in (errno.EACCES, errno.EPERM), label + ' filter error')
    else:
        for fd in sockets if isinstance(sockets, tuple) else (sockets,):
            fd.close()
        require(False, label + ' socket allowed')
for path in ('/work/nyx-preflight', '/tmp/nyx-preflight'):
    with open(path, 'x') as out:
        out.write('ephemeral')
    os.unlink(path)
if sys.argv[4:] == ['execute']:
    os.execve('/usr/bin/bash', ['/usr/bin/bash', '--noprofile', '--norc', '-s'], os.environ)
require(sys.argv[4:] == ['probe'], 'invalid workspace operation')
print('NYX_WORKSPACE_ISOLATION_OK', flush=True)
"""


def workspace_runtime(require_opt_in=True):
    if not SELECTED_SLOT or os.geteuid() != 0:
        raise WorkerError("Workspace pilot requires a named owner slot.")
    state_path()
    if require_opt_in:
        marker = (STATE / "workspace-preview").lstat()
        if (not stat.S_ISREG(marker.st_mode) or marker.st_uid != 0 or marker.st_gid != 0
                or stat.S_IMODE(marker.st_mode) != 0o600 or marker.st_size):
            raise WorkerError("Workspace pilot is not opted in locally.")
    runtime = Path("/run") / ("nyx-vm-workspace-" + SELECTED_SLOT)
    private_directory(runtime, 0, 0o700, 0)
    return runtime


def workspace_process(command=None, *, require_opt_in=True):
    runtime = workspace_runtime(require_opt_in=require_opt_in)
    user = worker_identity()
    with tempfile.TemporaryDirectory(prefix="job-", dir=runtime) as stage:
        # Keep the stage itself 0700. The namespace root inode must be
        # searchable inside the chroot, not from the surrounding host.
        root = Path(stage) / "root"
        root.mkdir()
        root.chmod(0o755)
        for name in ("usr", "work", "tmp", "proc", "dev", "run"):
            entry = root / name
            entry.mkdir()
            entry.chmod(0o755)
        for name in ("bin", "lib", "lib64"):
            (root / name).symlink_to("usr/" + name)
        return run_workspace_unit(root,user,command)


def workspace_self_test():
    for _ in range(2):
        code,out,err = workspace_process(require_opt_in=False)
        if (code,out,err) != (0,b"NYX_WORKSPACE_ISOLATION_OK\n",b""):
            print(f"Workspace isolation failed (exit {code}).",file=sys.stderr)
            # Fixed local probe messages only; never stream services or credentials.
            if err.startswith(b"FAIL: "):
                print(err.decode("utf-8","replace").splitlines()[0][:200],file=sys.stderr)
            return 1
    code,out,err = workspace_process("printf 'NYX_GUARDED_BASH_OK\\n'", require_opt_in=False)
    if (code,out,err) != (0,b"NYX_GUARDED_BASH_OK\n",b""):
        print(f"Guarded Bash check failed (exit {code}).",file=sys.stderr)
        return 1
    print("PASS: two isolation probes and a guarded Bash command. Pairing and feature flags unchanged.")
    return 0


def run_workspace_unit(root,user,command):
    unit="nyx-workspace-"+str(uuid4())+".service"
    argv=["/usr/bin/systemd-run","--quiet","--wait","--pipe","--collect",f"--unit={unit}",
          "--property=Type=exec","--property=RuntimeMaxSec=12","--property=TimeoutStopSec=3",
          "--property=KillMode=control-group","--property=TasksMax=12","--property=MemoryMax=128M",
          "--property=CPUQuota=50%","--property=LimitFSIZE=4194304","--property=LimitNOFILE=64",
          f"--property=User={user.pw_uid}",f"--property=Group={user.pw_gid}",
          f"--property=RootDirectory={root}","--property=WorkingDirectory=/work",
          "--property=BindReadOnlyPaths=/usr:/usr:norbind", "--property=MountAPIVFS=yes",
          # systemd 255 gives ReadWritePaths priority over tmpfs at the same path.
          "--property=TemporaryFileSystem=/work:rw,nosuid,nodev,size=16M,mode=1777 /tmp:rw,nosuid,nodev,size=4M,mode=1777"
          " /etc:ro,nosuid,nodev,noexec,size=1M,mode=000 /var:ro,nosuid,nodev,noexec,size=1M,mode=000",
          "--property=InaccessiblePaths=-+/usr/local", "--property=ProtectSystem=strict",
          "--property=UMask=0077","--property=NoNewPrivileges=yes","--property=CapabilityBoundingSet=",
          "--property=PrivateNetwork=yes","--property=PrivateIPC=yes","--property=PrivateDevices=yes",
          "--property=ProtectHome=yes","--property=ProtectProc=invisible","--property=ProcSubset=pid",
          "--property=ProtectKernelTunables=yes","--property=ProtectKernelModules=yes","--property=ProtectControlGroups=yes",
          "--property=RestrictNamespaces=yes","--property=RestrictSUIDSGID=yes","--property=IPAddressDeny=any",
          "--property=SystemCallArchitectures=native","--property=SystemCallErrorNumber=EPERM",
          "--property=SystemCallFilter=~socket socketpair io_uring_setup io_uring_enter io_uring_register ptrace process_vm_readv process_vm_writev bpf perf_event_open keyctl add_key request_key pidfd_getfd",
          "--","/usr/bin/env","-i","PATH=/usr/bin:/bin","LANG=C.UTF-8","HOME=/work","TMPDIR=/tmp"]
    # The same guard runs inside the actual execution unit, before any
    # caller-provided bytes reach Bash. Separate readiness is not a bypass.
    argv += ["/usr/bin/python3","-I","-c",WORKSPACE_PROBE,str(user.pw_uid),
             str(user.pw_gid),str(os.stat("/run").st_dev),"probe" if command is None else "execute"]
    env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8"}
    # Send command on stdin, not via argv, unit properties or logs. Always drain and cap both outputs.
    with tempfile.TemporaryFile() as inp:
        if command is not None:
            inp.write(command.encode("utf-8") + b"\n")
        inp.seek(0)
        with subprocess.Popen(argv,stdin=inp,stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=env) as proc:
            try:
                output={"stdout":bytearray(),"stderr":bytearray()}
                deadline=time.monotonic()+22
                with selectors.DefaultSelector() as selector:
                    selector.register(proc.stdout,selectors.EVENT_READ,"stdout")
                    selector.register(proc.stderr,selectors.EVENT_READ,"stderr")
                    while selector.get_map():
                        remaining=deadline-time.monotonic()
                        if remaining<=0:
                            raise subprocess.TimeoutExpired("workspace",22)
                        for event,_ in selector.select(remaining):
                            chunk=os.read(event.fd,4096)
                            if not chunk:
                                selector.unregister(event.fileobj)
                            else:
                                seen=output[event.data]
                                seen.extend(chunk[:max(0,2048-len(seen))])
                code=proc.wait(timeout=max(0.01,deadline-time.monotonic()))
                return min(255, code if code>=0 else 128-code),bytes(output["stdout"]),bytes(output["stderr"])
            except BaseException:
                proc.kill()
                try:
                    subprocess.run(["/usr/bin/systemctl","stop","--",unit],stdin=subprocess.DEVNULL,
                                   stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=8,env=env,check=False)
                except (OSError,subprocess.SubprocessError):
                    pass
                raise


def workspace_tick(state, pending, heartbeat_reply, maintenance_negotiated):
    if heartbeat_reply.get("workspacePreview") is not True:
        return None
    if pending is None:
        check=workspace_process()
        if check != (0,b"NYX_WORKSPACE_ISOLATION_OK\n",b""):
            return None
        response=heartbeat_response(state["id"],state["worker"],True,
                                     maintenance_ready=maintenance_negotiated,workspace_ready=True)
        if response.get("workspacePreview") is not True:
            return None
        reply=request(state["id"],"workspace/claim",state["worker"],{})
        job=reply.get("job")
        if set(reply)!={"job"} or (job is not None and (not isinstance(job,dict) or
                set(job)!={"id","operation","command"} or job["operation"]!="workspace_shell")):
            raise WorkerError("Unexpected workspace request.")
        if job is None:
            return None
        ident=validate_id(job["id"])
        command=job["command"]
        if not isinstance(command,str) or not command.strip() or "\x00" in command or len(command.encode("utf-8"))>4096:
            raise WorkerError("Invalid workspace payload; not executed.")
        try:
            code,stdout,stderr=workspace_process(command)
            pending={"id":ident,"exitCode":code,
                     "stdout":stdout.decode("utf-8","replace").replace("\x00","?"),
                     "stderr":stderr.decode("utf-8","replace").replace("\x00","?")}
        except (WorkerError,OSError,ValueError,subprocess.SubprocessError):
            # A timeout may leave side effects within the disposable sandbox. Do not retry.
            pending={"id":ident,"exitCode":125,"stdout":"","stderr":"Local workspace execution was not confirmed."}
    try:
        reply=request(state["id"],"workspace/complete",state["worker"],pending)
        return None if reply.get("accepted") is True else pending
    except WorkerError as exc:
        return None if str(exc).endswith(("(HTTP 401).","(HTTP 404).")) else pending
    except (OSError,ValueError):
        return pending


def serve():
    state = load()
    if "id" not in state or "proof" in state:
        raise WorkerError("Worker must be enrolled before it can start.")
    pairing, key = state["id"], state["worker"]
    pending = None
    maintenance_pending = None
    workspace_pending = None
    maintenance_negotiated = False
    while True:
        initial = None
        try:
            passed = self_test()
            initial, maintenance_negotiated = running_heartbeat(state, passed, maintenance_negotiated)
            pending, _ = diagnostic_tick(state, pending, passed and initial["canRunJobs"])
            if pending is not None:
                result = request(pairing, "complete", key, pending)
                if result.get("accepted") is not True:
                    raise WorkerError("Diagnostic receipt was not accepted.")
                pending = None
        except WorkerError as error:
            if str(error) == "complete rejected (HTTP 404).":
                pending = None
            if str(error) in ("heartbeat rejected (HTTP 401).", "heartbeat rejected (HTTP 404)."):
                # Never claim when revoked, disabled, or disconnected.
                pending = None
                maintenance_pending = None
                maintenance_negotiated = False
            print("VM pairing or diagnostic not currently available.", file=sys.stderr, flush=True)
        except (OSError, ValueError, subprocess.SubprocessError):
            print("VM pairing connection temporarily unavailable.", file=sys.stderr, flush=True)
        if initial is not None:
            try:
                allowed = passed and maintenance_negotiated and initial.get("canInspectWorkerService") is True
                maintenance_pending = maintenance_tick(state, maintenance_pending, allowed, initial.get("dockerStartPreview") is True,
                                                       initial.get("namedStartPreview") is True)
                if maintenance_pending is not None:
                    result = request(pairing, "maintenance/complete", key, maintenance_pending)
                    if result.get("accepted") is not True:
                        raise WorkerError("Maintenance receipt was not accepted.")
                    maintenance_pending = None
            except WorkerError as error:
                if str(error).endswith(("(HTTP 401).", "(HTTP 404).", "(HTTP 409).", "(HTTP 410).")):
                    maintenance_pending = None
                print("Maintenance preview not currently available.", file=sys.stderr, flush=True)
            except (OSError, ValueError, subprocess.SubprocessError):
                print("Maintenance connection temporarily unavailable.", file=sys.stderr, flush=True)
        if initial is None:
            workspace_pending = None
        else:
            try:
                workspace_pending=workspace_tick(state,workspace_pending,initial,maintenance_negotiated)
            except (WorkerError,OSError,ValueError,subprocess.SubprocessError):
                workspace_pending=None
        time.sleep(20)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--slot", help="Named worker slot; omit for the legacy singleton.")
    sub = parser.add_subparsers(dest="action", required=True)
    provision_cli = sub.add_parser("provision")
    provision_cli.add_argument("--confirm-admin", action="store_true", required=True)
    prepare_cli = sub.add_parser("prepare")
    prepare_cli.add_argument("--confirm-owner-opt-in", action="store_true", required=True)
    enroll_cli = sub.add_parser("enroll")
    enroll_cli.add_argument("pairing_id")
    sub.add_parser("serve")
    sub.add_parser("_offline-self-test")
    sub.add_parser("workspace-self-test")
    args = parser.parse_args()
    try:
        if args.slot is not None:
            configure_slot(args.slot)
    except WorkerError as error:
        print(error, file=sys.stderr)
        return 1
    if args.action == "_offline-self-test":
        return offline_self_test()
    if os.geteuid() != 0:
        print("Run the installer and broker as the local administrator.", file=sys.stderr)
        return 1
    try:
        if args.action == "serve":
            serve()
        elif args.action == "workspace-self-test":
            return workspace_self_test()
        elif args.action == "provision":
            provision()
            print("Named worker slot provisioned; no credentials generated and no service started.")
        else:
            lock = state_path().with_name("installer.lock")
            fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "r+") as stream:
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                if args.action == "prepare":
                    print("sha256:" + prepare())  # Pairing fingerprint only.
                else:
                    enroll(args.pairing_id)
                    print("Enrollment accepted; offline readiness verified. Start the service separately.")
    except FileExistsError:
        print("Pairing state already exists; no credential was overwritten.", file=sys.stderr)
        return 1
    except WorkerError as error:
        print(error, file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        print("Could not finish the local pairing operation.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
