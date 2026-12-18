interface RetentionDb {
  query(sql: string, values?: unknown[]): Promise<{rows: Record<string, unknown>[]}>;
}
interface RetentionLogger {
  warn(message: string): void;
}

const BATCH = 64;
const SWEEP_INTERVAL_MS = 60_000;

/** Preview-owned tables only. No output, credentials, or tenant IDs are logged. */
export class VmPairingRetention {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;
  private diagnosticsTableExists = false;
  private workspaceTableExists = false;

  constructor(private readonly db: RetentionDb, private readonly logger: RetentionLogger) {}

  async initialize() {
    await this.db.query(`CREATE INDEX IF NOT EXISTS nyx_vm_pairings_v1_pending_scrub
      ON nyx_vm_pairings_v1 (enrollment_expires_at,owner_id)
      WHERE phase='pending' AND enrollment_digest IS NOT NULL`);
    // If diagnostics has been switched off, still scrub results from a prior
    // activation. Do not initialize a diagnostics table just for retention.
    const existing = await this.db.query(`SELECT
      to_regclass('nyx_vm_diagnostic_jobs_v1') IS NOT NULL AS present`);
    this.diagnosticsTableExists = existing.rows[0]?.present === true;
    const workspace=await this.db.query("SELECT to_regclass('nyx_vm_workspace_jobs_v1') IS NOT NULL AS present");
    this.workspaceTableExists=workspace.rows[0]?.present===true;
    if (!this.diagnosticsTableExists) return;
    await this.db.query(`CREATE INDEX IF NOT EXISTS nyx_vm_diagnostic_v1_output_scrub
      ON nyx_vm_diagnostic_jobs_v1 (retain_until,owner_id,pairing_id,id)
      WHERE stdout IS NOT NULL OR stderr IS NOT NULL OR exit_code IS NOT NULL`);
    await this.db.query(`CREATE INDEX IF NOT EXISTS nyx_vm_diagnostic_v1_active_expiry
      ON nyx_vm_diagnostic_jobs_v1 (expires_at,owner_id,pairing_id,id)
      WHERE status IN ('pending','running')`);
  }

  start() {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => this.tick(),SWEEP_INTERVAL_MS);
    this.timer.unref();
    this.tick();
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  private tick() {
    if (this.stopped || this.running) return;
    this.running = this.sweep()
      .catch(() => this.logger.warn('VM preview retention sweep failed; will retry on the next interval.'))
      .finally(() => { this.running = undefined; });
  }

  private async sweep() {
    // Keep the expired enrollment row for status and replacement semantics,
    // but do not keep even the old credential digest when it is unnecessary.
    await this.db.query(`WITH expired AS MATERIALIZED (
      SELECT owner_id,id FROM nyx_vm_pairings_v1
      WHERE phase='pending' AND enrollment_digest IS NOT NULL AND enrollment_expires_at<=now()
      ORDER BY enrollment_expires_at,owner_id LIMIT $1 FOR UPDATE SKIP LOCKED
    ) UPDATE nyx_vm_pairings_v1 p SET enrollment_digest=NULL
      FROM expired e WHERE p.owner_id=e.owner_id AND p.id=e.id`,[BATCH]);

    if (this.workspaceTableExists && !this.stopped) {
      await this.db.query(`WITH expired AS MATERIALIZED (
        SELECT owner_id,pairing_id,id FROM nyx_vm_workspace_jobs_v1
        WHERE (status IN ('pending','running') AND expires_at<=now()) OR
          (retain_until<=now() AND (command IS NOT NULL OR stdout IS NOT NULL OR stderr IS NOT NULL OR exit_code IS NOT NULL))
        ORDER BY expires_at,owner_id,pairing_id,id LIMIT $1 FOR UPDATE SKIP LOCKED
      ) UPDATE nyx_vm_workspace_jobs_v1 j SET command=NULL,
        status=CASE WHEN j.status IN ('pending','running') THEN 'indeterminate' ELSE j.status END,
        stdout=CASE WHEN j.retain_until<=now() THEN NULL ELSE j.stdout END,
        stderr=CASE WHEN j.retain_until<=now() THEN NULL ELSE j.stderr END,
        exit_code=CASE WHEN j.retain_until<=now() THEN NULL ELSE j.exit_code END
        FROM expired e WHERE j.owner_id=e.owner_id AND j.pairing_id=e.pairing_id AND j.id=e.id`,[BATCH]);
    }
    if (!this.diagnosticsTableExists || this.stopped) return;
    // Do not turn a timed-out delivery back into a claimable job.
    await this.db.query(`WITH expired AS MATERIALIZED (
      SELECT owner_id,pairing_id,id FROM nyx_vm_diagnostic_jobs_v1
      WHERE status IN ('pending','running') AND expires_at<=now()
      ORDER BY expires_at,owner_id,pairing_id,id LIMIT $1 FOR UPDATE SKIP LOCKED
    ) UPDATE nyx_vm_diagnostic_jobs_v1 j SET status='indeterminate'
      FROM expired e WHERE j.owner_id=e.owner_id AND j.pairing_id=e.pairing_id AND j.id=e.id`,[BATCH]);

    // Scrub all payload fields but retain the request key. In particular,
    // completed or indeterminate jobs cannot be reinserted under this ID.
    if (this.stopped) return;
    await this.db.query(`WITH expired AS MATERIALIZED (
      SELECT owner_id,pairing_id,id FROM nyx_vm_diagnostic_jobs_v1
      WHERE retain_until<=now() AND (stdout IS NOT NULL OR stderr IS NOT NULL OR exit_code IS NOT NULL)
      ORDER BY retain_until,owner_id,pairing_id,id LIMIT $1 FOR UPDATE SKIP LOCKED
    ) UPDATE nyx_vm_diagnostic_jobs_v1 j SET stdout=NULL,stderr=NULL,exit_code=NULL
      FROM expired e WHERE j.owner_id=e.owner_id AND j.pairing_id=e.pairing_id AND j.id=e.id`,[BATCH]);
  }
}
