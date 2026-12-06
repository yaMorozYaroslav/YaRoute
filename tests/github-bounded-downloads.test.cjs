const {test}=require('node:test');
const assert=require('node:assert/strict');
const {ConnectorRegistry}=require('../dist/connectors/connector-registry');
const {GithubReadonlyConnector}=require('../dist/connectors/github-readonly');
function setup({location='https://storage.blob.core.windows.net/test?sig=mock',payload='test log',branchOnly=false}={}){
 const caps=['ci:read','resources:read'];
 const c={id:'a',ownerId:'tenant-a',provider:'github',externalAccountId:'example',installationId:'12',status:'active',
 capabilities:caps,providerCapabilities:caps,resources:[{kind:'repository',id:'example/repo',capabilities:caps,...(branchOnly?{branches:['main']}:{})}]};
 const registry=new ConnectorRegistry({get:async()=>c,list:async()=>[c],save:async()=>{}});
 const calls=[];
 const api=new GithubReadonlyConnector(registry,{tokenFor:async()=> 'mock-token'},async(url,init)=>{
   calls.push({url,init});
   if(url.includes('/contents/')){
     const bytes=Buffer.from('first\nsecond\nthird');
     return new Response(JSON.stringify({type:'file',size:bytes.length,encoding:'base64',content:bytes.toString('base64'),path:'src/a',sha:'abc'}));
   }
   if(url.startsWith('https://api.github.com/'))return new Response(null,{status:302,headers:{location}});
   return new Response(payload);
 });
 return {api,calls};
}
test('CI download preserves tenant boundaries and strips authorization on signed redirect',async()=>{
 const x=setup();
 await assert.rejects(()=>x.api.jobLogs('tenant-b','a','example/repo',1),/CONNECTOR_NOT_FOUND/);
 assert.equal(x.calls.length,0);
 const r=await x.api.jobLogs('tenant-a','a','example/repo',1);
 assert.equal(r.text,'test log');
 assert.equal(x.calls[0].init.headers.Authorization,'Bearer mock-token');
 assert.equal(x.calls[1].init.headers.Authorization,undefined);
 assert.equal(x.calls[1].init.redirect,'error');
 const y=setup({location:'http://127.0.0.1/private'});
 await assert.rejects(()=>y.api.jobLogs('tenant-a','a','example/repo',1),/GITHUB_DOWNLOAD_REDIRECT_INVALID/);
 assert.equal(y.calls.length,1);
 const z=setup({branchOnly:true});
 await assert.rejects(()=>z.api.jobLogs('tenant-a','a','example/repo',1),/CONNECTOR_RESOURCE_FORBIDDEN/);
 assert.equal(z.calls.length,0);
});
test('binary artifact download refuses truncation; source ranges are bounded',async()=>{
 const x=setup({payload:Buffer.concat([Buffer.from('PK'),Buffer.alloc(50000)])});
 await assert.rejects(()=>x.api.artifactDownload('tenant-a','a','example/repo',1),/GITHUB_ARTIFACT_TOO_LARGE/);
 const y=setup();
 const r=await y.api.fileRange('tenant-a','a','example/repo','src/a','main',2,1);
 assert.equal(r.text,'second');assert.equal(r.nextLine,3);
 await assert.rejects(()=>y.api.fileRange('tenant-a','a','example/repo','../secret','main',1,1),/GITHUB_PATH_INVALID/);
});
