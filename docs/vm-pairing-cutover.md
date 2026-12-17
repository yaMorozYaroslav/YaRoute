# Optional Connect VM: staging and pilot cutover

Keep ordinary NestNyx onboarding unchanged. The owner chooses Connect VM, runs
the preview worker setup on their Linux VM, enters only its SHA-256 enrollment
fingerprint in the authenticated panel, and uses the returned pairing ID to
complete enrollment. The worker's authenticated readiness check is required
before the owner can explicitly request a diagnostic. Dot is optional.

## Configuration transition

| Existing pilot configuration | Replacement |
| --- | --- |
| `NYX_DOT_OWNER`, `NYX_DOT_DEV_SHELL_OWNER` | On explicit enrollment the server takes the already signed-in NestNyx OAuth subject and writes it as the pairing owner. Do not copy the legacy variables or request an owner ID from the user. |
| `NYX_DOT_WORKER_TOKEN`, `NYX_DOT_DEV_SHELL_TOKEN` | Do not import or reuse. Generate independent material on the enrolling VM; store only the worker credential digest and the short-lived enrollment proof digest in PostgreSQL. |
| Pending and completed jobs in the original pilot | Do not migrate. New diagnostics and receipts are stored for the new owner and pairing. |

OAuth provider client settings, database connection settings, app identity,
and rollout flags remain app configuration. App OAuth credentials and raw
worker credentials are not copied to the pairing table. Do not share Dev and
Pro worker credentials.

## Gate before changing the current pilot

1. Review the patch in Tester with both preview flags off. Use an isolated
   staging database and restrict staging access to the authorized test accounts
   before enabling the preview. The current app-wide flags are not an account
   allowlist; do not enable them on a shared deployment as a substitute.
2. Enroll the current owner on the new route with a fresh worker identity, but
   leave the existing hostname and Dev shell services and config values intact.
3. Verify with two authorized accounts and two real staging VMs: successful
   enrollment, explicit hostname request and receipt, denied cross-owner and
   wrong-worker requests, revoked-worker denial, and safe re-enrollment.
4. The preview only runs a fixed hostname diagnostic. Do not replace the
   working Dev Bash pilot with it. Review and test an isolated replacement for
   explicit commands before any Bash cutover.
5. After equivalent access works and the owner chooses the cutover, drain and
   disable the legacy workers, remove the old owner settings and revoke the old
   tokens. To back out before that point, leave the original workers intact and
   disable the new preview flags.
