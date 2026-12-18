import { createHash, randomUUID } from 'node:crypto';
import { allowsDiagnostics, isVmAccessMode, StoredVmAccessMode, VmAccessMode } from './vm-access-modes';
import { VmStagingAccess } from './vm-staging-access';

type Row = { id: string; label: string; access_mode: StoredVmAccessMode; phase: string; last_seen_at: Date | null };
interface PairingDb {
  query(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>;
}

const TABLE = 'nyx_vm_pairings_v1';
const DIGEST = /^[a-f0-9]{64}$/;
export function isVmPairingId(id: string) {
  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
}

export class VmPairings {
  constructor(private readonly db: PairingDb, private readonly access: VmStagingAccess, private readonly diagnosticsAvailable = false) {}

  async initialize() {
    await this.db.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (
      owner_id text PRIMARY KEY, id uuid UNIQUE NOT NULL, label text NOT NULL,
      phase text NOT NULL CHECK (phase IN ('pending','enrolled','ready','revoked')),
      enrollment_digest text, enrollment_expires_at timestamptz NOT NULL,
      worker_digest text, last_seen_at timestamptz
    )`);
    // Existing pairings retain only the original diagnostic/approved service features.
    await this.db.query(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS access_mode text NOT NULL
      DEFAULT 'legacy' CHECK (access_mode IN ('legacy','limited_non_root','full_non_root','limited_sudo','limited_non_root_and_sudo','full_non_root_and_sudo'))`);
    await this.db.query(`ALTER TABLE ${TABLE} ALTER COLUMN access_mode SET DEFAULT 'limited_non_root'`);
  }

  async revokeRemovedStagingOwners() {
    await this.db.query(`UPDATE ${TABLE}
      SET phase='revoked',enrollment_digest=NULL,worker_digest=NULL,last_seen_at=NULL
      WHERE phase<>'revoked' AND NOT (owner_id=ANY($1::text[]))`, [this.access.sqlOwnerKeys()]);
  }

  private digest(proof: string) {
    if (!DIGEST.test(proof)) return null;
    return createHash('sha256').update(proof, 'ascii').digest('hex');
  }
  private view(row: Row) {
    return { id: row.id, label: row.label, status: row.phase,
      lastSeenAt: row.last_seen_at, accessMode: row.access_mode, jobNetwork: 'offline' as const,
      canRunJobs: this.diagnosticsAvailable && row.phase === 'ready' && allowsDiagnostics(row.access_mode) };
  }

  // The owner supplies a digest of a random proof generated on the VM. The
  // raw proof never passes through MCP. Reissuing an expired code changes the ID.
  async begin(owner: string, label: string, enrollmentDigest: string, accessMode: VmAccessMode = 'limited_non_root') {
    this.access.require(owner);
    if (!isVmAccessMode(accessMode) || !label || label.length > 64 || /[\u0000-\u001f\u007f]/.test(label) || !DIGEST.test(enrollmentDigest)) {
      throw new Error('VM_PAIRING_INPUT_INVALID');
    }
    const result = await this.db.query(`INSERT INTO ${TABLE}
      (owner_id,id,label,phase,enrollment_digest,enrollment_expires_at,access_mode)
      VALUES ($1,$2,$3,'pending',$4,now()+interval '10 minutes',$5)
      ON CONFLICT (owner_id) DO UPDATE SET id=excluded.id,label=excluded.label,
        phase='pending', enrollment_digest=excluded.enrollment_digest, access_mode=excluded.access_mode,
        enrollment_expires_at=excluded.enrollment_expires_at,
        worker_digest=NULL,last_seen_at=NULL
      WHERE ${TABLE}.phase='revoked' OR
        (${TABLE}.phase='pending' AND ${TABLE}.enrollment_expires_at<=now())
      RETURNING id,label,phase,last_seen_at,access_mode`, [owner, randomUUID(), label, enrollmentDigest, accessMode]);
    if (!result.rows[0]) throw new Error('VM_PAIRING_ALREADY_EXISTS');
    return {...this.view(result.rows[0]), enrollmentExpiresInSeconds:600};
  }

  async enroll(id: string, proof: string, workerDigest: string) {
    const digest = this.digest(proof);
    if (!this.access.enabled || !isVmPairingId(id) || !digest || !DIGEST.test(workerDigest) || workerDigest === digest) return false;
    const result = await this.db.query(`UPDATE ${TABLE} SET phase='enrolled',worker_digest=$3,
      enrollment_digest=NULL WHERE id=$1 AND phase='pending' AND enrollment_digest=$2
      AND enrollment_expires_at>now() AND owner_id=ANY($4::text[]) RETURNING id`, [id,digest,workerDigest,this.access.sqlOwnerKeys()]);
    return result.rows.length === 1;
  }

  async heartbeat(id: string, credential: string, offlineSelfTestPassed: boolean) {
    const digest = this.digest(credential);
    if (!this.access.enabled || !isVmPairingId(id) || !digest) return null;
    // The test report is the worker's own claim, not remote attestation. This
    // mode is stored by the owner at enrollment, never taken from worker reports.
    const result = await this.db.query(`UPDATE ${TABLE}
      SET phase=CASE WHEN $3::boolean THEN 'ready' ELSE 'enrolled' END,last_seen_at=now()
      WHERE id=$1 AND worker_digest=$2 AND phase IN ('enrolled','ready') AND owner_id=ANY($4::text[])
      RETURNING access_mode`, [id,digest,offlineSelfTestPassed,this.access.sqlOwnerKeys()]);
    return result.rows[0]?.access_mode ?? null;
  }

  async status(owner: string) {
    this.access.require(owner);
    const result = await this.db.query(`SELECT id,label,last_seen_at,access_mode,CASE
      WHEN phase='pending' AND enrollment_expires_at<=now() THEN 'expired'
      WHEN phase='ready' AND last_seen_at < now()-interval '2 minutes' THEN 'offline'
      ELSE phase END AS phase FROM ${TABLE} WHERE owner_id=$1`,[owner]);
    return result.rows[0] ? this.view(result.rows[0]) : {status:'not_paired',canRunJobs:false};
  }

  async ready(owner: string) {
    const status = await this.status(owner);
    return status.status === 'ready' ? status : null;
  }

  async revoke(owner: string, expectedPairingId: string) {
    this.access.require(owner);
    if (!isVmPairingId(expectedPairingId)) return { revoked:false };
    const result = await this.db.query(`UPDATE ${TABLE}
      SET phase='revoked',enrollment_digest=NULL,worker_digest=NULL,last_seen_at=NULL
      WHERE owner_id=$1 AND id=$2 AND phase<>'revoked' RETURNING id`, [owner,expectedPairingId]);
    return { revoked: result.rows.length === 1 };
  }
}
