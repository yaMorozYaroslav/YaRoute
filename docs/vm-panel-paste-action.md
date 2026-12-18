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
