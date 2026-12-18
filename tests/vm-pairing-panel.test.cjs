const assert = require('node:assert/strict');
const {test} = require('node:test');
const vm = require('node:vm');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {VM_PAIRING_PANEL_SCRIPT} = require('../dist/connectors/vm-pairing-panel.js');

const state = (status, id='8414f4f3-a96c-4979-aa01-913b1ccbbd5d') =>
  ({id,label:'<test-vm>',status,canRunJobs:false});
function harness(initial,storage=new Map(),request){
 const nodes = new Map(), calls=[], responses=[];
 const document={getElementById(id){
  if(!nodes.has(id))nodes.set(id,{open:false,hidden:true,textContent:'',value:'',checked:id==='nyx-vm-non-root-limited',handlers:{},
    addEventListener(name,fn){this.handlers[name]=fn;}});
  return nodes.get(id);
 }};
 let generated=0;
 const window={sessionStorage:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)},
  crypto:{randomUUID:()=>['27569e5d-4c54-47bf-bdf6-7ed954dd61dd','96ceb5dd-834d-48d3-914a-42fa91766090'][generated++]}};
 const ctx={document,window,request,call:async (name,args)=>{
  calls.push({name,args:JSON.parse(JSON.stringify(args))});
  const result=responses.shift();
  if(result instanceof Error)throw result;
  assert.notEqual(result,undefined,'An unexpected tool call occurred');
  return result;
 }};
 vm.runInNewContext(VM_PAIRING_PANEL_SCRIPT,ctx,{filename:'vm-pairing-panel.js'});
 const node=k=>document.getElementById('nyx-vm-'+k);
 const fire=(k,e='click')=>node(k).handlers[e]({preventDefault(){}});
 responses.push(initial);
 return {node,fire,calls,responses,window,open:()=>{node('pairing').open=true;return fire('pairing','toggle');}};
}

test('preview is opt-in, rendered only on the designated Dev app, on both launchers',()=>{
 const file=path.resolve(__dirname,'../dist/connectors/connections-panel.js');
 function preview(settings){
  const env={PATH:process.env.PATH,...settings};
  return JSON.parse(execFileSync(process.execPath,['-e',
   'const p=require(process.argv[1]);console.log(JSON.stringify({panel:p.CONNECTIONS_PANEL_HTML,home:p.CONNECTIONS_HOME_HTML,uri:p.CONNECTIONS_PANEL_URI}));',
   file],{env,encoding:'utf8'}));
 }
 const stage={NYX_VM_PAIRING_PREVIEW:'true',NYX_DEPLOYMENT_MODE:'public',NYX_PUBLIC_CONNECTORS_ENABLED:'true',
  HEROKU_APP_NAME:'dev-nest-nyx',DATABASE_URL:'postgresql://test.invalid/db'};
 const enabled=preview(stage);
 assert.match(enabled.panel,/id="nyx-vm-pairing"/);
 assert.match(enabled.home,/id="nyx-vm-pairing"/);
 assert.match(enabled.panel,/data-open="nyx-vm-pairing"/);
 assert.match(enabled.home,/data-open="nyx-vm-pairing"/);
 assert.match(enabled.panel,/does not open a terminal/);
 assert.match(enabled.panel,/<fieldset id="nyx-vm-non-root"[^>]*>\s*<legend>Non-root access<\/legend>/);
 for(const mode of ['limited','full','none']){
  assert.match(enabled.panel,new RegExp('id="nyx-vm-non-root-'+mode+'" name="nyx-vm-non-root" type="radio"'));
 }
 assert.doesNotMatch(enabled.panel,/<select id="nyx-vm-non-root"/);
 assert.doesNotMatch(enabled.panel,/postgresql:\/\/test\.invalid/);
 assert.match(enabled.uri,/v18\.html$/);
 for(const disabled of [{...stage,NYX_VM_PAIRING_PREVIEW:'false'},
  {...stage,NYX_DEPLOYMENT_MODE:'private'},{...stage,DATABASE_URL:''},{...stage,HEROKU_APP_NAME:'nest-nyx-pro'}]){
  const view=preview(disabled);
  assert.doesNotMatch(view.panel,/(?:id|data-open)="nyx-vm-pairing"/);
  assert.doesNotMatch(view.home,/(?:id|data-open)="nyx-vm-pairing"/);
  assert.match(view.uri,/v16\.html$/);
 }
});

test('opening is optional; setup only sends validated, prefixed fingerprint and label', async()=>{
 const h=harness({status:'not_paired'});
 assert.equal(h.calls.length,0);
 await h.open();
 assert.equal(h.calls[0].name,'nyx_vm_pairing_status');
 assert.equal(h.node('pairing-form').hidden,false);
 h.node('label').value='VM 1';
 const hex='a'.repeat(64);
 h.node('digest').value=hex;
 await h.fire('pairing-form','submit');
 assert.equal(h.calls.length,1,'Raw 64hex must not reach the server');
 assert.match(h.node('status').textContent,/not a credential/);
 h.node('digest').value='sha256:'+hex;
 h.responses.push(state('pending'));
 await h.fire('pairing-form','submit');
 assert.deepEqual(h.calls[1],{name:'nyx_vm_pairing_begin',args:{label:'VM 1',enrollmentDigest:hex,accessMode:'limited_non_root'}});
 assert.equal(h.node('digest').value,'');
 assert.equal(h.node('pairing-form').hidden,true);
 assert.match(h.node('status').textContent,/Waiting.*enroll/);
 assert.match(h.node('pairing-id').textContent,/^[0-9a-f-]{36}$/);
 assert.equal(h.node('pairing-id-line').hidden,false);
});

test('stale status remains distinct; revoke requires explicit confirmation bound to the displayed pairing',async()=>{
 const original=state('offline');
 const h=harness(original);
 await h.open();
 assert.match(h.node('status').textContent,/stopped checking in/);
 h.fire('revoke');
 assert.equal(h.calls.length,1);
 assert.equal(h.node('confirmation').hidden,false);
 assert.equal(h.node('confirm-text').textContent,'Revoke <test-vm>? Its worker credential will stop working.');
 h.fire('revoke-cancel');
 assert.equal(h.node('confirmation').hidden,true);
 await h.fire('revoke-confirm');
 assert.equal(h.calls.length,1);
 h.fire('revoke');
 const replacement=state('ready','779619ae-00fb-47d7-af51-00ebf8b94473');
 h.responses.push({revoked:false},replacement);
 await h.fire('revoke-confirm');
 assert.deepEqual(h.calls[1],{name:'nyx_vm_pairing_revoke',args:{expectedPairingId:original.id}});
 assert.match(h.node('status').textContent,/No different VM was revoked/);
 h.fire('revoke');
 h.responses.push({revoked:true},state('revoked',replacement.id));
 await h.fire('revoke-confirm');
 assert.equal(h.calls[3].args.expectedPairingId,replacement.id);
 assert.match(h.node('status').textContent,/revoked/);
 assert.equal(h.node('pairing-form').hidden,false);
});

test('unavailable status does not show destructive controls or surface raw tool errors',async()=>{
 const h=harness(new Error('do not echo the raw error'));
 await h.open();
 assert.equal(h.node('revoke-slot').hidden,true);
 assert.equal(h.node('pairing-form').hidden,true);
 assert.match(h.node('status').textContent,/unavailable/);
 assert.doesNotMatch(h.node('status').textContent,/raw error/);
});

const ready=()=>({...state('ready'),canRunJobs:true});
const id='27569e5d-4c54-47bf-bdf6-7ed954dd61dd';
const job=(status,extra={})=>({id,operation:'hostname',status,...extra});

test('only an explicitly clicked fixed diagnostic targets the ready displayed pairing',async()=>{
 const h=harness(ready());
 assert.equal(h.calls.length,0);
 await h.open();
 assert.deepEqual(h.calls.map(c=>c.name),['nyx_vm_pairing_status']);
 assert.equal(h.node('diagnostic').hidden,false);
 h.responses.push(job('pending'));
 await h.fire('diagnostic-run');
 assert.deepEqual(h.calls[1],{name:'nyx_vm_hostname_request',args:{requestId:id,expectedPairingId:ready().id}});
 assert.match(h.node('diagnostic-status').textContent,/queued/);
 await h.fire('diagnostic-run');
 assert.equal(h.calls.length,2,'A queued job is never silently resubmitted');
 h.responses.push(job('running'));
 await h.fire('diagnostic-refresh');
 assert.deepEqual(h.calls[2],{name:'nyx_vm_hostname_status',args:{id}});
 h.responses.push(job('complete',{stdout:'<img onerror=alert(1)>',stderr:'Diagnostic error',exitCode:17}));
 await h.fire('diagnostic-refresh');
 assert.equal(h.node('diagnostic-output').hidden,false);
 assert.equal(h.node('diagnostic-exit').textContent,'Exit code: 17');
 assert.equal(h.node('diagnostic-stdout').textContent,'<img onerror=alert(1)>');
 assert.equal(h.node('diagnostic-stderr').textContent,'Diagnostic error');
 assert.equal(h.node('diagnostic-stdout').innerHTML,undefined);
});

test('uncertain submission survives reopening in the same session and retries the same UUID',async()=>{
 const storage=new Map();
 const h=harness(ready(),storage);
 await h.open();
 h.responses.push(new Error('do not echo this transport detail'));
 await h.fire('diagnostic-run');
 assert.match(h.node('diagnostic-status').textContent,/Could not confirm/);
 assert.equal(h.node('diagnostic-id').textContent,id);
 const reopened=harness(ready(),storage);
 reopened.window.crypto.randomUUID=()=>{throw new Error('No new request ID on a retry');};
 await reopened.open();
 assert.deepEqual(reopened.calls.map(c=>c.name),['nyx_vm_pairing_status']);
 assert.equal(reopened.node('diagnostic-run').textContent,'Retry same hostname check');
 reopened.responses.push(job('pending'));
 await reopened.fire('diagnostic-run');
 assert.deepEqual(reopened.calls[1],h.calls[1]);
 assert.equal(storage.size,1);
});

test('disabled, offline, absent, revoked and replaced pairings cannot dispatch from the panel',async()=>{
 for(const s of [state('not_paired'),state('ready'),state('offline'),state('revoked'),state('pending')]){
  const h=harness(s);
  await h.open();
  assert.equal(h.node('diagnostic').hidden,true,s.status);
  await h.fire('diagnostic-run');
  assert.equal(h.calls.length,1,s.status);
 }
 const h=harness(ready());
 await h.open();
 h.responses.push({id,status:'unavailable'},state('revoked'));
 await h.fire('diagnostic-run');
 assert.equal(h.node('diagnostic').hidden,true);
 assert.equal(h.node('diagnostic-stdout').textContent,'');
 assert.deepEqual(h.calls.map(c=>c.name),['nyx_vm_pairing_status','nyx_vm_hostname_request','nyx_vm_pairing_status']);
});

test('indeterminate and foreign result cannot be rerun or exposed by the controls',async()=>{
 const h=harness(ready());
 await h.open();
 h.responses.push(job('pending'));
 await h.fire('diagnostic-run');
 h.responses.push(job('complete',{id:'713b8085-240e-4e56-9a7f-20491f0e2eba',stdout:'foreign',stderr:'',exitCode:0}));
 await h.fire('diagnostic-refresh');
 assert.equal(h.node('diagnostic-output').hidden,true);
 assert.equal(h.node('diagnostic-stdout').textContent,'');
 h.responses.push(job('indeterminate'));
 await h.fire('diagnostic-refresh');
 assert.match(h.node('diagnostic-status').textContent,/not automatically repeated/);
 await h.fire('diagnostic-run');
 assert.equal(h.calls.filter(c=>c.name==='nyx_vm_hostname_request').length,1);
});

const inspectionId='88888888-2222-4222-8222-888888888888';
const inspectionReady=()=>({...state('ready'),canInspectWorkerService:true,canRunJobs:false});
const inspectionView=(status,extra={})=>({
 id:inspectionId,pairingId:inspectionReady().id,operation:'inspect_worker_service',status,
 expiresAt:new Date(Date.now()+60_000).toISOString(),...extra,
});
const noInspection=()=>({pairingId:inspectionReady().id,status:'unavailable'});

test('eligible owner views the exact operation, VM, request and expiry before any execution',async()=>{
 const h=harness(inspectionReady());
 h.responses.push(noInspection());
 await h.open();
 assert.deepEqual(h.calls.map(x=>x.name),['nyx_vm_pairing_status','nyx_vm_maintenance_current']);
 assert.equal(h.node('maintenance').hidden,false);
 assert.equal(h.node('maintenance-decide').hidden,true);
 h.responses.push(inspectionView('awaiting_approval'));
 await h.fire('maintenance-prepare');
 assert.deepEqual(h.calls[2],{name:'nyx_vm_maintenance_prepare',args:{expectedPairingId:inspectionReady().id}});
 assert.equal(h.node('maintenance-request-id').textContent,inspectionId);
 assert.equal(h.node('maintenance-pairing-id').textContent,inspectionReady().id);
 assert.match(h.node('maintenance-expires').dateTime,/^\d{4}-\d\d-\d\dT/);
 assert.equal(h.node('maintenance-decide').hidden,false);
 assert.equal(h.calls.some(x=>x.name.endsWith('_approve')),false);
 h.responses.push(inspectionView('pending'));
 await h.fire('maintenance-approve');
 assert.deepEqual(h.calls[3],{name:'nyx_vm_maintenance_approve',args:{id:inspectionId,expectedPairingId:inspectionReady().id}});
 assert.match(h.node('maintenance-status').textContent,/Approved/);
 assert.equal(h.node('maintenance-decide').hidden,true);
 h.responses.push(inspectionView('complete',{receipt:{activeState:'active',subState:'running'}}));
 await h.fire('maintenance-refresh');
 assert.deepEqual(h.calls[4],{name:'nyx_vm_maintenance_status',args:{id:inspectionId}});
 assert.equal(h.node('maintenance-receipt').textContent,'Worker service: active / running');
});

test('request discovery is read-only and deny is an explicit server decision bound to the displayed request',async()=>{
 const h=harness(inspectionReady());
 h.responses.push(inspectionView('awaiting_approval'));
 await h.open();
 assert.deepEqual(h.calls[1],{name:'nyx_vm_maintenance_current',args:{expectedPairingId:inspectionReady().id}});
 h.responses.push(inspectionView('denied'));
 await h.fire('maintenance-deny');
 assert.deepEqual(h.calls[2],{name:'nyx_vm_maintenance_deny',args:{id:inspectionId,expectedPairingId:inspectionReady().id}});
 assert.match(h.node('maintenance-status').textContent,/Denied/);
 await h.fire('maintenance-approve');
 assert.equal(h.calls.length,3);
});

test('expired, ineligible and wrong-pairing requests cannot be approved or denied',async()=>{
 const expired=harness(inspectionReady());
 expired.responses.push(inspectionView('awaiting_approval',{expiresAt:new Date(Date.now()-1000).toISOString()}));
 await expired.open();
 assert.match(expired.node('maintenance-status').textContent,/expired/);
 await expired.fire('maintenance-approve');
 await expired.fire('maintenance-deny');
 assert.equal(expired.calls.length,2);
 for(const ineligible of [state('ready'),{...inspectionReady(),status:'offline'},state('revoked')]){
  const h=harness(ineligible);
  await h.open();
  assert.equal(h.node('maintenance').hidden,true);
  await h.fire('maintenance-prepare');
  await h.fire('maintenance-approve');
  assert.equal(h.calls.length,1);
 }
 const wrong=harness(inspectionReady());
 wrong.responses.push(inspectionView('awaiting_approval',{pairingId:'22222222-3333-4333-8333-222222222222'}));
 await wrong.open();
 assert.match(wrong.node('maintenance-status').textContent,/Could not confirm/);
 assert.equal(wrong.node('maintenance-review').hidden,true);
 assert.equal(wrong.node('maintenance-pairing-id').textContent,'');
 await wrong.fire('maintenance-approve');
 assert.equal(wrong.calls.length,2);
});

test('incorrect request receipt and decision transport error both fail closed',async()=>{
 const h=harness(inspectionReady());
 h.responses.push(inspectionView('awaiting_approval'));
 await h.open();
 h.responses.push(new Error('raw authentication details'));
 await h.fire('maintenance-approve');
 assert.doesNotMatch(h.node('maintenance-status').textContent,/authentication details/);
 assert.equal(h.node('maintenance-decide').hidden,true);
 await h.fire('maintenance-approve');
 assert.equal(h.calls.length,3);
 h.responses.push(inspectionView('running'));
 await h.fire('maintenance-refresh');
 h.responses.push(inspectionView('complete',{
  id:'11111111-2222-4222-8222-333333333333',
  receipt:{activeState:'active',subState:'running'},
 }));
 await h.fire('maintenance-refresh');
 assert.equal(h.node('maintenance-receipt').hidden,true);
 assert.equal(h.node('maintenance-receipt').textContent,'');
});

test('after a terminal receipt a refresh can discover a new request without approving it',async()=>{
 const h=harness(inspectionReady());
 h.responses.push(inspectionView('complete',{receipt:{activeState:'active',subState:'running'}}));
 await h.open();
 const replacement='11111111-2222-4222-8222-333333333333';
 h.responses.push(inspectionView('awaiting_approval',{id:replacement}));
 await h.fire('maintenance-refresh');
 assert.deepEqual(h.calls[2],{name:'nyx_vm_maintenance_current',args:{expectedPairingId:inspectionReady().id}});
 assert.equal(h.node('maintenance-request-id').textContent,replacement);
 assert.equal(h.node('maintenance-decide').hidden,false);
 assert.equal(h.calls.some(c=>c.name.endsWith('_approve')),false);
});

test('owner SSH opens a fixed Google Cloud page only on explicit click, never passes VM or credentials',async()=>{
 const links=[];
 const h=harness(state('ready'),new Map(),async(name,args)=>links.push([name,Object.entries(args)]));
 await h.open();
 const before=h.calls.length;
 assert.deepEqual(links,[]);
 await h.fire('admin-ssh-open');
 assert.deepEqual(links,[['ui/open-link',[['url','https://console.cloud.google.com/compute/instances']]]]);
 assert.equal(h.calls.length,before);
 assert.equal(h.node('admin-ssh-help').hidden,true);
});
test('owner SSH offers manual navigation when the app host cannot open the link',async()=>{
 const h=harness(state('not_paired'),new Map(),async()=>{throw new Error('Unsupported');});
 await h.fire('admin-ssh-open');
 assert.equal(h.node('admin-ssh-help').hidden,false);
 assert.deepEqual(h.calls,[]);
});

test('Docker start displays its action and accepts only a request-specific owner proof on click',async()=>{
 const h=harness(inspectionReady());
 const docker=inspectionView('awaiting_approval',{operation:'start_docker_service'});
 h.responses.push(docker);
 await h.open();
 assert.match(h.node('maintenance-operation').textContent,/Start docker.service only/);
 assert.equal(h.node('maintenance-proof-line').hidden,false);
 assert.equal(h.node('maintenance-signed-expiry').textContent,'Approval expires at '+docker.expiresAt);
 await h.fire('maintenance-approve');
 assert.match(h.node('maintenance-status').textContent,/one-time proof/);
 assert.equal(h.calls.length,2);
 const proof='a'.repeat(64);
 h.node('maintenance-proof').value=proof;
 h.responses.push({...docker,status:'pending'});
 await h.fire('maintenance-approve');
 assert.deepEqual(h.calls[2],{name:'nyx_vm_maintenance_approve',
  args:{id:inspectionId,expectedPairingId:inspectionReady().id,proof}});
 assert.equal(h.node('maintenance-proof').value,'');
 assert.equal(h.node('maintenance-proof-line').hidden,true);
});

test('named owner start shows the precise service, name and manifest and requires proof',async()=>{
 const h=harness(inspectionReady());
 const action={name:'start-runtime',unit:'containerd.service',manifestDigest:'a'.repeat(64)};
 const named=inspectionView('awaiting_approval',{operation:'start_named_service',action});
 h.responses.push(named);
 await h.open();
 assert.match(h.node('maintenance-operation').textContent,/start-runtime: start containerd\.service/);
 assert.equal(h.node('maintenance-manifest').textContent,'Manifest SHA-256: '+action.manifestDigest);
 await h.fire('maintenance-approve');
 assert.equal(h.calls.length,2);
 const proof='b'.repeat(64);
 h.node('maintenance-proof').value=proof;
 h.responses.push({...named,status:'pending'});
 await h.fire('maintenance-approve');
 assert.deepEqual(h.calls[2],{name:'nyx_vm_maintenance_approve',
  args:{id:inspectionId,expectedPairingId:inspectionReady().id,proof}});
 assert.equal(h.node('maintenance-proof').value,'');
});

test('paste action is opt-in, rejects shell text, and saves without preparing or approving',async()=>{
 const absent=harness(inspectionReady());
 absent.responses.push(noInspection());
 await absent.open();
 assert.equal(absent.node('action-aliases').hidden,true);
 const h=harness({...inspectionReady(),canSaveOwnerActions:true});
 h.responses.push(noInspection());
 await h.open();
 assert.equal(h.node('action-aliases').hidden,false);
 h.node('action-alias-input').value='sudo systemctl start docker.service';
 await h.fire('action-alias-form','submit');
 assert.equal(h.calls.length,2);
 assert.match(h.node('action-alias-status').textContent,/Shell commands are not accepted/);
 h.node('action-alias-input').value='start-runtime: start containerd.service if stopped';
 const pairingId=inspectionReady().id;
 const saved={name:'start-runtime',unit:'containerd.service',registeredName:'runtime',available:true};
 h.responses.push({...saved,pairingId,status:'saved'},{pairingId,actions:[],savedActions:[saved]});
 await h.fire('action-alias-form','submit');
 assert.deepEqual(h.calls.slice(2),[
  {name:'nyx_vm_save_owner_action_alias',args:{expectedPairingId:pairingId,name:'start-runtime',unit:'containerd.service'}},
  {name:'nyx_vm_list_owner_actions',args:{expectedPairingId:pairingId}},
 ]);
 assert.match(h.node('action-alias-status').textContent,/Nothing ran/);
 assert.equal(h.node('action-alias-list').textContent,'start-runtime: containerd.service');
 assert.equal(h.node('action-alias-input').value,'');
});


test('access controls choose only valid combinations and disclose a blocked full workspace',async()=>{
 for(const [choice,checked,expected] of [
  ['limited',true,'limited_non_root_and_sudo'],
  ['none',true,'limited_sudo'],
  ['full',false,'full_non_root'],
  ['none',false,null],
  ['full',true,'full_non_root_and_sudo'],
 ]){
  const h=harness({status:'not_paired'});
  await h.open();
  h.node('label').value='VM';
  h.node('digest').value='sha256:'+'1'.repeat(64);
  for(const mode of ['limited','full','none'])h.node('non-root-'+mode).checked=(mode===choice);
  h.node('limited-sudo').checked=checked;
  if(expected) h.responses.push({...state('ready'),accessMode:expected,canRunWorkspace:false});
  await h.fire('pairing-form','submit');
  assert.equal(h.calls[1]?.args.accessMode,expected??undefined);
  if(choice==='full'&&expected)assert.match(h.node('access-status').textContent,/workspace unavailable/);
 }
});

test('one click adds a supported action without queueing or approving it',async()=>{
 const h=harness({...inspectionReady(),canSaveOwnerActions:true});
 h.responses.push(noInspection());
 await h.open();
 const pairingId=inspectionReady().id;
 const saved={name:'start-docker',unit:'docker.service',registeredName:'docker-start',available:true};
 h.responses.push({...saved,pairingId,status:'saved'},{pairingId,actions:[],savedActions:[saved]});
 await h.fire('action-add-docker');
 assert.deepEqual(h.calls.slice(2),[
  {name:'nyx_vm_save_owner_action_alias',args:{expectedPairingId:pairingId,name:'start-docker',unit:'docker.service'}},
  {name:'nyx_vm_list_owner_actions',args:{expectedPairingId:pairingId}},
 ]);
 assert.match(h.node('action-alias-status').textContent,/Nothing ran/);
});

test('configured authenticator requires fresh code fields and clears codes after use',async()=>{
 const h=harness({...inspectionReady(),canSaveOwnerActions:true,adminTotpRequired:true});
 h.responses.push(noInspection());
 await h.open();
 const pairingId=inspectionReady().id;
 await h.fire('action-add-docker');
 assert.equal(h.calls.length,2);
 h.node('action-add-code').value='123456';
 const saved={name:'start-docker',unit:'docker.service',registeredName:'docker-start',available:true};
 h.responses.push({...saved,pairingId,status:'saved'},{pairingId,actions:[],savedActions:[saved]});
 await h.fire('action-add-docker');
 assert.equal(h.calls[2].args.otp,'123456');
 assert.equal(h.node('action-add-code').value,'');
 const req={id:'96ceb5dd-834d-48d3-914a-42fa91766090',pairingId,
  operation:'start_docker_service',status:'awaiting_approval',expiresAt:new Date(Date.now()+60000).toISOString()};
 h.responses.push(req);
 await h.fire('maintenance-refresh');
 await h.fire('maintenance-approve');
 assert.match(h.node('maintenance-status').textContent,/fresh six-digit code/);
 h.node('maintenance-proof').value='012345';
 h.responses.push({...req,status:'pending'});
 await h.fire('maintenance-approve');
 assert.deepEqual(h.calls.at(-1),{name:'nyx_vm_maintenance_approve',args:{id:req.id,expectedPairingId:pairingId,otp:'012345'}});
 assert.equal(h.node('maintenance-proof').value,'');
});
