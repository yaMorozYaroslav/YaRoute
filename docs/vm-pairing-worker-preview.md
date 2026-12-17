# Optional Dev pairing worker: staged operator instructions

This is a **Dev preview**, not a production rollout. Apply after the pairing
backend preview. The hostname diagnostic additionally depends on the separately
gated backend diagnostic patch. An account without a VM remains fully usable.
Dot is optional; the VM worker speaks directly to NestNyx over outbound HTTPS.
No inbound port, general command string, SSH service, or root job is added.

The worker script only talks to the existing dev-nest-nyx HTTPS origin and does
not follow redirects. The broker starts a transient service as a dedicated
unprivileged Linux user. Only locally-defined self-test and hostname
executables are possible. No private tokens are shown to the tenant or copied
through chat. Preview reviewers must verify that the exact host enforces the
transient service's protections before using the reported readiness as evidence.

## Install on your own staging Linux VM

Use a systemd host with Python 3, sudo, and HTTPS egress. Run the following from
a trusted checkout of the reviewed staging commit. Installation alone does not
enroll, start the unit or enable any backend feature.

```bash
(
  set -euo pipefail
  if ! id nyx-vm-worker >/dev/null 2>&1; then
    sudo useradd --system --user-group --home-dir /var/lib/nyx-vm-worker \
      --no-create-home --shell /usr/sbin/nologin nyx-vm-worker
  fi
  test "$(id -Gn nyx-vm-worker)" = nyx-vm-worker
  test "$(getent passwd nyx-vm-worker | cut -d: -f7)" = /usr/sbin/nologin
  sudo install -d -o nyx-vm-worker -g nyx-vm-worker -m 0700 /var/lib/nyx-vm-worker
  sudo install -d -o root -g root -m 0700 /var/lib/nyx-vm-pairing
  sudo install -d -o root -g root -m 0755 /opt/nyx-vm-pairing
  sudo install -o root -g root -m 0644 scripts/worker/vm_pairing_worker.py \
    /opt/nyx-vm-pairing/vm_pairing_worker.py
  sudo install -o root -g root -m 0644 scripts/worker/nyx-vm-pairing-worker.service \
    /etc/systemd/system/nyx-vm-pairing-worker.service
  sudo systemd-analyze verify /etc/systemd/system/nyx-vm-pairing-worker.service
  sudo systemctl daemon-reload
)
```

## Explicit opt-in enrollment

Only after a preview operator has approved and enabled the pairing feature:

1. On the VM, run
   `sudo python3 -I /opt/nyx-vm-pairing/vm_pairing_worker.py prepare --confirm-owner-opt-in`.
   It generates two **independent** random credentials in private local state
   and prints only a shareable `sha256:` pairing fingerprint.
2. In your own authenticated NestNyx session, choose **Connect VM** and paste
   the whole fingerprint (or pass the hex portion after `sha256:` to the
   pairing-begin tool). Copy back the nonsecret pairing ID within 10 minutes.
3. On the same VM, run
   `sudo python3 -I /opt/nyx-vm-pairing/vm_pairing_worker.py enroll PAIRING_ID`.
   A failed local self-test blocks enrollment/readiness. A successful enrollment
   invalidates the proof and removes it from the active local file. Only the
   independent worker credential remains for heartbeat and fixed diagnostics.
4. Only on success, run `sudo systemctl enable --now nyx-vm-pairing-worker`.
   Verify your own pairing status shows `ready`. The worker rechecks local
   isolation before each readiness heartbeat. The server remains free to deny
   job execution: without the separate diagnostics flag the VM can be ready but
   `canRunJobs` stays false.

Before rollout, verify worker permission denial, revoked/expired enrollment,
stale heartbeat, simulated loss of an enrollment response, and two independent
owners on two staging VMs. With the optional diagnostics flag explicitly on,
prove a fixed hostname receipt and verify it is not visible to the other owner.

To disconnect, use the NestNyx owner's revoke action and run
`sudo systemctl disable --now nyx-vm-pairing-worker` on the VM. Do not copy
the private state directory to another VM. A fresh pairing needs a fresh
private state directory after the old server-side record has been revoked.
