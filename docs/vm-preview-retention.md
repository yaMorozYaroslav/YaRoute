# Dev VM preview retention

With the existing VM pairing preview enabled on Dev, startup and a
one-minute background sweep clean only the VM preview tables. Every pass
is bounded to 64 rows per category and does not wait on locked rows.
Larger backlogs drain over successive sweeps; query-time expiration
already prevents access to expired material during a backlog.

- Expired pending enrollments stay visible as expired, but lose their
  enrollment proof digest. The owner can request a new enrollment.
- Timed-out pending or running jobs become terminal and indeterminate;
  no retry or resubmission is queued by cleanup.
- At receipt expiry, stdout, stderr, and exit code are cleared. The
  owner/pairing/request key remains an idempotency tombstone. Existing
  pairing-generation cleanup on enqueue can retire rows for old pairings.
- Turning off diagnostics while leaving the pairing preview on does not
  halt cleanup of any already-created diagnostic table. Turning off the
  entire pairing preview also stops the sweep; confirm retention separately
  before retiring the preview or taking its backing database offline.

The sweep runs in the same gated process and PostgreSQL pool as the VM
preview. It does not create queues or transmit anything to workers.
Application shutdown stops new sweeps and waits for an in-flight query
before closing that pool.
