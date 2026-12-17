const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
function src(file){return fs.readFileSync(path.join(__dirname,'..',file),'utf8');}

test('MCP Apps panel has versioned UI and ChatGPT metadata',()=>{
 const mcp=src('src/mcp/mcp.service.ts');
 const panel=src('src/connectors/connections-panel.ts');
 assert.match(mcp,/server\.registerTool\('nyx_connections_panel'/);
 assert.match(mcp,/'openai\/outputTemplate':CONNECTIONS_PANEL_URI/);
 assert.match(panel,/ui:\/\/nestnyx\//);
 assert.match(panel,/\/connections\/v16\.html/);
 assert.match(panel,/\/home\/v16\.html/);
 assert.match(mcp,/'openai\/outputTemplate':CONNECTIONS_HOME_URI/);
 assert.match(mcp,/text\/html;profile=mcp-app/);
});

test('only GitHub connection and repository resource schemas are exposed',()=>{
 const mcp=src('src/mcp/mcp.service.ts');
 const panel=src('src/connectors/connections-panel.ts');
 const service=src('src/connectors/connectors.service.ts');
 assert.match(mcp,/provider:z\.literal\('github'\)/);
 assert.match(mcp,/kind:z\.literal\('repository'\)/);
 assert.doesNotMatch(mcp,/nyx_connection_(?:verify_heroku|heroku_info|heroku_releases)/);
 assert.doesNotMatch(panel,/<option value="heroku"/);
 assert.doesNotMatch(panel,/call\('nyx_connection_verify_heroku'/);
 assert.match(service,/provider !== 'github'/);
 // Account creation/authorization remains GitHub-only; the Heroku bridge has
 // no provider connection, no Heroku token in Nest, and defaults OFF.
 const module=src('src/connectors/connectors.module.ts');
 assert.doesNotMatch(module,/HerokuReadonlyConnector/);
 assert.match(module,/HerokuBrokerClient/);
 assert.match(mcp,/if \(process\.env\.NYX_HEROKU_READ_ENABLED === 'true'\)/);
 assert.match(mcp,/herokuReadAuthorization\(this\.connectorOwner\(\),app\)/);
 assert.doesNotMatch(mcp,/server\.registerTool\('nyx_heroku_(?:config|deploy|logs|billing)/);
});

test('MCP panel is auxiliary and does not modify Head CLI definitions',()=>{
 const mcp=src('src/mcp/mcp.service.ts');
 assert.match(mcp,/canonical Head\/LEAD\/Core_Skills\/YaRoCLI\/nyxcli\.json/);
 assert.match(mcp,/nyx_connections_panel/);
 assert.match(mcp,/not all Head commands guaranteed/);
});

test('ChatGPT gets separate authenticated conversation-tab and global-sidebar launchers',()=>{
 const mcp=src('src/mcp/mcp.service.ts');
 const thread=mcp.slice(mcp.indexOf("server.registerTool('nyx_connections_panel'"),
   mcp.indexOf("server.registerTool('nyx_connections_home'"));
 const global=mcp.slice(mcp.indexOf("server.registerTool('nyx_connections_home'"),
   mcp.indexOf("server.registerTool('nyx_connections_list'"));
 assert.ok(thread.startsWith("server.registerTool('nyx_connections_panel'"));
 assert.ok(global.startsWith("server.registerTool('nyx_connections_home'"));
 assert.ok(thread.includes("'openai/ui':{entrypoints:[{type:'thread'}]}"));
 assert.ok(global.includes("'openai/ui':{entrypoints:[{type:'global'}]}"));
 assert.ok(thread.includes('title:CONNECTIONS_PANEL_LABEL'));
 assert.ok(global.includes('title:CONNECTIONS_HOME_LABEL'));
 assert.ok(thread.includes("'openai/outputTemplate':CONNECTIONS_PANEL_URI"));
 assert.ok(thread.includes('ui:{resourceUri:CONNECTIONS_PANEL_URI'));
 assert.ok(global.includes("'openai/outputTemplate':CONNECTIONS_HOME_URI"));
 assert.ok(global.includes('ui:{resourceUri:CONNECTIONS_HOME_URI'));
 assert.equal((mcp.match(/server\.registerResource\(/g)||[]).length,7);
 // Additional registrations include the credential-free combined viewer and its v2/v3 compatibility aliases.
 assert.match(mcp,/registerResource\('NestNyx Multi-account Viewer',ACCOUNT_VIEW_URI/);
 // The fifth source registration is inside a loop covering v10-v13 Home/Connections aliases.
 assert.match(mcp,/for \(const version of \[10,11,12,13,14,15\]\)/);
 assert.match(mcp,/legacyConnectionsResourceUri='ui:\/\/nestnyx\/connections\/v9\.html'/);
 assert.match(mcp,/uri:legacyConnectionsResourceUri,mimeType:'text\/html;profile=mcp-app'/);
 assert.match(mcp,/text:CONNECTIONS_PANEL_HTML/);
 for(const tool of [thread,global]){
   assert.ok(tool.includes("inputSchema:z.object({})"));
   assert.ok(tool.includes("annotations:{readOnlyHint:true,destructiveHint:false"));
   assert.ok(tool.includes("},connectionsPanelResult);"));
 }
 assert.ok(mcp.includes("const ownerId = this.connectorOwner()"));
 assert.ok(mcp.includes("connections:await this.connections.list(ownerId)"));
 assert.ok(mcp.includes("providers:[{id:'github'"));
 assert.ok(!mcp.includes("entrypoints:[{type:'global'},{type:'thread'}]"));
 // This production change intentionally does not expose unfinished public storage.
 // Private plugin remains legacy-only; isolated public mode advertises storage
 // providers only after explicit feature-gate checks, never by default.
 assert.ok(mcp.includes("NYX_MULTIUSER_RCLONE_ENABLED === 'true'"));
 assert.ok(mcp.includes("isolated_read_only_pilot"));
 assert.ok(mcp.includes("private NestNyx GitHub connection manager"));
});

test('green add menu is accessible and provider lists stay visible when closed',()=>{
 const panel=src('src/connectors/connections-panel.ts');
 for(const id of ['nyx-add','nyx-add-menu','nyx-google-group','nyx-mega-group',
    'nyx-rclone-group','nyx-other-group','nyx-google-count','nyx-mega-count',
    'nyx-rclone-count','nyx-other-count','new-github-container']){
   assert.ok(panel.includes('id="'+id+'"'),id);
 }
 assert.match(panel,/id="nyx-add"[^>]*aria-expanded="false"/);
 assert.match(panel,/id="nyx-add"[^>]*aria-controls="nyx-add-menu"/);
 assert.match(panel,/addMenu\.hidden=!addMenu\.hidden/);
 assert.ok(panel.indexOf('id="nyx-add-menu"')<panel.indexOf('id="nyx-google-group"'));
 assert.ok(panel.indexOf('id="nyx-google-group"')<panel.indexOf('id="nyx-other-group"'));
 assert.match(panel,/document\.getElementById\('nyx-other-count'\)\.textContent/);
});
test('existing MEGA and Drive remotes use read-only private inventory, never credential forms',()=>{
 const panel=src('src/connectors/connections-panel.ts');
 const mcp=src('src/mcp/mcp.service.ts');
 assert.match(panel,/call\('nyx_rclone_connections_list',\{\}\)/);
 assert.match(panel,/data\?\.status!=='configured_not_live_verified'/);
 assert.match(panel,/el\('strong',remote\.name\)/);
 assert.match(panel,/Connectivity: /);
 assert.match(panel,/Write access: Not tested/);
 assert.match(panel,/Test connection/);
 assert.match(panel,/nyx_rclone_connection_test_read/);
 assert.match(panel,/New Google Drive\/MEGA authorization is not enabled on this deployment/);
 assert.doesNotMatch(panel,/nyx_connection_create.{0,180}provider:.*mega/s);
 assert.doesNotMatch(panel,/type="password"/);
 assert.match(mcp,/provider:z\.literal\('github'\)/);
 assert.match(src('src/connectors/connectors.service.ts'),/provider !== 'github'/);
});

test('all seven MCP UI resource registrations declare the configured app origin',()=>{
 const mcp=src('src/mcp/mcp.service.ts');
 const registrations=mcp.split('server.registerResource(').slice(1);
 assert.equal(registrations.length,7);
 for(const registration of registrations){
   const resource=registration.split('server.registerTool(')[0];
   assert.ok(resource.includes('domain:CONNECTIONS_PANEL_BRAND_ORIGIN'),
     'Missing app domain: '+resource.slice(0,100));
 }
});
