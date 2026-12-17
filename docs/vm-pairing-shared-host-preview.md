# Two NestNyx owners on one staging VM

A trusted administrator of the VM can run one instance per named slot. Use
separate NestNyx accounts (one pairing per account) and do not give either owner
sudo or their slot credentials. The VM administrator remains trusted with the
host and all worker state; this is not physical multi-tenant isolation against
the administrator. Both diagnostics report the same physical VM hostname.

From the reviewed checkout on an owner-authorized staging VM, install the
worker once and add the template unit. This does not start or enable anything:

```bash
sudo install -d -o root -g root -m 0755 /opt/nyx-vm-pairing
sudo install -o root -g root -m 0644 scripts/worker/vm_pairing_worker.py \
  /opt/nyx-vm-pairing/vm_pairing_worker.py
sudo install -o root -g root -m 0644 scripts/worker/nyx-vm-pairing-worker@.service \
  /etc/systemd/system/nyx-vm-pairing-worker@.service
for slot in a b; do
  sudo systemd-analyze verify "nyx-vm-pairing-worker@${slot}.service"
done
sudo systemctl daemon-reload
```

With the separately approved Dev pairing preview available, use two unambiguous
local slot names such as `a` and `b` (1–16 lowercase letters and digits, first
character a letter). For each slot separately:

```bash
slot=a  # Set b when preparing the second owner.
worker=/opt/nyx-vm-pairing/vm_pairing_worker.py
sudo python3 -I "$worker" --slot "$slot" provision --confirm-admin
sudo python3 -I "$worker" --slot "$slot" prepare --confirm-owner-opt-in
```

Give the displayed `sha256:` fingerprint to **that slot's owner**. The owner
chooses Connect VM in their own NestNyx session and returns only the nonsecret
pairing ID. Never exchange, reuse or export either slot's credentials.
The administrator then runs the matching enrollment and starts that slot only
after the offline isolation test and authenticated readiness succeed:

```bash
slot=a  # Must match the fingerprint and the owner's returned pairing ID.
pairing_id=REPLACE_WITH_THE_PAIRING_ID
sudo python3 -I /opt/nyx-vm-pairing/vm_pairing_worker.py --slot "$slot" enroll "$pairing_id" &&
  sudo systemctl enable --now "nyx-vm-pairing-worker@$slot.service"
```

The service instance uses separate local state and a dedicated non-root child
user and workspace. Private credential roots are mode 0700, credential files
0600, and a slot's child workspace is private to its own unique UID. The
root-owned credential directories are hidden from diagnostics. Slot instances
do not share workspaces, locks, broker sockets or transient unit names.
Both workers use outbound HTTPS only; jobs execute without network or sockets
and can run only the fixed hostname diagnostic. No shell is added.

Stopping your local `a` instance does not stop `b`:
`slot=a; sudo systemctl disable --now "nyx-vm-pairing-worker@${slot}.service"`.
For a full disconnect, that user revokes the pairing in their signed-in
NestNyx session; stopping the unit alone does not revoke its credential.
The administrator should not switch a named slot to another account using
the same credential state. Revoke the old owner, stop the old slot, then
provision a fresh slot alias and credentials.

Old singleton installations still use the original unit, user and credential
paths (no `--slot`). They can stay in place while named slots are tested, or be
revoked by that owner and stopped before the same owner enrolls a fresh named
slot. Do not copy singleton credentials into a slot. The separate owner Bash
pilot service and its credentials are not involved.

Before a rollout, run two private owners simultaneously against separately
approved staging, issue one fixed diagnostic for each, confirm the owner
receipts cannot cross, and revoke/stop only one instance while the other stays
ready. No live execution is implied by installing the template.
