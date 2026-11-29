-- Run inside BEGIN/ROLLBACK only. Fixtures must never be committed.
select set_config('request.jwt.claim.sub',(select auth_user_id::text from public.trip_members where active and archived_at is null and role='organizer' and trip_id=(select id from public.trips where legacy_id='TRIP-2027-TN') limit 1),true);
set local role authenticated;
do $$
declare t uuid;r uuid;c text;v text;rows jsonb;token jsonb;bad jsonb;ts text:='2026-08-30T21:25:04.861Z';
begin
select id into strict t from public.trips where legacy_id='TRIP-2027-TN';
select id,legacy_id into strict r,c from public.rentals where trip_id=t and legacy_id='CABIN-CAA970CF74';
select legacy_id into v from public.travelers where trip_id=t and archived_at is null limit 1;
rows:=jsonb_build_object('plans',jsonb_build_array(jsonb_build_array('BOOK-TEST',c,v,'Fixture','100','Adult','',ts,ts)),
'shares',jsonb_build_array(jsonb_build_array('SHARE-TEST',c,v,'Adult','100','1.005','101','',ts,ts)),
'schedule',jsonb_build_array(jsonb_build_array('DUE-TEST',c,'Fixture','2027-06-01','100',v,'Agency','','','','2026-08-30T21:25:04.861Z',ts)),
'payments',jsonb_build_array(jsonb_build_array('PAY-TEST',c,'DUE-TEST',v,'Agency','','','100','2027-06-01','',ts,ts,'','','','')));
token:=public.dependency_shadow_token(t,r);
bad:=jsonb_set(rows,'{payments,0,2}','"DUE-MISSING"');
begin
perform public.sync_dependency_shadow(t,c,now(),bad,token);
raise exception 'Expected missing installment refusal';
exception when others then if sqlerrm<>'PAYMENT_INSTALLMENT_MISSING' then raise;end if;end;
assert token=public.dependency_shadow_token(t,r),'Partial update escaped rollback';
perform public.sync_dependency_shadow(t,c,now(),rows,token);
assert exists(select 1 from public.payment_shares where legacy_id='SHARE-TEST' and calculated_share_cents=101 and calculated_share_source=1.005 and rental_id=r);
assert exists(select 1 from public.payments p join public.payment_schedules s on s.id=p.schedule_id where p.legacy_id='PAY-TEST' and s.legacy_id='DUE-TEST' and p.rental_id=r);
end;$$;
