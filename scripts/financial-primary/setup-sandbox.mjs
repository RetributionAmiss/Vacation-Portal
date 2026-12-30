// Run in an authenticated Google Cloud CLI session. No key generation or IAM grants.
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { deliverOne } from './backup.mjs';
import { googleTransport } from './google.mjs';

const spreadsheetId='1ToRqqMjXCB7n3JxpefAgu7Xy8Ia4Ur3pEib4Z-NCkrc';
const name='vp-pr78-sandbox';
const label='Vacation Portal PR78 sandbox only';
const [mode,project]=process.argv.slice(2);
if (!['plan','create','verify'].includes(mode) || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project||'')) {
  console.error('Expected plan, create or verify followed by a Google Cloud project ID.');
  process.exit(2);
}
const email=name+'@'+project+'.iam.gserviceaccount.com';
const cli=(...args)=>execFileSync('gcloud',[...args,'--project='+project],{
  encoding:'utf8',stdio:['ignore','pipe','inherit'],timeout:180000
}).trim();
const services=['iam.googleapis.com','iamcredentials.googleapis.com','sheets.googleapis.com'];
const share=()=>console.log('Grant Editor only on https://docs.google.com/spreadsheets/d/'+spreadsheetId+
  '/edit to '+email+' with Notify people unchecked. Then run verify.');
async function check() {
  const account=JSON.parse(cli('iam','service-accounts','describe',email,'--format=json'));
  if (account.email!==email || account.displayName!==label || account.disabled)
    throw Error('Unexpected service account. Stop and inspect the project.');
  return account.uniqueId;
}
async function verify() {
  await check();
  // Uses existing impersonation permission only. No credentials go to disk or stdout.
  const auth=googleTransport({makeAuth:()=>({getAccessToken:async()=>{
    const response=await fetch('https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/'+email+':generateAccessToken',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),
      headers:{Authorization:'Bearer '+cli('auth','print-access-token'),'Content-Type':'application/json'},
      body:JSON.stringify({scope:['https://www.googleapis.com/auth/spreadsheets'],lifetime:'600s'})
    });
    if(!response.ok) { console.error('Google IAM HTTP '+response.status); return null; }
    return (await response.json()).accessToken;
  }})});
  const token=await auth.getToken();
  // Synthetic, deterministic replay on reserved row 12. The transport checks for conflicts.
  const job={id:'11',stamp:'2026-12-28T00:00:00.000000Z',lease:'sandbox',
    snapshot:{contract:'financial-backup-v1',op:'sandbox.probe',payments:[],budget:[]}};
  let acknowledged=false;
  const db={query:async sql=>{
    if(sql.includes('with pending')) return {rows:[job]};
    if(sql.includes('delivered_at=clock_timestamp()')) acknowledged=true;
    return {rows:[{seq:11}]};
  }};
  for (let n=0;n<2;n++) {
    acknowledged=false;
    await deliverOne(db,{spreadsheetId,token,request:auth.request});
    if(!acknowledged) throw Error('Missing acknowledgement');
  }
  const result=await fetch('https://sheets.googleapis.com/v4/spreadsheets/'+spreadsheetId+
    '/values/FinancialBackup!A12:Z12?valueRenderOption=UNFORMATTED_VALUE',{
    redirect:'error',signal:AbortSignal.timeout(30000),headers:{Authorization:'Bearer '+token}});
  const expected=[[job.id,job.stamp,'1',Buffer.from(JSON.stringify(job.snapshot)).toString('base64')]];
  if (!result.ok || JSON.stringify((await result.json()).values)!==JSON.stringify(expected))
    throw Error('Independent read-back failed');
  console.log('PASS: sandbox identity, Sheets write, replay and independent read-back.');
}
async function main() {
  console.log('Target:',project,email);
  if(mode==='plan') return console.log('Enable',services.join(', '),'and create a role-free service account.');
  if(mode==='verify') return verify();
  const active=cli('auth','list','--filter=status:ACTIVE','--format=value(account)');
  const info=JSON.parse(cli('projects','describe',project,'--format=json'));
  if(!active || info.projectId!==project || info.lifecycleState!=='ACTIVE') throw Error('Check project and account');
  console.log('Signed in as',active,'Project:',info.name,'APIs:',services.join(', '));
  const terminal=createInterface({input:process.stdin,output:process.stdout});
  const answer=await terminal.question('Type the sandbox project ID to continue: ');
  terminal.close();
  if(answer!==project) throw Error('Cancelled');
  cli('services','enable',...services,'--quiet');
  // Never repurpose an existing account.
  cli('iam','service-accounts','create',name,'--display-name='+label);
  console.log('Created',email);
  share();
}
main().catch(err=>{console.error(err.message.split('\n')[0]);process.exitCode=1;});
