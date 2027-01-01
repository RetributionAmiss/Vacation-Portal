import pg from 'pg';
import { readdirSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// The runner creates a fresh local cluster with a random password.
const config = {host:'127.0.0.1',port:55480,database:'postgres',user:'sandbox80',
  password:process.env.FIXTURE_PASSWORD, ssl:false, statement_timeout:10000};
assert.ok(config.password);
const db = new pg.Client(config);
await db.connect();
const exec = sql => db.query(sql);
const query = async (sql,args=[]) => (await db.query(sql,args)).rows;
await exec(`
  create role anon;
  create role authenticated;
  create role service_role;
  create schema auth;
  create table auth.users(id uuid primary key, email_confirmed_at timestamptz default now(),deleted_at timestamptz,banned_until timestamptz);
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
import { deliverOne, runBackup } from './backup.mjs';
await exec(readFileSync('scripts/financial-primary/candidate.sql','utf8'));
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
// Hold the first transaction open until a second backend actually blocks.
const rival = new pg.Client(config);
await rival.connect();
await rival.query("select set_config('test.uid',$1,false)",[alice]);
async function race(cmd, competing, sameKey) {
  const key=randomUUID();
  await exec('begin');
  const winner=await write(cmd,key);
  const pending=rival.query('select private.preview_financial_write($1,$2) result',
    [sameKey?key:randomUUID(),JSON.stringify(competing)])
    .then(r=>r.rows[0].result,e=>e.message);
  const until=Date.now()+4000;
  while (!(await query('select pg_backend_pid()=any(pg_blocking_pids($1)) blocked',[rival.processID]))[0].blocked){
    assert.ok(Date.now()<until,'second session did not wait on first');
    await new Promise(resolve=>setTimeout(resolve,15));
  }
  await exec('commit');
  return [winner,await pending,key];
}
const [first,retryResult,id]=await race(p,p,true);
assert.deepEqual(first,retryResult);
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
const [replacement,loser]=await race({...edit,...receipt},{...edit,...receipt,cents:901},false);
assert.match(loser,/stale record/);
await rival.end();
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
// Rehearse a complete restore using the bytes read back from the simulated sheet.
await exec('begin');
await exec(`
  update public.trip_members set active=true;
  insert into public.payment_shares(trip_id,rental_id,booking_plan_id,traveler_id,legacy_id,adjusted_share_cents)
    select p.trip_id,p.rental_id,p.id,l.traveler_id,'Share',12345 from public.booking_plans p
    join public.booking_plan_travelers l on p.id=l.booking_plan_id;
  insert into public.budget_items(trip_id,legacy_id,description,amount_cents)
    select trip_id,'Test','Fixture',321 from public.rentals;
  insert into public.budget_item_travelers(budget_item_id,traveler_id)
    select b.id,t.id from public.budget_items b join public.travelers t on b.trip_id=t.trip_id
    where t.name='B' and b.legacy_id='Test';
  insert into public.payments(trip_id,rental_id,schedule_id,legacy_id,paid_by_traveler_id,
    paid_to_traveler_id,amount_cents,confirmed_by_traveler_id,confirmed_at)
    select trip_id,rental_id,id,'Pay',expected_payer_traveler_id,recipient_traveler_id,12345,
    recipient_traveler_id,now() from public.payment_schedules;
`);
const enqueue=()=>query('select private.queue_financial_backup($1)',[randomUUID()]);
await enqueue();
assert.equal(await deliverOne(db,options),true);
const [last]=[...rows.values()].at(-1);
const payload=Buffer.from(last.slice(3).join(''),'base64').toString();
const audit=()=>query(readFileSync('scripts/financial-primary/readiness.sql','utf8')).then(r=>r[0]);
assert.deepEqual(await audit(),{financial_actors:'2',missing_access:'0',active_plans:'1',pending_backups:'0',backup_matches:true});
await exec("update auth.users set banned_until=now()+interval '1 day' where id='"+alice+"'");
assert.equal((await audit()).missing_access,'1');
const [projection]=await query(readFileSync('scripts/financial-primary/workbook.sql','utf8'));
assert.equal(projection.payment_links,true);
for(const [domain,width] of Object.entries({plans:9,shares:12,schedule:12,payments:16,budget:12})){
  assert.ok(projection[domain].length>0);
  assert.ok(projection[domain].every(row=>row.length===width));
}
const mapping={booking_plans:'plans',booking_plan_travelers:'booking_links',payment_shares:'shares',
  payment_schedules:'schedule',payments:'payment_records',budget_items:'budget_records',budget_item_travelers:'budget_links'};
for(const name of Object.keys(mapping).reverse()) await exec('delete from public.'+name);
assert.equal((await audit()).backup_matches,false);
for(const [name,field] of Object.entries(mapping)){
  assert.ok(JSON.parse(payload)[field].length);
  await query("insert into public."+name+" select * from jsonb_populate_recordset(null::public."+name+", $1::jsonb->'"+field+"')",[payload]);
}
assert.equal((await audit()).backup_matches,true);
await enqueue();
assert.equal((await audit()).pending_backups,'1');
await exec('rollback');
await exerciseControls();
await db.end();
console.log('Financial primary and Sheets retry tests passed');

async function exerciseControls(){
  // Install the same aggregate check used by the operator, without a second SQL copy.
  await exec('create view private.preview_readiness as '+readFileSync('scripts/financial-primary/readiness.sql','utf8'));
  await exec(readFileSync('scripts/financial-primary/controls.sql','utf8'));
  await exec(readFileSync('scripts/financial-primary/sheet-control.sql','utf8'));
  // Read the simulated worksheet by physical range, independent of journal contents.
  function readBackup(seq) {
    if(seq===null)return null;
    const n=BigInt(seq)+1n;
    for(const [url,values] of rows){
      const range=decodeURIComponent(new URL(url).pathname.split('/').pop());
      if(range==='FinancialBackup!A'+n+':Z'+n && values.length===1)return structuredClone(values[0]);
    }
    return null;
  }
  const move=async(epoch,state,seq=null,row=readBackup(seq))=>(await query(
    'select private.preview_handoff($1,$2,$3,$4) epoch',[epoch,state,seq,row]))[0].epoch;
  const send=(epoch,cmd,key=randomUUID(),client=db)=>client.query(
    'select private.preview_financial_write($1,$2,$3) result',[epoch,key,JSON.stringify(cmd)])
    .then(r=>r.rows[0].result);
  const latest=async()=>(await query('select max(seq) n from private.financial_journal'))[0].n;
  for(const role of ['anon','authenticated','service_role']){
    const [rights]=await query(`select has_table_privilege($1,'private.preview_control','UPDATE') change,
      has_function_privilege($1,'private.preview_handoff(bigint,text,bigint,text[])','EXECUTE') switch,
      has_function_privilege($1,'private.preview_financial_write(bigint,uuid,jsonb)','EXECUTE') submit,
      has_function_privilege($1,'private.preview_sheet_request(bigint,uuid,text,jsonb,text)','EXECUTE') sheet,
      has_table_privilege($1,'private.preview_sheet_requests','UPDATE') resolve,
      has_function_privilege($1,'private.preview_apply(uuid,jsonb)','EXECUTE') bypass`,[role]);
    assert.deepEqual(rights,{change:false,switch:false,submit:false,sheet:false,resolve:false,bypass:false});
  }
  await assert.rejects(send(0,b),/writes paused/);
  await assert.rejects(move(0,'primary',await latest()),/freeze first/);
  assert.equal(await move(0,'frozen'),'1');
  await assert.rejects(move(0,'primary'),/stale control/);
  const initial=await latest();
  await assert.rejects(move(1,'primary',initial),/coverage/);
  await exec('update public.trip_members set active=true');
  await assert.rejects(move(1,'primary'),/reconciliation/);
  const original=readBackup(initial);
  assert.ok(original?.length>=4);
  for(const bad of [null,[],original.slice(0,-1),[...original,'extra'],
      ...original.map((_,i)=>original.map((cell,j)=>i===j?cell+'x':cell))]){
    await assert.rejects(move(1,'primary',initial,bad),/backup readback mismatch/);
  }
  assert.equal(await move(1,'primary',initial),'2');
  await assert.rejects(send(null,b),/writes paused/);
  await login(alice);
  await assert.rejects(send(2,b),/organizer required/);
  await query("update auth.users set banned_until=now()+interval '1 day' where id=$1",[bob]);
  await assert.rejects(send(2,p),/coverage/);
  await exec('update auth.users set banned_until=null');
  const key=randomUUID(),payment=await send(2,p,key);
  assert.deepEqual(await send(2,p,key),payment);
  await login(owner);
  await query('update auth.users set email_confirmed_at=null where id=$1',[owner]);
  await assert.rejects(send(2,b),/verified account/);
  await exec('update auth.users set email_confirmed_at=now()');
  await exec("insert into public.travelers(trip_id,name,legacy_id) select id,'C','C' from public.trips where legacy_id='TRIP-2027-TN'");
  const totals=()=>query(`select (select count(*) from public.payments) payments,
    (select count(*) from private.preview_receipts) receipts,
    (select count(*) from private.financial_journal) backups`);
  const before=await totals();
  await assert.rejects(send(2,{op:'payment.create',payer:'C',agency:'Fixture',cents:10}),/coverage/);
  assert.deepEqual(await totals(),before);
  await send(2,b);
  const end=await latest();
  const waiter=new pg.Client(config);
  await waiter.connect();
  try {
    await waiter.query("select set_config('test.uid',$1,false)",[owner]);
    await exec('begin');
    assert.equal(await move(2,'frozen'),'3');
    const pending=assert.rejects(send(2,b,randomUUID(),waiter),/writes paused/);
    const until=Date.now()+4000;
    while(!(await query('select pg_backend_pid()=any(pg_blocking_pids($1)) blocked',[waiter.processID]))[0].blocked){
      assert.ok(Date.now()<until,'writer did not wait for freeze');
      await new Promise(resolve=>setTimeout(resolve,15));
    }
    await exec('commit');
    await pending;
  } finally {
    await exec('rollback');
    await waiter.end();
  }
  await assert.rejects(move(3,'sheets',end),/reconciliation/);
  while(await deliverOne(db,options)) { /* drain fixture only */ }
  await assert.rejects(move(3,'sheets',initial),/reconciliation/);
  await exec('begin');
  await exec("update public.budget_items set notes='changed outside the writer'");
  await assert.rejects(move(3,'sheets',end),/reconciliation/);
  await exec('rollback');
  await query("update auth.users set banned_until=now()+interval '1 day' where id=$1",[bob]);
  // Verify chunk boundaries and ordering with an oversized UTF-8 fixture.
  await exec('begin');
  try {
    await exec("update public.budget_items set notes=repeat('café',7500)");
    await enqueue();
    assert.equal(await deliverOne(db,options),true);
    const wide=await latest();
    const swapped=readBackup(wide);
    assert.ok(swapped.length>=5);
    [swapped[3],swapped[4]]=[swapped[4],swapped[3]];
    await exec('savepoint corrupted');
    await assert.rejects(move(3,'sheets',wide,swapped),/backup readback mismatch/);
    await exec('rollback to corrupted');
    assert.equal(await move(3,'sheets',wide),'4');
  } finally { await exec('rollback'); }
  await assert.rejects(move(3,'sheets',end,original),/backup readback mismatch/);
  assert.equal(await move(3,'sheets',end),'4');
  await exec('update auth.users set banned_until=null');
  await assert.rejects(send(4,b),/writes paused/);
  await move(4,'frozen');
  await move(5,'primary',end);
  await assert.rejects(send(2,p),/writes paused/);
  await login(alice);
  assert.deepEqual(await send(6,p,key),payment);
  assert.equal(await latest(),end);
  await exerciseSheetHandoff({move,send,latest});
  console.log('Default off, coverage, concurrent freeze, rollback and stale request tests passed');
}

async function exerciseSheetHandoff({move,send,latest}) {
  const {dispatchSheet,resolveSheet}=await import('./sheet-writer.mjs');
  const {runInNewContext}=await import('node:vm');
  const workbook=[];
  const sheet=runInNewContext(readFileSync('Budget.gs','utf8')+'\n saveBudget;',{
    savePlannerRecordFast_(tab,column,prefix,values){
      assert.deepEqual([tab,column,prefix],['Budget','Budget ID','BUDGET']);
      workbook.push({...values});
      return {ok:true};
    }
  });
  const req=randomUUID();
  const input={epoch:8,request:req,method:'saveBudget',values:{description:'Handoff',amount:17}};
  const start=await latest();
  await login(owner);
  const prior=randomUUID();
  await send(6,b,prior);
  while(await deliverOne(db,options)) { /* synthetic transport */ }
  const baseline=await latest();
  assert.notEqual(start,baseline);
  await move(6,'frozen');
  await move(7,'sheets',baseline);
  const second=new pg.Client(config);
  await second.connect();
  await second.query("select set_config('test.uid',$1,false)",[owner]);
  try {
    const dispatch=(data,fn=sheet)=>dispatchSheet(second,data,new Map([[data.method,fn]]));
    await assert.rejects(dispatch({...input,request:prior}),/already handled/);
    await assert.rejects(dispatch({...input,epoch:0}),/Sheets unavailable/);
    await assert.rejects(dispatch({...input,method:'deletePlannerItem',values:{plannerName:'Meals'}}),/unsupported/);
    await second.query("select set_config('test.uid',$1,false)",[alice]);
    await assert.rejects(dispatch(input),/organizer/);
    await second.query("select set_config('test.uid',$1,false)",[owner]);
    assert.equal(workbook.length,0);
    const cancelled={...input,request:randomUUID()};
    await assert.rejects(dispatch(cancelled,async()=>({ok:false})),/unverified Sheet/);
    await resolveSheet(second,cancelled,'absent');
    await assert.rejects(dispatch(cancelled),/already handled/);
    // Another connection freezes the portal during an external save. The
    // workbook commits, but the reply never reaches the coordinator.
    await assert.rejects(dispatch(input,async values=>{
      await assert.rejects(dispatch(input),/unresolved/);
      await assert.rejects(dispatch({...input,values:{amount:18}}),/conflict/);
      await move(8,'frozen');
      await assert.rejects(move(9,'primary',baseline),/unresolved/);
      sheet(values);
      throw Error('lost Sheet response');
    }),/lost Sheet response/);
    await assert.rejects(dispatch({...input,request:randomUUID()}),/Sheets unavailable/);
    await assert.rejects(move(9,'sheets',baseline),/unresolved/);
    await assert.rejects(resolveSheet(second,input,'unknown'),/invalid outcome/);
    await resolveSheet(second,input,'applied');
    await resolveSheet(second,input,'applied');
    await assert.rejects(resolveSheet(second,input,'absent'),/conflict/);
    await assert.rejects(move(9,'primary',baseline),/fresh backup/);
    assert.deepEqual(workbook,[input.values]);
    // Simulate the existing mirror after checking the persisted workbook row.
    await query(`insert into public.budget_items(trip_id,legacy_id,description,amount_cents)
      select trip_id,'Handoff',$1,$2 from public.rentals`,[workbook[0].description,workbook[0].amount*100]);
    await enqueue();
    const synced=await latest();
    await assert.rejects(move(9,'primary',synced),/reconciliation/);
    assert.equal(await deliverOne(db,options),true);
    await move(9,'primary',synced);
    await assert.rejects(send(10,b,req),/already handled/);
    for(const method of ['saveBookingPayment','deleteBookingPayment','setBookingPaymentConfirmation',
      'saveBookingPlan','savePaymentShares','savePaymentScheduleItem','deletePaymentScheduleItem',
      'generatePaymentInstallments','saveBudget','deletePlannerItem']){
      const values=method==='deletePlannerItem'?{plannerName:'Budget'}:{};
      await assert.rejects(dispatch({method,epoch:10,request:randomUUID(),values}),/Sheets unavailable/);
    }
    await move(10,'frozen');
    await move(11,'sheets',synced);
    await assert.rejects(dispatch({...input,epoch:12}),/already handled/);
    const clean={...input,epoch:12,request:randomUUID()};
    await dispatch(clean);
    assert.equal(workbook.length,2);
    await assert.rejects(dispatch(clean),/already handled/);
    assert.equal(workbook.length,2);
    console.log('Sheets freeze, ambiguous reply, cross-writer replay and backup barriers passed');
  } finally { await second.end(); }
}
