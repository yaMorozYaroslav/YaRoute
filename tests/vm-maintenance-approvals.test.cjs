const assert=require('node:assert/strict');
const {test}=require('node:test');
const {createHash,generateKeyPairSync,randomBytes,randomUUID}=require('node:crypto');
const {PGlite}=require('@electric-sql/pglite');
const {Module}=require('@nestjs/common');
const {NestFactory}=require('@nestjs/core');
const jwt=require('jsonwebtoken');
const {VmPairings}=require('../dist/connectors/vm-pairings');
const {VmPairingsService}=require('../dist/connectors/vm-pairings.service');
const {VmPairingsController}=require('../dist/connectors/vm-pairings.controller');
const {VmStagingAccess}=require('../dist/connectors/vm-staging-access');
const {VmMaintenanceApprovals}=require('../dist/connectors/vm-maintenance-approvals');
const {McpAuthService}=require('../dist/mcp/mcp-auth.service');
const {McpController}=require('../dist/mcp/mcp.controller');
const {McpService}=require('../dist/mcp/mcp.service');

const sha=value=>createHash('sha256').update(value).digest('hex');
const secret=()=>randomBytes(32).toString('hex');

test('staged two-owner approvals: negotiated worker, exact pair, single use, receipt and expiry', async t=>{
  const env={NYX_DEPLOYMENT_MODE:'public',NYX_PUBLIC_CONNECTORS_ENABLED:'true',
    NYX_PUBLIC_URL:'https://staging.example.test',NYX_OAUTH_ISSUER:'https://issuer.example.test/',
    NYX_OAUTH_AUDIENCE:'https://staging.example.test/mcp',NYX_OAUTH_SCOPES:'nyx.read,nyx.write'};
  const old=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  t.after(()=>{for(const [k,v] of Object.entries(old)) if(v===undefined)delete process.env[k];else process.env[k]=v;});

  const keys=generateKeyPairSync('rsa',{modulusLength:2048});
  const auth=new McpAuthService();
  auth.client={getSigningKey:(_kid,cb)=>cb(null,{getPublicKey:()=>keys.publicKey})};
  const oauth=sub=>jwt.sign({sub,scope:'nyx.read nyx.write'},keys.privateKey,
    {algorithm:'RS256',issuer:env.NYX_OAUTH_ISSUER,audience:env.NYX_OAUTH_AUDIENCE,expiresIn:600,keyid:'test'});
  const subjects=['google-oauth2|200000000000000000001','google-oauth2|200000000000000000002','google-oauth2|200000000000000000003'];
  const [alice,bob,foreign]=subjects.map(oauth);
  const owners=subjects.map(s=>'oauth:'+s);
  const access=VmStagingAccess.parse(owners.slice(0,2).join(','));
  const pg=new PGlite();
  const pairs=new VmPairings(pg,access);
  const maintenance=new VmMaintenanceApprovals(pg,access);
  let on=false;
  const service={enabled:()=>true,enabledFor:owner=>access.permits(owner),
    diagnosticsEnabled:()=>false,maintenanceEnabled:()=>on,vmPairings:()=>pairs,vmMaintenance:()=>maintenance};
  const mcp=new McpService(...Reflect.getMetadata('design:paramtypes',McpService)
    .map(type=>type===VmPairingsService ? service : undefined));

  let app;
  try {
    await pairs.initialize(); await maintenance.initialize();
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
    const worker=(pair,path,body={},token=pair.credential)=>
      http('/vm-pairing-worker/'+pair.id+'/'+path,body,token);
    let next=1;
    const rpc=(token,method,params)=>http('/mcp',{jsonrpc:'2.0',id:next++,method,params},token);
    const body=async res=>{
      assert.equal(res.status,200,res.status===200 ? '' : await res.clone().text());
      if (!res.headers.get('content-type').includes('text/event-stream')) return res.json();
      const raw=await res.text();
      return JSON.parse(raw.split('\n').find(line=>line.startsWith('data: ')).slice(6));
    };
    const call=async (token,name,args={})=>body(await rpc(token,'tools/call',{name,arguments:args}));
    const checked=async (token,name,args)=>{
      const r=await call(token,name,args);
      assert.ok(r.result && !r.result.isError,JSON.stringify(r));
      return r.result.structuredContent.result;
    };
    const tools=async token=>(await body(await rpc(token,'tools/list',{}))).result.tools;
    const prepare=(token,pair)=>checked(token,'nyx_vm_maintenance_prepare',{expectedPairingId:pair.id});
    const read=(token,id)=>checked(token,'nyx_vm_maintenance_status',{id});
    const decide=(token,verb,request,pair)=>checked(token,'nyx_vm_maintenance_'+verb,
      {id:request.id,expectedPairingId:pair.id});
    const pairingStatus=token=>checked(token,'nyx_vm_pairing_status');
    const heartbeat=(pair,ready,passed=true)=>worker(pair,'heartbeat',{offlineSelfTestPassed:passed,
      ...(ready===undefined?{}:{maintenanceReady:ready})});
    const enroll=async (owner)=>{
      const proof=secret(); const credential=secret();
      const p=await pairs.begin(owner,'Local test VM',sha(proof),'limited_sudo');
      const pair={id:p.id,credential};
      assert.equal((await worker(pair,'enroll',{workerCredentialDigest:sha(credential)},proof)).status,200);
      return pair;
    };
    const claim=async (pair,job,options={})=>{
      const response=await worker(pair,'maintenance/claim',options);
      assert.equal(response.status,200,await (response.status===200?'':response.clone().text()));
      assert.deepEqual(await response.json(),{job});
    };
    const a=await enroll(owners[0]); const b=await enroll(owners[1]);

    assert.deepEqual(await (await heartbeat(a,undefined)).json(),{accepted:true,canRunJobs:false});
    assert.ok(!(await tools(alice)).some(tool=>tool.name.startsWith('nyx_vm_maintenance')));
    assert.equal((await worker(a,'maintenance/claim')).status,404);
    on=true;
    for(const verb of ['approve','deny']){
      const decision=(await tools(alice)).find(tool=>tool.name==='nyx_vm_maintenance_'+verb);
      assert.deepEqual(decision._meta.ui.visibility,['app']);
    }
    assert.ok((await tools(alice)).find(tool=>tool.name==='nyx_vm_maintenance_prepare'));
    const inventory=JSON.stringify(await checked(alice,'nyx_capabilities'));
    assert.doesNotMatch(inventory,/nyx_vm_maintenance_(approve|deny)/);
    assert.ok(!(await tools(foreign)).some(tool=>tool.name.startsWith('nyx_vm_maintenance')));
    assert.equal((await rpc(undefined,'tools/list',{})).status,401);

    const legacy=await (await heartbeat(a,undefined)).json();
    assert.deepEqual(legacy,{accepted:true,canRunJobs:false,maintenancePreview:true});
    assert.equal((await pairingStatus(alice)).canInspectWorkerService,false);
    assert.equal((await prepare(alice,a)).status,'unavailable');
    assert.equal((await worker(a,'maintenance/claim')).status,401);
    for(const pair of [a,b]) {
      assert.deepEqual(await (await heartbeat(pair,true)).json(),{accepted:true,canRunJobs:false,
        maintenancePreview:true,canInspectWorkerService:true});
    }
    assert.equal((await pairingStatus(alice)).canInspectWorkerService,true);
    assert.equal((await prepare(bob,a)).status,'unavailable');
    const noCommand=await call(alice,'nyx_vm_maintenance_prepare',{expectedPairingId:a.id,command:'hostname'});
    assert.ok(!noCommand.result || noCommand.result.isError);

    const [first,retry]=await Promise.all([prepare(alice,a),prepare(alice,a)]);
    assert.equal(first.id,retry.id);
    assert.equal(first.pairingId,a.id);
    assert.equal(first.operation,'inspect_worker_service');
    assert.equal(first.status,'awaiting_approval');
    const expiry=Date.parse(first.expiresAt)-Date.now();
    assert.ok(expiry>9*60_000 && expiry<=10*60_000);
    assert.equal((await checked(alice,'nyx_vm_maintenance_current',{expectedPairingId:a.id})).id,first.id);
    assert.equal((await checked(bob,'nyx_vm_maintenance_current',{expectedPairingId:a.id})).status,'unavailable');
    assert.equal((await read(bob,first.id)).status,'unavailable');
    assert.equal((await decide(bob,'approve',first,a)).status,'unavailable');
    assert.equal((await decide(alice,'approve',first,b)).status,'unavailable');
    assert.equal((await worker(a,'maintenance/claim',{},b.credential)).status,401);
    await claim(a,null);
    assert.equal((await decide(alice,'deny',first,a)).status,'denied');
    assert.equal((await decide(alice,'approve',first,a)).status,'denied');
    await claim(a,null);

    const pending=await prepare(alice,a);
    assert.notEqual(pending.id,first.id);
    assert.equal((await decide(alice,'approve',pending,a)).status,'pending');
    assert.equal((await decide(alice,'approve',pending,a)).status,'pending');
    await claim(b,null);
    await heartbeat(a,false);
    assert.equal((await worker(a,'maintenance/claim')).status,401);
    await heartbeat(a,true);
    const replies=await Promise.all([worker(a,'maintenance/claim'),worker(a,'maintenance/claim')]);
    assert.ok(replies.every(r=>r.status===200));
    const actual=(await Promise.all(replies.map(r=>r.json()))).map(r=>r.job).filter(Boolean);
    assert.deepEqual(actual,[{id:pending.id,operation:'inspect_worker_service'}]);
    const receipt={id:pending.id,activeState:'active',subState:'running'};
    assert.equal((await worker(a,'maintenance/complete',receipt,b.credential)).status,401);
    assert.equal((await worker(b,'maintenance/complete',receipt)).status,401);
    assert.equal((await worker(a,'maintenance/complete',{...receipt,stdout:'not permitted'})).status,401);
    assert.equal((await worker(a,'maintenance/complete',{...receipt,activeState:'raw arbitrary output'})).status,401);
    assert.equal((await worker(a,'maintenance/complete',receipt)).status,200);
    assert.equal((await worker(a,'maintenance/complete',receipt)).status,200);
    assert.equal((await worker(a,'maintenance/complete',{...receipt,subState:'failed'})).status,401);
    assert.equal((await read(alice,pending.id)).status,'complete');
    assert.deepEqual((await read(alice,pending.id)).receipt,{activeState:'active',subState:'running'});
    await claim(a,null);

    const expiring=await prepare(alice,a);
    await pg.query("UPDATE nyx_vm_maintenance_requests_v1 SET expires_at=now()-interval '1 second' WHERE id=$1",[expiring.id]);
    assert.equal((await decide(alice,'approve',expiring,a)).status,'expired');
    await claim(a,null);
    const stalled=await prepare(alice,a);
    await decide(alice,'approve',stalled,a);
    await claim(a,{id:stalled.id,operation:'inspect_worker_service'});
    await pg.query("UPDATE nyx_vm_maintenance_requests_v1 SET claim_until=now()-interval '1 second' WHERE id=$1",[stalled.id]);
    assert.equal((await read(alice,stalled.id)).status,'indeterminate');
    assert.equal((await worker(a,'maintenance/complete',{...receipt,id:stalled.id})).status,401);
    await claim(a,null);

    const dockerPrepare=(user,pair)=>checked(user,'nyx_vm_prepare_docker_start',{expectedPairingId:pair.id});
    assert.ok(!(await tools(alice)).some(tool=>tool.name==='nyx_vm_prepare_docker_start'));
    maintenance.dockerStartEnabled=true;
    await claim(a,null,{dockerStartReady:true});
    assert.equal((await dockerPrepare(alice,a)).status,'unavailable','advertised is not authorized by owner yet');
    const addDocker=(token)=>checked(token,'nyx_vm_save_owner_action_alias',
      {expectedPairingId:a.id,name:'start-docker',unit:'docker.service'});
    assert.equal((await addDocker(bob)).status,'unavailable');
    assert.equal((await addDocker(alice)).status,'saved');
    assert.equal((await addDocker(alice)).status,'saved');
    await claim(a,null,{dockerStartReady:true}); // adding never queues a run
    const docker=await checked(alice,'nyx_vm_prepare_owner_action',{expectedPairingId:a.id,name:'start-docker'});
    assert.equal(docker.operation,'start_docker_service');
    assert.equal(docker.status,'awaiting_approval');
    assert.equal((await prepare(alice,a)).status,'unavailable');
    assert.equal((await decide(alice,'approve',docker,a)).status,'awaiting_approval');
    await claim(a,null);
    const proof=secret(); // An opaque transport test. Python tests check cryptographic validity.
    const authorize=(user)=>checked(user,'nyx_vm_maintenance_approve',{id:docker.id,expectedPairingId:a.id,proof});
    assert.equal((await authorize(bob)).status,'unavailable');
    assert.equal((await authorize(alice)).status,'pending');
    assert.doesNotMatch(JSON.stringify(await read(alice,docker.id)),new RegExp(proof));
    await claim(b,null);
    await claim(a,null); // An old worker must never claim a Docker action.
    await claim(a,{id:docker.id,operation:'start_docker_service',proof,expiresAt:docker.expiresAt},{dockerStartReady:true});
    await claim(a,null);
    assert.equal((await worker(a,'maintenance/complete',{...receipt,id:docker.id})).status,200);
    assert.equal((await read(alice,docker.id)).operation,'start_docker_service');
    assert.equal((await read(alice,docker.id)).status,'complete');

    assert.ok((await tools(alice)).some(tool=>tool.name==='nyx_vm_list_owner_actions'));
    maintenance.namedStartEnabled=true;
    const action={name:'start-my-runtime',unit:'containerd.service',manifestDigest:'a'.repeat(64)};
    const inventoryFor=(user,pair)=>checked(user,'nyx_vm_list_owner_actions',{expectedPairingId:pair.id});
    const propose=(user,pair,name)=>checked(user,'nyx_vm_prepare_owner_action',{expectedPairingId:pair.id,name});
    assert.deepEqual((await inventoryFor(alice,a)).actions,[]);
    assert.equal((await propose(alice,a,action.name)).status,'unavailable');
    assert.equal((await worker(a,'maintenance/claim',{ownerActions:[{...action,unit:'ssh.service'}]})).status,401);
    assert.equal((await worker(a,'maintenance/claim',{ownerActions:[action]},b.credential)).status,401);
    await claim(a,null,{ownerActions:[action]});
    assert.deepEqual((await inventoryFor(alice,a)).actions,[action]);
    assert.deepEqual((await inventoryFor(bob,a)).actions,[]);
    assert.equal((await propose(bob,a,action.name)).status,'unavailable');
    assert.equal((await propose(alice,a,action.name)).status,'unavailable');
    assert.equal((await checked(alice,'nyx_vm_save_owner_action_alias',
      {expectedPairingId:a.id,name:'wake-runtime',unit:action.unit})).status,'saved');
    const ownerStart=await propose(alice,a,'wake-runtime');
    assert.equal(ownerStart.operation,'start_named_service');
    assert.deepEqual(ownerStart.action,action);
    assert.equal((await decide(alice,'approve',ownerStart,a)).status,'awaiting_approval');
    await claim(a,null,{ownerActions:[action]});
    const namedProof=secret();
    assert.equal((await checked(alice,'nyx_vm_maintenance_approve',
      {id:ownerStart.id,expectedPairingId:a.id,proof:namedProof})).status,'pending');
    await claim(a,null,{dockerStartReady:true});
    await claim(a,null,{ownerActions:[{...action,manifestDigest:'b'.repeat(64)}]});
    await claim(a,{id:ownerStart.id,operation:'start_named_service',action,proof:namedProof,
      expiresAt:ownerStart.expiresAt},{ownerActions:[action]});
    await claim(a,null,{ownerActions:[action]});
    assert.equal((await worker(a,'maintenance/complete',{...receipt,id:ownerStart.id})).status,200);
    assert.equal((await read(alice,ownerStart.id)).status,'complete');
    assert.doesNotMatch(JSON.stringify(await read(alice,ownerStart.id)),new RegExp(namedProof));

    const aliasName='wake-runtime';
    const saveArgs={expectedPairingId:a.id,name:aliasName,unit:action.unit};
    const save=(user,args=saveArgs)=>checked(user,'nyx_vm_save_owner_action_alias',args);
    assert.deepEqual((await tools(alice)).find(tool=>tool.name==='nyx_vm_save_owner_action_alias')._meta.ui.visibility,['app']);
    assert.equal((await save(bob)).status,'unavailable');
    assert.equal((await save(alice,{...saveArgs,unit:'docker.service'})).status,'unavailable');
    assert.equal((await save(alice,{...saveArgs,name:action.name})).status,'unavailable');
    assert.equal((await save(alice)).status,'saved');
    assert.equal((await save(alice)).status,'saved'); // idempotent exact save
    assert.deepEqual((await inventoryFor(alice,a)).savedActions.filter(x=>x.name===aliasName),[{
      name:aliasName,unit:action.unit,registeredName:action.name,available:true,
    }]);
    assert.deepEqual((await inventoryFor(bob,a)).savedActions,[]);
    await claim(a,null,{ownerActions:[action]}); // saving did not queue anything
    const aliasRequest=await propose(alice,a,aliasName);
    assert.equal(aliasRequest.status,'awaiting_approval');
    assert.deepEqual(aliasRequest.action,action);
    await claim(a,null,{ownerActions:[action]}); // still no executable job
    assert.equal((await decide(alice,'deny',aliasRequest,a)).status,'denied');
    await claim(a,null,{ownerActions:[{...action,manifestDigest:'c'.repeat(64)}]});
    assert.equal((await inventoryFor(alice,a)).savedActions.find(x=>x.name===aliasName).available,false);
    assert.equal((await propose(alice,a,aliasName)).status,'unavailable'); // no silent rebinding

    const replacementRequest=await prepare(alice,a);
    await decide(alice,'approve',replacementRequest,a);
    assert.deepEqual(await pairs.revoke(owners[0],a.id),{revoked:true});
    const replacement=await enroll(owners[0]); await heartbeat(replacement,true);
    assert.equal((await read(alice,replacementRequest.id)).status,'unavailable');
    assert.equal((await decide(alice,'approve',replacementRequest,replacement)).status,'unavailable');
    assert.equal((await worker(a,'maintenance/claim')).status,401);
    await claim(replacement,null);
  } finally { await app?.close(); await pg.close(); }
});
