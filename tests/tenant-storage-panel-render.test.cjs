const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {CONNECTIONS_PANEL_HTML}=require('../dist/connectors/connections-panel');

test('an active MEGA connection with writes enabled does not hide either provider',async()=>{
 const script=CONNECTIONS_PANEL_HTML.match(/<script>([\s\S]*?)<\/script>/)[1];
 const start=script.indexOf('function reconcileSelectedStorage(');
 const end=script.indexOf('async function refreshOwnerLink(',start);
 assert.ok(start>=0&&end>start,'storage rendering must exist');
 const definitions=script.slice(start,end)+
   script.slice(script.indexOf('async function refreshTenantStorage('),script.indexOf('function render(connections)'));
 const buttons=[],nodes=new Map();
 function el(tag,text=''){
   return {tag,textContent:text,children:[],classList:{add(){}},setAttribute(){},
     append(...values){this.children.push(...values);},
     replaceChildren(...values){this.children=values;}};
 }
 function get(id){if(!nodes.has(id))nodes.set(id,el(id));return nodes.get(id);}
 function active(provider,kind,id,caps){
   return {id,provider,status:'active',displayName:id,capabilities:caps,
     providerCapabilities:caps,resources:[{id:'root',kind,capabilities:caps}]};
 }
 const records=[active('google-drive','drive','sample-drive',['storage:list']),
   active('mega','mega-root','sample-mega-rw',['storage:list','storage:move']),
   active('mega','mega-root','sample-mega-ro',['storage:list'])];
 let reads=0;
 const ctx={el,input:(value)=>({...el('input'),value}),document:{getElementById:get},
   selectedTenantAccount:'',rcloneFileImportEnabled:false,megaMutationEnabled:true,googleMutationEnabled:false,
   publicMegaOnly:false,tenantToolsAvailable:false,
   button:(name,fn)=>{buttons.push(name);return {...el('button',name),fn};},
   call:async(name)=>{assert.equal(name,'nyx_storage_connections_list');reads++;return records;}};
 await vm.runInNewContext(definitions+'\nrefreshTenantStorage();',ctx);
 assert.equal(get('nyx-google-count').textContent,'1 mine');
 assert.equal(get('nyx-mega-count').textContent,'2 mine');
 assert.equal(buttons.filter(x=>x==='Browse and manage MEGA files').length,1);
 assert.equal(buttons.filter(x=>x==='Browse selected folder (read only)').length,2);
 assert.equal(reads,1);
 assert.equal(ctx.tenantToolsAvailable,true);
});
