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
    <p>Connect your own VM only if you want to test the NestNyx connection. Dot and inbound SSH are not required. This preview does not grant Bash access.</p>
    <details id="nyx-vm-access-options">
      <summary>VM access options</summary>
      <section aria-labelledby="nyx-vm-git-heading">
        <h3 id="nyx-vm-git-heading">Git CLI / GitHub</h3>
        <p>GitHub connects per NestNyx account. Use the GitHub section to authorize specific repositories. That does not install GitHub CLI (gh), transfer credentials to this VM, or enable network access for its jobs.</p>
        <button id="nyx-vm-github-connections" type="button">Open GitHub connections</button>
        <p id="nyx-vm-git-navigation" role="status" aria-live="polite"></p>
        <p>Running GitHub commands on the VM is not available in this preview.</p>
      </section>
      <section aria-labelledby="nyx-vm-ssh-heading">
        <h3 id="nyx-vm-ssh-heading">Temporary admin SSH</h3>
        <p>Separate from GitHub and from VM pairing. This preview does not create SSH sessions or enable sudo. VM administration requires separate, time-limited owner-approved access.</p>
      </section>
    </details>
    <p id="nyx-vm-status" role="status" aria-live="polite">Open to check this account's VM pairing.</p>
    <p id="nyx-vm-pairing-id-line" hidden>Pairing ID (not a secret): <code id="nyx-vm-pairing-id"></code></p>
    <form id="nyx-vm-pairing-form" autocomplete="off" hidden>
      <p>Use your VM setup helper to create a pairing fingerprint. Only enter the value beginning with <code>sha256:</code>. Never paste the enrollment proof or worker credential.</p>
      <div class="row">
        <label>VM label <input id="nyx-vm-label" type="text" maxlength="64" required></label>
        <label>Pairing fingerprint <input id="nyx-vm-digest" type="text" maxlength="71" pattern="sha256:[0-9a-f]{64}" autocapitalize="off" spellcheck="false" placeholder="sha256:…" required></label>
        <button id="nyx-vm-begin" type="submit">Start pairing</button>
      </div>
    </form>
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
 const status=vmField('status'),form=vmField('pairing-form'),label=vmField('label'),digest=vmField('digest');
 const idLine=vmField('pairing-id-line'),idText=vmField('pairing-id');
 const revokeSlot=vmField('revoke-slot'),confirmPanel=vmField('confirmation');
 const controls=['begin','refresh','revoke','revoke-confirm','revoke-cancel'].map(vmField);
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
  if(!next||!Object.hasOwn(messages,next.status)||
     (activeStates.includes(next.status)&&(!uuid.test(next.id||'')||typeof next.label!=='string'))){
   current=null;form.hidden=true;idLine.hidden=true;revokeSlot.hidden=true;
   idText.textContent='';
   status.textContent='VM pairing status is unavailable. Try Refresh VM status.';
   renderDiagnostic();
   return;
  }
  current=next;
  status.textContent=(typeof next.label==='string'?next.label+': ':'')+messages[next.status];
  form.hidden=!['not_paired','expired','revoked'].includes(next.status);
  revokeSlot.hidden=!activeStates.includes(next.status);
  idLine.hidden=!['pending','enrolled'].includes(next.status);
  idText.textContent=idLine.hidden?'':next.id;
  if(check?.pairingId!==next.id)check=null;
  loadCheck();
  renderDiagnostic();
 }
 async function operate(action,onError){
  if(busy)return;
  busy=true;
  controls.forEach(control=>{control.disabled=true;});
  renderDiagnostic();
  let failed=false;
  try{await action();}
  catch(_){failed=true;}
  finally{
   busy=false;
   controls.forEach(control=>{control.disabled=false;});
   renderDiagnostic();
  }
  if(failed){if(onError)onError();else render(null);}
 }
 async function refreshPairing(){render(await call('nyx_vm_pairing_status',{}));}
 panel.addEventListener('toggle',()=>{
  if(!panel.open||opened)return;
  opened=true;
  return operate(refreshPairing);
 });
 vmField('github-connections').addEventListener('click',()=>{
  const section=document.getElementById('nyx-github-group')||document.getElementById('nyx-other-group');
  if(!section){vmField('git-navigation').textContent='Open the Connections panel to manage GitHub.';return;}
  section.open=true;
  section.querySelector?.('summary')?.focus();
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
  digest.value='';
  return operate(async()=>{
   render(await call('nyx_vm_pairing_begin',{label:name,enrollmentDigest:proof[1]}));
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
