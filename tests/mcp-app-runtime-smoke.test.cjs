const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const panelModule=require.resolve('../dist/connectors/connections-panel');

function load(mode) {
  const original={mode:process.env.NYX_DEPLOYMENT_MODE,
    url:process.env.NYX_PUBLIC_URL,service:process.env.NYX_SERVICE_NAME,
    enabled:process.env.NYX_PUBLIC_CONNECTORS_ENABLED,
    rclone:process.env.NYX_MULTIUSER_RCLONE_ENABLED};
  try {
    process.env.NYX_DEPLOYMENT_MODE=mode;
    process.env.NYX_PUBLIC_URL=mode==='public'?
      'https://dev-nest-nyx-0df80c227630.herokuapp.com':'https://nest-nyx-pro.example.com';
    process.env.NYX_SERVICE_NAME=mode==='public'?'NestNyxPublicPilot':'NestNyxPro';
    process.env.NYX_PUBLIC_CONNECTORS_ENABLED=mode==='public'?'true':'false';
    process.env.NYX_MULTIUSER_RCLONE_ENABLED=mode==='public'?'true':'false';
    delete require.cache[panelModule];
    return require(panelModule);
  } finally {
    for(const [key,value] of Object.entries({
      NYX_DEPLOYMENT_MODE:original.mode,NYX_PUBLIC_URL:original.url,
      NYX_SERVICE_NAME:original.service,
      NYX_PUBLIC_CONNECTORS_ENABLED:original.enabled,
      NYX_MULTIUSER_RCLONE_ENABLED:original.rclone,
    })) {
      if(value===undefined) delete process.env[key];
      else process.env[key]=value;
    }
    delete require.cache[panelModule];
  }
}
function inspectHtml(html,expectedName){
  assert.match(html,/^<!doctype html>/i);
  assert.match(html,/<html lang="en">/);
  assert.match(html,/<\/html>/);
  assert.match(html,/<title>[^<]+<\/title>/);
  assert.match(html,new RegExp(expectedName));
  const scripts=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length,1,'A single inline browser script should be present');
  assert.ok(scripts[0][1].length>1000,'script should contain full UI bridge');
  // The exact generated JavaScript must compile as a browser script; text
  // searches of the TypeScript source cannot detect broken template syntax.
  assert.doesNotThrow(()=>new vm.Script(scripts[0][1],{filename:'nestnyx-mcp-app-inline.js'}));
  for(const id of ['nyx-add','tenant-mega-add','tenant-mega-create','tenant-mega-list',
    'nyx-mega-list','message','refresh']) {
    assert.ok(html.includes('id="'+id+'"'),'missing required element: '+id);
  }
  assert.match(scripts[0][1],/ui\/initialize/);
  assert.match(scripts[0][1],/ui\/notifications\/initialized/);
  assert.match(scripts[0][1],/tools\/call/);
}
test('Dev and Pro MCP Apps Home and Connections embed valid JavaScript',()=>{
  for(const mode of ['public','private']){
    const panel=load(mode);
    for(const [html,name] of [[panel.CONNECTIONS_PANEL_HTML,'Connections'],
      [panel.CONNECTIONS_HOME_HTML,'Home']]) inspectHtml(html,name);
    assert.notEqual(panel.CONNECTIONS_PANEL_URI,panel.CONNECTIONS_HOME_URI);
  }
});

test('the linked-user button sends a read-only request to the MCP app host', async()=>{
  const html=load('public').CONNECTIONS_PANEL_HTML;
  const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const send=script.match(/async function sendPanelRequest\(prompt\)\{[\s\S]*?\n\}/);
  const view=script.match(/async function openLinkedGoogleAccounts\(\)\{[\s\S]*?\n\}/);
  assert.ok(send && view,'both isolated host request functions must exist');
  const functionText=send[0]+'\n'+view[0];
  const messages=[], statuses=[];
  const request=async(method,params)=>{messages.push([method,params]);return {};};
  const context={ready:Promise.resolve(),request,show:(...args)=>statuses.push(args)};
  await vm.runInNewContext(functionText+'\nopenLinkedGoogleAccounts();',context);
  assert.equal(messages.length,1);
  assert.equal(messages[0][0],'ui/message');
  assert.equal(messages[0][1].role,'user');
  assert.equal(messages[0][1].content[0].type,'text');
  assert.match(messages[0][1].content[0].text,/under each account separately/);
  assert.match(messages[0][1].content[0].text,/Do not change any connection/);
  assert.match(statuses[0][0],/signed-in account is unchanged/);
  context.request=async()=>({isError:true});
  await vm.runInNewContext(functionText+'\nopenLinkedGoogleAccounts();',context);
  assert.match(statuses[1][0],/Ask in chat/);
  assert.equal(statuses[1][1],true);
  assert.doesNotMatch(load('private').CONNECTIONS_PANEL_HTML,/<button[^>]+id="nyx-view-google-accounts"/);
});

test('opening another login requests an exact already-connected profile without changing this panel',async()=>{
  const script=load('public').CONNECTIONS_PANEL_HTML.match(/<script>([\s\S]*?)<\/script>/)[1];
  const start=script.indexOf("document.getElementById('nyx-open-linked-login').addEventListener");
  const end=script.indexOf("document.getElementById('refresh').addEventListener",start);
  assert.ok(start>=0&&end>start,'linked-login form wiring must exist');
  const wiring=script.slice(start,end);
  const email={value:'first@example.com'};
  const prompts=[], statuses=[];
  let submit;
  const form={addEventListener:(event,fn)=>{assert.equal(event,'submit');submit=fn;}};
  vm.runInNewContext(wiring,{document:{getElementById:id=>id==='nyx-open-linked-login'?form:email},
    sendPanelRequest:async prompt=>prompts.push(prompt),show:(...args)=>statuses.push(args)});
  await submit({preventDefault(){}});
  assert.equal(prompts.length,1);
  assert.match(prompts[0],/fresh NestNyxDev Connections panel/);
  assert.match(prompts[0],/first@example\.com/);
  assert.match(prompts[0],/verified profile email matches exactly/);
  assert.match(prompts[0],/do not use another account/);
  assert.match(statuses[0][0],/Check the signed-in email/);
  email.value='not an email';
  await submit({preventDefault(){}});
  assert.equal(prompts.length,1);
  assert.equal(statuses[1][1],true);
});
