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
 let opened=false, busy=false, current=null, pendingRevoke=null;
 function clearConfirmation(){pendingRevoke=null;confirmPanel.hidden=true;}
 function render(next){
  clearConfirmation();
  if(!next||!Object.hasOwn(messages,next.status)||
     (activeStates.includes(next.status)&&(!uuid.test(next.id||'')||typeof next.label!=='string'))){
   current=null;form.hidden=true;idLine.hidden=true;revokeSlot.hidden=true;
   idText.textContent='';
   status.textContent='VM pairing status is unavailable. Try Refresh VM status.';
   return;
  }
  current=next;
  status.textContent=(typeof next.label==='string'?next.label+': ':'')+messages[next.status];
  form.hidden=!['not_paired','expired','revoked'].includes(next.status);
  revokeSlot.hidden=!activeStates.includes(next.status);
  idLine.hidden=!['pending','enrolled'].includes(next.status);
  idText.textContent=idLine.hidden?'':next.id;
 }
 async function operate(action,onError){
  if(busy)return;
  busy=true;
  controls.forEach(control=>{control.disabled=true;});
  try{await action();}
  catch(_){if(onError)onError();else render(null);}
  finally{busy=false;controls.forEach(control=>{control.disabled=false;});}
 }
 async function refreshPairing(){render(await call('nyx_vm_pairing_status',{}));}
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
