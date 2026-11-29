alter table public.booking_plans add column source_created_at timestamptz, add column source_updated_at timestamptz;
alter table public.payment_shares add column source_created_at timestamptz, add column source_updated_at timestamptz;
alter table public.payment_schedules add column source_created_at timestamptz, add column source_updated_at timestamptz;
create function public.dependency_shadow_token(p_trip_id uuid,p_rental_id uuid) returns jsonb language sql stable security invoker set search_path='' as $$
select jsonb_build_array(
(select coalesce(jsonb_agg(jsonb_build_array(id,version) order by id),'[]') from public.booking_plans where trip_id=p_trip_id and rental_id=p_rental_id and archived_at is null),
(select coalesce(jsonb_agg(jsonb_build_array(id,version) order by id),'[]') from public.payment_shares where trip_id=p_trip_id and rental_id=p_rental_id and archived_at is null),
(select coalesce(jsonb_agg(jsonb_build_array(id,version) order by id),'[]') from public.payment_schedules where trip_id=p_trip_id and rental_id=p_rental_id and archived_at is null),
(select coalesce(jsonb_agg(jsonb_build_array(id,version) order by id),'[]') from public.payments where trip_id=p_trip_id and rental_id=p_rental_id and archived_at is null),
(select coalesce(jsonb_agg(jsonb_build_array(l.booking_plan_id,l.traveler_id) order by l.booking_plan_id,l.traveler_id),'[]') from public.booking_plan_travelers l join public.booking_plans b on b.id=l.booking_plan_id where b.trip_id=p_trip_id and b.rental_id=p_rental_id and b.archived_at is null)); $$;
create function public.sync_dependency_shadow(p_trip_id uuid,p_rental_legacy_id text,p_source_time timestamptz,p_rows jsonb,p_expected jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare rental uuid; plan uuid; j jsonb; ids uuid[]; traveler_ids jsonb; prev jsonb; prior_time timestamptz; result jsonb; scopes text[]:=array['plans','shares','schedule','payments'];
begin
if not exists(select 1 from public.trip_members m join public.trips t on t.id=m.trip_id where t.id=p_trip_id and t.legacy_id='TRIP-2027-TN' and t.archived_at is null and m.auth_user_id=auth.uid() and m.active and m.role='organizer' and m.archived_at is null) then raise exception 'ORGANIZER_REQUIRED' using errcode='42501';end if;
perform set_config('lock_timeout','3s',true);
lock table public.payments,public.payment_shadow_sync_state in share row exclusive mode;
lock table public.rentals,public.travelers in share mode;
lock table public.payment_schedules,public.booking_plans,public.booking_plan_travelers,public.payment_shares in share row exclusive mode;
select id into strict rental from public.rentals where trip_id=p_trip_id and legacy_id=p_rental_legacy_id and archived_at is null;
if public.dependency_shadow_token(p_trip_id,rental) is distinct from p_expected then raise exception 'DESTINATION_CHANGED';end if;
if jsonb_typeof(p_rows) is distinct from 'object' or not(p_rows ?& scopes) or (p_rows-scopes)<>'{}' then raise exception 'INCOMPLETE_SOURCE';end if;
if jsonb_array_length(p_rows->'plans')<>1 then raise exception 'SINGLE_PLAN_REQUIRED';end if;
select coalesce(jsonb_object_agg(legacy_id,id),'{}') into traveler_ids from public.travelers where trip_id=p_trip_id and archived_at is null and legacy_id is not null;
select source_time,source_rows into prior_time,prev from public.payment_shadow_sync_state where trip_id=p_trip_id and rental_id=rental;
if prior_time>=p_source_time then raise exception 'STALE_DEPENDENCY_SOURCE';end if;
if jsonb_typeof(p_rows->'plans')<>'array' or jsonb_array_length(p_rows->'plans')>2000 then raise exception 'INVALID_ROWS'; end if;
if exists(select 1 from jsonb_array_elements(p_rows->'plans') a group by a->>0 having count(*)>1) then raise exception 'DUPLICATE_ID';end if;
for j in select jsonb_array_elements(p_rows->'plans') loop
if jsonb_array_length(j)<>9 or exists(select 1 from jsonb_array_elements(j) f where jsonb_typeof(f)<>'string' or length(f#>>'{}')>10000) or j->>1<>p_rental_legacy_id or j->>0 !~ '^BOOK-[A-Z0-9]+$' then raise exception 'INVALID_ROW';end if;
if (j->>4) !~ '^[0-9]+$' or (j->>4)::numeric>9007199254740991 then raise exception 'INVALID_CENTS';end if;
insert into public.booking_plans as d(trip_id,rental_id,legacy_id,agency_name,booking_total_cents,split_basis,notes,source_created_at,source_updated_at,archived_at) values(p_trip_id,rental,(j->>0),(j->>3),(j->>4)::bigint,(j->>5),(j->>6),(j->>7)::timestamptz,(j->>8)::timestamptz,null::timestamptz) on conflict (rental_id) do update set legacy_id=excluded.legacy_id,agency_name=excluded.agency_name,booking_total_cents=excluded.booking_total_cents,split_basis=excluded.split_basis,notes=excluded.notes,source_created_at=excluded.source_created_at,source_updated_at=excluded.source_updated_at,archived_at=excluded.archived_at where d.trip_id=excluded.trip_id and d.rental_id=excluded.rental_id and row(d.legacy_id,d.agency_name,d.booking_total_cents,d.split_basis,d.notes,d.source_created_at,d.source_updated_at,d.archived_at) is distinct from row(excluded.legacy_id,excluded.agency_name,excluded.booking_total_cents,excluded.split_basis,excluded.notes,excluded.source_created_at,excluded.source_updated_at,excluded.archived_at);
select id into strict plan from public.booking_plans where trip_id=p_trip_id and rental_id=rental and legacy_id=j->>0 and archived_at is null;
select array_agg((traveler_ids->>v)::uuid) into ids from unnest(string_to_array(j->>2,',')) v;
if ids is null or array_position(ids,null) is not null or cardinality(ids)<>(select count(distinct v) from unnest(ids) v) then raise exception 'INVALID_BOOKING_TRAVELERS';end if;
delete from public.booking_plan_travelers where booking_plan_id=plan and not(traveler_id=any(ids));
insert into public.booking_plan_travelers(booking_plan_id,traveler_id) select plan,v from unnest(ids) v on conflict do nothing;
end loop;
if jsonb_typeof(p_rows->'shares')<>'array' or jsonb_array_length(p_rows->'shares')>2000 then raise exception 'INVALID_ROWS'; end if;
if exists(select 1 from jsonb_array_elements(p_rows->'shares') a group by a->>0 having count(*)>1) then raise exception 'DUPLICATE_ID';end if;
for j in select jsonb_array_elements(p_rows->'shares') loop
if jsonb_array_length(j)<>10 or exists(select 1 from jsonb_array_elements(j) f where jsonb_typeof(f)<>'string' or length(f#>>'{}')>10000) or j->>1<>p_rental_legacy_id or j->>0 !~ '^SHARE-[A-Z0-9]+$' then raise exception 'INVALID_ROW';end if;
if (j->>2)<>'' and not(traveler_ids ? (j->>2)) then raise exception 'MISSING_TRAVELER';end if;
if (j->>4) !~ '^[0-9]+$' or (j->>4)::numeric>9007199254740991 then raise exception 'INVALID_CENTS';end if;
if (j->>5) !~ '^[0-9]+([.][0-9]+)?$' then raise exception 'INVALID_SHARE';end if;
if (j->>6) !~ '^[0-9]+$' or (j->>6)::numeric>9007199254740991 then raise exception 'INVALID_CENTS';end if;
if exists(select 1 from jsonb_array_elements(p_rows->'shares') s where s->>2=j->>2 and s->>0<>j->>0) then raise exception 'DUPLICATE_TRAVELER_SHARE';end if;
insert into public.payment_shares as d(trip_id,rental_id,legacy_id,traveler_id,split_basis,source_total_cents,calculated_share_source,adjusted_share_cents,notes,source_created_at,source_updated_at,archived_at,booking_plan_id,calculated_share_cents) values(p_trip_id,rental,(j->>0),(traveler_ids->>(j->>2))::uuid,(j->>3),(j->>4)::bigint,(j->>5)::numeric,(j->>6)::bigint,(j->>7),(j->>8)::timestamptz,(j->>9)::timestamptz,null::timestamptz,plan,round((j->>5)::numeric*100)::bigint) on conflict (rental_id,traveler_id) do update set legacy_id=excluded.legacy_id,traveler_id=excluded.traveler_id,split_basis=excluded.split_basis,source_total_cents=excluded.source_total_cents,calculated_share_source=excluded.calculated_share_source,adjusted_share_cents=excluded.adjusted_share_cents,notes=excluded.notes,source_created_at=excluded.source_created_at,source_updated_at=excluded.source_updated_at,archived_at=excluded.archived_at,booking_plan_id=excluded.booking_plan_id,calculated_share_cents=excluded.calculated_share_cents where d.trip_id=excluded.trip_id and d.rental_id=excluded.rental_id and row(d.legacy_id,d.traveler_id,d.split_basis,d.source_total_cents,d.calculated_share_source,d.adjusted_share_cents,d.notes,d.source_created_at,d.source_updated_at,d.archived_at,d.booking_plan_id,d.calculated_share_cents) is distinct from row(excluded.legacy_id,excluded.traveler_id,excluded.split_basis,excluded.source_total_cents,excluded.calculated_share_source,excluded.adjusted_share_cents,excluded.notes,excluded.source_created_at,excluded.source_updated_at,excluded.archived_at,excluded.booking_plan_id,excluded.calculated_share_cents);
end loop;
if jsonb_typeof(p_rows->'schedule')<>'array' or jsonb_array_length(p_rows->'schedule')>2000 then raise exception 'INVALID_ROWS'; end if;
if exists(select 1 from jsonb_array_elements(p_rows->'schedule') a group by a->>0 having count(*)>1) then raise exception 'DUPLICATE_ID';end if;
for j in select jsonb_array_elements(p_rows->'schedule') loop
if jsonb_array_length(j)<>12 or exists(select 1 from jsonb_array_elements(j) f where jsonb_typeof(f)<>'string' or length(f#>>'{}')>10000) or j->>1<>p_rental_legacy_id or j->>0 !~ '^DUE-[A-Z0-9]+$' then raise exception 'INVALID_ROW';end if;
if (j->>4) !~ '^[0-9]+$' or (j->>4)::numeric>9007199254740991 then raise exception 'INVALID_CENTS';end if;
if (j->>5)<>'' and not(traveler_ids ? (j->>5)) then raise exception 'MISSING_TRAVELER';end if;
if (j->>7)<>'' and not(traveler_ids ? (j->>7)) then raise exception 'MISSING_TRAVELER';end if;
if exists(select 1 from public.payment_schedules where trip_id=p_trip_id and legacy_id=j->>0 and archived_at is null and rental_id<>rental) then raise exception 'SCHEDULE_RENTAL_MISMATCH';end if;
if j->>6 not in ('Agency','Traveler') or (j->>6='Traveler' and j->>7='') then raise exception 'INVALID_RECIPIENT';end if;
insert into public.payment_schedules as d(trip_id,rental_id,legacy_id,label,due_date,amount_due_cents,expected_payer_traveler_id,recipient_type,recipient_traveler_id,recipient_name,notes,source_created_at,source_updated_at,archived_at) values(p_trip_id,rental,(j->>0),(j->>2),nullif((j->>3),'')::date,(j->>4)::bigint,(traveler_ids->>(j->>5))::uuid,(j->>6),(traveler_ids->>(j->>7))::uuid,(j->>8),(j->>9),(j->>10)::timestamptz,(j->>11)::timestamptz,null::timestamptz) on conflict (trip_id,legacy_id) where legacy_id is not null and archived_at is null do update set legacy_id=excluded.legacy_id,label=excluded.label,due_date=excluded.due_date,amount_due_cents=excluded.amount_due_cents,expected_payer_traveler_id=excluded.expected_payer_traveler_id,recipient_type=excluded.recipient_type,recipient_traveler_id=excluded.recipient_traveler_id,recipient_name=excluded.recipient_name,notes=excluded.notes,source_created_at=excluded.source_created_at,source_updated_at=excluded.source_updated_at,archived_at=excluded.archived_at where d.trip_id=excluded.trip_id and d.rental_id=excluded.rental_id and row(d.legacy_id,d.label,d.due_date,d.amount_due_cents,d.expected_payer_traveler_id,d.recipient_type,d.recipient_traveler_id,d.recipient_name,d.notes,d.source_created_at,d.source_updated_at,d.archived_at) is distinct from row(excluded.legacy_id,excluded.label,excluded.due_date,excluded.amount_due_cents,excluded.expected_payer_traveler_id,excluded.recipient_type,excluded.recipient_traveler_id,excluded.recipient_name,excluded.notes,excluded.source_created_at,excluded.source_updated_at,excluded.archived_at);
end loop;
result:=public.sync_payment_shadow(p_trip_id,p_rental_legacy_id,p_source_time,p_rows->'payments',public.payment_shadow_snapshot(p_trip_id,rental));
if exists(select 1 from public.payments p join public.payment_schedules s on s.id=p.schedule_id where p.trip_id=p_trip_id and p.rental_id=rental and p.archived_at is null and not exists(select 1 from jsonb_array_elements(p_rows->'schedule') a where a->>0=s.legacy_id)) then raise exception 'INSTALLMENT_HAS_PAYMENTS';end if;
update public.payment_schedules d set archived_at=now() where d.trip_id=p_trip_id and d.rental_id=rental and d.archived_at is null and not exists(select 1 from jsonb_array_elements(p_rows->'schedule') a where a->>0=d.legacy_id);
update public.payment_shares d set archived_at=now() where d.trip_id=p_trip_id and d.rental_id=rental and d.archived_at is null and not exists(select 1 from jsonb_array_elements(p_rows->'shares') a where a->>0=d.legacy_id);
return result;end;$$;
revoke all on function public.dependency_shadow_token(uuid,uuid) from public,anon; grant execute on function public.dependency_shadow_token(uuid,uuid) to authenticated;
revoke all on function public.sync_dependency_shadow(uuid,text,timestamptz,jsonb,jsonb) from public,anon; grant execute on function public.sync_dependency_shadow(uuid,text,timestamptz,jsonb,jsonb) to authenticated;
