#!/usr/bin/env bash
# Owner-operated, one-time Dev Personal enrolment. Never paste the QR into chat.
set -euo pipefail
umask 077
project=${1:-} zone=${2:-} vm=${3:-} slot=${4:-} pair=${5:-}
if [[ "$#" -ne 5 || ! "$project" =~ ^[a-z][a-z0-9-]{4,29}$ || ! "$zone" =~ ^[a-z0-9-]+$ ||
      ! "$vm" =~ ^[a-z][a-z0-9-]{0,62}$ || ! "$slot" =~ ^[a-z][a-z0-9]{0,15}$ ||
      ! "$pair" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]; then
  echo 'Usage: nyx-setup-admin-authenticator.sh PROJECT ZONE VM SLOT PAIRING_ID' >&2
  exit 2
fi
home_dir="$HOME/.config/nestnyx-admin/$pair"
for tool in openssl qrencode heroku gcloud python3; do
  command -v "$tool" >/dev/null || { echo "Install the local $tool utility before setup." >&2; exit 1; }
done
install -d -m 0700 -- "$home_dir"
[[ ! -L "$home_dir" && "$(stat -c '%u %a' "$home_dir")" == "$(id -u) 700" ]] ||
  { echo 'Unsafe local enrollment folder.' >&2; exit 1; }
if [[ ! -s "$home_dir/payload.bin" ]]; then
  [[ ! -e "$home_dir/setup-attempted" ]] ||
    { echo 'Previous enrollment is uncertain; preserve the local folder for recovery.' >&2; exit 1; }
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$home_dir/local.pem" 2>/dev/null
  pub=$(openssl pkey -in "$home_dir/local.pem" -pubout -outform DER |
    openssl base64 -A | tr '+/' '-_' | tr -d '=')
  : > "$home_dir/setup-attempted"
  heroku run --no-tty -a dev-nest-nyx -- node scripts/vm-admin-totp-provision.cjs "$pair" "$pub" |
    python3 -c 'import base64,sys
entries=[line.strip().split(":",1)[1] for line in sys.stdin if line.startswith("NYX_TOTP_SETUP:")]
if len(entries)!=1: raise SystemExit("Expected one encrypted setup response.")
sys.stdout.buffer.write(base64.b64decode(entries[0],validate=True))
' > "$home_dir/payload.tmp"
  mv -T -- "$home_dir/payload.tmp" "$home_dir/payload.bin"
fi
unseal() {
  openssl pkeyutl -decrypt -inkey "$home_dir/local.pem" -pkeyopt rsa_padding_mode:oaep \
    -pkeyopt rsa_oaep_md:sha256 -in "$home_dir/payload.bin"
}
unseal | python3 -c 'import json,sys
d=json.load(sys.stdin); u=d["uri"]
if not u.startswith("otpauth://totp/NestNyx"): raise SystemExit("Unexpected QR payload.")
sys.stdout.write(u)
' | qrencode -t PNG -o "$home_dir/scan-once.png"
export NYX_EXPECTED_PAIRING="$pair" NYX_EXPECTED_VM="$vm" NYX_EXPECTED_SLOT="$slot"
{
  unseal | python3 -c 'import json,os,re,sys
d=json.load(sys.stdin); k=d["workerApprovalKey"]
if not re.fullmatch(r"[a-f0-9]{64}",k): raise SystemExit("Unexpected pairing material.")
print("DELEGATE = "+repr(k))
print("PAIRING = "+repr(os.environ["NYX_EXPECTED_PAIRING"]))
print("VM = "+repr(os.environ["NYX_EXPECTED_VM"]))
print("SLOT = "+repr(os.environ["NYX_EXPECTED_SLOT"]))
'
  cat <<'PY'
import os, json, stat, subprocess
from pathlib import Path
assert os.geteuid()==0
assert subprocess.check_output(['/usr/bin/hostname','-s'],text=True).strip()=='dot-assystant'
worker=Path('/opt/nyx-vm-pairing/vm_pairing_worker.py')
if b'docker-totp-delegate-key' not in worker.read_bytes():
    raise SystemExit('Install the authenticator-aware worker before setup.')
base=Path('/var/lib/nyx-vm-pairing-slots') / SLOT
info=base.lstat()
if not stat.S_ISDIR(info.st_mode) or info.st_uid!=0 or stat.S_IMODE(info.st_mode)!=0o700:
    raise SystemExit('Unexpected worker slot.')
with os.fdopen(os.open(base/'pairing.json',os.O_RDONLY|os.O_NOFOLLOW)) as handle:
    current=json.load(handle)
if current.get('id')!=PAIRING or 'proof' in current:
    raise SystemExit('Pairing changed; nothing written.')
target=base/'docker-totp-delegate-key'
try:
    fd=os.open(target,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
except FileExistsError:
    info=target.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid!=0 or stat.S_IMODE(info.st_mode)!=0o600 or target.read_text().strip()!=DELEGATE:
        raise SystemExit('An independent delegate key already exists; not overwriting it.')
else:
    with os.fdopen(fd,'w') as f:
        f.write(DELEGATE+'\n')
        f.flush()
        os.fsync(f.fileno())
print('The paired VM received the limited admin delegate. No action was run.')
PY
} | gcloud compute ssh "$vm" \
    --project="$project" --zone="$zone" --tunnel-through-iap \
    --command='sudo -n /usr/bin/python3 -I -'
printf 'Open this local image, scan it once, then delete it: %s\n' "$home_dir/scan-once.png"
rm -f -- "$home_dir/local.pem" "$home_dir/payload.bin" "$home_dir/setup-attempted"
