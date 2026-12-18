import {createCipheriv,createDecipheriv,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {VM_SUDO_MODES_SQL} from './vm-access-modes';
import {isVmPairingId} from './vm-pairings';
import {VmStagingAccess} from './vm-staging-access';

const FACTORS='nyx_vm_admin_totp_v1';
const seedBytes=20;
const stepMs=30_000;
const codePattern=/^[0-9]{6}$/;
const rootKeyPattern=/^[0-9a-f]{64}$/;
export function adminTotpCode(seed:Buffer,counter:number) {
  const block=Buffer.alloc(8);
  block.writeBigUInt64BE(BigInt(counter));
  const tag=createHmac('sha1',seed).update(block).digest();
  return String((tag.readUInt32BE(tag[19]&15)&0x7fffffff)%1_000_000).padStart(6,'0');
}
function base32(data:Buffer) {
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits=0,value=0,result='';
  for (const byte of data) {
    value=(value<<8)|byte;
    bits+=8;
    while(bits>=5) { bits-=5; result+=alphabet[(value>>>bits)&31]; }
  }
  if(bits) result+=alphabet[(value<<(5-bits))&31];
  return result;
}
const context=(owner:string,pairing:string)=>Buffer.from(JSON.stringify(['nestnyx-dev/admin-totp/v1',owner,pairing]));
interface FactorDb {query(sql:string,params?:unknown[]):Promise<{rows:Array<Record<string,unknown>>}>}
export class VmAdminTotp {
  private readonly key:Buffer;
  constructor(private readonly db:FactorDb,private readonly access:VmStagingAccess,key:string,
    private readonly now:()=>number=Date.now) {
    if(!rootKeyPattern.test(key)) throw new Error('VM_ADMIN_TOTP_SETTINGS_INVALID');
    this.key=Buffer.from(key,'hex');
  }
  async initialize() {
    await this.db.query(`CREATE TABLE IF NOT EXISTS ${FACTORS}(
      pairing_id uuid PRIMARY KEY,owner_id text NOT NULL,material bytea NOT NULL,
      last_step bigint NOT NULL DEFAULT -1,
      tries_at timestamptz NOT NULL DEFAULT now(),
      tries integer NOT NULL DEFAULT 0 CHECK(tries BETWEEN 0 AND 5)
    )`);
    await this.db.query(`DELETE FROM ${FACTORS} f WHERE NOT EXISTS(
      SELECT 1 FROM nyx_vm_pairings_v1 p WHERE p.id=f.pairing_id AND p.owner_id=f.owner_id
      AND p.phase IN ('ready','enrolled'))`);
  }
  async configured(owner:string,pairing:string) {
    this.access.require(owner);
    if(!isVmPairingId(pairing))return false;
    const r=await this.db.query(`SELECT f.pairing_id FROM ${FACTORS} f
      JOIN nyx_vm_pairings_v1 p ON p.id=f.pairing_id AND p.owner_id=f.owner_id
      WHERE f.owner_id=$1 AND f.pairing_id=$2 AND p.phase='ready'
        AND p.access_mode IN ${VM_SUDO_MODES_SQL} AND p.access_mode<>'legacy'`,[owner,pairing]);
    return r.rows.length===1;
  }
  // Admin CLI only. Never return seed, QR, or delegated key via the panel/MCP.
  async provision(pairing:string) {
    if(!isVmPairingId(pairing)||!this.access.enabled)throw new Error('VM_ADMIN_TOTP_ENROLLMENT_INVALID');
    const r=await this.db.query(`SELECT owner_id,access_mode FROM nyx_vm_pairings_v1
      WHERE id=$1 AND phase='ready' AND owner_id=ANY($2::text[]) AND access_mode IN ${VM_SUDO_MODES_SQL} AND access_mode<>'legacy'`,
      [pairing,this.access.sqlOwnerKeys()]);
    const owner=r.rows[0]?.owner_id;
    if(typeof owner!=='string')throw new Error('VM_ADMIN_TOTP_ENROLLMENT_INVALID');
    const seed=randomBytes(seedBytes),signingKey=randomBytes(32),nonce=randomBytes(12);
    const c=createCipheriv('aes-256-gcm',this.key,nonce);
    c.setAAD(context(owner,pairing));
    const material=Buffer.concat([nonce,c.update(Buffer.concat([seed,signingKey])),c.final(),c.getAuthTag()]);
    const added=await this.db.query(`WITH p AS MATERIALIZED(
      SELECT id,owner_id FROM nyx_vm_pairings_v1 WHERE id=$1 AND owner_id=$2 AND phase='ready'
        AND access_mode IN ${VM_SUDO_MODES_SQL} AND access_mode<>'legacy' FOR UPDATE
      ) INSERT INTO ${FACTORS}(pairing_id,owner_id,material) SELECT id,owner_id,$3 FROM p
      ON CONFLICT DO NOTHING RETURNING pairing_id`,[pairing,owner,material]);
    if(added.rows.length!==1)throw new Error('VM_ADMIN_TOTP_ALREADY_PROVISIONED_OR_PAIRING_CHANGED');
    const issuer='NestNyx Dev Admin';
    const label=encodeURIComponent(issuer+':'+pairing.slice(0,8));
    return {uri:`otpauth://totp/${label}?secret=${base32(seed)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`,
      workerApprovalKey:signingKey.toString('hex')};
  }
  // Rate-limit atomically before doing the verification. Consume a time step
  // once across both registration and execution, even under concurrent calls.
  async consume(owner:string,pairing:string,code:unknown):Promise<Buffer|null> {
    this.access.require(owner);
    if(!isVmPairingId(pairing)||typeof code!=='string'||code.length!==6||!codePattern.test(code))return null;
    const r=await this.db.query(`UPDATE ${FACTORS} f SET
      tries=CASE WHEN tries_at<=now()-interval '5 minutes' THEN 1 ELSE tries+1 END,
      tries_at=CASE WHEN tries_at<=now()-interval '5 minutes' THEN now() ELSE tries_at END
      FROM nyx_vm_pairings_v1 p WHERE f.owner_id=$1 AND f.pairing_id=$2
      AND p.id=f.pairing_id AND p.owner_id=f.owner_id AND p.phase='ready'
        AND p.access_mode IN ${VM_SUDO_MODES_SQL} AND p.access_mode<>'legacy'
        AND (tries<5 OR tries_at<=now()-interval '5 minutes') RETURNING encode(f.material,'hex') AS material_hex,f.last_step`,[owner,pairing]);
    const encoded=r.rows[0]?.material_hex;
    if(typeof encoded!=='string'||! /^[0-9a-f]{160}$/.test(encoded))return null;
    const encrypted=Buffer.from(encoded,'hex');
    let decoded:Buffer;
    try {
      const d=createDecipheriv('aes-256-gcm',this.key,encrypted.subarray(0,12));
      d.setAAD(context(owner,pairing));
      d.setAuthTag(encrypted.subarray(-16));
      decoded=Buffer.concat([d.update(encrypted.subarray(12,-16)),d.final()]);
    } catch {return null;}
    const counter=Math.floor(this.now()/stepMs);
    const provided=Buffer.from(code,'ascii');
    const seed=decoded.subarray(0,seedBytes);
    for(const n of [counter-1,counter,counter+1]){
      if(n<0||n<=Number(r.rows[0].last_step)||!timingSafeEqual(provided,Buffer.from(adminTotpCode(seed,n))))continue;
      const used=await this.db.query(`UPDATE ${FACTORS} f SET last_step=$3,tries=0,tries_at=now()
        FROM nyx_vm_pairings_v1 p WHERE f.owner_id=$1 AND f.pairing_id=$2 AND f.last_step<$3
          AND p.id=f.pairing_id AND p.owner_id=f.owner_id AND p.phase='ready'
          AND p.access_mode IN ${VM_SUDO_MODES_SQL} AND p.access_mode<>'legacy'
        RETURNING f.pairing_id`,[owner,pairing,n]);
      if(used.rows.length!==1)return null;
      return decoded.subarray(seedBytes);
    }
    return null;
  }
}
