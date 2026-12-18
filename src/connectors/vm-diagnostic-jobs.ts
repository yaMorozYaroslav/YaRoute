import { createHash } from 'node:crypto';
import { isVmPairingId } from './vm-pairings';
import { VM_DIAGNOSTIC_MODES_SQL } from './vm-access-modes';
import { VmStagingAccess } from './vm-staging-access';

const JOBS = 'nyx_vm_diagnostic_jobs_v1';
const PAIRS = 'nyx_vm_pairings_v1';

type Job = { id: string; operation: 'hostname'; status: string; stdout: string | null;
  stderr: string | null; exit_code: number | null };
interface JobDb {
  query(sql: string, values?: unknown[]): Promise<{rows: Job[]}>;
}

/**
 * Hostname is the only supported operation. This store never accepts command
 * text and must be reached only through the gated diagnostic interfaces.
 */
export class VmDiagnosticJobs {
  constructor(private readonly db: JobDb, private readonly access: VmStagingAccess) {}

  async initialize() {
    await this.db.query(`CREATE TABLE IF NOT EXISTS ${JOBS} (
      owner_id text NOT NULL, pairing_id uuid NOT NULL, id uuid NOT NULL,
      operation text NOT NULL DEFAULT 'hostname' CHECK (operation='hostname'),
      status text NOT NULL CHECK (status IN ('pending','running','indeterminate','complete')),
      stdout text,stderr text,exit_code integer,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL DEFAULT now()+interval '3 minutes',
      retain_until timestamptz NOT NULL DEFAULT now()+interval '15 minutes',
      PRIMARY KEY (owner_id,pairing_id,id)
    )`);
    await this.db.query(`CREATE INDEX IF NOT EXISTS nyx_vm_diagnostic_jobs_v1_retain
      ON ${JOBS} (retain_until)`);
    await this.db.query(`CREATE UNIQUE INDEX IF NOT EXISTS nyx_vm_diagnostic_jobs_v1_live
      ON ${JOBS} (owner_id,pairing_id) WHERE status IN ('pending','running')`);
  }
  private digest(secret: string) {
    return /^[a-f0-9]{64}$/.test(secret) ? createHash('sha256').update(secret,'ascii').digest('hex') : undefined;
  }
  private view(row?: Job) {
    if (!row) return null;
    return {id:row.id,operation:row.operation,status:row.status,...(row.status === 'complete' ?
      {stdout:row.stdout,stderr:row.stderr,exitCode:row.exit_code} : {})};
  }

  async enqueue(owner: string,id: string,expectedPairingId?: string) {
    this.access.require(owner);
    if (!isVmPairingId(id) || (expectedPairingId !== undefined && !isVmPairingId(expectedPairingId))) {
      throw new Error('VM_JOB_INPUT_INVALID');
    }
    // Expired claims are terminal, never offered to another worker.
    await this.db.query(`UPDATE ${JOBS} SET status='indeterminate'
      WHERE owner_id=$1 AND status IN ('pending','running') AND expires_at<=now()`,[owner]);
    // The partial unique index protects the only active slot even if
    // concurrent submitters' statement snapshots were taken before the lock.
    await this.db.query(`WITH paired AS MATERIALIZED (
        SELECT id FROM ${PAIRS} WHERE owner_id=$1 AND phase='ready' AND access_mode IN ${VM_DIAGNOSTIC_MODES_SQL}
          AND ($3::uuid IS NULL OR id=$3::uuid) AND last_seen_at>=now()-interval '2 minutes' FOR UPDATE
      ), expired_output AS (
        UPDATE ${JOBS} SET stdout=NULL,stderr=NULL,exit_code=NULL WHERE owner_id=$1
          AND pairing_id=(SELECT id FROM paired) AND retain_until<=now()
          AND stdout IS NOT NULL RETURNING id
      ), retired AS (
        DELETE FROM ${JOBS} WHERE owner_id=$1 AND pairing_id<>(SELECT id FROM paired)
          RETURNING id
      )
      INSERT INTO ${JOBS}(owner_id,pairing_id,id,status)
      SELECT $1,id,$2,'pending' FROM paired WHERE
        (SELECT count(*) FROM ${JOBS} j WHERE j.owner_id=$1 AND j.pairing_id=paired.id) < 4096
        AND (SELECT count(*) FROM ${JOBS} j WHERE j.owner_id=$1 AND j.pairing_id=paired.id
          AND j.retain_until>now()) < 16
        AND NOT EXISTS (SELECT 1 FROM ${JOBS} j WHERE j.owner_id=$1 AND j.pairing_id=paired.id
          AND j.status IN ('pending','running') AND j.expires_at>now())
      ON CONFLICT DO NOTHING`,[owner,id,expectedPairingId ?? null]);
    return this.status(owner,id,expectedPairingId);
  }

  async status(owner: string,id: string,expectedPairingId?: string) {
    this.access.require(owner);
    if (!isVmPairingId(id)) return null;
    const result = await this.db.query(`SELECT j.id,j.operation,j.stdout,j.stderr,j.exit_code,CASE
      WHEN j.status<>'complete' AND j.expires_at<=now() THEN 'indeterminate' ELSE j.status END AS status
      FROM ${JOBS} j JOIN ${PAIRS} p ON p.owner_id=j.owner_id AND p.id=j.pairing_id
      WHERE j.owner_id=$1 AND j.id=$2 AND ($3::uuid IS NULL OR p.id=$3::uuid)
      AND p.phase IN ('ready','enrolled') AND j.retain_until>now()`,[owner,id,expectedPairingId ?? null]);
    return this.view(result.rows[0]);
  }

  async claim(pairing: string,secret: string) {
    return (await this.claimAuthorized(pairing,secret))?.job ?? null;
  }

  async claimAuthorized(pairing: string,secret: string): Promise<{job:{id:string;operation:'hostname'} | null} | null> {
    const digest = this.digest(secret);
    if (!this.access.enabled || !isVmPairingId(pairing) || !digest) return null;
    const result = await this.db.query(`WITH paired AS MATERIALIZED (
      SELECT owner_id,id FROM ${PAIRS} WHERE id=$1 AND worker_digest=$2 AND phase='ready' AND access_mode IN ${VM_DIAGNOSTIC_MODES_SQL}
        AND owner_id=ANY($3::text[]) AND last_seen_at>=now()-interval '2 minutes' FOR UPDATE
    ), picked AS (
      SELECT j.owner_id,j.pairing_id,j.id FROM ${JOBS} j
        JOIN paired p ON p.owner_id=j.owner_id AND p.id=j.pairing_id
      WHERE j.status='pending' AND j.expires_at>now() ORDER BY j.created_at,j.id
      LIMIT 1 FOR UPDATE OF j SKIP LOCKED
    )
    , claimed AS (
      UPDATE ${JOBS} j SET status='running',expires_at=now()+interval '3 minutes'
        FROM picked p WHERE j.owner_id=p.owner_id AND j.pairing_id=p.pairing_id
          AND j.id=p.id AND j.status='pending'
        RETURNING j.id,j.operation
    )
    SELECT claimed.id,claimed.operation FROM paired LEFT JOIN claimed ON true`,[pairing,digest,this.access.sqlOwnerKeys()]);
    const row = result.rows[0];
    if (!row) return null;
    return { job: row.id ? {id:row.id,operation:row.operation} : null };
  }

  async complete(pairing: string,secret: string,id: string,receipt: {stdout:string;stderr:string;exitCode:number}) {
    const digest = this.digest(secret);
    if (!this.access.enabled || !isVmPairingId(pairing) || !isVmPairingId(id) || !digest ||
        typeof receipt.stdout !== 'string' || typeof receipt.stderr !== 'string' ||
        /\0/.test(receipt.stdout) || /\0/.test(receipt.stderr) ||
        Buffer.byteLength(receipt.stdout)>8192 || Buffer.byteLength(receipt.stderr)>8192 ||
        !Number.isInteger(receipt.exitCode) || receipt.exitCode<0 || receipt.exitCode>255) return false;
    const result = await this.db.query(`WITH paired AS MATERIALIZED (
      SELECT id,owner_id FROM ${PAIRS} WHERE id=$1 AND worker_digest=$2
        AND phase IN ('ready','enrolled') AND owner_id=ANY($7::text[]) FOR UPDATE
    ) UPDATE ${JOBS} j SET status='complete',stdout=$4,stderr=$5,exit_code=$6
      FROM paired p WHERE j.owner_id=p.owner_id AND j.pairing_id=p.id AND j.id=$3 AND j.retain_until>now()
      AND ((j.status='running' AND j.expires_at>now()) OR
      (j.status='complete' AND j.stdout=$4 AND j.stderr=$5 AND j.exit_code=$6))
      RETURNING j.id`,[pairing,digest,id,receipt.stdout,receipt.stderr,receipt.exitCode,this.access.sqlOwnerKeys()]);
    return result.rows.length === 1;
  }
}
