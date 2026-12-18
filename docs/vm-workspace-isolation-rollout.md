# Dev workspace mount rollout

The worker uses a fresh root per job under a root-only systemd runtime directory.
It no longer depends on a persistent workspace-root that retains mount points.
On systemd 255, do not combine `ReadWritePaths` and `TemporaryFileSystem` for
the same work directory: the writable-path entry can win and suppress tmpfs.
The two scratch mounts are writable and disposable; /etc and /var are mode-zero
private tmpfs mounts. The private /run has no host control sockets.

The launcher checks the same mount, UID, group, capability, and socket conditions
inside the actual execution unit before it feeds a command to Bash. No new
privileges, internet access, or sudo is granted to the workspace. Admin actions
use the separate existing approval route.

Rollout: leave workspace previews off. Install both the worker and the systemd
template together after reviewing the pinned Tester commit. Restart the exact
paired slot and confirm existing diagnostics still work. With its root-only
runtime directory active, run `workspace-self-test` as root on that slot. It
runs two fixed isolation probes and one fixed harmless Bash command. Only
after that passes, opt in that VM locally, use a full non-root pairing, and
enable the Dev workspace preview. Do not copy pairing credentials or move an
owner's pairing to another account. Do not enable the named-action preview as
part of this workspace change.
