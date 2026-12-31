-- Old clients poll this endpoint during sign-in. Keep their reads harmless.
revoke execute on function private.claim_trip_invitations_for_user() from public, anon, authenticated, service_role;
create or replace function public.claim_trip_invitations()
returns table(trip_id uuid,role text,traveler_id uuid)
language sql security invoker set search_path='' as $$
 select null::uuid,null::text,null::uuid where false
$$;
create table private.portal_requests(
 id uuid primary key default gen_random_uuid(), trip uuid not null references public.trips,
 applicant uuid not null references auth.users, address text not null, display_name text not null,
 created timestamptz not null default now(), decided timestamptz, reviewer uuid references auth.users,
 invitation uuid unique references public.trip_invitations, profile uuid references public.travelers
);
alter table private.portal_requests enable row level security;
revoke all on private.portal_requests from public,anon,authenticated,service_role;
create index portal_request_lookup on private.portal_requests(trip,applicant,created);

create function private.portal_profile(op text,target uuid,detail text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 a uuid:=auth.uid(); mail text; tid uuid; host boolean; member boolean; pid uuid;
 contact text; recipient text; i public.trip_invitations; r private.portal_requests;
begin
 if op is null or op not in ('status','request','invite','approve','decline','accept','cancel') then raise exception 'unknown action';end if;
 select lower(trim(email)) into mail from auth.users where id=a and email_confirmed_at is not null
 and deleted_at is null and (banned_until is null or banned_until<now()) and lower(email)=lower(auth.jwt()->>'email');
 if nullif(mail,'') is null then raise exception 'verified account required';end if;
 select id into strict tid from public.trips where legacy_id='TRIP-2027-TN' and archived_at is null and stage<>'closed';
 if op<>'status' then perform 1 from public.trips where id=tid and archived_at is null and stage<>'closed' for update;
 if not found then raise exception 'trip unavailable';end if;end if;
 host:=private.is_trip_organizer(tid,a);
 member:=exists(select from public.trip_members where trip_id=tid and auth_user_id=a);
 if op='status' then
  if host then return jsonb_build_object('mode','host',
   'profiles',coalesce((select jsonb_agg(jsonb_build_object('id',v.id,'name',v.name,'email',nullif(trim(p.email),''),'invite',pending.id,'expired',pending.expires_at<=now()) order by v.name)
    from public.travelers v left join public.traveler_private p on p.traveler_id=v.id and p.trip_id=tid and p.archived_at is null
    left join public.trip_invitations pending on pending.traveler_id=v.id and pending.trip_id=tid and pending.archived_at is null and pending.claimed_at is null and pending.role='traveler'
    where v.trip_id=tid and v.active and v.archived_at is null and v.traveler_type='adult' and not exists(select from public.trip_members where trip_id=tid and traveler_id=v.id)),'[]'::jsonb),
   'requests',coalesce((select jsonb_agg(jsonb_build_object('id',x.id,'name',x.display_name,'email',x.address) order by x.created)
    from private.portal_requests x where x.trip=tid and x.decided is null and x.created>now()-interval '7 days'),'[]'::jsonb));end if;
  if member then return jsonb_build_object('mode','member');end if;
  return jsonb_build_object('mode','guest','invite',(select jsonb_build_object('id',j.id,'name',v.name,'expires',j.expires_at)
   from public.trip_invitations j join public.travelers v on v.id=j.traveler_id and v.trip_id=tid and v.active and v.archived_at is null and v.traveler_type='adult'
   where j.trip_id=tid and lower(j.email)=mail and j.archived_at is null and j.role='traveler' and j.claimed_at is null and j.expires_at>now()),
   'waiting',exists(select from private.portal_requests x where x.trip=tid and x.applicant=a and x.decided is null and x.created>now()-interval '7 days'));
 end if;
 if op in ('invite','approve','decline','cancel') then
  if not host then raise exception 'organizer required';end if;
  perform 1 from public.trip_members where trip_id=tid and auth_user_id=a and role in ('organizer','co_organizer') and active and archived_at is null for share;
  if not found then raise exception 'organizer required';end if;
 elsif member then raise exception 'existing membership';end if;
 if op='request' then
  if detail is null or length(trim(detail)) not between 1 and 80 or detail ~ '[[:cntrl:]]' or
   exists(select from private.portal_requests x where x.trip=tid and x.applicant=a and (x.created>now()-interval '1 day' or (x.decided is null and x.created>now()-interval '7 days')))
   then raise exception 'request unavailable';end if;
  insert into private.portal_requests(trip,applicant,address,display_name) values(tid,a,mail,trim(detail));
  return '{"ok":true}';
 end if;
 if op in ('decline','approve') then
  select * into strict r from private.portal_requests x where x.trip=tid and x.id=target and x.decided is null and x.created>now()-interval '7 days' for update;
  update private.portal_requests set decided=now(),reviewer=a where id=r.id;
  if op='decline' then return '{"ok":true}';end if;
  if not exists(select from auth.users where id=r.applicant and lower(email)=r.address and email_confirmed_at is not null and deleted_at is null) or exists(select from public.trip_members where trip_id=tid and auth_user_id=r.applicant) then raise exception 'request changed';end if;
  pid:=detail::uuid;
 elsif op in ('accept','cancel') then
  select * into strict i from public.trip_invitations where trip_id=tid and id=target and role='traveler' and archived_at is null and claimed_at is null and claimed_by is null for update;
  if op='cancel' then update public.trip_invitations set archived_at=now() where id=i.id;return '{"ok":true}';end if;
  if lower(i.email)<>mail or i.expires_at is null or i.expires_at<=clock_timestamp() then raise exception 'invitation unavailable';end if;
  pid:=i.traveler_id;
 else pid:=target;end if;
 perform 1 from public.travelers where id=pid and trip_id=tid and active and traveler_type='adult' and archived_at is null for share;
 if not found or exists(select from public.trip_members where trip_id=tid and traveler_id=pid) then raise exception 'profile unavailable';end if;
 select nullif(lower(trim(email)),'') into contact from public.traveler_private where traveler_id=pid and trip_id=tid and archived_at is null for update;
 if not found then raise exception 'missing contact record';end if;
 recipient:=case op when 'approve' then r.address when 'accept' then mail else contact end;
 if recipient is null or exists(select from public.traveler_private where trip_id=tid and traveler_id<>pid and lower(trim(email))=recipient and archived_at is null) then raise exception 'contact conflict';end if;
 if op='accept' then
  select * into r from private.portal_requests where invitation=i.id;
  if found then
   if contact is not null or r.applicant<>a or r.trip<>tid or r.address<>mail or r.profile is distinct from pid or r.reviewer is distinct from i.invited_by or not private.is_trip_organizer(tid,r.reviewer) then raise exception 'approval changed';end if;
   update public.traveler_private set email=mail where traveler_id=pid and trip_id=tid;
  elsif contact is distinct from mail then raise exception 'email mismatch';end if;
  insert into public.trip_members(trip_id,auth_user_id,traveler_id,role) values(tid,a,pid,'traveler');
  update public.trip_invitations set claimed_at=now(),claimed_by=a where id=i.id;
  update private.portal_requests set decided=now() where trip=tid and applicant=a and decided is null;
 else
  if op='approve' and contact is not null then raise exception 'profile has contact';end if;
  if exists(select from public.trip_invitations where trip_id=tid and archived_at is null and (traveler_id=pid or lower(email)=recipient) and (role<>'traveler' or claimed_at is not null or expires_at is null or expires_at>now())) then raise exception 'invitation exists';end if;
  update public.trip_invitations set archived_at=now() where trip_id=tid and archived_at is null and role='traveler' and expires_at<=now() and claimed_at is null and (traveler_id=pid or lower(email)=recipient);
  insert into public.trip_invitations(trip_id,traveler_id,email,role,invited_by,expires_at) values(tid,pid,recipient,'traveler',a,now()+interval '7 days') returning * into i;
  if op='approve' then update private.portal_requests set invitation=i.id,profile=pid where id=r.id;end if;
 end if;
 return '{"ok":true}';
end $$;
revoke all on function private.portal_profile(text,uuid,text) from public,anon,service_role;
grant execute on function private.portal_profile(text,uuid,text) to authenticated;
create function public.portal_profile(op text,target uuid default null,detail text default null)
returns jsonb language sql security invoker set search_path=''
begin atomic
 select private.portal_profile(op,target,detail);
end;
revoke all on function public.portal_profile(text,uuid,text) from public,anon,service_role;
grant execute on function public.portal_profile(text,uuid,text) to authenticated;
