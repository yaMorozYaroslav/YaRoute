const {test}=require('node:test');
const assert=require('node:assert/strict');
const {ConnectorRegistry}=require('../dist/connectors/connector-registry');
const {GithubReadonlyConnector}=require('../dist/connectors/github-readonly');

function fixture({rules, status='active', response}={}){
 const caps=['resources:read','pulls:read','issues:read','ci:read'];
 const c={id:'a',ownerId:'tenant-a',provider:'github',externalAccountId:'example',
  installationId:'12',status,capabilities:caps,providerCapabilities:caps,
  resources:rules||[{kind:'repository',id:'example/repo',capabilities:caps}]};
 const registry=new ConnectorRegistry({get:async id=>id==='a'?c:null,list:async()=>[c],save:async()=>{}});
 const calls=[];
 const api=new GithubReadonlyConnector(registry,{tokenFor:async()=> 'test-token'},async(url,init)=>{
  calls.push({url,method:init.method,redirect:init.redirect});
  return {ok:true,text:async()=>JSON.stringify(response)};
 });
 return {api,calls};
}
test('tree uses exact tenant and branch; path-only grants fail closed',async()=>{
 const x=fixture({response:{sha:'abc',truncated:false,tree:[{path:'src/a.ts',type:'blob'}]}});
 assert.equal((await x.api.tree('tenant-a','a','example/repo','main',true)).entries[0].path,'src/a.ts');
 assert.match(x.calls[0].url,/\/git\/trees\/main\?recursive=1$/);
 await assert.rejects(()=>x.api.tree('tenant-b','a','example/repo','main'),/CONNECTOR_NOT_FOUND/);
 await assert.rejects(()=>x.api.tree('tenant-a','a','example/other','main'),/CONNECTOR_RESOURCE_FORBIDDEN/);
 assert.equal(x.calls.length,1);
 const y=fixture({rules:[{kind:'repository',id:'example/repo',capabilities:['resources:read'],pathPrefix:'docs',branches:['main']}]});
 await assert.rejects(()=>y.api.tree('tenant-a','a','example/repo','main'),/CONNECTOR_RESOURCE_FORBIDDEN/);
 assert.equal(y.calls.length,0);
});
test('search preauthorizes every path and respects branch scope',async()=>{
 const y=fixture({rules:[{kind:'repository',id:'example/repo',capabilities:['resources:read'],pathPrefix:'docs',branches:['main']}],
 response:{type:'file',size:8,encoding:'base64',content:Buffer.from('abc\nABC').toString('base64'),path:'docs/a',sha:'abc'}});
 await assert.rejects(()=>y.api.searchFiles('tenant-a','a','example/repo','main',['docs/a','private/a'],'abc'),/CONNECTOR_RESOURCE_FORBIDDEN/);
 assert.equal(y.calls.length,0);
 await assert.rejects(()=>y.api.searchFiles('tenant-a','a','example/repo','other',['docs/a'],'abc'),/CONNECTOR_RESOURCE_FORBIDDEN/);
 const r=await y.api.searchFiles('tenant-a','a','example/repo','main',['docs/a'],'abc');
 assert.deepEqual(r.matches.map(x=>x.line),[1,2]);
 assert.equal(y.calls.length,1);
});
test('PR pages and artifact metadata are bounded and denied to other tenants',async()=>{
 const x=fixture({response:[{filename:'src/a',patch:'x'.repeat(13000)}]});
 const r=await x.api.pullFiles('tenant-a','a','example/repo',42,2);
 assert.equal(r.files[0].patch.length,12000);assert.equal(r.files[0].patchTruncated,true);
 await assert.rejects(()=>x.api.pullDiscussion('tenant-b','a','example/repo',42,'reviews'),/CONNECTOR_NOT_FOUND/);
 await assert.rejects(()=>x.api.pullFiles('tenant-a','a','example/repo',42,0),/GITHUB_PAGE_INVALID/);
 const y=fixture({response:{total_count:1,artifacts:[{id:1,name:'build',archive_download_url:'https://example.invalid'}]}});
 assert.equal((await y.api.artifacts('tenant-a','a','example/repo',1)).artifacts[0].archive_download_url,undefined);
 const z=fixture({status:'revoked'});
 await assert.rejects(()=>z.api.artifacts('tenant-a','a','example/repo',1),/CONNECTOR_INACTIVE/);
 assert.equal(z.calls.length,0);
});
