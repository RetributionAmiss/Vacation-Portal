begin;
select set_config('app.test_uid',gen_random_uuid()::text,true);
insert into auth.users(id,email,email_confirmed_at) values(current_setting('app.test_uid')::uuid,current_setting('app.test_uid')||'@example.invalid',now());
insert into public.trip_invitations(trip_id,traveler_id,email,role,expires_at)
select t.id,v.id,current_setting('app.test_uid')||'@example.invalid','traveler',now()+interval '1 hour' from public.trips t join public.travelers v on v.trip_id=t.id where t.legacy_id='TRIP-2027-TN' and v.active and v.archived_at is null and not exists(select 1 from public.trip_members m where m.traveler_id=v.id) limit 1;
select set_config('request.jwt.claim.sub',current_setting('app.test_uid'),true),set_config('request.jwt.claims',jsonb_build_object('sub',current_setting('app.test_uid'),'email',current_setting('app.test_uid')||'@example.invalid','role','authenticated')::text,true);
set local role authenticated;
do $$begin if (select count(*) from public.claim_trip_invitations() where role='traveler' and traveler_id is not null)<>1 then raise exception 'Claim did not return traveler membership';end if; if exists(select 1 from public.claim_trip_invitations()) then raise exception 'Invitation was claimed twice';end if;end;$$;
rollback;