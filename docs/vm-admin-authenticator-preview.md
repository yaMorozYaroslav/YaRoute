# NestNyx Dev admin authenticator preview

This pilot keeps normal workspace commands separate from privileged actions.
The owner adds a supported action in Connect VM, then approves each exact
request using a fresh six-digit authenticator code. Adding does not start a
service. The built-in Docker conditional start can be added in the panel
without adding a VM manifest entry. Other named actions still require the
existing VM-owned manifest; arbitrary sudo commands and arguments are not
accepted.

## Provision once, with the owner

1. Publish the exact reviewed Dev server and worker code. Keep the authenticator
   preview off until the updated worker is installed and the current Personal
   pairing works. This change does not require re-pairing.
2. On Dev only, set a **fresh** independent 32-byte random key as
   `NYX_VM_ADMIN_TOTP_KEY` (64 lowercase hex characters) using the Heroku config
   dashboard, then enable `NYX_VM_ADMIN_TOTP_PREVIEW=true`. Keep the existing
   maintenance and Docker preview flags. Do not copy a login token, database
   password, or the owner's earlier HMAC key into this value.
3. For the existing Personal pilot pairing, the owner can run
   `scripts/worker/nyx-setup-admin-authenticator.sh PROJECT ZONE VM SLOT PAIRING_ID` from their signed-in
   workstation. It uses standard `openssl` and `qrencode`, authenticated
   Heroku and GCP CLI sessions and the exact installed Dev worker. It generates
   an RSA key locally and calls the operator-only provisioning CLI on Dev.
   The one-off dyno prints only RSA-OAEP encrypted material. The helper
   renders the setup image locally and installs the scoped VM delegate once.
   Open the private PNG, scan it once, and delete it. Do not share the QR,
   setup data, or one-time codes in chat, logs, or screenshots. No paid
   MFA service is required.
4. Refresh the Dev panel and check CONNECT VM → Admin actions. Before enabling
   production use, verify an Add with a code does not queue a job, the same
   code cannot approve it, a fresh code approves exactly one matching
   registered action, and a distinct owner cannot read or modify the entry.
   Confirm only an already-running Docker service for the first live test to
   avoid intentional downtime.

The broker encrypts the seed and separate delegate with AES-256-GCM using
owner and pairing as associated data. It limits attempts and consumes a time
step atomically. For a registered action the broker produces an HMAC bound
to its exact pairing, request, expiry and (for named actions) local manifest.
The worker uses a separately installed root-owned delegate file and its
existing one-use receipt. This is explicitly delegated trust in the Dev
broker for the fixed, bounded operations; a TOTP code is not itself a
transaction signature. The old owner HMAC key is not copied to Heroku or
overwritten. When an authenticator is configured on the broker, the app
requires its code rather than accepting a manual proof for privileged runs.
Do not enable on Pro. Revoking the pairing prevents reuse of its factor.
