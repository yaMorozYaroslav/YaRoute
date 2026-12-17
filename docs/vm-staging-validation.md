# Connect VM staging acceptance

This is a release test, not permission to deploy. Use two authorized test
accounts and two existing staging VMs or disposable VMs approved for the test.
Don't use a customer's VM or open an inbound SSH port. Leave the existing
hostname and Dev Bash pilots running independently. Keep the staging preview
disabled in any public/production environment.

## Before enabling the staging preview

- Verify the signed-in test accounts and choose only those accounts for the
  staging allowlist. Don't include real account IDs or secrets in a commit,
  transcript, test fixture, or shared command.
- Confirm the preview points at the intended staging data store and the
  deployment won't replace a production connection string or any old worker
  configuration. Stop if that separation can't be verified.
- Keep the paired-VM diagnostic flags off until the reviewed build is running
  in that scope. Record the reviewed commit and the test environment.
- Do not use shared worker credentials; each installer generates its own.

## Test matrix

| Check | Expected outcome |
| --- | --- |
| Sign in as an account not in the staging allowlist | No VM controls/tools or enrollment. Other NestNyx features still work. |
| A and B pair their own VMs | Both display independent pairing state. Only the setup fingerprint, never either raw credential, enters the panel. |
| Each worker's local isolation test passes | Only then does its authenticated heartbeat report ready. A worker that stops checking in becomes stale. |
| A explicitly requests its hostname | A gets its VM's receipt in the panel. No request was run simply because pairing finished. |
| B explicitly requests its hostname | B gets its distinct VM's receipt. |
| B attempts to read A's receipt, or either worker tries the other VM ID | No data disclosed and no cross-owner state change. |
| Client retries with the same request ID | No duplicate command runs and a retry does not execute an indeterminate claim. |
| A revokes its pairing or is removed from the test allowlist | That worker cannot heartbeat, claim, or complete. B remains usable. |
| A enrolls again | A receives a new pairing and credential; the old pairing and credential cannot be reused. |
| An old result expires | Output is removed and the request ID remains protected against replay for the pairing's lifetime. |
| Preview is disabled | New controls and worker routes stop working. The existing private Dev Bash pilot is unaffected. |

Report only outcome, review commit, and redacted receipt metadata. Never include
worker bearer tokens, enrollment proofs, provider OAuth secrets, or database
connection strings. This test proves hostname diagnostics, not general Bash.

## If only one staging VM is available

Switch the active NestNyx OAuth connection in ChatGPT, not the storage
selector inside the panel. Reopen the panel after each connection switch.
Under each active OAuth connection, confirm the account sees only its own
GitHub connections and VM pairing. Connecting GitHub is a separate, explicit
authorization per account; VM pairing must not grant or modify GitHub access.

First enroll the VM under one approved account. While it stays paired, switch
to the other account and confirm it cannot see or use the first account's
pairing or receipt. Revoke only the new staging pairing, use fresh worker
enrollment material, then repeat the positive test under the second account.
This verifies isolation and re-enrollment without a second VM. It does not
replace the simultaneous two-VM test, and it does not modify either of the
legacy pilot services.
