const {test}=require('node:test');
const assert=require('node:assert/strict');
process.env.NYX_DEPLOYMENT_MODE='public';
process.env.NYX_PUBLIC_CONNECTORS_ENABLED='true';
process.env.NYX_MULTIUSER_RCLONE_ENABLED='true';
process.env.NYX_PUBLIC_RCLONE_FILE_IMPORT_ENABLED='true';
process.env.NYX_VM_PAIRING_PREVIEW='true';
process.env.HEROKU_APP_NAME='dev-nest-nyx';
process.env.DATABASE_URL='test';
const panel=require('../dist/connectors/connections-panel');
test('add dropdown is anchored inside header and legacy VM editor is removed',()=>{
 for(const html of [panel.CONNECTIONS_PANEL_HTML,panel.CONNECTIONS_HOME_HTML]){
  const header=html.slice(html.indexOf('<div id="nyx-quick">'),html.indexOf('<div id="nyx-account-bar"'));
  assert.match(header,/id="nyx-add-menu" hidden/);
  assert.match(header,/data-open="nyx-google-group"/);
  assert.match(header,/data-open="nyx-mega-group"/);
  assert.match(header,/data-open="nyx-github-group"/);
  assert.match(header,/data-open="nyx-vm-pairing"/);
  assert.match(html,/<h2>Connections<\/h2>/);
  assert.doesNotMatch(html,/<h2>Google Cloud VM<\/h2>|<h2>Existing connections<\/h2>|<h2>Add a connection<\/h2>|nyx-worker-script/);
  assert.equal((html.match(/id="nyx-vm-pairing"/g)||[]).length,1);
  assert.match(html,/target\.scrollIntoView\(/);
  assert.match(html,/setAddMenu\(false\)/);
  assert.match(html,/e\.key==='Escape'/);
  assert.match(html,/addMenu\.contains\(e\.target\)/);
  assert.doesNotMatch(html,/getElementById\('nyx-import-all'\)\.addEventListener\('click',beginRcloneImportAll\)/);
 }
});
test('unentitled owner does not see VM option or section',()=>{
 const html=panel.ownerConnectionsResources(false).CONNECTIONS_PANEL_HTML;
 assert.doesNotMatch(html,/data-open="nyx-vm-pairing"|id="nyx-vm-pairing"/);
});
test('dropdown clicks navigate and close without running any connector action',()=>{
 const vm=require('node:vm');
 const html=panel.CONNECTIONS_PANEL_HTML;
 const source=html.slice(html.indexOf("const quickAdd=document.getElementById('nyx-add');"),html.indexOf("document.getElementById('nyx-add-google-login').addEventListener"));
 const els=new Map();
 function element(id,tagName='DIV'){
  const e={id,tagName,hidden:false,open:false,dataset:{},listeners:{},attributes:{},focused:0,scrolled:0,
   addEventListener(type,fn){this.listeners[type]=fn},setAttribute(k,v){this.attributes[k]=v},
   focus(){this.focused++},contains(target){return target===this},querySelector(){return this.summary},scrollIntoView(){this.scrolled++}};
  els.set(id,e);return e;
 }
 const quick=element('nyx-add'),menu=element('nyx-add-menu');menu.hidden=true;
 const targets=['nyx-google-group','nyx-mega-group','nyx-github-group','nyx-vm-pairing','nyx-import-banner'];
 const choices=targets.map(id=>{const target=element(id,id==='nyx-import-banner'?'SECTION':'DETAILS');target.summary=element(id+'-summary');const choice=element(id+'-choice','BUTTON');choice.dataset={open:id,github:id==='nyx-github-group'?'true':'false'};return choice;});
 menu.summary=choices[0];
 for(const id of ['nyx-add-github','new-github-container','new-name','tenant-google-create','tenant-google-name','tenant-mega-create','tenant-mega-name','nyx-import-launch'])element(id);
 const events={};const document={getElementById:id=>els.get(id),querySelectorAll:()=>choices,addEventListener:(type,fn)=>events[type]=fn};
 vm.runInNewContext(source,{document,tenantToolsAvailable:true,publicMegaOnly:false});
 for(const choice of choices){
  quick.listeners.click();assert.equal(menu.hidden,false);assert.equal(quick.attributes['aria-expanded'],'true');
  choice.listeners.click();assert.equal(menu.hidden,true);assert.equal(quick.attributes['aria-expanded'],'false');
  const target=els.get(choice.dataset.open);assert.equal(target.scrolled,1);if(target.tagName==='DETAILS')assert.equal(target.open,true);
 }
 quick.listeners.click();events.keydown({key:'Escape',preventDefault(){}});assert.equal(menu.hidden,true);assert.equal(quick.focused,1);
 quick.listeners.click();events.click({target:{}});assert.equal(menu.hidden,true);
});

test('account card contains only login controls and import is last in both working panels',()=>{
 for(const html of [panel.CONNECTIONS_PANEL_HTML,panel.CONNECTIONS_HOME_HTML]){
  assert.doesNotMatch(html,/nyx-account-select|nyx-active-identity|nyx-google-shortcut|account-picker/);
  const card=html.slice(html.indexOf('<div id="nyx-account-bar"'),html.indexOf('<h2>Connections</h2>'));
  assert.match(card,/id="nyx-switch-account"/);
  assert.match(card,/id="nyx-session-user"/);
  assert.doesNotMatch(card,/Connect Google Drive|Selected storage:/);
  assert.ok(html.indexOf('id="nyx-import-banner"')>html.indexOf('id="nyx-github-group"'));
  assert.ok(html.indexOf('id="nyx-import-banner"')<html.indexOf('id="message"'));
  assert.match(html,/data-open="nyx-google-group"/);
  assert.match(html,/data-open="nyx-import-banner"/);
  assert.match(html,/background:light-dark\(#fff,#181c21\);color:light-dark\(#172027,#f0f4f6\)/);
  assert.match(html,/reconcileSelectedStorage\(connections\)/);
  assert.match(html,/Use this account/);
 }
});
