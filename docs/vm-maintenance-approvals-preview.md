# Dev VM maintenance approval preview

The default-off preview adds one operation: inspect the status of the exact
paired worker service. It does not accept a unit name, command, argument,
path, SSH session, output stream, or script. It does not restart or change a
service. Ordinary connections, the hostname diagnostic and the legacy
single-owner Dev shell are not affected.

The existing Dev-only pairing flags, selected OAuth account allowlist and
PostgreSQL are required. The additional `NYX_VM_MAINTENANCE_PREVIEW=true`
is separate from the hostname flag. Do not enable it on Pro or for a public
rollout. An accepted, ready worker heartbeat advertises
`maintenancePreview:true` when the service supports this protocol. A compatible
worker with a successful local readiness check may then send
`maintenanceReady:true` alongside the ordinary heartbeat. The server stores
this short-lived capability only for that exact authenticated pairing.
Old workers and stale, nonready, unallowlisted or revoked pairings cannot
receive a maintenance job. The heartbeat capability is a worker statement, not
attestation of the current service status.

For the signed-in owner:

1. `nyx_vm_maintenance_prepare({expectedPairingId})` prepares at most one
   outstanding request for the exact ready VM. It never schedules a job.
2. Connect VM can find it via
   `nyx_vm_maintenance_current({expectedPairingId})`; the owner approves or
   denies the same ID and pairing using the app-only decision tools. An
   approved request cannot be reused or redirected; a denial is terminal.
3. For an approved request, the paired worker uses the separate authenticated
   maintenance claim and completion routes. One claim succeeds before expiry.
   No automatic retry happens if a claim expires or the outcome is uncertain.
4. `nyx_vm_maintenance_status({id})` reads only this owner's matching receipt.
   A receipt contains enumerated active and substate values only.

The approval expires 10 minutes after preparation. A claim's completion must
arrive within 90 seconds and before approval expiry. Identical duplicate
receipts are allowed for response delivery retry but cannot rerun the action.
Requests are capped per staged owner and retained up to one day for readback;
startup/next request removes expired rows. Do not expand the action without
reviewing periodic retention, staged two-worker testing, and rate limits.

The MCP Apps `visibility:['app']` metadata routes approvals and denials to
the application and removes them from the model's routing inventory. It is
not cryptographic proof of a human click if a different client already
possesses the exact owner's valid OAuth bearer. The server independently
checks the verified OAuth owner, exact pairing, expected state, and expiry.
This is sufficient for the fixed, low-risk read-only pilot only; a future
privileged write or control action needs a stronger, independently verified
human approval channel.

## Rollout and test

1. Review and deploy the exact staging commit with
   `NYX_VM_MAINTENANCE_PREVIEW` unset. Keep the existing, exact Dev account
   allowlist and separate Dev database. Leave Pro unchanged.
2. On the staging VM, a trusted administrator installs the reviewed version of
   `vm_pairing_worker.py` at the existing root-owned path and restarts only the
   authorized, enrolled worker service. Do not copy, display or regenerate its
   credentials. Take note of the previous release for rollback. Hostname
   diagnostics continue to work when the maintenance flag is off.
3. Enable the flag only on the designated Dev staging app. Reopen **Connect
   VM** under the exact paired account. The controls must remain unavailable
   until that worker advertises support in an authenticated heartbeat.
4. Request the fixed inspection. Verify no job is claimable until the signed-in
   owner approves that exact request on that exact pairing. Other accounts
   must not see the request or be able to approve or deny it. If two accounts
   run on one test host, verify each slot reads only its own worker service.
5. Approve once and confirm that the paired VM reports only the two enumerated
   state fields. Unknown state is not verified service health. Repeat with
   a denied request, an expired request, a replay, and a revoked or replaced
   pairing. None should run. A lost completion must not run the action again.
6. Disable the flag as the first rollback step. Confirm the preview no longer
   offers new maintenance requests, and that ordinary pairing and any
   independently enabled hostname diagnostics still work. Do not re-enable
   it until staged acceptance succeeds.

A future state-changing task must be reviewed as its own fixed operation. Do
not turn this approval into a general shell or a time window with blanket root.

For any future sudo action, explain the exact VM, change and reason to the
owner in chat before asking for approval. A chat reply is not a sudo credential
and does not activate this preview. In this release the owner must still
approve the named read-only request in the signed-in Connections panel.
