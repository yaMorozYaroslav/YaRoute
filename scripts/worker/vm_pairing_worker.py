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
                          "maintenance/claim", "maintenance/complete"}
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


def heartbeat_response(pairing, secret, passed, *, maintenance_ready=False):
    body = {"offlineSelfTestPassed": passed}
    if maintenance_ready:
        body["maintenanceReady"] = True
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


def start_docker_service(job, pairing):
    """Bounded admin action; validate and durably consume the owner's proof first."""
    if (SELECTED_SLOT is None or os.geteuid() != 0
            or set(job) != {"id", "operation", "expiresAt", "proof"}
            or job.get("operation") != DOCKER_START_ACTION):
        raise WorkerError("Docker start is not authorized.")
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
    with os.fdopen(os.open(STATE / "docker-approval-key", os.O_RDONLY | os.O_NOFOLLOW)) as handle:
        info = os.fstat(handle.fileno())
        key = handle.read(66).strip()
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600
                or not SECRET.fullmatch(key)):
            raise WorkerError("Docker approval key unavailable.")
    message = f"nestnyx-dev/admin/v1\n{DOCKER_START_ACTION}\n{pairing}\n{ident}\n{expires}\n"
    expected = hmac.new(bytes.fromhex(key), message.encode("ascii"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(proof, expected):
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
    receipt = service_state(ident, "docker.service")
    if receipt["activeState"] not in {"inactive", "failed"}:
        return receipt
    if time.time() >= until:
        raise WorkerError("Docker approval expired.")
    result = subprocess.run(
        ["/usr/bin/systemctl", "--no-ask-password", "start", "--", "docker.service"],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        env={"PATH": "/usr/bin:/bin", "LANG": "C"}, timeout=30, check=False,
    )
    if result.returncode:
        # A nonzero start is not a successful receipt.
        return {"id": ident, "activeState": "unknown", "subState": "unknown"}
    return service_state(ident, "docker.service")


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


def maintenance_tick(state, pending, allowed, docker_offered=False):
    if not allowed:
        return None  # Discard a receipt if the pairing/preview is no longer authorized.
    if pending is not None:
        return pending
    docker_ready = bool(docker_offered and SELECTED_SLOT and os.geteuid() == 0
                        and (STATE / "docker-approval-key").is_file()
                        and (STATE / "docker-approval-used").is_dir())
    claim = request(state["id"], "maintenance/claim", state["worker"],
                    {"dockerStartReady": True} if docker_ready else {})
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
    return None if job is None else inspect_worker_service(job)


def serve():
    state = load()
    if "id" not in state or "proof" in state:
        raise WorkerError("Worker must be enrolled before it can start.")
    pairing, key = state["id"], state["worker"]
    pending = None
    maintenance_pending = None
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
                maintenance_pending = maintenance_tick(state, maintenance_pending, allowed, initial.get("dockerStartPreview") is True)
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
