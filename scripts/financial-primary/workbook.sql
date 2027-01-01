-- Single snapshot for the finalized rental and trip-wide Budget. Operator only.
with scope as (
  select t.id trip,r.id rental,r.legacy_id cabin
  from public.trips t join public.rentals r on r.trip_id=t.id
  where t.legacy_id='TRIP-2027-TN' and t.stage='finalized' and t.archived_at is null
    and r.legacy_id='CABIN-CAA970CF74' and r.active and r.archived_at is null
), people as (
  select v.id,v.legacy_id from public.travelers v join scope on v.trip_id=trip
  where v.archived_at is null
), plans as (
  select b.* from public.booking_plans b join scope on b.trip_id=trip and b.rental_id=rental
  where b.archived_at is null
)
select cabin,
  not exists (select from public.payments p
    where p.trip_id=trip and p.rental_id=rental and p.archived_at is null and (
      (p.schedule_id is not null and not exists (
        select from public.payment_schedules d where d.id=p.schedule_id and d.trip_id=trip
        and d.rental_id=rental and d.archived_at is null))
      or exists (select from unnest(array[p.paid_by_traveler_id,p.paid_to_traveler_id,
        p.confirmed_by_traveler_id]) u(id) where u.id is not null
        and not exists (select from people v where v.id=u.id and v.legacy_id<>'')))) as payment_links,
  (select jsonb_agg(jsonb_build_array(b.legacy_id,cabin,
    (select string_agg(coalesce(v.legacy_id,'!missing'),',' order by v.legacy_id)
      from public.booking_plan_travelers l left join people v on v.id=l.traveler_id
      where l.booking_plan_id=b.id),
    b.agency_name,b.booking_total_cents::text,b.notes,
    coalesce(b.source_created_at,b.created_at),coalesce(b.source_updated_at,b.updated_at),b.split_basis))
    from plans b) plans,
  coalesce((select jsonb_agg(jsonb_build_array(s.legacy_id,cabin,v.legacy_id,s.split_basis,
    s.source_total_cents::text,s.calculated_share_source::text,s.adjusted_share_cents::text,s.notes,
    coalesce(s.source_created_at,s.created_at),coalesce(s.source_updated_at,s.updated_at),
    s.calculated_share_cents::text,exists(select from plans b where b.id=s.booking_plan_id)))
    from public.payment_shares s left join people v on v.id=s.traveler_id
    where s.trip_id=trip and s.rental_id=rental and s.archived_at is null),'[]') shares,
  coalesce((select jsonb_agg(jsonb_build_array(d.legacy_id,cabin,d.label,d.due_date,d.amount_due_cents::text,
    case when d.expected_payer_traveler_id is not null then coalesce(p.legacy_id,'!missing') end,
    d.recipient_type,case when d.recipient_traveler_id is not null then coalesce(v.legacy_id,'!missing') end,
    d.recipient_name,d.notes,coalesce(d.source_created_at,d.created_at),coalesce(d.source_updated_at,d.updated_at)))
    from public.payment_schedules d left join people p on p.id=d.expected_payer_traveler_id
    left join people v on v.id=d.recipient_traveler_id
    where d.trip_id=trip and d.rental_id=rental and d.archived_at is null),'[]') schedule,
  public.payment_shadow_snapshot(trip,rental) payments,
  public.budget_shadow_snapshot(trip) budget
from scope;
