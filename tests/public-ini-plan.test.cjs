const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { preparePublicIniPlan } = require('../dist/nyx/public-init-plan');

test('assisted public initialization understands GNo without interpreting it as a target', () => {
  const result = preparePublicIniPlan({target:'YaRoute WebArt TechLab EasyWay GNo'});
  assert.deepEqual(result.targets,['YaRoute','WebArt','TechLab','EasyWay']);
  assert.equal(result.scope,'global');
  assert.equal(result.depth,'normal');
  assert.equal(result.modifier,'oGN');
  assert.equal(result.status,'PARTIAL_DIAGNOSTIC');
  assert.equal(result.fif,null);
  assert.equal(result.canonicalReadVerified,false);
  assert.equal(result.privateBootstrapUsed,false);
  assert.deepEqual(result.files_to_paste,[]);
  assert.equal(result.canonicalChanged,false);
  assert.ok(result.missingGates.includes('live_runtime_feature_verified'));
  assert.ok(result.missingGates.includes('conversation_fif_persisted_and_read_back'));
});

test('no implicit private grant, no fake source verification and no invented session', () => {
  const result=preparePublicIniPlan({targets:['TechLab','techlab','oLN']});
  assert.deepEqual(result.targets,['TechLab']);
  assert.ok(result.warnings.some(x=>x.includes('does not authorize private')));
  assert.ok(result.sourceManifest.every(x=>x.required===true));
  assert.equal(result.tenantSourceAccess,'separate-authorization-required');
  assert.equal(result.execution,'READ_ONLY_EXTERNAL_SOURCE_PLAN');
});

test('malformed, duplicated or contradictory modifiers fail closed', () => {
  const plan=payload=>preparePublicIniPlan(payload);
  for(const payload of [
    {target:'YaRoute GNo oGN'},
    {target:'GNo'},
    {target:'YaRoute ../secret'},
    {target:'YaRoute GNo',scope:'local'},
    {target:'YaRoute GNo',depth:'deep'},
    {target:'YaRoute',targets:['YaRoute']},
    {targets:Array(17).fill('TechLab')},
  ]) assert.throws(()=>plan(payload));
});

test('public route is registered before private gate; only an external plan is offered', () => {
  const src=readFileSync(join(__dirname,'..','src','mcp','mcp.service.ts'),'utf8');
  const planner=src.indexOf("server.registerTool('nyx_ini_plan'");
  const gate=src.indexOf("if (process.env.NYX_DEPLOYMENT_MODE==='public') return server;");
  const privateIni=src.indexOf("'nyx_ini',",gate);
  assert.ok(planner>=0 && planner<gate && privateIni>gate);
  assert.match(src,/preparePublicIniPlan/);
  const plannerSource=readFileSync(join(__dirname,'..','src','nyx','public-init-plan.ts'),'utf8');
  assert.match(plannerSource,/separate-authorization-required/);
});

test('original chat input leaves dangling I unresolved, never silently makes it an Area', () => {
  const r=preparePublicIniPlan({target:'YaRoute WebArt TechLab EasyWay GNo I'});
  assert.deepEqual(r.targets,['YaRoute','WebArt','TechLab','EasyWay']);
  assert.deepEqual(r.unresolvedTokens,['I']);
  assert.equal(r.status,'PARTIAL_DIAGNOSTIC');
  assert.equal(r.fif,null);
  assert.equal(r.scope,'global');
  assert.equal(r.depth,'normal');
  assert.ok(r.warnings.some(x=>x.includes('Single-letter')));
});

test('private Pro 403 is an expected boundary rather than a public INI blocker',()=>{
 const result=preparePublicIniPlan({target:'WebArt JobApps TechLab GNo'});
 assert.equal(result.status,'PARTIAL_DIAGNOSTIC');
 assert.equal(result.modifier,'oGN');
 assert.equal(result.authorityAccess.privatePro.status,'NOT_REQUIRED_FOR_PUBLIC_INI');
 assert.equal(result.authorityAccess.privatePro.authorizationFailureDisposition,'EXPECTED_PRIVATE_BOUNDARY');
 assert.equal(result.authorityAccess.privatePro.retryPrivatePro,false);
 assert.equal(result.authorityAccess.privatePro.grantPrivateOperatorAccess,false);
 assert.match(result.nextAction,/Do not retry private Pro/);
 assert.equal(result.canonicalReadVerified,false);
 assert.equal(result.fif,null);
 assert.equal(result.canonicalChanged,false);
});
test('unverified source owner and no-search-match must not be reported as missing/deleted canonical bundles',()=>{
 const r=preparePublicIniPlan({target:'WebArt JobApps TechLab GNo'});
 assert.equal(r.authorityAccess.canonicalSources.status,'NOT_READ');
 assert.equal(r.authorityAccess.canonicalSources.missingDriveSearchDisposition,
   'ACCESS_OR_DISCOVERY_UNRESOLVED_NOT_PROOF_OF_ABSENCE');
 assert.deepEqual(Object.keys(r.authorityAccess.targetOwnership),['WebArt','JobApps','TechLab']);
 for(const v of Object.values(r.authorityAccess.targetOwnership)){
   assert.equal(v.status,'UNVERIFIED');
   assert.equal(v.owner,null);
   assert.equal(v.sourceReadVerified,false);
 }
 assert.ok(r.missingGates.includes('all_required_source_reads_verified'));
 assert.ok(r.missingGates.includes('conversation_fif_persisted_and_read_back'));
});
