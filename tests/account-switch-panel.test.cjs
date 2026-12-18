const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../src/connectors/connections-panel.ts'),'utf8');
const start=source.indexOf('const switchAccountButton=');
const end=source.indexOf("document.getElementById('nyx-open-linked-login').addEventListener",start);
assert.ok(start>0 && end>start);
const switchScript=source.slice(start,end).replace(/^const panelAppLabel=.*;$/m,'const panelAppLabel="NestNyxDev";');
function harness(identity,send){
 const nodes=new Map();
 const get=id=>{
  if(!nodes.has(id))nodes.set(id,{disabled:false,addEventListener(type,fn){this[type]=fn;}});
  return nodes.get(id);
 };
 const messages=[];
 vm.runInNewContext(switchScript,{
  document:{getElementById:get},verifiedSessionIdentity:identity,
  publicTenantStorage:true,sendPanelRequest:send?prompt=>send({prompt}):()=>{throw Error('Host unavailable');},
  show:(...args)=>messages.push(args),
 });
 return {get,messages};
}
test('switch requests a new working panel for another authenticated login',async()=>{
 const prompts=[];
 const h=harness({email:'owner@example.com'},async arg=>prompts.push(arg.prompt));
 await h.get('nyx-switch-account').click();
 assert.equal(prompts.length,1);
 assert.match(prompts[0],/fresh WORKING NestNyxDev Connections panel/);
 assert.match(prompts[0],/different already-connected OAuth login/);
 assert.match(prompts[0],/verify its session identity/);
 assert.match(prompts[0],/Do not use the combined read-only viewer/);
 assert.match(h.messages[0][0],/still belongs to your current login/);
});
test('unverified identity cannot switch',async()=>{
 const h=harness(null,()=>assert.fail('unexpected host call'));
 await h.get('nyx-switch-account').click();
 assert.match(h.messages[0][0],/Verify the current login/);
});
test('host failure does not report a switch',async()=>{
 const h=harness({accountHint:'test'},async()=>{throw Error('refused');});
 await h.get('nyx-switch-account').click();
 assert.equal(h.messages[0][1],true);
 assert.match(h.messages[0][0],/Could not request the account switch/);
 assert.equal(h.get('nyx-switch-account').disabled,false);
});
test('read-only comparison is separate from working switch',async()=>{
 const prompts=[];
 const h=harness({email:'owner@example.com'},async arg=>prompts.push(arg.prompt));
 await h.get('nyx-view-google-accounts').click();
 assert.match(prompts[0],/read-only NestNyxDev Connections viewer/);
 assert.match(prompts[0],/Do not change any connection or permission/);
});
test('unsolicited results cannot render another panel data',()=>{
 assert.doesNotMatch(source,/if\(m\.method==='ui\/notifications\/tool-result'\)consume/);
 assert.doesNotMatch(source,/function consume\(response\)/);
 assert.match(source,/event\.source!==window\.parent/);
 assert.match(source,/pending\.has\(m\.id\)/);
});
test('MEGA permission predicate is defined before the browse button renders',()=>{
 const predicate=source.indexOf("const can=(cap)=>provider==='mega'");
 const browse=source.indexOf('const browse=async()=>{',predicate);
 assert.ok(predicate>0 && browse>predicate);
 assert.ok(source.indexOf("some(cap=>can(cap))",browse)>browse);
});
test('full rendered panel scripts parse for Dev and Pro',()=>{
 const transformed=source.replace(/^import .*?;\n/m,'')
  .replace(/\bexport /g,'').replace('fullVmPanel: boolean','fullVmPanel');
 for(const dev of [true,false]){
  const context={process:{env:{NYX_DEPLOYMENT_MODE:dev?'public':'private',
   NYX_PUBLIC_CONNECTORS_ENABLED:'true',NYX_MULTIUSER_RCLONE_ENABLED:'true'}},
   VM_PAIRING_PANEL_HTML:'',VM_PAIRING_PANEL_SCRIPT:'',
   vmPairingPanelEnabled:()=>dev,URL,JSON};
  const rendered=vm.runInNewContext(transformed+'\nCONNECTIONS_PANEL_HTML;',context);
  assert.match(rendered,/id="nyx-switch-account"/);
  if(dev)assert.match(rendered,/id="nyx-view-google-accounts"/);
  const scripts=[...rendered.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length);
  for(const [,script] of scripts)new vm.Script(script);
 }
});
