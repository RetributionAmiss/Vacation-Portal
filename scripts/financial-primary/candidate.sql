-- Review draft. Creates no trigger, timer or client-facing RPC.
create table private.financial_journal (
 seq bigint generated always as identity primary key,
 request_id uuid unique not null,
 snapshot jsonb not null,
 created_at timestamptz not null default clock_timestamp(),
 attempts integer not null default 0,
 next_try timestamptz not null default clock_timestamp(),
 lease uuid,
 delivered_at timestamptz
);
alter table private.financial_journal enable row level security;
revoke all on private.financial_journal from public,anon,authenticated,service_role;
revoke all on sequence private.financial_journal_seq_seq from public,anon,authenticated,service_role;
create index financial_pending on private.financial_journal(next_try,seq) where delivered_at is null;
create function private.queue_financial_backup(request_key uuid) returns bigint
language plpgsql security invoker set search_path='' as $$
declare trip uuid; rental uuid; n bigint; doc jsonb;
begin
 select id into strict trip from public.trips where legacy_id='TRIP-2027-TN' and archived_at is null and stage='finalized' for update;
 select id into strict rental from public.rentals where trip_id=trip and legacy_id='CABIN-CAA970CF74' and active and archived_at is null for share;
 select seq into n from private.financial_journal where request_id=request_key;
 if found then return n;end if;
 doc:=jsonb_build_object('contract','financial-backup-v2','trip','TRIP-2027-TN','rental','CABIN-CAA970CF74',
 'traveler_keys',(select coalesce(jsonb_object_agg(v.id,v.legacy_id),'{}'::jsonb)
    from public.travelers v where v.trip_id=trip and v.id in (
      select traveler_id from public.payment_shares where trip_id=trip and rental_id=rental
      union select traveler_id from public.booking_plan_travelers l join public.booking_plans b on b.id=l.booking_plan_id where b.trip_id=trip and b.rental_id=rental
      union select traveler_id from public.budget_item_travelers l join public.budget_items b on b.id=l.budget_item_id where b.trip_id=trip
      union select unnest(array[expected_payer_traveler_id,recipient_traveler_id]) from public.payment_schedules where trip_id=trip and rental_id=rental
      union select unnest(array[paid_by_traveler_id,paid_to_traveler_id,confirmed_by_traveler_id]) from public.payments where trip_id=trip and rental_id=rental)),
 'payments',public.payment_shadow_snapshot(trip,rental),'budget',public.budget_shadow_snapshot(trip),
 'payment_records',(select coalesce(jsonb_agg(to_jsonb(p) order by p.id),'[]'::jsonb) from public.payments p where p.trip_id=trip and p.rental_id=rental),
 'budget_records',(select coalesce(jsonb_agg(to_jsonb(b) order by b.id),'[]'::jsonb) from public.budget_items b where b.trip_id=trip),
 'plans',(select coalesce(jsonb_agg(to_jsonb(p) order by p.id),'[]'::jsonb) from public.booking_plans p where p.trip_id=trip and p.rental_id=rental),
 'shares',(select coalesce(jsonb_agg(to_jsonb(p) order by p.id),'[]'::jsonb) from public.payment_shares p where p.trip_id=trip and p.rental_id=rental),
 'booking_links',(select coalesce(jsonb_agg(to_jsonb(l) order by l.booking_plan_id,l.traveler_id),'[]'::jsonb) from public.booking_plan_travelers l join public.booking_plans p on p.id=l.booking_plan_id where p.trip_id=trip and p.rental_id=rental),
 'budget_links',(select coalesce(jsonb_agg(to_jsonb(l) order by l.budget_item_id,l.traveler_id),'[]'::jsonb) from public.budget_item_travelers l join public.budget_items b on b.id=l.budget_item_id where b.trip_id=trip),
 'schedule',(select coalesce(jsonb_agg(to_jsonb(p) order by p.id),'[]'::jsonb) from public.payment_schedules p where p.trip_id=trip and p.rental_id=rental));
 insert into private.financial_journal(request_id,snapshot) values(request_key,doc) returning seq into n;
 return n;
end $$;
revoke all on function private.queue_financial_backup(uuid) from public,anon,authenticated,service_role;
