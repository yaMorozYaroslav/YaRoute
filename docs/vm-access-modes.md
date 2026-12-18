# Per-pairing access modes (Dev preview)

In the signed-in Connections panel, open **Connect VM**. Start a pairing with
the fingerprint from the VM owner setup helper. Choose one non-root option
and, where allowed, select **Limited sudo**. No interactive terminal is
exposed in the panel. The paired worker authenticates with its own enrollment
credential; retiring the old app-wide Dot worker variables does not change it.

| Selection | What Nyx may request |
| --- | --- |
| Limited non-root | Fixed hostname diagnostic, not shell text |
| Full non-root | Fixed diagnostic and non-interactive Bash in an offline, disposable workspace, only when that VM's workspace preflight passes |
| Limited sudo | Existing owner-approved service actions, not a sudo shell |
| Limited non-root + limited sudo | Fixed diagnostic and the same approved service actions |
| Full non-root + limited sudo | Offline Bash and fixed diagnostics, plus independently approved service actions |

Select at most one non-root level. Limited sudo can be added to either or used alone. Full non-root does not
grant access to host paths, host credentials, the Docker socket, network
services, or root. The workspace still has the existing size/runtime limits.
Limited sudo uses only the existing root-owned action support and owner
proof checks, not arbitrary shell commands or self-approval.

The mode is stored with the authenticated owner's pairing when it is
created. It cannot be supplied by a worker heartbeat or a job request.
Queues enforce the pairing mode when accepting and claiming work. To change
access, disconnect and re-pair with a fresh fingerprint. Running work already
claimed is not recalled by disconnecting. Existing pairings retain their
previous fixed diagnostics/maintenance behavior and never gain full access
automatically. Old clients that omit a mode get limited non-root.

This change does not expand the Dev staging allowlist, deploy to Pro, or
enable a global feature flag. The panel reports workspace readiness only
after the workspace gate is on and the worker reports a fresh, successful
local preflight. Keep that gate off until the complete isolation probe
passes on the target VM. Before wider rollout, verify with separate OAuth
accounts and separate VM credentials that jobs, approvals, and receipts
remain private, and that removing or replacing a pairing stops new claims.
