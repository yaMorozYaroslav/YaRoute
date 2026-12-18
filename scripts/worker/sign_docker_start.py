#!/usr/bin/env python3
"""The VM owner runs this locally, never in the NestNyx worker or in chat."""
import argparse
import datetime
import hashlib
import hmac
import os
import re
import stat
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("key_file", help="Private, owner-controlled approval key file")
parser.add_argument("pairing_id")
parser.add_argument("request_id")
parser.add_argument("expires_at", help="Exact UTC ISO timestamp displayed in NestNyx")
parser.add_argument("--name")
parser.add_argument("--unit", choices=["docker.service", "containerd.service"])
parser.add_argument("--manifest-digest")
args = parser.parse_args()
named = any(x is not None for x in (args.name, args.unit, args.manifest_digest))
if named and (not args.name or not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", args.name) or not args.unit
              or not re.fullmatch(r"[a-f0-9]{64}", args.manifest_digest or "")):
    parser.error("Enter the exact name, unit and manifest digest shown in the owner panel.")
uuid = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
iso = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z")
if not uuid.fullmatch(args.pairing_id) or not uuid.fullmatch(args.request_id) or not iso.fullmatch(args.expires_at):
    parser.error("Use the exact pairing ID, request ID and UTC expiry from the working panel.")
try:
    remaining = datetime.datetime.fromisoformat(args.expires_at).timestamp() - time.time()
except ValueError:
    parser.error("Invalid expiry")
if not 0 < remaining <= 600:
    parser.error("Expired or out-of-range request")
with os.fdopen(os.open(args.key_file, os.O_RDONLY | os.O_NOFOLLOW)) as handle:
    info = os.fstat(handle.fileno())
    key = handle.read(66).strip()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
            or stat.S_IMODE(info.st_mode) != 0o600 or not re.fullmatch(r"[a-f0-9]{64}", key)):
        parser.error("Expected a private 0600 approval key owned by you.")
print(f"Paired VM ID: {args.pairing_id}\nRequest: {args.request_id}\nExpires: {args.expires_at}", flush=True)
expected = "START " + (args.name if named else "DOCKER")
if named:
    print(f"Owner action: {args.name}; unit: {args.unit}; manifest SHA-256: {args.manifest_digest}")
unit = args.unit if named else "docker.service"
if input(f"To approve only starting {unit} if stopped, type {expected}: ") != expected:
    raise SystemExit("Not approved.")
message = f"nestnyx-dev/admin/v1\nstart_docker_service\n{args.pairing_id}\n{args.request_id}\n{args.expires_at}\n"
if named:
    message = (f"nestnyx-dev/admin/manifest/v1\n{args.name}\n{args.unit}\n{args.manifest_digest}\n"
               f"{args.pairing_id}\n{args.request_id}\n{args.expires_at}\n")
print(hmac.new(bytes.fromhex(key), message.encode("ascii"), hashlib.sha256).hexdigest())
