import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const db = new PGlite();
const exec = sql => db.exec(sql);
const query = async (sql,args=[]) => (await db.query(sql,args)).rows;
await exec(`
  create role anon;
  create role authenticated;
  create role service_role;
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql as $$
    select nullif(current_setting('test.uid',true),'')::uuid
  $$;
  create function auth.jwt() returns jsonb language sql as $$ select '{}'::jsonb $$;
  create function public.rls_auto_enable() returns void language sql as $$ select 1 $$;
`);
for (const file of readdirSync('supabase/migrations').sort().filter(x=>x.endsWith('.sql'))) {
  try {
    await exec(readFileSync('supabase/migrations/'+file,'utf8')
      .replace('create extension if not exists pgcrypto;', ''));
  } catch (err) { throw Error(file+': '+err.message); }
}
import { deliverOne, runBackup } from '../scripts/financial-primary/backup.mjs';
await exec(readFileSync('scripts/financial-primary/preview.sql','utf8'));
const [owner,alice,bob,outsider] = Array.from({length:4},()=>randomUUID());
await exec(`
  insert into auth.users values ('${owner}'),('${alice}'),('${bob}'),('${outsider}');
  insert into public.trips(name,legacy_id,stage) values ('Fixture','TRIP-2027-TN','finalized'),('Other','Other','finalized');
  insert into public.travelers(trip_id,name,legacy_id)
    select id,x,x from public.trips cross join unnest(array['A','B']) x;
  insert into public.trip_members(trip_id,auth_user_id,traveler_id,role)
    select t.id,case when t.legacy_id='Other' then '${outsider}'::uuid
      when v.name='A' then '${alice}'::uuid else '${bob}'::uuid end,v.id,'traveler'
    from public.trips t join public.travelers v on v.trip_id=t.id where t.legacy_id<>'Other' or v.name='A';
  insert into public.trip_members(trip_id,auth_user_id,role)
    select id,'${owner}','organizer' from public.trips where legacy_id='TRIP-2027-TN';
  insert into public.rentals(trip_id,legacy_id,name,status)
    select id,'CABIN-CAA970CF74','Test','Candidate' from public.trips where legacy_id='TRIP-2027-TN';
  insert into public.payment_schedules(trip_id,rental_id,legacy_id,label,expected_payer_traveler_id,
    recipient_type,recipient_traveler_id,recipient_name)
    select r.trip_id,r.id,'S','Test',a.id,'Traveler',b.id,b.name from public.rentals r
    join public.travelers a on a.trip_id=r.trip_id and a.name='A'
    join public.travelers b on b.trip_id=r.trip_id and b.name='B';
`);
const login = id=>query("select set_config('test.uid',$1,false)",[id]);
const write = async (cmd,id=randomUUID())=>(await query(
  'select private.preview_financial_write($1,$2) as result',[id,JSON.stringify(cmd)]))[0].result;
const p={op:'payment.create',payer:'A',schedule:'S',cents:1245,date:'2026-12-28'};
const b={op:'budget.create',description:'Fixture',include:false,cents:200,notes:'=1+1'};
await assert.rejects(write(p),/invalid request/);
for (const role of ['anon','authenticated']) {
  const [rights]=await query(`select has_function_privilege($1,
    'private.preview_financial_write(uuid,jsonb)','EXECUTE') as callable,
    has_table_privilege($1,'private.financial_journal','SELECT') as readable`,[role]);
  assert.deepEqual(rights,{callable:false,readable:false});
}
await login(alice);
await exec("update public.trips set stage='finalist_voting'");
await assert.rejects(write(p),/no rows/);
const bind=(id='CABIN-CAA970CF74',stage='Voting Closed',closed='No',tv=2,rv=1)=>
  query('select private.bind_preview_selection($1,$2,$3,$4,$5)',[id,stage,closed,tv,rv]);
await assert.rejects(bind('different'),/unverified selection/);
await assert.rejects(bind(undefined,'Voting Open'),/unverified selection/);
await assert.rejects(bind(),/missing booking plan/);
await exec('insert into public.booking_plans(trip_id,rental_id) select trip_id,id from public.rentals');
await assert.rejects(bind(undefined,undefined,undefined,1),/stale selection/);
await bind();
assert.deepEqual(await query('select t.stage,r.status from public.trips t join public.rentals r on t.id=r.trip_id'),
  [{stage:'finalized',status:'Candidate'}]);
await exec("update public.rentals set name='Changed'");
await assert.rejects(write(p),/selection requires verification/);
await bind(undefined,'','Yes',3,2);
await login(outsider);
await assert.rejects(write(p),/membership required/);
await login(alice);
await assert.rejects(write(b),/organizer required/);
await assert.rejects(write({...p,payer:'B'}),/payer required/);
await assert.rejects(write({...p,cents:1.2}),/integer cents/);
await assert.rejects(write({...p,role:'organizer'}),/unsupported field/);
// Exercise generated IDs through the same validators used during recovery.
// Roll back the source first so the destination has no matching ledger rows.
await login(owner);
await exec('begin');
await write(p);
await write(b);
const [{snapshot:baseline}]=await query('select snapshot from private.financial_journal order by seq desc limit 1');
await exec('rollback');
await exec('begin');
await query("select public.sync_payment_shadow(trip_id,legacy_id,now(),$1,'[]') from public.rentals",
  [JSON.stringify(baseline.payments)]);
await query("select public.sync_budget_shadow(trip_id,now(),$1,'[]') from public.rentals",
  [JSON.stringify(baseline.budget)]);
const [restored]=await query(`select public.payment_shadow_snapshot(trip_id,id) payments,
  public.budget_shadow_snapshot(trip_id) budget from public.rentals`);
assert.deepEqual(restored,{payments:baseline.payments,budget:baseline.budget});
await exec('rollback');
// Keep the existing export fixture row numbers stable in this disposable DB.
await exec('alter table private.financial_journal alter column seq restart with 1');
await login(alice);
const id=randomUUID(), first=await write(p,id);
assert.equal(first.version,1);
assert.deepEqual(await write(p,id),first);
await assert.rejects(write({...p,cents:999},id),/request conflict/);
const confirm={op:'payment.confirm',...first,confirmed:true};
await assert.rejects(write(confirm),/recipient required/);
await login(bob);
await assert.rejects(write({...p,payer:'B'}),/invalid installment/);
await assert.rejects(write({...first,op:'payment.delete'}),/payer required/);
const receipt=await write(confirm);
assert.equal(receipt.version,2);
await login(alice);
const edit={...p,op:'payment.edit',cents:900};
await assert.rejects(write({...edit,...first}),/stale record/);
await assert.rejects(write({...edit,...receipt,payer:'B'}),/payer required/);
const replacement=await write({...edit,...receipt});
assert.equal((await query('select confirmation_status from public.payments'))[0].confirmation_status,'Pending');
const del={...replacement,op:'payment.delete'}, deleteId=randomUUID();
assert.deepEqual(await write(del,deleteId),await write(del,deleteId));
await assert.rejects(write(del),/stale record/);
await exec("update public.trip_members set active=false where auth_user_id=auth.uid()");
await assert.rejects(write(p,id),/membership required/);
await login(owner);
const item=await write(b);
const modified=await write({...item,...b,op:'budget.edit',cents:300});
await assert.rejects(write({...item,op:'budget.delete'}),/stale record/);
await write({...modified,op:'budget.delete'});
await exec('alter table private.financial_journal add constraint simulate_failure check(false) not valid');
await assert.rejects(write(b),/simulate_failure/);
assert.equal((await query('select * from public.budget_items where archived_at is null')).length,0);
await exec('alter table private.financial_journal drop constraint simulate_failure');
const events=await query('select snapshot from private.financial_journal order by seq');
assert.equal(events.length,7);
assert.equal(events[0].snapshot.payments[0][7],'1245');
assert.equal(events[1].snapshot.payments[0][12],'Confirmed');
assert.deepEqual(events[3].snapshot.payments,[]);
assert.equal(events[4].snapshot.budget[0][10],'=1+1');
assert.deepEqual(events[6].snapshot.budget,[]);
const rows=new Map();
let attempts=0;
const options={spreadsheetId:'fixture',token:'fake',request:async (url,init)=>{
  assert.equal(init.method,'PUT');
  assert.match(url,/valueInputOption=RAW/);
  const {values}=JSON.parse(init.body);
  if(rows.has(url)) assert.deepEqual(rows.get(url),values);
  rows.set(url,values);
  if(++attempts===1) throw Error('Lost response');
  return {ok:true,json:async()=>({spreadsheetId:'fixture',updatedRows:1,
    updatedData:{values:attempts===2?[]:values}})};
}};
const retry=()=>exec('update private.financial_journal set next_try=now() where delivered_at is null');
await assert.rejects(deliverOne(db,options),/Lost response/);
await retry();
await assert.rejects(deliverOne(db,options),/verification failed/);
await retry();
for(let i=0;i<7;i++) assert.equal(await deliverOne(db,options),true);
assert.equal(await deliverOne(db,options),false);
assert.equal(rows.size,7);
for(const [i,[row]] of [...rows.values()].entries()){
  assert.deepEqual(JSON.parse(Buffer.from(row.slice(3).join(''),'base64').toString()),events[i].snapshot);
}
const agency=await write({op:'payment.create',payer:'B',agency:'Fixture',cents:1});
await assert.rejects(write({...agency,op:'payment.confirm',confirmed:true}),/recipient required/);
await assert.rejects(write({...p,schedule:'unrelated'}),/invalid installment/);
await assert.rejects(write({...p,schedule:'',recipient:'B'}),/invalid recipient/);
await exec(`
  insert into public.booking_plan_travelers(booking_plan_id,traveler_id)
    select p.id,v.id from public.booking_plans p join public.travelers v on v.trip_id=p.trip_id where v.name='B';
`);
await write({...p,schedule:'',recipient:'B'});
await assert.rejects(deliverOne(db,{...options, request:async()=>({ok:false,status:503})}),/503/);
assert.equal((await query('select * from private.financial_journal where delivered_at is null')).length,2);
await retry();
const stop=new AbortController();
let sends=0;
await runBackup(db,{signal:stop.signal,spreadsheetId:'fixture',getToken:async()=>'fake',
  onFailure:assert.fail,request:async (...args)=>{
    if (++sends===2) stop.abort();
    return options.request(...args);
  }});
assert.equal(sends,2);
assert.equal(await deliverOne(db,options),false);
if (process.argv.includes('--export-fixture')) {
  console.log(JSON.stringify([...rows.values()].map(([row])=>row)));
}
// Simulate exhausted grid capacity and an oversized snapshot without a real Sheet.
await exec('begin');
await write(b);
await assert.rejects(deliverOne(db,{...options,request:async()=>({ok:false,status:400})}),/Sheets HTTP 400/);
await exec(`update private.financial_journal set next_try=now(),
  snapshot=jsonb_build_object('payload',repeat('x',700000)) where delivered_at is null`);
const alerts=[];
const controller=new AbortController();
let calls=0;
await runBackup(db,{signal:controller.signal,spreadsheetId:'fixture',getToken:async()=>'fake',
  request:async()=>{calls++;throw Error('unexpected transport')},
  onFailure:message=>{alerts.push(message);controller.abort()}});
assert.equal(calls,0);
assert.deepEqual(alerts,['financial_backup_failed']);
assert.deepEqual(await query(`select attempts,lease is null as released,next_try>now() as deferred
  from private.financial_journal where delivered_at is null`),[{attempts:2,released:true,deferred:true}]);
await exec('rollback');
await db.close();
console.log('Financial primary and Sheets retry tests passed');
