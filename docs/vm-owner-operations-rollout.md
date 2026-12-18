# Paired VM operations: Dev rollout checks

The VM owner chooses whether to pair a VM. These previews do not give
unauthenticated users, other NestNyx accounts, or Pro access to the VM.
Do not enable the two new previews on a first deployment. Do not copy
credentials across environments or reuse one worker credential for two slots.

Treat these as independent capabilities:

- Workspace work is ordinary non-root execution. The user can describe a task
  in ChatGPT and does not have to open a terminal. The job must run as the
  dedicated slot's low-privilege user. A connected VM never implies permission
  to access the host's network, administrator account, or other tenants.
- A named admin action is installed by the VM owner, not by a caller or the
  model. Eligible operation types have fixed behavior. The owner must see
  the exact pairing, action, and deadline before approving each invocation.
  An approval is not a shell session, an approval window, or endorsement
  of anything else the model proposes.

## Stage before activating either preview

1. Deploy the reviewed Tester commit to NestNyx Dev with the new flags unset.
   Verify the exact deployed SHA and that Dev still uses its own database.
2. Update only the intended test slot's reviewed worker through the owner's
   administrative channel, without touching its pairing credential. Check
   that pairing, the fixed hostname diagnostic, and existing Docker
   approval still function. Verify the exact OAuth connection in ChatGPT.
3. For workspace jobs, verify successful read/write of a disposable file in
   the intended workspace, a bounded result, no access to the worker's key
   or Docker socket, and no outbound connections. For a second opted-in test
   account, verify its workspace and job results never appear for the first.
   Check denial before and after the local opt-in is removed. Verify crowded
   queues, expired work, and uncertain completion do not cause duplicate runs.
   Use only a disposable test for first execution: print a marker, check that
   the effective UID is nonzero, and write/read a local scratch file. Test
   socket restrictions by checking whether socket creation is blocked; do
   not attempt network access to a service. Check that the scratch file does
   not survive into the next job if this preview uses per-job temporary space.
4. For admin actions, test an owner-installed named action whose service is
   already running. A completed receipt confirms the authorization path but
   does not verify a state change. Separately test missing or incorrect owner
   proof, expired requests, forwarding to another pairing, changing or removing
   a manifest after request preparation, and replay. No privileged action should
   run for any of these cases. No automatic retry.
5. Turn off the new flags before reverting the build. Stop the affected worker
   if an action was already authorized and its outcome is still uncertain.
   Do not assume disabling future requests reverses work already dispatched.

Keep terminal output and owner proofs out of shared chats. The status UI
must show whether a job is queued, completed or indeterminate; an absent or
unknown receipt does not establish that work succeeded.

## Local opt-in and Dev flags

- `NYX_VM_WORKSPACE_PREVIEW=true` is separate from the admin preview.
  The named slot's root-owned private state must contain an empty 0600
  `workspace-preview` marker. The reviewed chroot base is `workspace-root`
  inside that slot; the base and its empty `usr work tmp proc dev run`
  directories are 0755 root:root, and the exact relative symlinks are
  `bin -> usr/bin`, `lib -> usr/lib`, `lib64 -> usr/lib64`. No mounted host
  workspace or data directories. A non-root/no-sockets/no-host-paths preflight
  on the actual VM is required before readiness. Only the standard tool tree
  is mounted read-only and local tool overlays are masked. Scratch is new on
  every job; no file changes survive, and there is no input/artifact transfer
  in this preview. Jobs are not interactive. Locked-down sandbox failures
  mean do not enable, not remove isolation settings to make it work.
- `NYX_VM_NAMED_START_PREVIEW=true` also requires the existing maintenance
  preview. A VM administrator installs a root:root 0600 `owner-actions.json`
  in one already enrolled named slot, e.g.
  `{"version":1,"starts":{"start-runtime":"containerd.service"}}`.
  Only conditional starts of the two supported units, `docker.service` and
  `containerd.service`, are accepted. Delete an entry to withdraw it;
  the worker rechecks against the current local manifest just before action.
  Keep the existing independent owner signer and never share its key.
  Use the reviewed `sign_docker_start.py` with `--name`, `--unit`, and
  `--manifest-digest` copied from the exact panel request. Nothing starts
  automatically when a manifest is installed. There is no general sudo.
