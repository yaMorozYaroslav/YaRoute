const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash, randomBytes } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { VmPairings } = require('../dist/connectors/vm-pairings');
const { VmStagingAccess } = require('../dist/connectors/vm-staging-access');
const { VmPairingsService } = require('../dist/connectors/vm-pairings.service');
const { VmPairingsController } = require('../dist/connectors/vm-pairings.controller');

const owner = 'oauth:first';
const other = 'oauth:second';
const hash = (s) => createHash('sha256').update(s).digest('hex');
const secret = () => randomBytes(32).toString('hex');

test('optional pairing: owner isolation, expiry, atomic use, heartbeat and revoke', async () => {
  const postgres = new PGlite();
  const vm = new VmPairings(postgres,VmStagingAccess.parse(owner+","+other));
  let app;
  try {
    await vm.initialize();
    let enabled = false;
    class TestModule {}
    Module({controllers:[VmPairingsController],
      providers:[{provide:VmPairingsService,useValue:{enabled:()=>enabled,diagnosticsEnabled:()=>false,maintenanceEnabled:()=>false,vmPairings:()=>vm}}]})(TestModule);
    app = await NestFactory.create(TestModule,{logger:false});
    await app.listen(0,'127.0.0.1');
    const base = (await app.getUrl()) + '/vm-pairing-worker';
    const post = (id, kind, token, body) => fetch(base + '/' + id + '/' + kind,
      {method:'POST',headers:{'Content-Type':'application/json',...(token ? {Authorization:'Bearer '+token}: {})},
        body:JSON.stringify(body)});

    assert.deepEqual(await vm.status(owner),{status:'not_paired',canRunJobs:false});
    await assert.rejects(() => vm.begin('first','Not OAuth',hash(secret())),/PREVIEW_UNAVAILABLE/);
    const expiredProof = secret();
    const expired = await vm.begin(owner,'Expired test',hash(expiredProof));
    await postgres.query("UPDATE nyx_vm_pairings_v1 SET enrollment_expires_at=now()-interval '1 second' WHERE id=$1",[expired.id]);
    assert.equal((await vm.status(owner)).status,'expired');
    const proof = secret();
    const worker = secret();
    const first = await vm.begin(owner,'First VM',hash(proof));
    assert.notEqual(first.id,expired.id);
    assert.deepEqual(await vm.status(other),{status:'not_paired',canRunJobs:false});
    await assert.rejects(() => vm.begin(owner,'Duplicate',hash(secret())),/ALREADY_EXISTS/);
    const secondProof = secret();
    const secondWorker = secret();
    const second = await vm.begin(other,'Second VM',hash(secondProof));
    assert.equal((await post(first.id,'enroll',proof,{workerCredentialDigest:hash(worker)})).status,404);
    enabled = true;
    assert.equal((await post(first.id,'enroll',undefined,{workerCredentialDigest:hash(worker)})).status,401);
    assert.equal((await post(expired.id,'enroll',expiredProof,{workerCredentialDigest:hash(worker)})).status,401);
    assert.equal((await post(first.id,'enroll',secondProof,{workerCredentialDigest:hash(worker)})).status,401);
    assert.equal((await post(first.id,'enroll',proof,{workerCredentialDigest:hash(proof)})).status,401);
    assert.equal((await post(first.id,'enroll',proof,{workerCredentialDigest:hash(worker),owner})).status,401);

    const claims = await Promise.all([1,2].map(() => post(first.id,'enroll',proof,{workerCredentialDigest:hash(worker)})));
    assert.deepEqual(claims.map(r=>r.status).sort(),[200,401]);
    assert.equal((await vm.status(owner)).status,'enrolled');
    assert.equal(await vm.ready(owner),null);
    assert.equal((await post(second.id,'enroll',secondProof,{workerCredentialDigest:hash(secondWorker)})).status,200);
    assert.equal((await post(first.id,'heartbeat',proof,{offlineSelfTestPassed:true})).status,401);
    assert.equal((await post(first.id,'heartbeat',secondWorker,{offlineSelfTestPassed:true})).status,401);
    assert.equal((await post(first.id,'heartbeat',worker,{offlineSelfTestPassed:true,command:'hostname'})).status,401);

    let checked = await post(first.id,'heartbeat',worker,{offlineSelfTestPassed:true});
    assert.equal(checked.status,200);
    assert.deepEqual(await checked.json(),{accepted:true,canRunJobs:false});
    assert.equal(checked.headers.get('cache-control'),'no-store');
    const ready = await vm.ready(owner);
    assert.equal(ready.id,first.id);
    assert.equal(ready.jobNetwork,'offline');
    assert.equal(ready.canRunJobs,false);
    assert.equal(await vm.ready(other),null);
    checked = await post(first.id,'heartbeat',worker,{offlineSelfTestPassed:false});
    assert.equal(checked.status,200);
    assert.equal(await vm.ready(owner),null);

    await post(first.id,'heartbeat',worker,{offlineSelfTestPassed:true});
    await postgres.query("UPDATE nyx_vm_pairings_v1 SET last_seen_at=now()-interval '3 minutes' WHERE id=$1",[first.id]);
    assert.equal((await vm.status(owner)).status,'offline');
    assert.equal(await vm.ready(owner),null);
    assert.deepEqual(await vm.revoke(other,second.id),{revoked:true});
    assert.equal((await post(second.id,'heartbeat',secondWorker,{offlineSelfTestPassed:true})).status,401);
    assert.equal((await post(first.id,'heartbeat',worker,{offlineSelfTestPassed:true})).status,200);
    assert.deepEqual(await vm.revoke(owner,first.id),{revoked:true});
    assert.equal((await post(first.id,'heartbeat',worker,{offlineSelfTestPassed:true})).status,401);
    const fresh = await vm.begin(owner,'Replacement',hash(secret()));
    assert.notEqual(fresh.id,first.id);
    assert.equal((await vm.status(owner)).status,'pending');

    const rows = (await postgres.query('SELECT enrollment_digest,worker_digest FROM nyx_vm_pairings_v1')).rows;
    assert.ok(rows.every(r=>r.enrollment_digest !== proof && r.worker_digest !== worker));
  } finally {
    await app?.close();
    await postgres.close();
  }
});
