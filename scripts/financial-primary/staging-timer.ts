// Synthetic PR78 staging only. Authenticate the timer independently of portal users.
const base='https://gdejnqjuwozxyuwecaej.supabase.co';
Deno.serve(async req=>{
 const fail=(n:number)=>new Response(null,{status:n});
 if(req.method!=='POST'||Deno.env.get('SUPABASE_URL')!==base)return fail(403);
 const match=/^Bearer ([0-9a-f]{64})$/.exec(req.headers.get('authorization')||'');
 if(!match)return fail(401);
 try{
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(match[1]));
  const worker_hash=Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
  const {op,item=null,ticket=null}=await req.json();
  if(!['claim','ack','release'].includes(op))return fail(400);
  if(op!=='claim'&&(!Number.isSafeInteger(item)||item<8||typeof ticket!=='string'||ticket.length!==36))return fail(400);
  const key=Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const response=await fetch(base+'/rest/v1/rpc/pr78_timer_step',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),
    headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body:JSON.stringify({worker_hash,op,item,ticket})
  });
  if(!response.ok)return fail(502);
  return Response.json(await response.json(),{headers:{'Cache-Control':'no-store'}});
 }catch{return fail(400)}
});
