const assert=require('node:assert/strict');
const {test}=require('node:test');
const {randomBytes,randomUUID,createHash}=require('node:crypto');
const {PGlite}=require('@electric-sql/pglite');
const {VmPairings}=require('../dist/connectors/vm-pairings');
const {VmStagingAccess}=require('../dist/connectors/vm-staging-access');
const {VmDiagnosticJobs}=require('../dist/connectors/vm-diagnostic-jobs');
const {VmWorkspaceJobs}=require('../dist/connectors/vm-workspace-jobs');
const {VmMaintenanceApprovals}=require('../dist/connectors/vm-maintenance-approvals');

const fresh=()=>randomBytes(32).toString('hex');
const digest=s=>createHash('sha256').update(s).digest('hex');

test('each pairing independently gates diagnostics, workspace jobs and sudo approvals',async()=>{
 const matrix=[
  ['limited_non_root',true,false,false],
  ['full_non_root',true,true,false],
  ['limited_sudo',false,false,true],
  ['limited_non_root_and_sudo',true,false,true],
  ['full_non_root_and_sudo',true,true,true],
 ];
 const owners=matrix.map((_,i)=>'oauth:test'+i);
 const access=VmStagingAccess.parse(owners.join(','));
 const db=new PGlite();
 try{
  const pairs=new VmPairings(db,access,true);
  const diag=new VmDiagnosticJobs(db,access);
  const workspace=new VmWorkspaceJobs(db,access);
  const admin=new VmMaintenanceApprovals(db,access,true,true);
  await pairs.initialize(); await diag.initialize(); await workspace.initialize(); await admin.initialize();
  for(const [idx,[mode,diagnostics,full,sudo]] of matrix.entries()){
   const owner=owners[idx], fp=fresh(), token=fresh();
   const pair=await pairs.begin(owner,'Test',digest(fp),mode);
   assert.equal(pair.accessMode,mode);
   assert.ok(await pairs.enroll(pair.id,fp,digest(token)));
   assert.equal(await pairs.heartbeat(pair.id,token,true),mode);
   assert.equal((await pairs.status(owner)).canRunJobs,diagnostics);
   const other=owners[(idx+1)%owners.length];
   assert.equal(await workspace.readiness(pair.id,token,true),full);
   assert.equal(await workspace.canRun(owner,pair.id),full);
   assert.equal(await workspace.canRun(other,pair.id),false);
   const wId=randomUUID();
   assert.equal((await workspace.enqueue(owner,wId,pair.id,'printf example'))?.status??null,full?'pending':null);
   assert.equal(Boolean(await workspace.claim(pair.id,token)),full);
   assert.equal(Boolean(await diag.enqueue(owner,randomUUID(),pair.id)),diagnostics);
   assert.equal(Boolean(await diag.claim(pair.id,token)),diagnostics);
   assert.equal(await admin.workerCapability(pair.id,token,true),sudo);
   assert.equal(await admin.canInspect(owner,pair.id),sudo);
   assert.equal(await admin.canInspect(other,pair.id),false);
   assert.equal(await admin.prepare(owner,pair.id,'start_docker_service'),null);
   if(sudo){
    assert.equal((await admin.claim(pair.id,token,true))?.job,null);
    assert.equal((await admin.saveAlias(other,pair.id,'start-docker','docker.service')),null);
    assert.equal((await admin.saveAlias(owner,pair.id,'start-docker','docker.service'))?.status,'saved');
   }
   const approvedAction=await admin.prepare(owner,pair.id,'start_docker_service');
   assert.equal(approvedAction?.status??null,sudo?'awaiting_approval':null);
   if (approvedAction) assert.equal((await admin.claim(pair.id,token,true))?.job,null);
   assert.equal(await pairs.revoke(other,pair.id).then(r=>r.revoked),false);
   assert.ok((await pairs.revoke(owner,pair.id)).revoked);
   assert.equal(await pairs.heartbeat(pair.id,token,true),null);
  }
  for(const invalid of ['legacy','full_sudo',['limited_non_root','full_non_root']]){
   await assert.rejects(pairs.begin(owners[0],'Test',digest(fresh()),invalid),/VM_PAIRING_INPUT_INVALID/);
  }
 }finally{await db.close();}
});

test('migration preserves existing pairings without granting full non-root',async()=>{
 const db=new PGlite();
 const owner='oauth:previous';
 try{
  await db.query(`CREATE TABLE nyx_vm_pairings_v1 (
   owner_id text PRIMARY KEY,id uuid UNIQUE NOT NULL,label text NOT NULL,phase text NOT NULL,
   enrollment_digest text,enrollment_expires_at timestamptz NOT NULL,worker_digest text,last_seen_at timestamptz)`);
  const id=randomUUID();
  await db.query(`INSERT INTO nyx_vm_pairings_v1 VALUES ($1,$2,'Previously paired','ready',NULL,now(),$3,now())`,
   [owner,id,digest(fresh())]);
  const access=VmStagingAccess.parse(owner);
  const pairings=new VmPairings(db,access,true);
  await pairings.initialize(); await pairings.initialize();
  const status=await pairings.status(owner);
  assert.equal(status.accessMode,'legacy');
  assert.equal(status.id,id);
  assert.equal(status.canRunJobs,true);
  const workspace=new VmWorkspaceJobs(db,access);
  await workspace.initialize();
  assert.equal(await workspace.canRun(owner,id),false);
  assert.equal(await workspace.enqueue(owner,randomUUID(),id,'printf test'),null);
 }finally{await db.close();}
});
