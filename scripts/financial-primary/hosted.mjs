import assert from 'node:assert/strict';
const endpoint='https://gdejnqjuwozxyuwecaej.supabase.co/functions/v1/pr78-delivery';
const book='1ToRqqMjXCB7n3JxpefAgu7Xy8Ia4Ur3pEib4Z-NCkrc';
async function call(url,token,body,kind){
 const r=await fetch(url,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
 body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(15000)});
 if(!r.ok)throw Error(kind+' HTTP '+r.status);
 return r.json();
}
async function main(){
 const auth=new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
 auth.searchParams.set('audience',endpoint);
 const {value}=await call(auth,process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,null,'OIDC');
 const rpc=(action,item,ticket)=>call(endpoint,value,{action,item,ticket},'staging '+action);
 const first=await rpc('status');
 if(first.total!==3)throw Error('unexpected staging count');
 console.log('Authenticated staging journal. Pending:',first.pending);
 if(process.argv[2]==='--check')return;
 const token=process.env.SHEETS_ACCESS_TOKEN;
 if(!token||process.argv[2]!=='--deliver')throw Error('missing authorization');
 for(const n of [5,6,7]){
  const job=await rpc('claim',n);
  if(job.done)continue;
  try{
   const s=job.snapshot;
   if(job.id!==String(n)||s.contract!=='financial-backup-v1'||s.trip!=='TRIP-2027-TN'||s.rental!=='CABIN-CAA970CF74'||
      s.payments.length!==1||s.budget.length!==1||s.payments[0][0]!=='PAY-TEST'||s.budget[0][0]!=='BUDGET-TEST'||
      s.payments[0][7]!== (n===7?'13500':'13000')||s.budget[0][3]!== (n===5?'25000':'27500'))throw Error('unexpected snapshot');
   const parts=Buffer.from(JSON.stringify(s)).toString('base64').match(/.{1,40000}/g);
   if(parts.length>23)throw Error('capacity');
   const values=[[job.id,job.stamp,String(parts.length),...parts]];
   const url='https://sheets.googleapis.com/v4/spreadsheets/'+book+'/values/HostedPR78!A'+(n+1)+'%3AZ'+(n+1);
   const read=async()=> (await call(url+'?valueRenderOption=UNFORMATTED_VALUE',token,null,'read')).values??[];
   const before=await read();
   if(before.length&&!same(before,values))throw Error('collision');
   if(!before.length){
    const r=await fetch(url+'?valueInputOption=RAW',{method:'PUT',redirect:'error',signal:AbortSignal.timeout(15000),
     headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({values})});
    if(!r.ok)throw Error('write HTTP '+r.status);
    const answer=await r.json();
    if(answer.spreadsheetId!==book||answer.updatedRows!==1)throw Error('write mismatch');
   }
   if(!same(await read(),values))throw Error('read-back mismatch');
   if(!(await rpc('ack',n,job.lease)).ok)throw Error('ack');
   console.log('Verified row for sequence',n);
  }catch(e){await rpc('release',n,job.lease).catch(()=>{});throw e}
 }
 assert.equal((await rpc('status')).pending,0);
 console.log('PASS: three staging records verified, zero pending');
}
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
main().catch(e=>{console.error(/^(staging |OIDC |read |write )/.test(e.message)?e.message.slice(0,48):'Delivery stopped. Check queue and sheet before retry.');process.exitCode=1});
