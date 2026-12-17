const assert = require('node:assert/strict');
const {test} = require('node:test');
const vm = require('node:vm');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {VM_PAIRING_PANEL_SCRIPT} = require('../dist/connectors/vm-pairing-panel.js');

const state = (status, id='8414f4f3-a96c-4979-aa01-913b1ccbbd5d') =>
  ({id,label:'<test-vm>',status,canRunJobs:false});
function harness(initial){
 const nodes = new Map(), calls=[], responses=[];
 const document={getElementById(id){
  if(!nodes.has(id))nodes.set(id,{open:false,hidden:true,textContent:'',value:'',handlers:{},
    addEventListener(name,fn){this.handlers[name]=fn;}});
  return nodes.get(id);
 }};
 const ctx={document,call:async (name,args)=>{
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
 return {node,fire,calls,responses,open:()=>{node('pairing').open=true;return fire('pairing','toggle');}};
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
 assert.match(enabled.panel,/does not grant Bash access/);
 assert.doesNotMatch(enabled.panel,/postgresql:\/\/test\.invalid/);
 assert.match(enabled.uri,/v17\.html$/);
 for(const disabled of [{...stage,NYX_VM_PAIRING_PREVIEW:'false'},
  {...stage,NYX_DEPLOYMENT_MODE:'private'},{...stage,DATABASE_URL:''},{...stage,HEROKU_APP_NAME:'nest-nyx-pro'}]){
  const view=preview(disabled);
  assert.doesNotMatch(view.panel,/id="nyx-vm-pairing"/);
  assert.doesNotMatch(view.home,/id="nyx-vm-pairing"/);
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
 assert.deepEqual(h.calls[1],{name:'nyx_vm_pairing_begin',args:{label:'VM 1',enrollmentDigest:hex}});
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
