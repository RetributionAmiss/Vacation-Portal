-- Operator-only SELECT. Require exactly one row. No names, identifiers or amounts returned.
with scope as (
  select t.id trip, r.id rental
  from public.trips t join public.rentals r on r.trip_id=t.id
  where t.legacy_id='TRIP-2027-TN' and t.stage='finalized' and t.archived_at is null
    and r.legacy_id='CABIN-CAA970CF74' and r.active and r.archived_at is null
), actors as (
  select trip, expected_payer_traveler_id id from scope join public.payment_schedules on trip_id=trip and rental_id=rental where archived_at is null
  union select trip, recipient_traveler_id from scope join public.payment_schedules on trip_id=trip and rental_id=rental where archived_at is null
  union select trip, paid_by_traveler_id from scope join public.payments on trip_id=trip and rental_id=rental where archived_at is null
  union select trip, paid_to_traveler_id from scope join public.payments on trip_id=trip and rental_id=rental where archived_at is null
), coverage as (
  select a.trip,a.id,exists(
    select from public.trip_members m join public.travelers v on v.trip_id=m.trip_id and v.id=m.traveler_id
    join auth.users u on u.id=m.auth_user_id
    where m.trip_id=a.trip and v.id=a.id and v.active and v.archived_at is null
      and m.active and m.archived_at is null and m.role in ('organizer','traveler')
      and u.deleted_at is null and u.email_confirmed_at is not null
      and (u.banned_until is null or u.banned_until<now())
  ) linked from actors a where a.id is not null
), latest as (
  select snapshot from private.financial_journal where delivered_at is not null order by seq desc limit 1
)
select (select count(*) from coverage where trip=s.trip) financial_actors,
  (select count(*) from coverage where trip=s.trip and not linked) missing_access,
  (select count(*) from public.booking_plans where trip_id=trip and rental_id=rental and archived_at is null) active_plans,
  (select count(*) from private.financial_journal where delivered_at is null) pending_backups,
  coalesce((select snapshot from latest) =
 jsonb_build_object('contract','financial-backup-v2','trip','TRIP-2027-TN','rental','CABIN-CAA970CF74',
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
 'schedule',(select coalesce(jsonb_agg(to_jsonb(p) order by p.id),'[]'::jsonb) from public.payment_schedules p where p.trip_id=trip and p.rental_id=rental))
  ,false) backup_matches from scope s;
