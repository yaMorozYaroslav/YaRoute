# Owner-approved Docker start (Dev staging only)

This preview adds one action, not an SSH or sudo facility. The only possible change
is one fixed systemd start of docker.service if the observed state is inactive or
failed. Running, reloading or transitioning Docker is not restarted. No packages,
containers, arguments, shell, other services or Docker socket are exposed. A failed
or indeterminate start can return an unknown state; never rerun it automatically.

The Dev maintenance preview and the separate NYX_VM_DOCKER_START_PREVIEW flag must
both be enabled on the designated Dev app. Keep both off during initial deployment
and leave Pro untouched. This does not authorize or change any other paired VM.

## Staging procedure

1. Deploy the reviewed version with the Docker flag unset. Confirm the Dev build
   and existing pairing/hostname still work. Install the matching worker and unit
   only on the already enrolled named test slot, retaining the old files for rollback.
   Do not enroll again or change its worker credential.
2. On an owner-controlled device, generate a unique 32-byte random key in lowercase
   hex in a private 0600 file. Provision the same key once over an already authorized
   encrypted administrative channel to the exact slot's root:root 0600
   docker-approval-key file under /var/lib/nyx-vm-pairing-slots/<slot>/.
   In the same slot create docker-approval-used owned by root:root with mode 0700,
   the only additional worker-writable path. Never put the key in chat, Heroku, a
   command-line argument, source control, or the database. Keep the owner copy
   separate from Dot and from the worker credential.
3. An administrator verifies the unit, reloads it and starts the updated existing
   slot. Enable the two Dev flags only after checking owner allowlist and worker
   readiness. First verify inspection and hostname again. An old worker's claim
   may never pick up the admin action.
4. Dot prepares one request with nyx_vm_prepare_docker_start using the exact
   pairing ID. The owner opens the working Connections panel, refreshes the
   maintenance section, and verifies the operation, pairing, request and exact
   UTC expiry. On their own device the owner runs the reviewed
   scripts/worker/sign_docker_start.py with the private key path, pairing ID,
   request ID and UTC expiry. Type START DOCKER only after comparing them.
   Enter only the resulting one-time proof in the panel, not the key and not
   the proof in chat. Deny if the action or target differs.
5. The root-owned worker verifies the exact pairing, operation, request ID and
   expiry before touching the service, and fsyncs a one-use marker before
   execution. Dot reads the private typed receipt. For the first live run leave
   Docker running; verify the receipt says active/running and its start timestamp
   has not changed. This does not prove a real start from stopped; test that only
   on an idle VM with separately approved downtime. Also verify denial, changed
   request ID, expiry, bad proof and cross-owner access do not execute.
6. Disable the Docker flag first if anything is wrong. Stop the new worker if a
   job may already have been claimed; turning off the flag does not cancel
   systemd work already in progress. For local revocation remove the slot's
   approval key through the owner's independent admin route. Keep the consumed
   markers through rollback. Before broader rollout, add supervised bounded
   marker retention and an owner-facing approval audit.

This uses an independent proof, not just MCP UI visibility. Someone holding the
NestNyx bearer without the owner signing key cannot forge an approval. It does
not protect against a VM root administrator or compromise of the owner's device.
A stolen proof can authorize only the already-signed request before its expiry,
not another host or command. Database receipts retain only sanitized service
states and do not disclose the proof. A signed request is not a reusable grant.
