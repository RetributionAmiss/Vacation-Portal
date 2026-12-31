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
  create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,deleted_at timestamptz,banned_until timestamptz);
  create function auth.uid() returns uuid language sql as $$
    select nullif(current_setting('test.uid',true),'')::uuid
  $$;
  create function auth.jwt() returns jsonb language sql as $$ select jsonb_build_object('email',current_setting('test.email',true)) $$;
  create function public.rls_auto_enable() returns void language sql as $$ select 1 $$;
`);
for (const file of readdirSync('supabase/migrations').sort().filter(x=>x.endsWith('.sql'))) {
  try {
    await exec(readFileSync('supabase/migrations/'+file,'utf8')
      .replace('create extension if not exists pgcrypto;', ''));
  } catch (err) { throw Error(file+': '+err.message); }
}
const [host,guest,other]=[randomUUID(),randomUUID(),randomUUID()];
await exec(`
insert into auth.users(id,email,email_confirmed_at) values ('${host}','host@example.org',now()),('${guest}','guest@example.org',now()),('${other}','other@example.org',now());
insert into public.trips(legacy_id,name) values('TRIP-2027-TN','Test');
insert into public.trip_members(trip_id,role,auth_user_id) select id,'organizer','${host}' from trips;
insert into public.travelers(trip_id,legacy_id,name,traveler_type) select id,k,k,'adult' from trips cross join unnest(array['Alpha','Beta']) k;
insert into public.traveler_private(trip_id,traveler_id,email) select trip_id,id,case when name='Alpha' then 'guest@example.org' end from travelers;`);
const login=(id,who)=>query("select set_config('test.uid',$1,false),set_config('test.email',$2,false)",[id,who+'@example.org']);
const call=async(op='status',target=null,detail=null)=>(await query('select public.portal_profile($1,$2,$3) r',[op,target,detail]))[0].r;
await exec('set role authenticated');
await login(host,'host');
const [one,two]=(await call()).profiles;
await call('invite',one.id);
await login(guest,'guest');
assert.equal((await query('select * from public.claim_trip_invitations()')).length,0);
const first=(await call()).invite;
await login(other,'other');
await assert.rejects(call('accept',first.id));
await assert.rejects(call('invite',two.id));
await call('request',null,'Beta');
await login(host,'host');
const request=(await call()).requests[0];
await call('approve',request.id,two.id);
await login(other,'other');
const second=(await call()).invite;
assert.ok(second);
await login(other,'guest');await assert.rejects(call('accept',second.id));
await login(other,'other');await call('accept',second.id);
await assert.rejects(call('accept',second.id));
await login(guest,'guest');await call('accept',first.id);
await exec('reset role');
assert.equal((await query("select count(*)::int n from trip_members where role='traveler'"))[0].n,2);
assert.equal((await query("select count(*)::int n from traveler_private where email='other@example.org'"))[0].n,1);
console.log('Explicit acceptance, approval, email matching, role checks and replay passed');
await db.close();
