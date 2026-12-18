const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash, generateKeyPairSync, randomBytes, randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const jwt = require('jsonwebtoken');
const { VmPairings } = require('../dist/connectors/vm-pairings');
const { VmStagingAccess } = require('../dist/connectors/vm-staging-access');
const { VmPairingsService } = require('../dist/connectors/vm-pairings.service');
const { ConnectorsService } = require('../dist/connectors/connectors.service');
const { VmPairingsController } = require('../dist/connectors/vm-pairings.controller');
const { VmWorkspaceJobs } = require('../dist/connectors/vm-workspace-jobs');
const { VmDiagnosticJobs } = require('../dist/connectors/vm-diagnostic-jobs');
const { McpAuthService } = require('../dist/mcp/mcp-auth.service');

const sha = value=>createHash('sha256').update(value).digest('hex');
const secret = ()=>randomBytes(32).toString('hex');

test('staged VM diagnostics: signed MCP accounts → exact VM claim → private receipt', async () => {
  const keys = generateKeyPairSync('rsa',{modulusLength:2048});
  const env = {
    NYX_DEPLOYMENT_MODE:'public', NYX_PUBLIC_CONNECTORS_ENABLED:'true',
    NYX_VM_PAIRING_PREVIEW:'true', HEROKU_APP_NAME:'dev-nest-nyx', DATABASE_URL:'postgres://unit-test.invalid/unused',
    NYX_PUBLIC_URL:'https://staging.example.test',
    NYX_OAUTH_ISSUER:'https://issuer.example.test/',
    NYX_OAUTH_AUDIENCE:'https://staging.example.test/mcp',
    NYX_OAUTH_SCOPES:'nyx.read,nyx.write',
  };
  const old = Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  const { McpService } = require('../dist/mcp/mcp.service');
  const { McpController } = require('../dist/mcp/mcp.controller');
  const auth = new McpAuthService();
  auth.client = {getSigningKey:(_kid,cb)=>cb(null,{getPublicKey:()=>keys.publicKey})};
  const oauth = subject=>jwt.sign({sub:subject,scope:'nyx.read nyx.write'},keys.privateKey,
    {algorithm:'RS256',issuer:env.NYX_OAUTH_ISSUER,audience:env.NYX_OAUTH_AUDIENCE,expiresIn:600,keyid:'test'});
  const subjects = ['google-oauth2|100000000000000000001','google-oauth2|100000000000000000002','google-oauth2|100000000000000000003'];
  const [alice,bob,third] = subjects.map(oauth);
  const [ownerA,ownerB,ownerC] = subjects.map(subject=>'oauth:'+subject);
  const postgres = new PGlite();
  let access = VmStagingAccess.parse(ownerA+','+ownerB);
  let pairs = new VmPairings(postgres,access,true);
  let jobs = new VmDiagnosticJobs(postgres,access);
  const workspace=new VmWorkspaceJobs(postgres,access);
  let workspaceOn=false;
  let on = false;
  const service = {enabled:()=>access.enabled,enabledFor:owner=>access.permits(owner),
    workspaceEnabled:()=>workspaceOn,vmWorkspace:()=>workspace,diagnosticsEnabled:()=>on,maintenanceEnabled:()=>false,vmPairings:()=>pairs,vmDiagnostics:()=>jobs};
  const mcp = new McpService(...Reflect.getMetadata('design:paramtypes',McpService)
    .map(type=>type===VmPairingsService ? service : type===ConnectorsService ? {list:async()=>[]} : undefined));
  let app;
  try {
    await pairs.initialize();
    await jobs.initialize();
    await workspace.initialize();
    const removedProof=secret();
    const previouslyAllowed=new VmPairings(postgres,VmStagingAccess.parse(ownerC));
    const priorPending=await previouslyAllowed.begin(ownerC,'Old registration',sha(removedProof));
    class TestModule {}
    Module({controllers:[McpController,VmPairingsController],providers:[
      {provide:McpAuthService,useValue:auth},{provide:McpService,useValue:mcp},
      {provide:VmPairingsService,useValue:service},
    ]})(TestModule);
    app=await NestFactory.create(TestModule,{logger:false});
    await app.listen(0,'127.0.0.1');
    const base=await app.getUrl();
    const http=(path,body,token)=>fetch(base+path,{method:'POST',
      headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json',
        'MCP-Protocol-Version':'2025-11-25',...(token ? {Authorization:'Bearer '+token}:{})},
      body:JSON.stringify(body)});
    const worker=(id,step,token,body={})=>http('/vm-pairing-worker/'+id+'/'+step,body,token);
    let next=1;
    const rpc=(token,method,params)=>http('/mcp',{jsonrpc:'2.0',id:next++,method,params},token);
    const rpcBody=async res=>{
      assert.equal(res.status,200,await (res.status===200 ? '' : res.clone().text()));
      if (!res.headers.get('content-type').includes('text/event-stream')) return res.json();
      const raw=await res.text();
      return JSON.parse(raw.split('\n').find(line=>line.startsWith('data: ')).slice(6));
    };
    const call=async (token,name,args={})=>rpcBody(await rpc(token,'tools/call',{name,arguments:args}));
    const checked=async (token,name,args)=>{
      const r=await call(token,name,args);
      assert.ok(r.result && !r.result.isError,JSON.stringify(r));
      return r.result.structuredContent.result;
    };
    const names=async token=>(await rpcBody(await rpc(token,'tools/list',{}))).result.tools.map(t=>t.name);

    assert.equal((await rpc(undefined,'tools/list',{})).status,401);
    const optionalTools=(await rpcBody(await rpc(alice,'tools/list',{}))).result.tools;
    for(const name of ['nyx_vm_pairing_begin','nyx_vm_pairing_revoke']) {
      assert.deepEqual(optionalTools.find(tool=>tool.name===name)._meta.ui.visibility,['app']);
    }
    assert.ok(!(await names(alice)).includes('nyx_vm_hostname_request'));
    const thirdNames=await names(third);
    assert.ok(thirdNames.includes('get_profile'));
    assert.ok(!thirdNames.some(name=>name.startsWith('nyx_vm_')));
    for(const name of ['nyx_vm_pairing_begin','nyx_vm_pairing_status','nyx_vm_pairing_revoke']) {
      const denied=await call(third,name,{});
      assert.ok(!denied.result || denied.result.isError);
    }
    const panel='ui://nestnyx/dev/connections/';
    const readPanel=async (token,version)=>rpcBody(await rpc(token,'resources/read',{uri:panel+version+'.html'}));
    for (const version of ['v18','v17','v16','v15']) {
      const owned=await readPanel(alice,version);
      assert.match(owned.result.contents[0].text,/id="nyx-vm-pairing"/);
      assert.match(owned.result.contents[0].text,/data-open="nyx-vm-pairing"/);
      assert.equal(owned.result.contents[0].uri,panel+version+'.html');
    }
    for (const version of ['v16','v15']) {
      assert.doesNotMatch((await readPanel(third,version)).result.contents[0].text,
        /(?:id|data-open)="nyx-vm-pairing"/);
    }
    for (const version of ['v18','v17']) assert.ok((await readPanel(third,version)).error);
    const availability=async (token,name='nyx_connections_home')=>(await checked(token,name)).vmPairingPreview;
    for (const name of ['nyx_connections_home','nyx_connections_panel']) {
      assert.deepEqual(await availability(alice,name),{available:true,hostnameDiagnosticEnabled:false,panelRevision:18});
      assert.deepEqual(await availability(third,name),{available:false,hostnameDiagnosticEnabled:false,panelRevision:16});
    }
    assert.equal((await worker(priorPending.id,'enroll',removedProof,{workerCredentialDigest:sha(secret())})).status,401);
    assert.equal((await worker(randomUUID(),'claim',secret())).status,404);
    on=true;
    assert.deepEqual(await availability(bob),{available:true,hostnameDiagnosticEnabled:true,panelRevision:18});
    assert.deepEqual(await availability(third),{available:false,hostnameDiagnosticEnabled:false,panelRevision:16});
    const now=await names(bob);
    assert.ok(now.includes('nyx_vm_hostname_request'));
    assert.ok(!(await names(third)).includes('nyx_vm_hostname_request'));
    for(const [name,args] of [['nyx_vm_hostname_request',{requestId:randomUUID()}],['nyx_vm_hostname_status',{id:randomUUID()}]]) {
      const denied=await call(third,name,args);
      assert.ok(!denied.result || denied.result.isError);
    }
    assert.ok(!now.includes('nyx_dot_dev_shell_run'));

    const requestId=randomUUID();
    assert.deepEqual(await checked(alice,'nyx_vm_hostname_request',{requestId}),{id:requestId,status:'unavailable'});
    const register=async (token,accessMode='limited_non_root')=>{
      const proof=secret(); const credential=secret();
      const vm=await checked(token,'nyx_vm_pairing_begin',{label:'Test VM',enrollmentDigest:sha(proof),accessMode});
      assert.equal(vm.status,'pending');
      assert.equal(vm.canRunJobs,false);
      assert.equal((await worker(vm.id,'enroll',proof,{workerCredentialDigest:sha(credential)})).status,200);
      assert.equal((await worker(vm.id,'enroll',proof,{workerCredentialDigest:sha(credential)})).status,401);
      assert.equal((await worker(vm.id,'claim',credential)).status,401);
      assert.deepEqual(await (await worker(vm.id,'heartbeat',credential,{offlineSelfTestPassed:true})).json(),
        {accepted:true,canRunJobs:true});
      const ready=await checked(token,'nyx_vm_pairing_status');
      assert.equal(ready.canRunJobs,true);
      assert.equal(ready.jobNetwork,'offline');
      return {id:vm.id,credential};
    };
    const a=await register(alice,'full_non_root_and_sudo'); const b=await register(bob);
    assert.ok(!(await names(alice)).includes('nyx_vm_workspace_run'));
    assert.equal((await worker(a.id,'workspace/claim',a.credential)).status,404);
    workspaceOn=true;
    assert.ok((await names(alice)).includes('nyx_vm_workspace_run'));
    assert.ok(!(await names(third)).includes('nyx_vm_workspace_run'));
    const wId=randomUUID();
    const command='printf workspace-ready';
    const wArgs={expectedPairingId:a.id,requestId:wId,command};
    const q=(token,args=wArgs)=>checked(token,'nyx_vm_workspace_run',args);
    const statusW=(token)=>checked(token,'nyx_vm_workspace_status',{expectedPairingId:a.id,id:wId});
    assert.equal((await q(alice)).status,'unavailable');
    assert.equal((await checked(alice,'nyx_vm_pairing_status')).canRunWorkspace,false);
    const limited=await worker(b.id,'heartbeat',b.credential,{offlineSelfTestPassed:true,workspaceReady:true});
    assert.deepEqual(await limited.json(),{accepted:true,canRunJobs:true},'A worker cannot self-enable full mode.');
    assert.equal((await q(bob,{...wArgs,expectedPairingId:b.id})).status,'unavailable');
    assert.equal((await worker(b.id,'workspace/claim',b.credential)).status,401);
    assert.equal((await worker(a.id,'heartbeat',a.credential,{offlineSelfTestPassed:true,workspaceReady:true})).status,200);
    assert.equal((await checked(alice,'nyx_vm_pairing_status')).canRunWorkspace,true);
    assert.equal((await q(bob)).status,'unavailable');
    assert.equal((await q(alice)).status,'pending');
    assert.equal((await q(alice)).status,'pending');
    assert.equal((await q(alice,{...wArgs,command:'printf changed'})).status,'unavailable');
    assert.equal((await statusW(bob)).status,'unavailable');
    assert.equal((await worker(a.id,'workspace/claim',b.credential)).status,401);
    const claimed=await (await worker(a.id,'workspace/claim',a.credential)).json();
    assert.deepEqual(claimed,{job:{id:wId,operation:'workspace_shell',command}});
    assert.deepEqual(await (await worker(a.id,'workspace/claim',a.credential)).json(),{job:null});
    assert.equal((await worker(a.id,'workspace/complete',a.credential,{id:wId,stdout:'workspace-ready',stderr:'',exitCode:0})).status,200);
    assert.equal((await statusW(alice)).stdout,'workspace-ready');
    assert.equal((await statusW(alice)).command,undefined);
    workspaceOn=false;

    const bad=await call(alice,'nyx_vm_hostname_request',{requestId,command:'hostname'});
    assert.ok(!bad.result || bad.result.isError);
    const unauthorized=(await worker(a.id,'claim',b.credential));
    assert.equal(unauthorized.status,401);
    assert.deepEqual(await (await worker(b.id,'claim',b.credential)).json(),{job:null});
    assert.equal((await checked(alice,'nyx_vm_hostname_request',{requestId})).status,'pending');
    assert.equal((await checked(alice,'nyx_vm_hostname_request',{requestId})).status,'pending');
    assert.deepEqual(await checked(bob,'nyx_vm_hostname_status',{id:requestId}),{id:requestId,status:'unavailable'});
    const claim=async (pair,expected)=>assert.deepEqual(
      await (await worker(pair.id,'claim',pair.credential)).json(),{job:expected});
    await claim(a,{id:requestId,operation:'hostname'});
    await claim(a,null);

    const receipt={id:requestId,stdout:'vm-alice\n',stderr:'',exitCode:0};
    assert.equal((await worker(a.id,'complete',b.credential,receipt)).status,401);
    assert.equal((await worker(b.id,'complete',b.credential,receipt)).status,401);
    assert.equal((await worker(a.id,'complete',a.credential,receipt)).status,200);
    assert.deepEqual(await checked(alice,'nyx_vm_hostname_status',{id:requestId}),
      {operation:'hostname',status:'complete',...receipt});
    assert.equal((await checked(bob,'nyx_vm_hostname_status',{id:requestId})).status,'unavailable');
    const bRequest=randomUUID();
    assert.equal((await checked(bob,'nyx_vm_hostname_request',{requestId:bRequest})).status,'pending');
    await claim(b,{id:bRequest,operation:'hostname'});
    assert.deepEqual(await checked(bob,'nyx_vm_pairing_revoke',{expectedPairingId:a.id}),{revoked:false});
    assert.deepEqual(await checked(bob,'nyx_vm_pairing_revoke',{expectedPairingId:b.id}),{revoked:true});
    assert.equal((await worker(b.id,'complete',b.credential,{...receipt,id:bRequest})).status,401);
    assert.equal((await worker(b.id,'claim',b.credential)).status,401);
    const replacement=await register(bob);
    assert.deepEqual(await checked(bob,'nyx_vm_pairing_revoke',{expectedPairingId:b.id}),{revoked:false});
    assert.equal((await checked(bob,'nyx_vm_pairing_status')).id,replacement.id);
    const staleJob=randomUUID();
    assert.equal((await checked(bob,'nyx_vm_hostname_request',{requestId:staleJob,expectedPairingId:b.id})).status,'unavailable');
    await claim(replacement,null);
    assert.equal((await checked(bob,'nyx_vm_hostname_request',{requestId:staleJob,expectedPairingId:replacement.id})).status,'pending');
    await claim(replacement,{id:staleJob,operation:'hostname'});

    access=VmStagingAccess.parse(ownerA);
    pairs=new VmPairings(postgres,access,true);
    jobs=new VmDiagnosticJobs(postgres,access);
    assert.ok(!(await names(bob)).some(name=>name.startsWith('nyx_vm_')));
    assert.deepEqual(await availability(bob),{available:false,hostnameDiagnosticEnabled:false,panelRevision:16});
    assert.ok((await readPanel(bob,'v17')).error);
    assert.equal((await worker(replacement.id,'heartbeat',replacement.credential,{offlineSelfTestPassed:true})).status,401);
    assert.equal((await worker(replacement.id,'claim',replacement.credential)).status,401);
    assert.equal((await worker(replacement.id,'complete',replacement.credential,{...receipt,id:staleJob})).status,401);
    assert.equal((await worker(a.id,'heartbeat',a.credential,{offlineSelfTestPassed:true})).status,200);

    await pairs.revokeRemovedStagingOwners();
    access=VmStagingAccess.parse(ownerA+','+ownerB);
    pairs=new VmPairings(postgres,access,true);
    jobs=new VmDiagnosticJobs(postgres,access);
    assert.equal((await checked(bob,'nyx_vm_pairing_status')).status,'revoked');
    assert.equal((await worker(replacement.id,'heartbeat',replacement.credential,{offlineSelfTestPassed:true})).status,401);
    // Turning off diagnostics never disables ordinary pairing or opens the worker endpoints.
    on=false;
    assert.equal((await worker(a.id,'claim',a.credential)).status,404);
    assert.ok(!(await names(alice)).includes('nyx_vm_hostname_request'));
    assert.ok((await names(alice)).includes('nyx_vm_pairing_status'));
  } finally {
    await app?.close();
    await postgres.close();
    for(const [k,v] of Object.entries(old)) if(v===undefined)delete process.env[k];else process.env[k]=v;
  }
});
