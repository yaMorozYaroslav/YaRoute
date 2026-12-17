const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash, generateKeyPairSync, randomBytes, randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const jwt = require('jsonwebtoken');
const { VmPairings } = require('../dist/connectors/vm-pairings');
const { VmPairingsService } = require('../dist/connectors/vm-pairings.service');
const { VmPairingsController } = require('../dist/connectors/vm-pairings.controller');
const { VmDiagnosticJobs } = require('../dist/connectors/vm-diagnostic-jobs');
const { McpService } = require('../dist/mcp/mcp.service');
const { McpController } = require('../dist/mcp/mcp.controller');
const { McpAuthService } = require('../dist/mcp/mcp-auth.service');

const sha = value=>createHash('sha256').update(value).digest('hex');
const secret = ()=>randomBytes(32).toString('hex');

test('staged VM diagnostics: signed MCP accounts → exact VM claim → private receipt', async () => {
  const keys = generateKeyPairSync('rsa',{modulusLength:2048});
  const env = {
    NYX_DEPLOYMENT_MODE:'public', NYX_PUBLIC_CONNECTORS_ENABLED:'true',
    NYX_PUBLIC_URL:'https://staging.example.test',
    NYX_OAUTH_ISSUER:'https://issuer.example.test/',
    NYX_OAUTH_AUDIENCE:'https://staging.example.test/mcp',
    NYX_OAUTH_SCOPES:'nyx.read,nyx.write',
  };
  const old = Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  const auth = new McpAuthService();
  auth.client = {getSigningKey:(_kid,cb)=>cb(null,{getPublicKey:()=>keys.publicKey})};
  const oauth = subject=>jwt.sign({sub:subject,scope:'nyx.read nyx.write'},keys.privateKey,
    {algorithm:'RS256',issuer:env.NYX_OAUTH_ISSUER,audience:env.NYX_OAUTH_AUDIENCE,expiresIn:600,keyid:'test'});
  const alice = oauth('google-oauth2|100000000000000000001');
  const bob = oauth('google-oauth2|100000000000000000002');
  const postgres = new PGlite();
  const pairs = new VmPairings(postgres,true);
  const jobs = new VmDiagnosticJobs(postgres);
  let on = false;
  const service = {enabled:()=>true,diagnosticsEnabled:()=>on,vmPairings:()=>pairs,vmDiagnostics:()=>jobs};
  const mcp = new McpService(...Reflect.getMetadata('design:paramtypes',McpService)
    .map(type=>type===VmPairingsService ? service : undefined));
  let app;
  try {
    await pairs.initialize();
    await jobs.initialize();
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
    assert.equal((await worker(randomUUID(),'claim',secret())).status,404);
    on=true;
    const now=await names(bob);
    assert.ok(now.includes('nyx_vm_hostname_request'));
    assert.ok(!now.includes('nyx_dot_dev_shell_run'));

    const requestId=randomUUID();
    assert.deepEqual(await checked(alice,'nyx_vm_hostname_request',{requestId}),{id:requestId,status:'unavailable'});
    const register=async token=>{
      const proof=secret(); const credential=secret();
      const vm=await checked(token,'nyx_vm_pairing_begin',{label:'Test VM',enrollmentDigest:sha(proof)});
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
    const a=await register(alice); const b=await register(bob);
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
