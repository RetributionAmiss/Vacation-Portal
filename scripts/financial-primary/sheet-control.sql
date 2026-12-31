-- Owner-only organizer rehearsal. No URL, credentials or live Apps Script calls.
create table private.preview_sheet_requests (
  request_id uuid primary key,
  actor uuid not null,
  epoch bigint not null,
  method text not null,
  payload jsonb not null,
  outcome text check(outcome in ('applied','absent')),
  backup_floor bigint
);
alter table private.preview_sheet_requests enable row level security;
revoke all on private.preview_sheet_requests from public,anon,authenticated,service_role;

create function private.preview_sheet_request(expected bigint,req uuid,operation text,body jsonb,decision text)
returns void language plpgsql security invoker set search_path='' as $$
declare
  control private.preview_control;
  prior private.preview_sheet_requests;
  actor_id uuid := auth.uid();
begin
  select * into strict control from private.preview_control for update;
  perform 1 from public.trips t join public.trip_members m on m.trip_id=t.id
    join auth.users u on u.id=m.auth_user_id
    where t.legacy_id='TRIP-2027-TN' and t.archived_at is null and t.stage='finalized'
      and m.role='organizer' and m.active and m.archived_at is null and m.auth_user_id=actor_id
      and u.deleted_at is null and u.email_confirmed_at is not null
      and (u.banned_until is null or u.banned_until<clock_timestamp()) for share;
  if not found then raise exception 'verified organizer required'; end if;

  if req is null or operation is null or jsonb_typeof(body) is distinct from 'object'
    or operation not in ('saveBookingPayment','deleteBookingPayment','setBookingPaymentConfirmation',
      'saveBookingPlan','savePaymentShares','savePaymentScheduleItem','deletePaymentScheduleItem',
      'generatePaymentInstallments','saveBudget','deletePlannerItem')
    or (operation='deletePlannerItem' and body->>'plannerName' is distinct from 'Budget')
    then raise exception 'unsupported Sheet operation'; end if;

  select * into prior from private.preview_sheet_requests where request_id=req;
  if decision is null then
    if control.authority<>'sheets' or expected is distinct from control.epoch
      then raise exception 'Sheets unavailable'; end if;
    if exists(select from private.preview_receipts where request_id=req)
       or prior.outcome is not null then raise exception 'request already handled'; end if;
    if prior.request_id is null then
      insert into private.preview_sheet_requests(request_id,actor,epoch,method,payload)
        values(req,actor_id,expected,operation,body);
      return;
    end if;
  end if;

  if prior.actor is distinct from actor_id or prior.epoch is distinct from expected
    or prior.method is distinct from operation or prior.payload is distinct from body
    then raise exception 'Sheet request conflict'; end if;
  if decision is null then raise exception 'unresolved Sheet request'; end if;
  if decision not in ('applied','absent') then raise exception 'invalid outcome'; end if;
  if prior.outcome is not null then
    if prior.outcome<>decision then raise exception 'Sheet resolution conflict'; end if;
    return;
  end if;

  -- A save can finish after the freeze. A backup taken before that finish
  -- cannot establish parity, even when the old mirror still matches it.
  update private.preview_sheet_requests set outcome=decision,
    backup_floor=case when decision='applied' then
      coalesce((select max(seq) from private.financial_journal),0) end
    where request_id=req;
end $$;
revoke all on function private.preview_sheet_request(bigint,uuid,text,jsonb,text)
  from public,anon,authenticated,service_role;
