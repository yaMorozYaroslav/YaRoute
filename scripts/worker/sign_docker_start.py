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
args = parser.parse_args()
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
if input("To approve only starting docker.service if stopped, type START DOCKER: ") != "START DOCKER":
    raise SystemExit("Not approved.")
message = f"nestnyx-dev/admin/v1\nstart_docker_service\n{args.pairing_id}\n{args.request_id}\n{args.expires_at}\n"
print(hmac.new(bytes.fromhex(key), message.encode("ascii"), hashlib.sha256).hexdigest())
