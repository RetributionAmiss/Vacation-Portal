// Synthetic database only. No external database URL is accepted.
import {PGlite} from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {deliverOne} from './backup.mjs';
import {googleTransport} from './google.mjs';

const mode=process.argv[2];
assert.ok(['--offline','--sandbox'].includes(mode));
const online=mode==='--sandbox';
const token=online ? process.env.SHEETS_ACCESS_TOKEN : 'fixture';
assert.ok(token,'Missing short-lived credential');
const spreadsheetId='1ToRqqMjXCB7n3JxpefAgu7Xy8Ia4Ur3pEib4Z-NCkrc';
const db=new PGlite();
const rows=async sql=>(await db.query(sql)).rows;
await db.exec(`
  create role anon; create role authenticated; create role service_role;
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql as $$
    select '00000000-0000-4000-8000-000000000078'::uuid
  $$;
  create function auth.jwt() returns jsonb language sql as $$ select '{}'::jsonb $$;
  create function public.rls_auto_enable() returns void language sql as $$ select 1 $$;
  insert into auth.users values(auth.uid());
`);
for(const file of readdirSync('supabase/migrations').sort().filter(x=>x.endsWith('.sql'))){
  await db.exec(readFileSync('supabase/migrations/'+file,'utf8')
    .replace('create extension if not exists pgcrypto;', ''));
}
await db.exec(readFileSync(new URL('./preview.sql',import.meta.url),'utf8'));
await db.exec(`
  insert into public.trips(name,legacy_id,stage) values('Fixture','TRIP-2027-TN','finalized');
  insert into public.trip_members(trip_id,auth_user_id,role) select id,auth.uid(),'organizer' from public.trips;
  insert into public.travelers(trip_id,legacy_id,name) select id,'A','Fixture' from public.trips;
  insert into public.rentals(trip_id,legacy_id,name) select id,'CABIN-CAA970CF74','Test' from public.trips;
  insert into public.booking_plans(trip_id,rental_id) select trip_id,id from public.rentals;
  select private.bind_preview_selection('CABIN-CAA970CF74','Voting Closed','No',1,1);
  insert into public.payments(trip_id,rental_id,legacy_id,paid_by_traveler_id,amount_cents,source_created_at)
    select r.trip_id,r.id,'PAY-TEST',v.id,1,'2026-12-29 00:00:00Z' from public.rentals r join public.travelers v on v.trip_id=r.trip_id;
  insert into public.budget_items(trip_id,legacy_id,description) select id,'BUDGET-TEST','Fixture' from public.trips;
  alter table private.financial_journal alter column seq restart with 12;
  select private.preview_financial_write(gen_random_uuid(),
    '{"op":"payment.edit","id":"PAY-TEST","payer":"A","agency":"Fixture","cents":125,"version":1}');
  select private.preview_financial_write(gen_random_uuid(),
    '{"op":"budget.edit","id":"BUDGET-TEST","description":"Fixture","cents":250,"version":1,"include":false}');
  -- Freeze fixture timestamps so reruns always produce the same two rows.
  update private.financial_journal set created_at='2026-12-29 00:00:00Z',
    snapshot=jsonb_set(snapshot,'{payments,0,11}','"2026-12-29T00:00:00.000Z"');
`);
const events=await rows('select seq::int,snapshot from private.financial_journal order by seq');
assert.deepEqual(events.map(e=>e.seq),[12,13]);
assert.equal(events[0].snapshot.payments[0][7],'125');
assert.equal(events[1].snapshot.budget[0][3],'250');

const fake=new Map();
async function simulated(url,init){
  const path=new URL(url).pathname;
  if(init.method==='GET') return Response.json({values:fake.get(path)});
  const {values}=JSON.parse(init.body);
  fake.set(path,values);
  return Response.json({spreadsheetId,updatedRows:1,updatedData:{values}});
}
const send=online?fetch:simulated;
const transport=googleTransport({send});
let loseResponse=true;
const attempt=()=>deliverOne(db,{spreadsheetId,token,request:async(url,init)=>{
  const reply=await transport.request(url,init);
  if(loseResponse && reply.ok){
    loseResponse=false;
    throw Error('Injected loss after successful PUT');
  }
  return reply;
}});
await assert.rejects(attempt(),/Injected loss/);
assert.equal(await attempt(),true); // second event progresses during backoff
const [pending]=await rows('select seq::int,lease is null as released from private.financial_journal where delivered_at is null');
assert.deepEqual(pending,{seq:12,released:true});
await db.exec('update private.financial_journal set next_try=now() where delivered_at is null');
assert.equal(await attempt(),true);
assert.equal(await attempt(),false);
assert.deepEqual((await rows('select attempts from private.financial_journal order by seq')).map(x=>x.attempts),[2,1]);
for(const {seq,snapshot} of events){
  const range=encodeURIComponent('FinancialBackup!A'+(seq+1)+':Z'+(seq+1));
  const response=await send('https://sheets.googleapis.com/v4/spreadsheets/'+spreadsheetId+'/values/'+range,
    {method:'GET',headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(30000)});
  assert.ok(response.ok,'Read-back failed');
  const values=(await response.json()).values;
  const expected=[[String(seq),'2026-12-29T00:00:00.000000Z','1',Buffer.from(JSON.stringify(snapshot)).toString('base64')]];
  assert.ok(JSON.stringify(values)===JSON.stringify(expected),'Snapshot mismatch');
}
await db.close();
console.log(mode+' PASS: two queued edits, lost response, retry, independent read-back, zero pending');
