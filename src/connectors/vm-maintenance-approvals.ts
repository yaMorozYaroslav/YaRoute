import type { VmAdminTotp } from './vm-admin-totp';
import { VM_SUDO_MODES_SQL } from './vm-access-modes';
import { z } from 'zod';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { isVmPairingId } from './vm-pairings';
import { VmStagingAccess } from './vm-staging-access';

const PAIRS='nyx_vm_pairings_v1';
const CAPS='nyx_vm_maintenance_capabilities_v1';
const REQ='nyx_vm_maintenance_requests_v1';
const ALIASES='nyx_vm_owner_aliases_v1';
export const VM_MAINTENANCE_OPERATION='inspect_worker_service' as const;
export const DOCKER_START_OPERATION='start_docker_service' as const;
export const NAMED_START_OPERATION='start_named_service' as const;
export const namedActionName=z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).refine(s=>!s.includes('\n'));
export const namedAction=z.object({name:namedActionName,unit:z.enum(['docker.service','containerd.service']),manifestDigest:z.string().length(64).regex(/^[a-f0-9]{64}$/)}).strict();
export const ownerActionCatalog=z.array(namedAction).max(8).refine(xs=>new Set(xs.map(x=>x.name)).size===xs.length);
type NamedAction=z.infer<typeof namedAction>;
const DOCKER_BUILTIN={kind:'builtin_docker_start_v1'} as const;
const builtinSource=z.object({kind:z.literal(DOCKER_BUILTIN.kind)}).strict();
const actionSource=z.union([namedAction,builtinSource]);
type ActionSource=z.infer<typeof actionSource>;
type ActionAlias={name:string;source:ActionSource};
const dockerSourceSql="'"+JSON.stringify(DOCKER_BUILTIN)+"'::jsonb";
const registrationSql=(source:string)=>`EXISTS (SELECT 1 FROM ${ALIASES} a
  WHERE a.owner_id=p.owner_id AND a.pairing_id=p.id AND a.source=${source})`;
const dockerOption={name:'docker-start',unit:'docker.service'} as const;
type AliasRow={name:string;source:unknown};
type Operation=typeof VM_MAINTENANCE_OPERATION|typeof DOCKER_START_OPERATION;
const proofPattern=/^[a-f0-9]{64}$/;
export const ACTIVE_STATES = [
  'active','reloading','inactive','failed','activating','deactivating','maintenance','refreshing','unknown',
] as const;
export const SUB_STATES = [
  'start-pre','start','start-post','running','exited','reload','stop','stop-watchdog',
  'stop-sigterm','stop-sigkill','stop-post','final-watchdog','final-sigterm','final-sigkill',
  'failed','dead','dead-before-auto-restart','failed-before-auto-restart','auto-restart',
  'auto-restart-queued','cleaning','condition','unknown',
] as const;
type Receipt={activeState:typeof ACTIVE_STATES[number];subState:typeof SUB_STATES[number]};
type Row = {id:string;pairing_id:string;operation:Operation;named_action?:NamedAction|null;approval_proof?:string;status:string;expires_at:Date;active_state:Receipt['activeState']|null;
  sub_state:Receipt['subState']|null};
interface MaintenanceDb {
  query(sql:string,values?:unknown[]):Promise<{rows:Row[]}>;
}

const currentStatus = `CASE
  WHEN r.status IN ('awaiting_approval','pending') AND r.expires_at<=now() THEN 'expired'
  WHEN r.status='running' AND (r.expires_at<=now() OR r.claim_until<=now()) THEN 'indeterminate'
  ELSE r.status END`;

// Table and type accept no command, unit, path, arguments or free text.
export class VmMaintenanceApprovals {
  constructor(private readonly db:MaintenanceDb,private readonly access:VmStagingAccess,readonly dockerStartEnabled=false,readonly namedStartEnabled=false,private readonly factors?:VmAdminTotp) {}

  get registrationsEnabled() { return this.dockerStartEnabled || this.namedStartEnabled; }

  async requiresTotp(owner:string,pairing:string) {
    return await this.factors?.configured(owner,pairing) ?? false;
  }

  async initialize() {
    await this.db.query(`CREATE TABLE IF NOT EXISTS ${CAPS} (
      pairing_id uuid PRIMARY KEY, owner_id text NOT NULL, seen_at timestamptz NOT NULL
    )`);
    await this.db.query(`CREATE TABLE IF NOT EXISTS ${REQ} (
      id uuid PRIMARY KEY, owner_id text NOT NULL, pairing_id uuid NOT NULL,
      status text NOT NULL CHECK (status IN ('awaiting_approval','pending','running','complete','expired','denied','indeterminate')),
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL DEFAULT now()+interval '10 minutes',
      retain_until timestamptz NOT NULL DEFAULT now()+interval '1 day',
      claim_until timestamptz, active_state text, sub_state text
    )`);
    await this.db.query(`ALTER TABLE ${REQ} ADD COLUMN IF NOT EXISTS
      operation text NOT NULL DEFAULT 'inspect_worker_service' CHECK (operation IN ('inspect_worker_service','start_docker_service'))`);
    await this.db.query(`ALTER TABLE ${REQ} ADD COLUMN IF NOT EXISTS approval_proof text`);
    await this.db.query(`ALTER TABLE ${CAPS} ADD COLUMN IF NOT EXISTS named_actions jsonb NOT NULL DEFAULT '[]'::jsonb`);
    await this.db.query(`ALTER TABLE ${CAPS} ADD COLUMN IF NOT EXISTS named_seen_at timestamptz`);
    await this.db.query(`ALTER TABLE ${CAPS} ADD COLUMN IF NOT EXISTS docker_seen_at timestamptz`);
    await this.db.query(`ALTER TABLE ${REQ} ADD COLUMN IF NOT EXISTS named_action jsonb`);
    await this.db.query(`CREATE UNIQUE INDEX IF NOT EXISTS nyx_vm_maintenance_requests_v1_active ON ${REQ}
      (owner_id,pairing_id) WHERE status IN ('awaiting_approval','pending','running')`);
    await this.db.query(`CREATE INDEX IF NOT EXISTS nyx_vm_maintenance_requests_v1_expire ON ${REQ}(retain_until)`);
    await this.db.query(`CREATE TABLE IF NOT EXISTS ${ALIASES} (
      owner_id text NOT NULL,pairing_id uuid NOT NULL,name text NOT NULL,source jsonb NOT NULL,
      slot int NOT NULL CHECK (slot BETWEEN 1 AND 8),
      PRIMARY KEY(owner_id,pairing_id,name),UNIQUE(owner_id,pairing_id,slot)
    )`);
    await this.prune();
  }

  private async prune(owner?:string) {
    await this.db.query(`DELETE FROM ${REQ} WHERE retain_until<=now()
      AND ($1::text IS NULL OR owner_id=$1)`,[owner??null]);
    await this.db.query(`DELETE FROM ${ALIASES} a WHERE ($1::text IS NULL OR a.owner_id=$1)
      AND NOT EXISTS (SELECT 1 FROM ${PAIRS} p WHERE p.owner_id=a.owner_id
        AND p.id=a.pairing_id AND p.phase IN ('ready','enrolled') AND p.access_mode IN ${VM_SUDO_MODES_SQL})`,[owner??null]);
    await this.db.query(`DELETE FROM ${CAPS} WHERE seen_at<now()-interval '1 day'
      AND ($1::text IS NULL OR owner_id=$1)`,[owner??null]);
  }

  private digest(secret:string) {
    return /^[a-f0-9]{64}$/.test(secret) ? createHash('sha256').update(secret,'ascii').digest('hex') : undefined;
  }
  private view(row?:Row) {
    if (!row) return null;
    return {id:row.id,pairingId:row.pairing_id,operation:row.named_action ? NAMED_START_OPERATION : row.operation,status:row.status,
      ...(row.named_action ? {action:row.named_action} : {}),
      expiresAt:row.expires_at,
      ...(row.status==='complete' ? {receipt:{activeState:row.active_state,subState:row.sub_state}} : {})};
  }

  async workerCapability(pairing:string,secret:string,ready:boolean) {
    const digest=this.digest(secret);
    if (!isVmPairingId(pairing) || !digest || !this.access.enabled) return false;
    const ownerKeys=this.access.sqlOwnerKeys();
    if (!ready) {
      await this.db.query(`DELETE FROM ${CAPS} c USING ${PAIRS} p WHERE c.pairing_id=p.id
        AND c.owner_id=p.owner_id AND p.id=$1 AND p.worker_digest=$2 AND p.owner_id=ANY($3::text[])`,
        [pairing,digest,ownerKeys]);
      return false;
    }
    const result=await this.db.query(`WITH paired AS MATERIALIZED (
      SELECT p.id,p.owner_id FROM ${PAIRS} p WHERE p.id=$1 AND p.worker_digest=$2 AND p.owner_id=ANY($3::text[])
        AND p.phase='ready' AND p.access_mode IN ${VM_SUDO_MODES_SQL} AND p.last_seen_at>=now()-interval '2 minutes' FOR UPDATE
      ) INSERT INTO ${CAPS}(pairing_id,owner_id,seen_at)
      SELECT id,owner_id,now() FROM paired
      ON CONFLICT (pairing_id) DO UPDATE SET seen_at=excluded.seen_at WHERE ${CAPS}.owner_id=excluded.owner_id
      RETURNING pairing_id`,[pairing,digest,ownerKeys]);
    return result.rows.length===1;
  }

  async canInspect(owner:string,pairing:string) {
    this.access.require(owner);
    if (!isVmPairingId(pairing)) return false;
    const result=await this.db.query(`SELECT p.id FROM ${PAIRS} p JOIN ${CAPS} c
      ON c.owner_id=p.owner_id AND c.pairing_id=p.id WHERE p.owner_id=$1 AND p.id=$2
      AND p.phase='ready' AND p.access_mode IN ${VM_SUDO_MODES_SQL} AND p.last_seen_at>=now()-interval '2 minutes'
      AND c.seen_at>=now()-interval '2 minutes'`,[owner,pairing]);
    return result.rows.length===1;
  }

  private async expire(owner:string,pairing:string) {
    await this.db.query(`UPDATE ${REQ} SET status=CASE WHEN status='running' THEN 'indeterminate'
      ELSE 'expired' END WHERE owner_id=$1 AND pairing_id=$2 AND
      ((status IN ('awaiting_approval','pending') AND expires_at<=now()) OR
      (status='running' AND (expires_at<=now() OR claim_until<=now())))`,[owner,pairing]);
  }

  async ownerActions(owner:string,pairing:string) {
    this.access.require(owner);
    if (!this.namedStartEnabled || !isVmPairingId(pairing)) return [];
    const result=await this.db.query(`SELECT c.named_actions FROM ${CAPS} c JOIN ${PAIRS} p
      ON p.id=c.pairing_id AND p.owner_id=c.owner_id WHERE p.owner_id=$1 AND p.id=$2 AND p.phase='ready' AND p.access_mode IN ${VM_SUDO_MODES_SQL}
      AND c.named_seen_at>=now()-interval '2 minutes' AND c.seen_at>=now()-interval '2 minutes'
      AND p.last_seen_at>=now()-interval '2 minutes'`,[owner,pairing]);
    const check=ownerActionCatalog.safeParse((result.rows[0] as unknown as {named_actions?:unknown})?.named_actions);
    return check.success ? check.data : [];
  }

  private async dockerAvailable(owner:string,pairing:string) {
    this.access.require(owner);
    if (!this.dockerStartEnabled || !isVmPairingId(pairing)) return false;
    const r=await this.db.query(`SELECT p.id FROM ${CAPS} c JOIN ${PAIRS} p
      ON p.id=c.pairing_id AND p.owner_id=c.owner_id WHERE p.owner_id=$1 AND p.id=$2
      AND p.phase='ready' AND p.access_mode IN ${VM_SUDO_MODES_SQL}
      AND c.docker_seen_at>=now()-interval '2 minutes' AND c.seen_at>=now()-interval '2 minutes'
      AND p.last_seen_at>=now()-interval '2 minutes'`,[owner,pairing]);
    return r.rows.length===1;
  }

  private async savedAliases(owner:string,pairing:string):Promise<ActionAlias[]> {
    this.access.require(owner);
    if (!this.registrationsEnabled || !isVmPairingId(pairing)) return [];
    const result=await this.db.query(`SELECT a.name,a.source FROM ${ALIASES} a
      JOIN ${PAIRS} p ON p.owner_id=a.owner_id AND p.id=a.pairing_id
      WHERE p.owner_id=$1 AND p.id=$2 AND p.phase IN ('ready','enrolled') AND p.access_mode IN ${VM_SUDO_MODES_SQL} ORDER BY a.name`,[owner,pairing]);
    return (result.rows as unknown as AliasRow[]).flatMap(row=>{
      const source=actionSource.safeParse(row.source);
      return source.success && namedActionName.safeParse(row.name).success ? [{name:row.name,source:source.data}] : [];
    });
  }

  private sameSource(a:NamedAction,b:NamedAction) {
    return a.name===b.name && a.unit===b.unit && a.manifestDigest===b.manifestDigest;
  }

  async listWithAliases(owner:string,pairing:string) {
    const [named,docker,aliases]=await Promise.all([
      this.ownerActions(owner,pairing),this.dockerAvailable(owner,pairing),this.savedAliases(owner,pairing)]);
    const actions=docker ? [dockerOption,...named] : named;
    const savedActions=aliases.map(({name,source})=>({
      name,unit:'kind' in source ? dockerOption.unit : source.unit,
      registeredName:'kind' in source ? dockerOption.name : source.name,
      available:'kind' in source ? docker : named.some(action=>this.sameSource(action,source)),
    }));
    return {pairingId:pairing,actions,savedActions};
  }

  async saveAlias(owner:string,pairing:string,name:string,unit:unknown,otp?:string) {
    this.access.require(owner);
    if (!this.registrationsEnabled || !isVmPairingId(pairing) || !namedActionName.safeParse(name).success) return null;
    const [actions,docker]=await Promise.all([this.ownerActions(owner,pairing),this.dockerAvailable(owner,pairing)]);
    const source=unit===dockerOption.unit && docker ? DOCKER_BUILTIN :
      actions.filter(action=>action.unit===unit).sort((a,b)=>a.name.localeCompare(b.name))[0];
    if (!source || actions.some(action=>action.name===name)) return null;
    if (await this.requiresTotp(owner,pairing)) {
      if (!await this.factors?.consume(owner,pairing,otp)) return null;
    } else if (otp!==undefined) return null;
    await this.db.query(`WITH eligible AS MATERIALIZED (
      SELECT p.id FROM ${PAIRS} p JOIN ${CAPS} c ON c.owner_id=p.owner_id AND c.pairing_id=p.id
      WHERE p.owner_id=$1 AND p.id=$2 AND p.phase='ready' AND p.access_mode IN ${VM_SUDO_MODES_SQL}
        AND p.last_seen_at>=now()-interval '2 minutes' AND c.seen_at>=now()-interval '2 minutes'
        AND (($4::jsonb=${dockerSourceSql} AND c.docker_seen_at>=now()-interval '2 minutes')
          OR ($4::jsonb<>${dockerSourceSql} AND c.named_seen_at>=now()-interval '2 minutes'
            AND c.named_actions @> jsonb_build_array($4::jsonb)))
        AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(c.named_actions) item
          WHERE item->>'name'=$3)
      FOR UPDATE OF p
      ) INSERT INTO ${ALIASES}(owner_id,pairing_id,name,source,slot)
      SELECT $1,id,$3,$4::jsonb,slot FROM eligible CROSS JOIN LATERAL (
        SELECT n AS slot FROM generate_series(1,8) n
        WHERE NOT EXISTS(SELECT 1 FROM ${ALIASES} a WHERE a.owner_id=$1 AND a.pairing_id=$2 AND a.slot=n)
        ORDER BY n LIMIT 1
      ) available ON CONFLICT DO NOTHING`,[owner,pairing,name,JSON.stringify(source)]);
    const [saved,catalog]=await Promise.all([this.savedAliases(owner,pairing),this.listWithAliases(owner,pairing)]);
    if (!saved.some(a=>a.name===name && ('kind' in a.source ?
      'kind' in source : !('kind' in source) && this.sameSource(a.source,source)))) return null;
    const entry=catalog.savedActions.find(action=>action.name===name && action.available);
    return entry ? {...entry,pairingId:pairing,status:'saved' as const} : null;
  }

  async prepareNamed(owner:string,pairing:string,name:string) {
    if (!namedActionName.safeParse(name).success) return null;
    const alias=(await this.savedAliases(owner,pairing)).find(item=>item.name===name);
    if (alias && 'kind' in alias.source) return this.prepare(owner,pairing,DOCKER_START_OPERATION);
    const actions=await this.ownerActions(owner,pairing);
    const source=alias?.source;
    const action=source && !('kind' in source) ? actions.find(item=>this.sameSource(item,source)) : actions.find(item=>item.name===name);
    // The transaction below independently enforces enrollment + registration.
    return action ? this.prepare(owner,pairing,DOCKER_START_OPERATION,action) : null;
  }

  async prepare(owner:string,pairing:string,operation:Operation=VM_MAINTENANCE_OPERATION,action?:NamedAction) {
    this.access.require(owner);
    if (!isVmPairingId(pairing)) return null;
    if (action ? (!this.namedStartEnabled || operation!==DOCKER_START_OPERATION || !namedAction.safeParse(action).success) :
        (operation!==VM_MAINTENANCE_OPERATION && (operation!==DOCKER_START_OPERATION || !this.dockerStartEnabled))) return null;
    await this.prune(owner);
    await this.expire(owner,pairing);
    const id=randomUUID();
    await this.db.query(`WITH eligible AS MATERIALIZED (
      SELECT p.id FROM ${PAIRS} p JOIN ${CAPS} c ON c.owner_id=p.owner_id AND c.pairing_id=p.id
        WHERE p.owner_id=$1 AND p.id=$2 AND p.phase='ready' AND p.access_mode IN ${VM_SUDO_MODES_SQL}
          AND p.last_seen_at>=now()-interval '2 minutes' AND c.seen_at>=now()-interval '2 minutes'
        AND ($5::jsonb IS NULL OR (c.named_seen_at>=now()-interval '2 minutes' AND c.named_actions @> jsonb_build_array($5::jsonb)))
        AND ($4='inspect_worker_service' OR p.access_mode='legacy' OR
          (${registrationSql(`COALESCE($5::jsonb,${dockerSourceSql})`)} AND
           ($5::jsonb IS NOT NULL OR c.docker_seen_at>=now()-interval '2 minutes')))
        FOR UPDATE OF p
      ) INSERT INTO ${REQ}(id,owner_id,pairing_id,status,operation,named_action)
      SELECT $3,$1,id,'awaiting_approval',$4,$5::jsonb FROM eligible WHERE
        (SELECT count(*) FROM ${REQ} r WHERE r.owner_id=$1 AND r.retain_until>now())<32
      ON CONFLICT DO NOTHING`,[owner,pairing,id,operation,action ? JSON.stringify(action) : null]);
    const current=await this.current(owner,pairing);
    return current && (action ? (current.operation===NAMED_START_OPERATION && current.action?.name===action.name && current.action?.manifestDigest===action.manifestDigest) : current.operation===operation) && ['awaiting_approval','pending','running'].includes(current.status) ? current : null;
  }

  async decide(owner:string,pairing:string,id:string,approved:boolean,proof?:string,otp?:string) {
    this.access.require(owner);
    if (!isVmPairingId(pairing) || !isVmPairingId(id)) return null;
    if ((proof!==undefined && otp!==undefined) || (!approved && otp!==undefined)) return null;
    if (approved && await this.requiresTotp(owner,pairing)) {
      const entry=await this.read(owner,id,pairing);
      if (!entry || entry.status!=='awaiting_approval') return entry;
      if (entry.operation!==VM_MAINTENANCE_OPERATION) {
        if (proof!==undefined || (entry.operation===DOCKER_START_OPERATION&&!this.dockerStartEnabled) ||
            (entry.operation===NAMED_START_OPERATION&&(!this.namedStartEnabled||!entry.action)))return entry;
        const key=await this.factors?.consume(owner,pairing,otp);
        if (!key) return entry;
        const expires=new Date(entry.expiresAt).toISOString();
        const body=entry.action ?
          `nestnyx-dev/admin/manifest-totp/v1\n${entry.action.name}\n${entry.action.unit}\n${entry.action.manifestDigest}\n${pairing}\n${id}\n${expires}\n` :
          `nestnyx-dev/admin/totp/v1\n${DOCKER_START_OPERATION}\n${pairing}\n${id}\n${expires}\n`;
        proof=createHmac('sha256',key).update(body,'ascii').digest('hex');
      } else if(otp!==undefined) return entry;
    } else if(otp!==undefined) return null;
    if (proof!==undefined && (!approved || (!this.dockerStartEnabled && !this.namedStartEnabled) || !proofPattern.test(proof))) return null;
    const result=await this.db.query(`WITH eligible AS MATERIALIZED (
      SELECT p.id,p.owner_id,p.access_mode FROM ${PAIRS} p WHERE p.owner_id=$1 AND p.id=$2 AND p.phase IN ('ready','enrolled') AND p.access_mode IN ${VM_SUDO_MODES_SQL}
        AND (NOT $4::boolean OR (p.phase='ready' AND p.last_seen_at>=now()-interval '2 minutes'
          AND EXISTS(SELECT 1 FROM ${CAPS} c WHERE c.owner_id=p.owner_id AND c.pairing_id=p.id
            AND c.seen_at>=now()-interval '2 minutes'))) FOR UPDATE
      ) UPDATE ${REQ} r SET status=CASE WHEN $4::boolean THEN 'pending' ELSE 'denied' END, approval_proof=$5::text
      FROM eligible p WHERE r.owner_id=$1 AND r.pairing_id=p.id AND r.id=$3
        AND r.status='awaiting_approval' AND r.expires_at>now()
        AND (NOT $4::boolean OR (r.operation='inspect_worker_service' AND $5::text IS NULL)
          OR (r.operation='start_docker_service' AND $5::text IS NOT NULL AND
              ((r.named_action IS NULL AND $6::boolean) OR (r.named_action IS NOT NULL AND $7::boolean))
              AND (p.access_mode='legacy' OR ${registrationSql(`COALESCE(r.named_action,${dockerSourceSql})`)})))
      RETURNING r.*`,[owner,pairing,id,approved,proof??null,this.dockerStartEnabled,this.namedStartEnabled]);
    return this.view(result.rows[0]) ?? this.read(owner,id,pairing);
  }

  async current(owner:string,pairing:string) {
    this.access.require(owner);
    if (!isVmPairingId(pairing)) return null;
    const result=await this.db.query(`SELECT r.id,r.pairing_id,r.operation,r.named_action,r.active_state,r.sub_state,r.expires_at,
      ${currentStatus} AS status
      FROM ${REQ} r JOIN ${PAIRS} p ON p.owner_id=r.owner_id AND p.id=r.pairing_id
      WHERE r.owner_id=$1 AND r.pairing_id=$2 AND p.phase IN ('ready','enrolled') AND p.access_mode IN ${VM_SUDO_MODES_SQL} AND r.retain_until>now()
      ORDER BY r.created_at DESC,r.id DESC LIMIT 1`,[owner,pairing]);
    return this.view(result.rows[0]);
  }

  async read(owner:string,id:string,pairing?:string) {
    this.access.require(owner);
    if (!isVmPairingId(id) || (pairing!==undefined && !isVmPairingId(pairing))) return null;
    const result=await this.db.query(`SELECT r.id,r.pairing_id,r.operation,r.named_action,r.active_state,r.sub_state,r.expires_at,
      ${currentStatus} AS status
      FROM ${REQ} r JOIN ${PAIRS} p ON p.owner_id=r.owner_id AND p.id=r.pairing_id
      WHERE r.owner_id=$1 AND r.id=$2 AND ($3::uuid IS NULL OR r.pairing_id=$3)
        AND p.phase IN ('ready','enrolled') AND p.access_mode IN ${VM_SUDO_MODES_SQL} AND r.retain_until>now()`,[owner,id,pairing??null]);
    return this.view(result.rows[0]);
  }

  async claim(pairing:string,secret:string,dockerStartReady=false,ownerActions?:NamedAction[]) {
    const digest=this.digest(secret);
    if (!isVmPairingId(pairing) || !digest || !this.access.enabled) return null;
    const catalog=ownerActionCatalog.safeParse(ownerActions??[]);
    if (!catalog.success) return null;
    const named=JSON.stringify(this.namedStartEnabled ? catalog.data : []);
    const docker=this.dockerStartEnabled && dockerStartReady;
    if (this.registrationsEnabled) await this.db.query(`UPDATE ${CAPS} c SET
      named_actions=$4::jsonb,named_seen_at=now(),docker_seen_at=CASE WHEN $5::boolean THEN now() END
      FROM ${PAIRS} p WHERE p.id=$1 AND p.worker_digest=$2 AND p.owner_id=ANY($3::text[])
        AND p.phase='ready' AND p.access_mode IN ${VM_SUDO_MODES_SQL} AND p.last_seen_at>=now()-interval '2 minutes' AND p.id=c.pairing_id AND p.owner_id=c.owner_id
        AND c.seen_at>=now()-interval '2 minutes'`,[pairing,digest,this.access.sqlOwnerKeys(),named,docker]);
    const result=await this.db.query(`WITH eligible AS MATERIALIZED (
      SELECT p.id,p.owner_id,p.access_mode FROM ${PAIRS} p JOIN ${CAPS} c ON c.owner_id=p.owner_id AND c.pairing_id=p.id
        WHERE p.id=$1 AND p.worker_digest=$2 AND p.owner_id=ANY($3::text[]) AND p.phase='ready' AND p.access_mode IN ${VM_SUDO_MODES_SQL}
          AND p.last_seen_at>=now()-interval '2 minutes' AND c.seen_at>=now()-interval '2 minutes'
        FOR UPDATE OF p
      ), claimed AS (
        UPDATE ${REQ} r SET status='running',claim_until=now()+interval '90 seconds' FROM eligible p
        WHERE r.owner_id=p.owner_id AND r.pairing_id=p.id AND r.status='pending' AND r.expires_at>now()
        AND (r.operation='inspect_worker_service' OR (r.approval_proof IS NOT NULL
          AND (p.access_mode='legacy' OR ${registrationSql(`COALESCE(r.named_action,${dockerSourceSql})`)})
          AND ((r.named_action IS NULL AND $4::boolean) OR (r.named_action IS NOT NULL AND $5::jsonb @> jsonb_build_array(r.named_action)))))
        RETURNING r.id,r.operation,r.expires_at,r.approval_proof,r.named_action
      ) SELECT claimed.* FROM eligible LEFT JOIN claimed ON true`,[pairing,digest,this.access.sqlOwnerKeys(),docker,named]);
    if (!result.rows[0]) return null;
    const {id,operation,expires_at,approval_proof,named_action}=result.rows[0];
    return {job:id ? {id,operation:named_action ? NAMED_START_OPERATION : operation,...(named_action ? {action:named_action} : {}),...(operation===DOCKER_START_OPERATION ? {expiresAt:expires_at,proof:approval_proof} : {})} : null};
  }

  async complete(pairing:string,secret:string,id:string,receipt:Receipt) {
    const digest=this.digest(secret);
    if (!isVmPairingId(pairing) || !isVmPairingId(id) || !digest || !this.access.enabled ||
        !ACTIVE_STATES.includes(receipt.activeState) || !SUB_STATES.includes(receipt.subState)) return false;
    const result=await this.db.query(`WITH paired AS MATERIALIZED (
      SELECT p.id,p.owner_id FROM ${PAIRS} p WHERE p.id=$1 AND p.worker_digest=$2
        AND p.owner_id=ANY($6::text[]) AND p.phase IN ('ready','enrolled') AND p.access_mode IN ${VM_SUDO_MODES_SQL} FOR UPDATE
      ) UPDATE ${REQ} r SET status='complete',active_state=$4,sub_state=$5,approval_proof=NULL FROM paired p
      WHERE r.id=$3 AND r.owner_id=p.owner_id AND r.pairing_id=p.id AND r.retain_until>now()
        AND ((r.status='running' AND r.expires_at>now() AND r.claim_until>now()) OR
          (r.status='complete' AND r.active_state=$4 AND r.sub_state=$5))
      RETURNING r.id`,[pairing,digest,id,receipt.activeState,receipt.subState,this.access.sqlOwnerKeys()]);
    return result.rows.length===1;
  }
}
