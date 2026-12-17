# Durable VM diagnostic queue groundwork

Apply after the optional VM pairing preview. The standalone durable store is
unregistered until the follow-on staging routes are applied. In that stage
both `NYX_VM_PAIRING_PREVIEW=true` and `NYX_VM_DIAGNOSTICS_PREVIEW=true` must
be configured. The pairing service also checks the actual Dev app name, public
connector mode, and a configured PostgreSQL database and exact staged-account allowlist. Do not enable either on
Pro or on a public rollout. Running either feature preserves the older
single-owner pilot unchanged.

## Staging interfaces

- Signed-in MCP `nyx_vm_hostname_request` takes a `requestId` (UUID) and may
  take an `expectedPairingId` (UUID). Panel calls pass the displayed VM ID;
  a stale ID cannot target its replacement. Submit only on explicit request.
  After a transport retry, reuse the request ID.
- Signed-in MCP `nyx_vm_hostname_status` takes only `id`.
  Both derive the owner from the signed-in OAuth session; callers cannot
  select another account's VM, supply an owner, or submit command text.
- Worker `POST /vm-pairing-worker/:id/claim`: worker bearer credential and
  empty object body. An authenticated ready worker receives either
  `{ "job": null }` or a job with UUID `id` and fixed `operation: "hostname"`.
- Worker `POST /vm-pairing-worker/:id/complete`: same worker bearer credential,
  with job `id`, `stdout`, `stderr`, and integer `exitCode`. A valid receipt
  returns `{ "accepted": true }`. A revoked, wrong or unready worker cannot
  claim. A revoked or wrong worker cannot complete a prior claim.

The store accepts an explicit owner and request ID, resolves only that owner's
ready paired VM, and can queue only the fixed hostname diagnostic. Claim and
completion authenticate the exact worker pairing. Result reads require both the
owner and surviving pairing; revocation blocks claims and receipts, and an
expired claim is never automatically given another chance to execute.

The store limits each VM to one active diagnostic, 16 receipts in the retention
window, 4,096 request IDs in a pairing lifetime, and 8 KiB per output stream.
Receipt data is accessible for 15 minutes. On the next enqueue the store clears
expired output and removes older pairing generations without forgetting any
request ID from the current pairing. Add a dedicated retention sweep before live
rollout; the lazy cleanup alone cannot purge data in an idle account.

No automatic jobs are submitted after pairing. The fixed diagnostic can be
requested through either ChatGPT with NestNyx or Dot. Dot supplies neither
worker credentials nor tenant identity. The real worker handshake and a second
owner/VM must be validated on staging before any rollout. Keep arbitrary shell,
SSH and command-network policy separate.
