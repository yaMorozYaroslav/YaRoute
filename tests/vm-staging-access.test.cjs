const assert = require('node:assert/strict');
const { test } = require('node:test');
const { VmStagingAccess } = require('../dist/connectors/vm-staging-access');
const { VmPairingsService } = require('../dist/connectors/vm-pairings.service');

test('staging allowlist is exact, empty or invalid lists fail closed', () => {
  for (const setting of [undefined,'','   ','*','oauth:allowed,*','oauth:allowed,',
    'oauth:allowed,oauth:allowed','email@example.com','oauth:a b',
    Array.from({length:33},(_,i)=>'oauth:test-owner-'+i).join(',')]) {
    const gate = VmStagingAccess.parse(setting);
    assert.equal(gate.enabled,false);
    assert.equal(gate.permits('oauth:allowed'),false);
    assert.throws(()=>gate.require('oauth:allowed'),/VM_PAIRING_PREVIEW_UNAVAILABLE/);
  }
  const compact = VmStagingAccess.parse('oauth:allowed, oauth:also-allowed ');
  assert.equal(compact.enabled,true);
  assert.equal(compact.permits('oauth:allowed'),true);
  assert.equal(compact.permits('oauth:also-allowed'),true);
  assert.equal(compact.permits('oauth:Allowed'),false);
  assert.equal(compact.permits('oauth:allow'),false);
  assert.equal(compact.permits(undefined),false);
  assert.ok(Object.isFrozen(compact.sqlOwnerKeys()));
});

test('preview off, empty, or invalid list never initializes a database or enabled tools', async t => {
  const keys=['NYX_VM_PAIRING_PREVIEW','NYX_VM_STAGING_OAUTH_OWNERS','DATABASE_URL'];
  const before=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  t.after(()=>{ for(const k of keys) if(before[k]===undefined)delete process.env[k];else process.env[k]=before[k]; });
  process.env.DATABASE_URL='postgres://invalid.invalid/no_connection_allowed';
  for(const [preview,config] of [['false','oauth:test-owner'],['true',''],['true','oauth:test-owner,*']]) {
    process.env.NYX_VM_PAIRING_PREVIEW=preview;
    process.env.NYX_VM_STAGING_OAUTH_OWNERS=config;
    const service=new VmPairingsService();
    await service.onModuleInit();
    assert.equal(service.enabled(),false);
    assert.equal(service.enabledFor('oauth:test-owner'),false);
    assert.equal(service.diagnosticsEnabled(),false);
    assert.throws(()=>service.vmPairings(),/VM_PAIRING_PREVIEW_UNAVAILABLE/);
  }
});
