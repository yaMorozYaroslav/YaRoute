const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { VmPairings } = require('../dist/connectors/vm-pairings');
const { VmDiagnosticJobs } = require('../dist/connectors/vm-diagnostic-jobs');
const { VmPairingRetention } = require('../dist/connectors/vm-pairing-retention');
const { VmStagingAccess } = require('../dist/connectors/vm-staging-access');
const access = VmStagingAccess.parse('oauth:a,oauth:b,oauth:expired,oauth:fresh,oauth:solo');

const digest = value => createHash('sha256').update(value,'ascii').digest('hex');
const secret = () => randomBytes(32).toString('hex');
const logger = {warn:() => assert.fail('Unexpected retention logger warning')};

async function activate(pairings,owner) {
  const proof=secret(), key=secret();
  const pair=await pairings.begin(owner,'Staging VM',digest(proof));
  assert.ok(await pairings.enroll(pair.id,proof,digest(key)));
  assert.ok(await pairings.heartbeat(pair.id,key,true));
  return {...pair,owner,key};
}

test('retention separates expiry, credential scrubbing and idempotency', async () => {
  const db=new PGlite();
  try {
    const pairings=new VmPairings(db,access);
    const jobs=new VmDiagnosticJobs(db,access);
    await pairings.initialize();
    await jobs.initialize();
    const [a,b]=await Promise.all([activate(pairings,'oauth:a'),activate(pairings,'oauth:b')]);
    const old=randomUUID(), fresh=randomUUID(), abandoned=randomUUID();
    for (const [vm,id] of [[a,old],[b,fresh]]) {
      assert.ok(await jobs.enqueue(vm.owner,id));
      assert.ok(await jobs.claim(vm.id,vm.key));
      assert.ok(await jobs.complete(vm.id,vm.key,id,{stdout:'hostname',stderr:'diagnostic text',exitCode:0}));
    }
    assert.ok(await jobs.enqueue(a.owner,abandoned));
    assert.ok(await jobs.claim(a.id,a.key));
    const enrollment=await pairings.begin('oauth:expired','Staging VM',digest(secret()));
    const unchanged=await pairings.begin('oauth:fresh','Staging VM',digest(secret()));
    await db.query("UPDATE nyx_vm_pairings_v1 SET enrollment_expires_at=now()-interval '1 second' WHERE id=$1",[enrollment.id]);
    // Use a partly-null payload to prove all payload fields are considered.
    await db.query("UPDATE nyx_vm_diagnostic_jobs_v1 SET retain_until=now()-interval '1 second',stdout=NULL WHERE id=$1",[old]);
    await db.query("UPDATE nyx_vm_diagnostic_jobs_v1 SET expires_at=now()-interval '1 second' WHERE id=$1",[abandoned]);
    const retention=new VmPairingRetention(db,logger);
    await retention.initialize();
    await retention.sweep();
    assert.equal((await pairings.status('oauth:expired')).status,'expired');
    const before=(await db.query('SELECT enrollment_digest FROM nyx_vm_pairings_v1 WHERE id=$1',[enrollment.id])).rows[0];
    assert.equal(before.enrollment_digest,null);
    assert.ok((await db.query('SELECT enrollment_digest FROM nyx_vm_pairings_v1 WHERE id=$1',[unchanged.id])).rows[0].enrollment_digest);
    assert.ok((await pairings.begin('oauth:expired','Replacement',digest(secret()))).id !== enrollment.id);
    assert.equal((await jobs.status(a.owner,abandoned)).status,'indeterminate');
    assert.equal(await jobs.claim(a.id,a.key),null);
    assert.equal(await jobs.status(a.owner,old),null);
    assert.equal(await jobs.enqueue(a.owner,old),null);
    assert.deepEqual((await db.query('SELECT owner_id,pairing_id,id,status,stdout,stderr,exit_code FROM nyx_vm_diagnostic_jobs_v1 WHERE id=$1',[old])).rows,
      [{owner_id:a.owner,pairing_id:a.id,id:old,status:'complete',stdout:null,stderr:null,exit_code:null}]);
    assert.deepEqual(await jobs.status(b.owner,fresh),{id:fresh,operation:'hostname',status:'complete',stdout:'hostname',stderr:'diagnostic text',exitCode:0});
    assert.equal(await jobs.status(b.owner,old),null);
    await retention.sweep(); // no revival or deletion on later runs
    assert.equal((await jobs.status(a.owner,abandoned)).status,'indeterminate');
    assert.equal((await db.query('SELECT id FROM nyx_vm_diagnostic_jobs_v1 WHERE id=$1',[old])).rows.length,1);
  } finally { await db.close(); }
});

test('each retention category changes at most one fixed-size batch', async () => {
  const db=new PGlite();
  try {
    await new VmPairings(db,access).initialize();
    await new VmDiagnosticJobs(db,access).initialize();
    await db.query(`INSERT INTO nyx_vm_pairings_v1
      (owner_id,id,label,phase,enrollment_digest,enrollment_expires_at)
      SELECT 'oauth:' || i,md5('pair' || i)::uuid,'staging','pending','hash',now()-interval '1 minute'
      FROM generate_series(1,65) i`);
    await db.query(`INSERT INTO nyx_vm_diagnostic_jobs_v1
      (owner_id,pairing_id,id,status,stdout,stderr,exit_code,expires_at,retain_until)
      SELECT 'oauth:' || i,md5('pair' || i)::uuid,md5('complete' || i)::uuid,'complete',
        'vm','',0,now()-interval '2 minutes',now()-interval '1 minute'
      FROM generate_series(1,65) i
      UNION ALL
      SELECT 'oauth:' || i,md5('pair' || i)::uuid,md5('pending' || i)::uuid,'pending',
        NULL,NULL,NULL,now()-interval '1 minute',now()+interval '1 minute'
      FROM generate_series(1,65) i`);
    const retention=new VmPairingRetention(db,logger);
    await retention.initialize();
    const counts=async () => (await db.query(`SELECT
      (SELECT count(*)::int FROM nyx_vm_pairings_v1 WHERE enrollment_digest IS NOT NULL) AS digests,
      (SELECT count(*)::int FROM nyx_vm_diagnostic_jobs_v1 WHERE stdout IS NOT NULL) AS outputs,
      (SELECT count(*)::int FROM nyx_vm_diagnostic_jobs_v1 WHERE status='pending') AS pending,
      (SELECT count(*)::int FROM nyx_vm_diagnostic_jobs_v1) AS keys`)).rows[0];
    await retention.sweep();
    assert.deepEqual(await counts(),{digests:1,outputs:1,pending:1,keys:130});
    await retention.sweep();
    assert.deepEqual(await counts(),{digests:0,outputs:0,pending:0,keys:130});
  } finally { await db.close(); }
});

test('pairing-only service does not create a diagnostics table', async () => {
  const db=new PGlite();
  try {
    const pairings=new VmPairings(db,access);
    await pairings.initialize();
    const pair=await pairings.begin('oauth:solo','Staging VM',digest(secret()));
    await db.query("UPDATE nyx_vm_pairings_v1 SET enrollment_expires_at=now()-interval '1 second' WHERE id=$1",[pair.id]);
    const retention=new VmPairingRetention(db,logger);
    await retention.initialize();
    await retention.sweep();
    const tables=await db.query(`SELECT to_regclass('nyx_vm_diagnostic_jobs_v1') AS absent,
      (SELECT enrollment_digest FROM nyx_vm_pairings_v1 WHERE id=$1) AS digest`,[pair.id]);
    assert.deepEqual(tables.rows,[{absent:null,digest:null}]);
  } finally { await db.close(); }
});

test('timer is unrefed, starts once, does not overlap, and awaits shutdown', async t => {
  let repeat,release,clearCount=0,unrefCount=0,dbCalls=0,shutdownFinished=false;
  const timer={unref:() => { unrefCount++; }};
  t.mock.method(global,'setInterval',(fn,ms) => {
    assert.equal(ms,60_000);
    assert.equal(repeat,undefined);
    repeat=fn;
    return timer;
  });
  t.mock.method(global,'clearInterval',token => { assert.equal(token,timer); clearCount++; });
  const held=new Promise(resolve => { release=resolve; });
  const retention=new VmPairingRetention({query:() => { dbCalls++; return held; }},logger);
  retention.start();
  retention.start();
  repeat();
  assert.equal(unrefCount,1);
  assert.equal(dbCalls,1);
  const stopped=retention.stop().then(() => { shutdownFinished=true; });
  await Promise.resolve();
  assert.equal(clearCount,1);
  assert.equal(shutdownFinished,false);
  repeat(); // A callback already queued at destruction time cannot query.
  release({rows:[]});
  await stopped;
  retention.start();
  assert.equal(dbCalls,1);
});

test('sweep failure logs only a fixed message and can retry', async t => {
  let repeat,queries=0;
  const logged=[];
  t.mock.method(global,'setInterval',fn => { repeat=fn; return {unref() {}}; });
  t.mock.method(global,'clearInterval',() => {});
  const retention=new VmPairingRetention({query:async () => {
    if (++queries===1) throw new Error('confidential detail must not be logged');
    return {rows:[]};
  }},{warn:message => logged.push(message)});
  retention.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(logged.length,1);
  assert.doesNotMatch(logged[0],/confidential/);
  repeat();
  await retention.stop();
  assert.equal(queries,2);
});
