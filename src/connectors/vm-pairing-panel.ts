/** An optional MCP Apps surface. No direct network, credential input or onboarding changes. */
export function vmPairingPanelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NYX_VM_PAIRING_PREVIEW === 'true' &&
    env.NYX_DEPLOYMENT_MODE === 'public' &&
    env.NYX_PUBLIC_CONNECTORS_ENABLED === 'true' &&
    env.HEROKU_APP_NAME === 'dev-nest-nyx' && Boolean(env.DATABASE_URL);
}

export const VM_PAIRING_PANEL_HTML = String.raw`
<details class="nyx-provider-group" id="nyx-vm-pairing">
  <summary>🖥️ Connect VM <span class="nyx-provider-count">Optional · Dev preview</span></summary>
  <div class="nyx-provider-list">
    <p>Connect your own VM only if you want to test the NestNyx connection. Dot and inbound SSH are not required. Nyx runs allowed work in the background. This panel does not open a terminal.</p>
    <p id="nyx-vm-status" role="status" aria-live="polite">Open to check this account's VM pairing.</p>
    <p id="nyx-vm-pairing-id-line" hidden>Pairing ID (not a secret): <code id="nyx-vm-pairing-id"></code></p>
    <form id="nyx-vm-pairing-form" autocomplete="off" hidden>
      <p>Use your VM setup helper to create a pairing fingerprint. Only enter the value beginning with <code>sha256:</code>. Never paste the enrollment proof or worker credential.</p>
      <div class="row">
        <label>VM label <input id="nyx-vm-label" type="text" maxlength="64" required></label>
        <label>Pairing fingerprint <input id="nyx-vm-digest" type="text" maxlength="71" pattern="sha256:[0-9a-f]{64}" autocapitalize="off" spellcheck="false" placeholder="sha256:…" required></label>
      </div>
      <fieldset id="nyx-vm-non-root" aria-describedby="nyx-vm-non-root-help">
        <legend>Non-root access</legend>
        <div style="display:grid;gap:6px">
          <label><input id="nyx-vm-non-root-limited" name="nyx-vm-non-root" type="radio" value="limited" checked required> Limited non-root (fixed diagnostics)</label>
          <label><input id="nyx-vm-non-root-full" name="nyx-vm-non-root" type="radio" value="full"> Full non-root (offline workspace)</label>
          <label><input id="nyx-vm-non-root-none" name="nyx-vm-non-root" type="radio" value="none"> No non-root access (limited sudo only)</label>
        </div>
        <p id="nyx-vm-non-root-help" style="margin:8px 0 0">Offline means workspace commands cannot use the network. The VM stays connected to NestNyx.</p>
      </fieldset>
      <div class="row">
        <label><input id="nyx-vm-limited-sudo" type="checkbox"> Limited sudo (approved actions only)</label>
        <button id="nyx-vm-begin" type="submit">Start pairing</button>
      </div>
      <p>Limited sudo can be used alone or with either non-root level. These choices do not activate previews or override the VM's permissions. To change them, disconnect and pair again.</p>
    </form>
    <p id="nyx-vm-access-status" hidden></p>
    <div class="row">
      <button id="nyx-vm-refresh" type="button">Refresh VM status</button>
      <span id="nyx-vm-revoke-slot" hidden><button id="nyx-vm-revoke" type="button">Disconnect VM</button></span>
    </div>
    <div id="nyx-vm-diagnostic" hidden>
      <p>Run a fixed hostname check on this VM. No command text is sent and no Bash access is granted.</p>
      <div class="row">
        <button id="nyx-vm-diagnostic-run" type="button">Run hostname check</button>
        <button id="nyx-vm-diagnostic-refresh" type="button">Check result</button>
      </div>
      <p id="nyx-vm-diagnostic-status" role="status" aria-live="polite"></p>
      <p id="nyx-vm-diagnostic-id-line" hidden>Request ID: <code id="nyx-vm-diagnostic-id"></code></p>
      <div id="nyx-vm-diagnostic-output" hidden>
        <p id="nyx-vm-diagnostic-exit"></p>
        <p>Output</p><pre id="nyx-vm-diagnostic-stdout" style="white-space:pre-wrap;overflow-wrap:anywhere"></pre>
        <p>Errors</p><pre id="nyx-vm-diagnostic-stderr" style="white-space:pre-wrap;overflow-wrap:anywhere"></pre>
      </div>
    </div>
    <section id="nyx-vm-maintenance" hidden aria-labelledby="nyx-vm-maintenance-heading">
      <h3 id="nyx-vm-maintenance-heading">Worker service inspection</h3>
      <p>Prepare a read-only check of the paired worker’s systemd state. It does not restart the worker, run a shell, or expose logs.</p>
      <p id="nyx-vm-maintenance-status" role="status" aria-live="polite"></p>
      <div id="nyx-vm-maintenance-review" hidden>
        <p>Operation: <code id="nyx-vm-maintenance-operation">inspect_worker_service</code></p>
        <p id="nyx-vm-maintenance-signed-expiry"></p>
        <p id="nyx-vm-maintenance-manifest"></p>
        <p>Selected VM: <strong id="nyx-vm-maintenance-label"></strong> (<code id="nyx-vm-maintenance-pairing-id"></code>)</p>
        <p>Request: <code id="nyx-vm-maintenance-request-id"></code></p>
        <p>Approval deadline: <time id="nyx-vm-maintenance-expires"></time></p>
      </div>
      <div class="row">
        <button id="nyx-vm-maintenance-prepare" type="button">Prepare inspection</button>
        <button id="nyx-vm-maintenance-refresh" type="button">Refresh inspection status</button>
        <span id="nyx-vm-maintenance-decide" hidden>
          <label id="nyx-vm-maintenance-proof-line" hidden><span id="nyx-vm-maintenance-proof-label">One-time owner proof (not your signing key)</span>
            <input id="nyx-vm-maintenance-proof" type="password" maxlength="64" autocomplete="off" spellcheck="false">
          </label>
          <button id="nyx-vm-maintenance-approve" type="button" aria-describedby="nyx-vm-maintenance-review">Approve this inspection</button>
          <button id="nyx-vm-maintenance-deny" type="button" aria-describedby="nyx-vm-maintenance-review">Deny this inspection</button>
        </span>
      </div>
      <p id="nyx-vm-maintenance-receipt" hidden></p>
    </section>
    <section id="nyx-vm-action-aliases" hidden aria-labelledby="nyx-vm-action-aliases-heading">
      <h3 id="nyx-vm-action-aliases-heading">Admin actions</h3>
      <p>Add a supported action once, then approve each run separately. Adding an action does not run it.</p>
      <label id="nyx-vm-action-add-code-line" hidden style="display:none">Fresh authenticator code
        <input id="nyx-vm-action-add-code" type="password" maxlength="6" inputmode="numeric" autocomplete="off" spellcheck="false">
      </label>
      <div class="row">
        <button id="nyx-vm-action-add-docker" type="button">Add Docker start</button>
        <button id="nyx-vm-action-add-containerd" type="button">Add containerd start</button>
      </div>
      <p class="muted">Service starts run only if the service is stopped. Your VM must support the action.</p>
      <form id="nyx-vm-action-alias-form" autocomplete="off">
        <label>Paste action <input id="nyx-vm-action-alias-input" type="text" maxlength="96" required spellcheck="false"
          autocomplete="off" placeholder="start-runtime: start containerd.service if stopped"></label>
        <button id="nyx-vm-action-alias-save" type="submit">Add action</button>
      </form>
      <button id="nyx-vm-action-alias-refresh" type="button">List saved actions</button>
      <p id="nyx-vm-action-alias-status" role="status" aria-live="polite"></p>
      <p id="nyx-vm-action-alias-list" style="white-space:pre-line" hidden></p>
    </section>
    <section aria-labelledby="nyx-vm-admin-ssh-heading">
      <h3 id="nyx-vm-admin-ssh-heading">Owner SSH · Google Cloud</h3>
      <p>For a VM you administer in Google Cloud, open the VM list, select your project and VM, and click SSH. Use sudo only if your Google Cloud and VM account already allow it. NestNyx does not open a shell, grant permissions, or handle SSH credentials.</p>
      <button id="nyx-vm-admin-ssh-open" type="button">Open Google Cloud VM instances</button>
      <p id="nyx-vm-admin-ssh-help" role="status" hidden>Open <code>https://console.cloud.google.com/compute/instances</code> in your browser and select your VM.</p>
    </section>
    <div id="nyx-vm-confirmation" hidden>
      <p id="nyx-vm-confirm-text"></p>
      <div class="row">
        <button id="nyx-vm-revoke-confirm" type="button">Revoke pairing</button>
        <button id="nyx-vm-revoke-cancel" type="button">Cancel</button>
      </div>
    </div>
  </div>
</details>`;

export const VM_PAIRING_PANEL_SCRIPT = String.raw`
(function wireVmPairingPanel(){
 const panel=document.getElementById('nyx-vm-pairing');
 if(!panel)return;
 const vmField=(name)=>document.getElementById('nyx-vm-'+name);
 const nonRootChoices=['limited','full','none'].map(mode=>[mode,vmField('non-root-'+mode)]);
 const sudo=vmField('limited-sudo'),accessStatus=vmField('access-status');
 const modes={legacy:'Existing pairing (diagnostics and approved actions)',limited_non_root:'Limited non-root',
  full_non_root:'Full non-root',limited_sudo:'Limited sudo',limited_non_root_and_sudo:'Limited non-root + limited sudo',
  full_non_root_and_sudo:'Full non-root + limited sudo'};
 const status=vmField('status'),form=vmField('pairing-form'),label=vmField('label'),digest=vmField('digest');
 vmField('admin-ssh-open').addEventListener('click',async()=>{
  const help=vmField('admin-ssh-help');
  help.hidden=true;
  try {
   await request('ui/open-link',{url:'https://console.cloud.google.com/compute/instances'});
  } catch {
   help.hidden=false;
  }
 });
 const idLine=vmField('pairing-id-line'),idText=vmField('pairing-id');
 const revokeSlot=vmField('revoke-slot'),confirmPanel=vmField('confirmation');
 const controls=['begin','refresh','revoke','revoke-confirm','revoke-cancel','limited-sudo'].map(vmField)
  .concat(nonRootChoices.map(([,control])=>control));
 const diagnostic=vmField('diagnostic'),runDiagnostic=vmField('diagnostic-run'),refreshDiagnostic=vmField('diagnostic-refresh');
 const diagnosticStatus=vmField('diagnostic-status'),diagnosticOutput=vmField('diagnostic-output');
 const diagnosticIdLine=vmField('diagnostic-id-line'),diagnosticId=vmField('diagnostic-id');
 const diagnosticExit=vmField('diagnostic-exit'),diagnosticStdout=vmField('diagnostic-stdout'),diagnosticStderr=vmField('diagnostic-stderr');
 const messages=Object.freeze({
  not_paired:'No VM paired with this account.',
  pending:'Waiting for your VM to enroll. The fingerprint expires after 10 minutes.',
  enrolled:'VM enrolled. Waiting for the worker readiness check.',
  ready:'The worker reported ready for the diagnostic preview. Bash is not enabled.',
  offline:'The worker has stopped checking in. It is not ready.',
  expired:'The enrollment fingerprint expired. Generate a new fingerprint on the VM.',
  revoked:'The pairing has been revoked. Its worker credential no longer works.',
 });
 const activeStates=['pending','enrolled','ready','offline'];
 const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
 let opened=false, busy=false, current=null, pendingRevoke=null, check=null;
 let inspection=null, inspectionFault=false, inspectionTimer;
 const mField=name=>vmField('maintenance-'+name);
 const maintenance=vmField('maintenance');
 const inspectStatuses=Object.freeze({
  awaiting_approval:'Waiting for your decision. Nothing has run.',
  pending:'Approved. Waiting for the paired worker.',
  running:'The paired worker is checking its service state.',
  denied:'Denied. The inspection will not run.',
  expired:'The approval expired. It cannot be used.',
  indeterminate:'The outcome is not confirmed. Nothing will automatically repeat.',
  complete:'Inspection complete.',
 });
 const outstandingInspection=['awaiting_approval','pending','running'];
 const serviceState=/^[a-z][a-z0-9_-]{0,31}$/;
 function inspectionAvailable(){
  return current?.status==='ready'&&current.canInspectWorkerService===true&&uuid.test(current.id||'');
 }
 function exactInspection(){
  return inspectionAvailable()&&inspection?.pairingId===current.id?inspection:null;
 }
 function inspectionCanDecide(entry){
  return entry?.status==='awaiting_approval'&&Date.parse(entry.expiresAt)>Date.now();
 }
 function aliasesAvailable(){
  return inspectionAvailable()&&current.canSaveOwnerActions===true;
 }
 function renderAliases(){
  const available=aliasesAvailable();
  vmField('action-aliases').hidden=!available;
  const codeLine=vmField('action-add-code-line');
  codeLine.hidden=!available||current?.adminTotpRequired!==true;
  if(codeLine.style)codeLine.style.display=codeLine.hidden?'none':'inline-flex';
  vmField('action-add-code').disabled=busy||codeLine.hidden;
  for(const key of ['action-alias-input','action-alias-save','action-alias-refresh','action-add-docker','action-add-containerd'])
   vmField(key).disabled=busy||!available;
 }
 function resetAliases(){
  vmField('action-alias-input').value='';
  vmField('action-add-code').value='';
  vmField('action-alias-status').textContent='';
  vmField('action-alias-list').textContent='';
  vmField('action-alias-list').hidden=true;
 }
 const safeAlias=(entry)=>entry&&typeof entry.name==='string'&&/^[a-z][a-z0-9-]{0,31}$/.test(entry.name)&&
  ['docker.service','containerd.service'].includes(entry.unit);
 async function listAliases(expectedPairingId){
  const result=await call('nyx_vm_list_owner_actions',{expectedPairingId});
  if(!aliasesAvailable()||current.id!==expectedPairingId||result?.pairingId!==expectedPairingId||
     !Array.isArray(result.savedActions)||result.savedActions.length>8||!result.savedActions.every(safeAlias))
   throw new Error('Could not confirm actions');
  const list=vmField('action-alias-list');
  list.hidden=false;
  list.textContent=result.savedActions.length?result.savedActions.map(x=>
   x.name+': '+x.unit+(x.available===true?'':' (unavailable on this VM)')).join('\n'):'No saved actions on this VM.';
 }
 function aliasError(){
  vmField('action-alias-list').hidden=true;
  vmField('action-alias-status').textContent='Could not confirm the response. List saved actions before trying again.';
 }
 function addAction(name,unit){
  if(busy||!aliasesAvailable())return;
  const expectedPairingId=current.id;
  const code=vmField('action-add-code');
  const otp=current.adminTotpRequired===true ? code.value.trim() : undefined;
  if(otp!==undefined&&!/^[0-9]{6}$/.test(otp)){
   vmField('action-alias-status').textContent='Enter a fresh six-digit code to add '+unit+'.';
   return;
  }
  code.value='';
  return operate(async()=>{
   const result=await call('nyx_vm_save_owner_action_alias',{expectedPairingId,name,unit,...(otp?{otp}:{})});
   if(!aliasesAvailable()||current.id!==expectedPairingId||result?.pairingId!==expectedPairingId)throw new Error('Pairing changed');
   if(result.status==='unavailable'){
    vmField('action-alias-status').textContent='Not added. Check the code, VM support, and action name before trying again.';
    return;
   }
   if(result.status!=='saved'||result.name!==name||result.unit!==unit)throw new Error('Unexpected save response');
   vmField('action-alias-input').value='';
   vmField('action-alias-status').textContent='Added '+name+' for '+unit+'. Nothing ran.';
   await listAliases(expectedPairingId);
  },aliasError);
 }
 vmField('action-add-docker').addEventListener('click',()=>addAction('start-docker','docker.service'));
 vmField('action-add-containerd').addEventListener('click',()=>addAction('start-containerd','containerd.service'));
 vmField('action-alias-form').addEventListener('submit',event=>{
  event.preventDefault();
  if(busy||!aliasesAvailable())return;
  const input=vmField('action-alias-input');
  const m=/^([a-z][a-z0-9-]{0,31}): start (docker\.service|containerd\.service) if stopped$/.exec(input.value.trim());
  if(!m){
   vmField('action-alias-status').textContent='Use: name: start docker.service if stopped. Shell commands are not accepted.';
   return;
  }
  return addAction(m[1],m[2]);
 });
 vmField('action-alias-refresh').addEventListener('click',()=>{
  if(busy||!aliasesAvailable())return;
  const id=current.id;
  return operate(()=>listAliases(id),aliasError);
 });
 function renderInspection(){
  renderAliases();
  if(inspectionTimer&&typeof window.clearTimeout==='function')window.clearTimeout(inspectionTimer);
  const available=inspectionAvailable(),entry=exactInspection(),canDecide=!inspectionFault&&inspectionCanDecide(entry);
  maintenance.hidden=!available;
  mField('review').hidden=!entry||inspectionFault;
  mField('decide').hidden=!canDecide;
  mField('prepare').disabled=busy||!available||inspectionFault||Boolean(entry&&outstandingInspection.includes(entry.status)&&
   (entry.status!=='awaiting_approval'||canDecide));
  mField('refresh').disabled=busy||!available;
  mField('approve').disabled=busy||!canDecide;
  mField('deny').disabled=busy||!canDecide;
  const isNamed=entry?.operation==='start_named_service';
  const isDocker=entry?.operation==='start_docker_service';
  const needsProof=isDocker||isNamed;
  mField('operation').textContent=isNamed?'Owner action '+entry.action.name+': start '+entry.action.unit+' only if inactive or failed; verify state':isDocker?'Start docker.service only if inactive or failed; verify state':'inspect_worker_service';
  mField('manifest').textContent=isNamed?'Manifest SHA-256: '+entry.action.manifestDigest:'';
  const useCode=needsProof&&current?.adminTotpRequired===true;
  mField('signed-expiry').textContent=needsProof?'Approval expires at '+entry.expiresAt:'';
  mField('proof-label').textContent=useCode?'Fresh authenticator code':'One-time owner proof (not your signing key)';
  mField('proof').maxLength=useCode?6:64;
  mField('proof').inputMode=useCode?'numeric':'text';
  mField('proof-line').hidden=!needsProof||!canDecide;
  mField('approve').textContent=isNamed?'Approve this owner action once':isDocker?'Approve Docker start once':'Approve this inspection';
  mField('label').textContent=entry?current.label:'';
  mField('pairing-id').textContent=entry?.pairingId||'';
  mField('request-id').textContent=entry?.id||'';
  mField('expires').textContent=entry?new Date(entry.expiresAt).toLocaleString():'';
  mField('expires').dateTime=entry?.expiresAt||'';
  const display=entry?.status==='awaiting_approval'&&!inspectionCanDecide(entry)?'expired':entry?.status;
  mField('status').textContent=inspectionFault?'Could not confirm inspection status. Refresh before trying again.':
   (display?inspectStatuses[display]:'No inspection requested for this VM.');
  const receipt=entry?.status==='complete'&&!inspectionFault?entry.receipt:null;
  mField('receipt').hidden=!receipt;
  mField('receipt').textContent=receipt?(isNamed?entry.action.unit+': ':isDocker?'Docker service: ':'Worker service: ')+receipt.activeState+' / '+receipt.subState+(needsProof&&receipt.activeState==='unknown'?' (start not verified)':''):'';
  if(canDecide&&typeof window.setTimeout==='function')
   inspectionTimer=window.setTimeout(renderInspection,Math.min(Date.parse(entry.expiresAt)-Date.now()+1,2147483647));
 }
 function acceptInspection(result,pairingId,requestId){
  if(!inspectionAvailable()||current.id!==pairingId)throw new Error('Pairing changed');
  if(result?.status==='unavailable'){
   inspection=null;
   inspectionFault=false;
   return;
  }
  if(result?.pairingId!==pairingId||!uuid.test(result.id||'')||(requestId&&result.id!==requestId)||
     !['inspect_worker_service','start_docker_service','start_named_service'].includes(result.operation)||!Object.hasOwn(inspectStatuses,result.status)||
     typeof result.expiresAt!=='string'||!Number.isFinite(Date.parse(result.expiresAt)))
   throw new Error('Invalid inspection response');
  const action=result.action;
  if(result.operation==='start_named_service'&&(!action||!/^([a-z][a-z0-9-]{0,31})$/.test(action.name||'')||
     !['docker.service','containerd.service'].includes(action.unit)||!(/^[a-f0-9]{64}$/).test(action.manifestDigest||'')))
   throw new Error('Invalid owner action descriptor');
  let receipt=null;
  if(result.status==='complete'){
   const {activeState,subState}=result.receipt||{};
   if(typeof activeState!=='string'||typeof subState!=='string'||!serviceState.test(activeState)||!serviceState.test(subState))
    throw new Error('Invalid worker service receipt');
   receipt={activeState,subState};
  }
  if(inspection?.id!==result.id||inspection?.operation!==result.operation)mField('proof').value='';
  inspection={id:result.id,pairingId,operation:result.operation,action,expiresAt:result.expiresAt,status:result.status,receipt};
  inspectionFault=false;
 }
 function failInspection(){mField('proof').value='';inspection=null;inspectionFault=true;renderInspection();}
 async function currentInspection(){
  if(!inspectionAvailable())return;
  const pairingId=current.id;
  try{acceptInspection(await call('nyx_vm_maintenance_current',{expectedPairingId:pairingId}),pairingId);}
  catch(_){failInspection();}
  renderInspection();
 }
 mField('prepare').addEventListener('click',()=>{
  if(busy||!inspectionAvailable()||mField('prepare').disabled)return;
  const pairingId=current.id;
  return operate(async()=>acceptInspection(await call('nyx_vm_maintenance_prepare',{expectedPairingId:pairingId}),pairingId),failInspection);
 });
 mField('refresh').addEventListener('click',()=>{
  if(busy||!inspectionAvailable())return;
  const entry=exactInspection();
  if(!entry||!outstandingInspection.includes(entry.status))return operate(currentInspection,failInspection);
  return operate(async()=>{
   const result=await call('nyx_vm_maintenance_status',{id:entry.id});
   acceptInspection(result,entry.pairingId,entry.id);
   if(result.status==='unavailable')await currentInspection();
  },failInspection);
 });
 for(const decision of ['approve','deny']){
  mField(decision).addEventListener('click',()=>{
   const entry=exactInspection();
   if(busy||inspectionFault||!inspectionCanDecide(entry)){renderInspection();return;}
   const {id,pairingId:expectedPairingId}=entry;
   let proof,otp;
   if(decision==='approve'&&['start_docker_service','start_named_service'].includes(entry.operation)){
    const value=mField('proof').value.trim();
    if(current.adminTotpRequired===true){
     if(!/^[0-9]{6}$/.test(value)){
      mField('status').textContent='Enter a fresh six-digit code for this exact request.';
      return;
     }
     otp=value;
    }else{
     if(!/^[a-f0-9]{64}$/.test(value)){
      mField('status').textContent='Enter the one-time proof for this exact request.';
      return;
     }
     proof=value;
    }
   }
   mField('proof').value='';
   return operate(async()=>acceptInspection(await call('nyx_vm_maintenance_'+decision,
    {id,expectedPairingId,...(otp?{otp}:proof?{proof}:{})}),expectedPairingId,id),failInspection);
  });
 }

 const phases={
  unknown:'No receipt is confirmed. Check the result or retry the same request.',
  pending:'The hostname check is queued.',
  running:'The VM worker is running the hostname check.',
  indeterminate:'The outcome is unknown. This check is not automatically repeated.',
  complete:'The hostname check is complete.',
 };
 function diagnosticsAvailable(){
  return current?.status==='ready'&&current.canRunJobs===true&&uuid.test(current.id||'');
 }
 function checkKey(){return 'nyx:vm-hostname-preview:'+current.id;}
 function loadCheck(){
  if(!diagnosticsAvailable()||check?.pairingId===current.id)return;
  check=null;
  try{
   const saved=JSON.parse(window.sessionStorage.getItem(checkKey()));
   if(saved?.pairingId===current.id&&uuid.test(saved.id||'')&&Object.hasOwn(phases,saved.phase))
    check={pairingId:saved.pairingId,id:saved.id,phase:saved.phase};
  }catch(_){/* Pending check state still works in memory if storage is unavailable. */}
 }
 function retainCheck(){
  try{
   window.sessionStorage.setItem(checkKey(),JSON.stringify({pairingId:check.pairingId,id:check.id,phase:check.phase}));
  }catch(_){/* Do not persist output or credentials. */}
 }
 function renderDiagnostic(){
  const allowed=diagnosticsAvailable();
  diagnostic.hidden=!allowed;
  const active=allowed&&check?.pairingId===current.id?check:null;
  runDiagnostic.disabled=busy||!allowed||Boolean(active&&!['unknown','complete'].includes(active.phase));
  refreshDiagnostic.disabled=busy||!active;
  runDiagnostic.textContent=active?.phase==='unknown'?'Retry same hostname check':'Run hostname check';
  diagnosticStatus.textContent=active?.outputExpired?'The check completed, but its output has expired.':
   (active?phases[active.phase]:'No hostname check requested.');
  diagnosticIdLine.hidden=!active;diagnosticId.textContent=active?.id||'';
  const output=active?.phase==='complete'?active.output:null;
  diagnosticOutput.hidden=!output;
  diagnosticExit.textContent=output?'Exit code: '+output.exitCode:'';
  diagnosticStdout.textContent=output?.stdout||'';
  diagnosticStderr.textContent=output?.stderr||'';
 }
 function consumeDiagnostic(result){
  if(result?.id!==check.id||!['pending','running','indeterminate','complete','unavailable'].includes(result.status)||
     (result.status!=='unavailable'&&result.operation!=='hostname'))
   throw new Error('Invalid diagnostic result');
  if(result.status==='unavailable'){
   if(!['complete','indeterminate'].includes(check.phase))check.phase='unknown';
   return;
  }
  if(result.status==='complete'){
   const {stdout,stderr,exitCode}=result;
   if(stdout===null&&stderr===null&&exitCode===null){
    check.output=null;
    check.outputExpired=true;
   }else{
    if(!Number.isInteger(exitCode)||exitCode<0||exitCode>255||typeof stdout!=='string'||typeof stderr!=='string')
     throw new Error('Invalid diagnostic receipt');
    check.output={exitCode,stdout:stdout.slice(0,8192),stderr:stderr.slice(0,8192)};
    check.outputExpired=false;
   }
  }
  check.phase=result.status;
 }
 function breakDiagnostic(){
  if(diagnosticsAvailable()&&check?.pairingId===current.id){
   retainCheck();
   renderDiagnostic();
   diagnosticStatus.textContent='Could not confirm the response. Check the result before retrying.';
  }
 }
 runDiagnostic.addEventListener('click',()=>{
  if(busy||!diagnosticsAvailable()||runDiagnostic.disabled)return;
  if(!check||check.pairingId!==current.id||check.phase==='complete'){
   let id;
   try{id=window.crypto.randomUUID();}catch(_){}
   if(!uuid.test(id||'')){
    diagnosticStatus.textContent='Cannot generate a secure request ID. Reopen this panel in a trusted browser.';
    return;
   }
   check={pairingId:current.id,id,phase:'unknown'};
   retainCheck();
  }
  return operate(async()=>{
   const result=await call('nyx_vm_hostname_request',{requestId:check.id,expectedPairingId:check.pairingId});
   consumeDiagnostic(result);
   retainCheck();
   if(result.status==='unavailable')await refreshPairing();
  },breakDiagnostic);
 });
 refreshDiagnostic.addEventListener('click',()=>{
  if(busy||!diagnosticsAvailable()||refreshDiagnostic.disabled||check?.pairingId!==current.id)return;
  return operate(async()=>{
   const result=await call('nyx_vm_hostname_status',{id:check.id});
   consumeDiagnostic(result);
   retainCheck();
   if(result.status==='unavailable')await refreshPairing();
  },breakDiagnostic);
 });
 function clearConfirmation(){pendingRevoke=null;confirmPanel.hidden=true;}
 function render(next){
  clearConfirmation();
  if(next?.id!==current?.id || next?.canSaveOwnerActions!==current?.canSaveOwnerActions){mField('proof').value='';resetAliases();}
  if(!next||!Object.hasOwn(messages,next.status)||
     (activeStates.includes(next.status)&&(!uuid.test(next.id||'')||typeof next.label!=='string'))){
   current=null;form.hidden=true;idLine.hidden=true;revokeSlot.hidden=true;
   idText.textContent='';accessStatus.hidden=true;accessStatus.textContent='';
   status.textContent='VM pairing status is unavailable. Try Refresh VM status.';
   renderDiagnostic();
   renderInspection();
   return;
  }
  if(inspection?.pairingId!==next.id){inspection=null;inspectionFault=false;}
  current=next;
  accessStatus.hidden=!Object.hasOwn(modes,next.accessMode||'');
  accessStatus.textContent=accessStatus.hidden?'':modes[next.accessMode]+
    (['full_non_root','full_non_root_and_sudo'].includes(next.accessMode)?(next.canRunWorkspace===true?
      ': offline workspace ready.':': workspace unavailable until the preview and VM isolation checks pass.'):'');
  status.textContent=(typeof next.label==='string'?next.label+': ':'')+messages[next.status];
  form.hidden=!['not_paired','expired','revoked'].includes(next.status);
  revokeSlot.hidden=!activeStates.includes(next.status);
  idLine.hidden=!['pending','enrolled'].includes(next.status);
  idText.textContent=idLine.hidden?'':next.id;
  if(check?.pairingId!==next.id)check=null;
  loadCheck();
  renderDiagnostic();
  renderInspection();
 }
 async function operate(action,onError){
  if(busy)return;
  busy=true;
  controls.forEach(control=>{control.disabled=true;});
  renderDiagnostic();
  renderInspection();
  let failed=false;
  try{await action();}
  catch(_){failed=true;}
  finally{
   busy=false;
   controls.forEach(control=>{control.disabled=false;});
   renderDiagnostic();
   renderInspection();
  }
  if(failed){if(onError)onError();else render(null);}
 }
 async function refreshPairing(){
  render(await call('nyx_vm_pairing_status',{}));
  await currentInspection();
 }
 panel.addEventListener('toggle',()=>{
  if(!panel.open||opened)return;
  opened=true;
  return operate(refreshPairing);
 });
 vmField('refresh').addEventListener('click',()=>operate(refreshPairing));
 form.addEventListener('submit',(event)=>{
  event.preventDefault();
  if(form.hidden||busy)return;
  const name=label.value.trim();
  const proof=/^sha256:([a-f0-9]{64})$/.exec(digest.value.trim());
  if(!name||name.length>64||!proof){
   status.textContent='Enter a VM label and the sha256: fingerprint from your setup helper, not a credential.';
   return;
  }
  const selected=nonRootChoices.filter(([,control])=>control.checked);
  const nonRoot=selected.length===1 ? selected[0][0] : null;
  const accessMode=nonRoot==='limited'?(sudo.checked?'limited_non_root_and_sudo':'limited_non_root'):
    nonRoot==='full'?(sudo.checked?'full_non_root_and_sudo':'full_non_root'):
    nonRoot==='none'&&sudo.checked?'limited_sudo':null;
  if(!accessMode){status.textContent='Select an access mode that can be used on this pairing.';return;}
  digest.value='';
  return operate(async()=>{
   render(await call('nyx_vm_pairing_begin',{label:name,enrollmentDigest:proof[1],accessMode}));
   label.value='';
  },()=>{
   render(null);
   status.textContent='Could not confirm the pairing request. Refresh VM status before trying again.';
  });
 });
 vmField('revoke').addEventListener('click',()=>{
  if(busy||!current||revokeSlot.hidden)return;
  pendingRevoke=current.id;
  vmField('confirm-text').textContent='Revoke '+current.label+'? Its worker credential will stop working.';
  confirmPanel.hidden=false;
 });
 vmField('revoke-cancel').addEventListener('click',clearConfirmation);
 vmField('revoke-confirm').addEventListener('click',()=>{
  if(busy||!pendingRevoke||pendingRevoke!==current?.id)return;
  const expectedPairingId=pendingRevoke;
  clearConfirmation();
  return operate(async()=>{
   const result=await call('nyx_vm_pairing_revoke',{expectedPairingId});
   await refreshPairing();
   if(result?.revoked!==true)
    status.textContent='Pairing changed before revocation. No different VM was revoked.';
  },()=>{
   render(null);
   status.textContent='Could not confirm revocation. Refresh VM status before trying again.';
  });
 });
})();`;
