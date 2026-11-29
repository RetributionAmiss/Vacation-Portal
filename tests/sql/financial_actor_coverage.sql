-- Read-only regression: a deliberately empty membership set must fail coverage.
do $$ declare passed boolean; begin
select current_actor_coverage_complete into strict passed from (select audit.* from public.trips t join public.rentals r on r.trip_id=t.id cross join lateral (with actors as (
 select expected_payer_traveler_id as id from public.payment_schedules where rental_id=r.id and trip_id=t.id and archived_at is null
 union select recipient_traveler_id from public.payment_schedules where rental_id=r.id and trip_id=t.id and archived_at is null
 union select paid_by_traveler_id from public.payments where rental_id=r.id and trip_id=t.id and archived_at is null
 union select paid_to_traveler_id from public.payments where rental_id=r.id and trip_id=t.id and archived_at is null
) select count(*) filter(where a.id is not null) as financial_actors,count(*) filter(where a.id is not null and m.id is null) as without_active_login,count(*) filter(where m.role='traveler') as linked_traveler_roles,
 (count(a.id)>0 and count(*) filter(where a.id is not null and m.id is null)=0) as current_actor_coverage_complete from actors a left join (select * from public.trip_members where false) m on m.trip_id=t.id and m.traveler_id=a.id and m.active and m.archived_at is null) audit where t.legacy_id='TRIP-2027-TN' and r.legacy_id='CABIN-CAA970CF74' and t.archived_at is null and r.archived_at is null) coverage;
if passed is distinct from false then raise exception 'Missing memberships passed financial readiness';end if;
end;$$;
