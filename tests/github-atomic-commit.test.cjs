const {test}=require('node:test');
const assert=require('node:assert/strict');
const {ConnectorRegistry}=require('../dist/connectors/connector-registry');
const {GithubWriteConnector}=require('../dist/connectors/github-writes');
const A='a'.repeat(40), B='b'.repeat(40), C='c'.repeat(40), D='d'.repeat(40), E='e'.repeat(40);
function setup({restricted=false,stale=false,protectedBranch=false}={}){
 const c={id:'a',ownerId:'tenant-a',provider:'github',externalAccountId:'example',installationId:'12',
 status:'active',capabilities:['contents:write'],providerCapabilities:['contents:write'],
 resources:[{kind:'repository',id:'example/repo',capabilities:['contents:write'],...(restricted?{pathPrefix:'docs'}:{})}]};
 const registry=new ConnectorRegistry({get:async()=>c,list:async()=>[c],save:async()=>{}});
 const calls=[];let head=A, checks=0;
 const api=new GithubWriteConnector(registry,{tokenFor:async()=> 'test-token'},async(url,init)=>{
   const path=url.split('/repos/example/repo')[1], body=init.body?JSON.parse(init.body):undefined;
   calls.push({path,method:init.method,body});
   let r;
   if(path==='')r={default_branch:'main'};
   else if(path.startsWith('/branches/')){checks++;r={name:'nyx/test',protected:protectedBranch,commit:{sha:stale&&checks===2?E:head}};}
   else if(path==='/git/commits/'+A)r={sha:A,tree:{sha:B}};
   else if(path==='/git/trees/'+B)r={sha:B,truncated:false,tree:[{path:'a.txt',type:'blob',mode:'100755',sha:E}]};
   else if(path==='/git/trees'&&init.method==='POST')r={sha:C};
   else if(path==='/git/commits'&&init.method==='POST')r={sha:D};
   else if(path==='/git/refs/heads/nyx/test'&&init.method==='PATCH'){head=D;r={object:{sha:D}};}
   else throw Error('unexpected path '+path);
   return {ok:true,text:async()=>JSON.stringify(r)};
 });
 return {api,calls};
}
const files=[{path:'a.txt',content:'updated',expectedBlobSha:E},{path:'b.txt',content:'new'}];
const run=(x,owner='tenant-a',changes=files)=>x.api.commitFiles(owner,'a','example/repo','nyx/test',A,changes,'change');
test('atomic commit preserves file modes and uses one non-force ref update with readback',async()=>{
 const x=setup();const r=await run(x);
 assert.equal(r.commitSha,D);assert.equal(r.verified,true);
 const tree=x.calls.find(c=>c.method==='POST'&&c.path==='/git/trees');
 assert.deepEqual(tree.body.tree.map(x=>[x.path,x.mode]),[['a.txt','100755'],['b.txt','100644']]);
 assert.deepEqual(x.calls.filter(c=>c.method==='PATCH').map(c=>c.body),[{sha:D,force:false}]);
});
test('atomic commit rejects other tenants, path-only scopes and blocked infrastructure before requests',async()=>{
 const x=setup();await assert.rejects(()=>run(x,'tenant-b'),/CONNECTOR_NOT_FOUND/);
 await assert.rejects(()=>run(x,'tenant-a',[{path:'.github/workflows/ci.yml',content:'x'}]),/GITHUB_INFRASTRUCTURE_WRITE_FORBIDDEN/);
 assert.equal(x.calls.length,0);
 const y=setup({restricted:true});await assert.rejects(()=>run(y),/CONNECTOR_RESOURCE_FORBIDDEN/);
 assert.equal(y.calls.length,0);
});
test('stale head, protected branches and wrong blob SHA cannot update refs',async()=>{
 const x=setup({stale:true});await assert.rejects(()=>run(x),/GITHUB_BRANCH_HEAD_OR_PROTECTION_CHANGED/);
 assert.equal(x.calls.some(c=>c.method==='PATCH'),false);
 const y=setup({protectedBranch:true});await assert.rejects(()=>run(y),/GITHUB_BRANCH_HEAD_OR_PROTECTION_CHANGED/);
 assert.equal(y.calls.some(c=>c.method==='POST'),false);
 const z=setup();await assert.rejects(()=>run(z,'tenant-a',[{path:'a.txt',content:'x'}]),/GITHUB_FILE_SHA_MISMATCH/);
 assert.equal(z.calls.some(c=>c.method==='POST'),false);
});
