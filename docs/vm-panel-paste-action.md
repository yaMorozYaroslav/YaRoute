# Paste a named VM action (Dev preview)

In the working signed-in Connections panel, open Connect VM and find Admin
actions. Example: `start-runtime: start containerd.service if stopped`.

Save records a new label under the exact authenticated owner and VM pairing.
The label can refer only to a conditional start already advertised by a
root-owned manifest on that exact VM. The panel cannot install a service,
edit the VM manifest, grant access, or run anything. Raw shell commands are
not accepted. At most eight saved labels are permitted per pairing.

Nyx can list saved labels and prepare an approval by label. The request shows
the underlying registered service and manifest digest. Execution still
requires exact one-time owner proof and the worker's local manifest check.
If the manifest changes, the old label is unavailable; it never silently
switches to a new manifest or reuses an existing approval.

Keep the Dev-only NYX_VM_NAMED_START_PREVIEW gate off until its worker and
owner-proof path are verified. No workspace shell or Pro changes are needed.

## Add a reusable action

For a pairing that selected Limited sudo, use **Add Docker start** or
**Add containerd start**. If the paired worker advertises support for the
action, the button adds it to that exact pairing's saved list without
creating a request. Paste action is still available for custom labels.
The existing Dev Docker preview exposes the fixed built-in Docker start
when the worker reports local approval readiness. Other named actions
still require a locally authorized manifest and the named-action preview.

A newly selected Limited sudo mode resolves privileged requests against
the saved list when the request is prepared, approved, and claimed. The
worker still checks its local policy and the independent one-time proof for
every run. Adding an action is not approval and cannot grant support for
arbitrary sudo, arbitrary services, or custom scripts. Existing legacy
pairings retain their previous fixed service-action policy.
