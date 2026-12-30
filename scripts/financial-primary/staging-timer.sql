-- Isolated PR78 staging project only. No access for portal accounts.
create table private.pr78_timer (
  singleton boolean primary key default true check(singleton),
  fingerprint text not null check(fingerprint ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  last_poll timestamptz,
  last_ack timestamptz,
  last_failure timestamptz
);
alter table private.pr78_timer enable row level security;
revoke all on private.pr78_timer from public,anon,authenticated,service_role;
grant select,update(last_poll,last_ack,last_failure) on private.pr78_timer to service_role;

create function public.pr78_timer_step(worker_hash text, op text, item bigint default null, ticket uuid default null)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare j private.financial_journal; payload text;
begin
  perform 1 from private.pr78_timer where singleton and fingerprint=worker_hash
    and expires_at > clock_timestamp() for share;
  if not found then return '{"state":"unpaired"}'; end if;
  if op='claim' then
    update private.pr78_timer set last_poll=clock_timestamp() where singleton;
    with candidate as (
      select seq from private.financial_journal
      where seq>7 and delivered_at is null and next_try<=clock_timestamp()
      order by seq limit 1 for update skip locked
    )
    update private.financial_journal q set lease=gen_random_uuid(),attempts=attempts+1,
      next_try=clock_timestamp()+interval '3 minutes' from candidate c
      where q.seq=c.seq returning q.* into j;
    if not found then
      return jsonb_build_object('state','idle','pending',(select count(*) from private.financial_journal where delivered_at is null));
    end if;
    if (j.snapshot->>'contract') is distinct from 'financial-backup-v1'
      or (j.snapshot->>'trip') is distinct from 'TRIP-2027-TN'
      or (j.snapshot->>'rental') is distinct from 'CABIN-CAA970CF74'
      or (j.snapshot#>>'{payments,0,0}') is distinct from 'PAY-TEST'
      or (j.snapshot#>>'{budget,0,0}') is distinct from 'BUDGET-TEST'
      or jsonb_array_length(j.snapshot->'payments')<>1 or jsonb_array_length(j.snapshot->'budget')<>1
      then raise exception 'not a PR78 test snapshot'; end if;
    payload:=replace(encode(convert_to(j.snapshot::text,'UTF8'),'base64'),chr(10),'');
    return jsonb_build_object('state','claimed','id',j.seq::text,'lease',j.lease,
      'stamp',to_char(j.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'data',payload);
  elsif op in ('ack','release') and item>7 then
    update private.financial_journal set lease=null,
      delivered_at=case when op='ack' then clock_timestamp() end,
      next_try=clock_timestamp()+interval '1 minute'*power(2,least(attempts,6))
      where seq=item and lease=ticket and delivered_at is null and next_try>clock_timestamp();
    if not found then raise exception 'stale ticket'; end if;
    update private.pr78_timer set last_ack=case when op='ack' then clock_timestamp() else last_ack end,
      last_failure=case when op='release' then clock_timestamp() else last_failure end where singleton;
    return '{"state":"accepted"}';
  end if;
  raise exception 'unknown operation';
end $$;
revoke all on function public.pr78_timer_step(text,text,bigint,uuid) from public,anon,authenticated;
grant execute on function public.pr78_timer_step(text,text,bigint,uuid) to service_role;
