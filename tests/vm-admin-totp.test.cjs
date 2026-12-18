const assert=require('node:assert/strict');
const {test}=require('node:test');
const {randomUUID,randomBytes,createHash,createHmac}=require('node:crypto');
const {PGlite}=require('@electric-sql/pglite');
const {VmPairings}=require('../dist/connectors/vm-pairings');
const {VmAdminTotp,adminTotpCode}=require('../dist/connectors/vm-admin-totp');
const {VmMaintenanceApprovals}=require('../dist/connectors/vm-maintenance-approvals');
const {VmStagingAccess}=require('../dist/connectors/vm-staging-access');
const secret=()=>randomBytes(32).toString('hex');
const digest=text=>createHash('sha256').update(text).digest('hex');
function decode32(s){
 const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
 let value=0,bits=0; const bytes=[];
 for(const c of s){value=(value<<5)|alphabet.indexOf(c);bits+=5;if(bits>=8){bits-=8;bytes.push((value>>>bits)&255);}}
 return Buffer.from(bytes);
}
test('RFC 6238 SHA1 vector truncated to six digits',()=>{
 assert.equal(adminTotpCode(Buffer.from('12345678901234567890'),1),'287082');
});
test('authenticator registration, transport, scope, limits and once-only approval',async()=>{
 const pg=new PGlite(); const owner='oauth:person',other='oauth:other';
 const access=VmStagingAccess.parse(owner+','+other);
 const pairs=new VmPairings(pg,access,true); let time=Date.now();
 const factors=new VmAdminTotp(pg,access,secret(),()=>time);
 const broker=new VmMaintenanceApprovals(pg,access,true,false,factors);
 try{
  await pairs.initialize();await broker.initialize();await factors.initialize();
  const proof=secret(),worker=secret();
  const {id:pair}=await pairs.begin(owner,'VM',digest(proof),'full_non_root_and_sudo');
  assert.ok(await pairs.enroll(pair,proof,digest(worker)));
  await pairs.heartbeat(pair,worker,true);
  await broker.workerCapability(pair,worker,true);
  await broker.claim(pair,worker,true);
  const setup=await factors.provision(pair);
  await assert.rejects(factors.provision(pair),/ALREADY_PROVISIONED/);
  const uri=new URL(setup.uri); assert.equal(uri.protocol,'otpauth:');
  assert.equal(uri.searchParams.get('digits'),'6');
  const seed=decode32(uri.searchParams.get('secret'));
  const code=()=>adminTotpCode(seed,Math.floor(time/30000));
  assert.equal(await factors.configured(other,pair),false);
  assert.equal(await broker.saveAlias(owner,pair,'start-docker','docker.service'),null);
  assert.equal(await broker.saveAlias(other,pair,'start-docker','docker.service',code()),null);
  const added=await broker.saveAlias(owner,pair,'start-docker','docker.service',code());
  assert.equal(added.status,'saved');
  assert.doesNotMatch(JSON.stringify(added),new RegExp(code()));
  assert.equal(await broker.saveAlias(owner,pair,'start-docker-again','docker.service',code()),null);
  assert.equal((await broker.claim(pair,worker,true)).job,null);
  const corrupt=await pg.query('SELECT encode(material,\'hex\') AS blob FROM nyx_vm_admin_totp_v1 WHERE pairing_id=$1',[pair]);
  assert.ok(!corrupt.rows[0].blob.includes(seed.toString('hex')));
  const request=await broker.prepareNamed(owner,pair,'start-docker');
  assert.equal(request.status,'awaiting_approval');
  assert.equal((await broker.decide(owner,pair,request.id,true,secret())).status,'awaiting_approval');
  assert.equal((await broker.decide(owner,pair,request.id,true,undefined,code())).status,'awaiting_approval');
  time+=30_000;
  assert.equal((await broker.decide(owner,pair,request.id,true,undefined,code())).status,'pending');
  const job=(await broker.claim(pair,worker,true)).job;
  const message=`nestnyx-dev/admin/totp/v1\nstart_docker_service\n${pair}\n${job.id}\n${new Date(job.expiresAt).toISOString()}\n`;
  assert.equal(job.proof,createHmac('sha256',Buffer.from(setup.workerApprovalKey,'hex')).update(message).digest('hex'));
  assert.equal((await broker.claim(pair,worker,true)).job,null);
  assert.ok(!(await broker.read(owner,request.id)).proof);
  time+=30_000;
  const otherCodes=new Set([-1,0,1].map(n=>adminTotpCode(seed,Math.floor(time/30000)+n)));
  const wrong=['000000','999999','123456','444444'].find(x=>!otherCodes.has(x));
  for(let n=0;n<5;n++)assert.equal(await factors.consume(owner,pair,wrong),null);
  assert.equal(await factors.consume(owner,pair,code()),null,'valid code also throttled');
  await pg.query("UPDATE nyx_vm_admin_totp_v1 SET tries_at=now()-interval '6 minutes'");
  const simultaneous=await Promise.all([factors.consume(owner,pair,code()),factors.consume(owner,pair,code())]);
  assert.equal(simultaneous.filter(Boolean).length,1,'only one concurrent use permitted');
  assert.ok((await pairs.revoke(owner,pair)).revoked);
  assert.equal(await factors.configured(owner,pair),false);
  assert.equal(await factors.consume(owner,pair,code()),null);
 }finally{await pg.close();}
});
