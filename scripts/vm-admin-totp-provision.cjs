#!/usr/bin/env node
'use strict';
const {Pool}=require('pg');
const {constants,createPublicKey,publicEncrypt}=require('node:crypto');
const {VmAdminTotp}=require('../dist/connectors/vm-admin-totp');
const {VmStagingAccess}=require('../dist/connectors/vm-staging-access');
const {isVmPairingId}=require('../dist/connectors/vm-pairings');
async function main(){
 const [, ,pairing,pub]=process.argv;
 if(process.argv.length!==4||!isVmPairingId(pairing||'')||typeof pub!=='string'||!/^[-_A-Za-z0-9]{300,1024}$/.test(pub)||
    process.env.HEROKU_APP_NAME!=='dev-nest-nyx'||process.env.NYX_DEPLOYMENT_MODE!=='public'||
    process.env.NYX_VM_ADMIN_TOTP_PREVIEW!=='true'||!process.env.DATABASE_URL||
    !/^[0-9a-f]{64}$/.test(process.env.NYX_VM_ADMIN_TOTP_KEY||''))throw Error('not configured');
 const publicKey=createPublicKey({key:Buffer.from(pub,'base64url'),format:'der',type:'spki'});
 if(publicKey.asymmetricKeyType!=='rsa'||publicKey.asymmetricKeyDetails.modulusLength<3072)
  throw Error('local enrollment key required');
 const pool=new Pool({connectionString:process.env.DATABASE_URL,max:1});
 try{
  const factor=new VmAdminTotp(pool,VmStagingAccess.parse(process.env.NYX_VM_STAGING_OAUTH_OWNERS),process.env.NYX_VM_ADMIN_TOTP_KEY);
  await factor.initialize();
  const setup=await factor.provision(pairing);
  // Attached-dyno output only contains ciphertext addressed to the
  // operator's ephemeral local key, not the QR seed or signing key.
  const sealed=publicEncrypt({key:publicKey,oaepHash:'sha256',padding:constants.RSA_PKCS1_OAEP_PADDING},
    Buffer.from(JSON.stringify(setup)));
  process.stdout.write('NYX_TOTP_SETUP:'+sealed.toString('base64')+'\n');
 }finally{await pool.end();}
}
main().catch(()=>{console.error('Enrollment stopped. Check the exact pairing, Dev settings, and whether it is already provisioned. No setup values are shown.');process.exitCode=1;});
