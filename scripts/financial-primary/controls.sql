-- Disposable cluster only. The test runner supplies private.preview_readiness.
-- Serialize both write families and handoffs on one row for this single trip.
create table private.preview_control (
  singleton boolean primary key default true check (singleton),
  authority text not null default 'sheets' check (authority in ('sheets','frozen','primary')),
  epoch bigint not null default 0
);
insert into private.preview_control default values;
alter table private.preview_control enable row level security;
revoke all on private.preview_control, private.preview_readiness from public,anon,authenticated,service_role;

-- Keep the raw mutation owner-only. The original two-argument entry no longer exists.
alter function private.preview_financial_write(uuid,jsonb) rename to preview_apply;
revoke all on function private.preview_apply(uuid,jsonb) from public,anon,authenticated,service_role;

create function private.preview_handoff(expected bigint, destination text, reconciled_seq bigint, backup_row text[])
returns bigint language plpgsql security invoker set search_path='' as $$
declare
  current_state private.preview_control;
  audit private.preview_readiness;
begin
  select * into strict current_state from private.preview_control for update;
  if expected is distinct from current_state.epoch then raise exception 'stale control'; end if;
  if destination='frozen' then
    -- Pausing must work even when accounts, selection or backup delivery have failed.
    if current_state.authority='frozen' then raise exception 'already frozen'; end if;
  elsif destination in ('primary','sheets') then
    if current_state.authority<>'frozen' then raise exception 'freeze first'; end if;
    perform 1 from public.trips where legacy_id='TRIP-2027-TN' for update;
    if exists(select from private.preview_sheet_requests where outcome is null)
      then raise exception 'unresolved Sheet request'; end if;
    if exists(select from private.preview_sheet_requests where backup_floor>=reconciled_seq)
      then raise exception 'fresh backup required'; end if;
    select * into strict audit from private.preview_readiness;
    if destination='primary' and (audit.financial_actors=0 or audit.missing_access<>0) then
      raise exception 'incomplete account coverage';
    end if;
    -- The operator attests to external workbook parity for this exact journal entry.
    if reconciled_seq is null or reconciled_seq is distinct from (select max(seq) from private.financial_journal)
       or audit.pending_backups<>0 or audit.backup_matches is not true or audit.active_plans<>1 then
      raise exception 'reconciliation required';
    end if;
    -- Rebuild the exact RAW A:Z row written by backup.mjs. PostgreSQL's
    -- base64 encoder wraps lines, while Node writes unwrapped chunks.
    if not exists (
      with encoded as (
        select seq::text as id,
          to_char(created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as stamp,
          replace(encode(convert_to(snapshot::text,'UTF8'),'base64'),chr(10),'') as body
        from private.financial_journal where seq=reconciled_seq and delivered_at is not null
      )
      select from encoded where length(body) between 1 and 920000
        and backup_row = array[id,stamp,((length(body)+39999)/40000)::text] ||
          array(select substr(body,pos,40000) from generate_series(1,length(body),40000) pos order by pos)
    ) then raise exception 'backup readback mismatch'; end if;
    if destination='primary' and not exists (
      select from private.preview_selection b join public.trips t on t.id=b.trip_id and t.version=b.trip_version
      join public.rentals r on r.id=b.rental_id and r.trip_id=t.id and r.version=b.rental_version
      where t.legacy_id='TRIP-2027-TN' and r.legacy_id='CABIN-CAA970CF74'
    ) then raise exception 'selection requires verification'; end if;
  else raise exception 'invalid destination';
  end if;
  update private.preview_control set authority=destination,epoch=epoch+1;
  return current_state.epoch+1;
end $$;
revoke all on function private.preview_handoff(bigint,text,bigint,text[]) from public,anon,authenticated,service_role;

create function private.preview_financial_write(expected bigint, req uuid, cmd jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  current_state private.preview_control;
  result jsonb;
begin
  select * into strict current_state from private.preview_control for update;
  if current_state.authority<>'primary' or expected is distinct from current_state.epoch then
    raise exception 'writes paused or stale epoch';
  end if;
  perform 1 from public.trips where legacy_id='TRIP-2027-TN' for update;
  perform 1 from auth.users where id=auth.uid() and email_confirmed_at is not null
    and deleted_at is null and (banned_until is null or banned_until<clock_timestamp()) for share;
  if not found then raise exception 'verified account required'; end if;
  if not exists (select from private.preview_readiness
    where financial_actors>0 and missing_access=0 and active_plans=1) then
    raise exception 'incomplete account coverage';
  end if;
  if exists(select from private.preview_sheet_requests where request_id=req)
    then raise exception 'request already handled by Sheets'; end if;
  result:=private.preview_apply(req,cmd);
  -- Include any new payer or recipient introduced by the command. A failed check
  -- rolls back the mutation, receipt and journal row as one transaction.
  if not exists (select from private.preview_readiness
    where financial_actors>0 and missing_access=0 and active_plans=1) then
    raise exception 'incomplete account coverage';
  end if;
  return result;
end $$;
revoke all on function private.preview_financial_write(bigint,uuid,jsonb) from public,anon,authenticated,service_role;
