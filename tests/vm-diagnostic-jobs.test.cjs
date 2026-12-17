const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { VmPairings } = require('../dist/connectors/vm-pairings');
const { VmStagingAccess } = require('../dist/connectors/vm-staging-access');
const { VmDiagnosticJobs } = require('../dist/connectors/vm-diagnostic-jobs');

const hash = (s) => createHash('sha256').update(s).digest('hex');
const secret = () => randomBytes(32).toString('hex');

test('unwired durable VM diagnostics: two accounts, explicit readiness, result custody and no retry', async () => {
  const db = new PGlite();
  try {
    const access = VmStagingAccess.parse("oauth:a,oauth:b");
    const pairing = new VmPairings(db,access);
    let queue = new VmDiagnosticJobs(db,access);
    await pairing.initialize();
    await queue.initialize();
    const [a,b] = await Promise.all(['oauth:a','oauth:b'].map(async owner => {
      const proof = secret();
      const worker = secret();
      const vm = await pairing.begin(owner,owner,hash(proof));
      assert.ok(await pairing.enroll(vm.id,proof,hash(worker)));
      return {id:vm.id,owner,worker};
    }));
    const first = randomUUID();
    assert.equal(await queue.enqueue(a.owner,first),null);
    assert.ok(await pairing.heartbeat(a.id,a.worker,true));
    assert.ok(await pairing.heartbeat(b.id,b.worker,true));
    assert.equal((await queue.enqueue(a.owner,first)).status,'pending');
    assert.equal((await queue.enqueue(a.owner,first)).status,'pending');
    assert.equal(await queue.enqueue(a.owner,randomUUID()),null);
    assert.equal(await queue.status(b.owner,first),null);
    assert.equal(await queue.claim(a.id,b.worker),null);
    assert.equal(await queue.claim(b.id,b.worker),null);
    assert.equal((await queue.enqueue(b.owner,first)).status,'pending');
    const got = await Promise.all([queue.claim(a.id,a.worker),queue.claim(a.id,a.worker)]);
    assert.equal(got.filter(Boolean).length,1);
    assert.deepEqual(got.find(Boolean),{id:first,operation:'hostname'});
    assert.deepEqual(await queue.claim(b.id,b.worker),{id:first,operation:'hostname'});
    const receipt = {stdout:'vm-a',stderr:'',exitCode:0};
    assert.equal(await queue.complete(a.id,b.worker,first,receipt),false);
    assert.equal(await queue.complete(a.id,a.worker,first,{...receipt,stdout:'☃'.repeat(2800)}),false);
    assert.equal(await queue.complete(a.id,a.worker,first,{...receipt,exitCode:256}),false);
    assert.ok(await queue.complete(a.id,a.worker,first,receipt));
    assert.ok(await queue.complete(a.id,a.worker,first,receipt));
    assert.equal(await queue.complete(a.id,a.worker,first,{...receipt,stdout:'changed'}),false);
    queue = new VmDiagnosticJobs(db,access); // re-instantiation does not lose jobs or receipts
    assert.deepEqual(await queue.status(a.owner,first),{id:first,operation:'hostname',status:'complete',...receipt});
    assert.equal((await queue.status(b.owner,first)).status,'running');

    const second = randomUUID();
    assert.equal((await queue.enqueue(a.owner,second)).status,'pending');
    assert.ok(await queue.claim(a.id,a.worker));
    await db.query("UPDATE nyx_vm_diagnostic_jobs_v1 SET expires_at=now()-interval '1 second' WHERE id=$1",[second]);
    assert.equal((await queue.status(a.owner,second)).status,'indeterminate');
    assert.equal(await queue.claim(a.id,a.worker),null);
    assert.equal(await queue.complete(a.id,a.worker,second,receipt),false);
    const third = randomUUID();
    assert.equal((await queue.enqueue(a.owner,third)).status,'pending');
    assert.equal(await queue.claim(a.id,a.worker) !== null,true);
    await pairing.revoke(a.owner,a.id);
    assert.equal(await queue.status(a.owner,first),null);
    assert.equal(await queue.complete(a.id,a.worker,third,receipt),false);
    assert.equal(await queue.claim(a.id,a.worker),null);
    assert.ok(await queue.complete(b.id,b.worker,first,{...receipt,stdout:'vm-b'}));
    assert.equal((await queue.status(b.owner,first)).stdout,'vm-b');
    await db.query("UPDATE nyx_vm_diagnostic_jobs_v1 SET retain_until=now()-interval '1 second' WHERE owner_id=$1 AND id=$2",[b.owner,first]);
    assert.equal(await queue.enqueue(b.owner,first),null);
    const tombstone = (await db.query('SELECT stdout FROM nyx_vm_diagnostic_jobs_v1 WHERE owner_id=$1 AND id=$2',[b.owner,first])).rows;
    assert.deepEqual(tombstone,[{stdout:null}]); // expired content, preserved request ID
    const parallel = await Promise.all([queue.enqueue(b.owner,randomUUID()),queue.enqueue(b.owner,randomUUID())]);
    assert.equal(parallel.filter(Boolean).length,1);
  } finally { await db.close(); }
});
