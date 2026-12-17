# Optional Connect VM preview

A VM is never required to sign in or use NestNyx. Dot is not part of this protocol:
NestNyx identifies the signed-in user through OAuth, and the user's VM worker
authenticates separately against NestNyx over outbound HTTPS. There is no SSH or
inbound port. The owner-only Dev shell pilot is unaffected.

## First slice: pairing only

- Disabled unless the Dev preview flag is explicitly enabled on the existing
  public Dev app with PostgreSQL **and** a valid non-empty
  `NYX_VM_STAGING_OAUTH_OWNERS` is configured. Do not enable this on Pro or as a
  public rollout. This comma-separated operator setting contains at most 32
  exact verified owner keys (`oauth:<OAuth subject>`), not emails, patterns,
  request headers, or Dot identities. Unknown accounts get ordinary
  Connections, without VM controls or tools; a missing or invalid list shuts
  off the entire VM preview without changing normal sign-in.
- Each worker request checks the stored pairing's owner against the same
  allowlist. Removing a tester blocks their stored enrollment, heartbeat and
  job credentials; the next startup with a valid staging list revokes and
  clears their pairing. Use a single Dev web dyno for staging and verify the
  previous release has stopped serving before relying on an allowlist removal.
- The owner explicitly selects Connect VM. The future installer generates two
  independent 256-bit random values locally and stores the worker credential
  on the VM. Only the SHA-256 hex hash of the enrollment proof is shared with
  the owner-facing MCP tool. Never paste either raw value into chat, a URL,
  process arguments, or logs. All digests in this protocol hash the lowercase
  hexadecimal form of their corresponding raw value as ASCII, without a newline.
- Begin uses the verified OAuth account and accepts a label and proof digest.
  It returns a nonsecret pairing ID; pending enrollment expires after 10 minutes.
  A second pairing is not allowed unless the old one is revoked or expired.
- The worker calls `POST /vm-pairing-worker/:id/enroll` with the raw enrollment
  proof only in the HTTPS Authorization bearer header and the independent
  `workerCredentialDigest` in the body. Enrollment consumes the proof atomically.
- Subsequent heartbeats use only the independent worker credential in the same
  header, with `{ "offlineSelfTestPassed": true }` after local tests of the
  isolated non-root runner. Readiness is an authenticated self-report, not
  platform attestation. A failed self-test or stale heartbeat prevents readiness.
- The OAuth owner can read and revoke their own pairing; request input does
  not accept an owner ID. Revocation clears both digests before another pairing
  can be made. Raw credentials and IP addresses are not returned or stored.

Pairing alone reports `canRunJobs: false`. On isolated Dev staging only,
the additional default-off `NYX_VM_DIAGNOSTICS_PREVIEW=true` permits explicitly
requested hostname diagnostics after a current authenticated heartbeat.
It does not permit shell commands. See [the diagnostic contract](vm-diagnostic-queue-preview.md).
The owner can revoke only the exact current pairing ID they reviewed, so an
outdated interface cannot accidentally revoke a replacement VM.
