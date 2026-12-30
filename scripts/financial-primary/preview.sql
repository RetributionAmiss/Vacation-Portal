-- Disposable database only. Deliberately outside migrations. No public RPC.
-- Trusted operator fixture only. Never accept these inputs from a portal client.
create table private.preview_selection (
  trip_id uuid primary key references public.trips(id),
  rental_id uuid not null references public.rentals(id),
  trip_version bigint not null,
  rental_version bigint not null
);
alter table private.preview_selection enable row level security;
revoke all on private.preview_selection from public,anon,authenticated;

create function private.bind_preview_selection(
  selected_id text, portal_stage text, voting_closed text,
  expected_trip_version bigint, expected_rental_version bigint
) returns void language plpgsql security invoker set search_path='' as $$
declare
  t public.trips;
  r public.rentals;
begin
  -- Match finalizedRentalFocusIdFromTrip_ in FinalizedRentalFocus.gs.
  if (coalesce(trim(portal_stage),'') <> 'Voting Closed'
      and lower(trim(coalesce(voting_closed,''))) <> 'yes')
      or trim(selected_id) is distinct from 'CABIN-CAA970CF74'
    then raise exception 'unverified selection'; end if;
  select * into strict t from public.trips where legacy_id='TRIP-2027-TN'
    and archived_at is null for update;
  select * into strict r from public.rentals where trip_id=t.id and legacy_id=trim(selected_id)
    and active and archived_at is null for share;
  if t.version is distinct from expected_trip_version or r.version is distinct from expected_rental_version
     or t.stage not in ('finalist_voting','finalized')
    then raise exception 'stale selection'; end if;
  perform 1 from public.booking_plans where trip_id=t.id and rental_id=r.id
    and archived_at is null for share;
  if not found then raise exception 'missing booking plan'; end if;
  if t.stage='finalist_voting' then
    update public.trips set stage='finalized' where id=t.id returning * into t;
  end if;
  insert into private.preview_selection values(t.id,r.id,t.version,r.version)
    on conflict(trip_id) do update set rental_id=excluded.rental_id,
      trip_version=excluded.trip_version,rental_version=excluded.rental_version;
end;
$$;
revoke all on function private.bind_preview_selection(text,text,text,bigint,bigint) from public,anon,authenticated;

create table private.financial_journal (
  seq bigint generated always as identity primary key,
  actor uuid not null,
  request_id uuid not null,
  command jsonb not null,
  result jsonb not null,
  snapshot jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  attempts integer not null default 0,
  next_try timestamptz not null default clock_timestamp(),
  lease uuid,
  delivered_at timestamptz,
  unique(actor,request_id)
);
alter table private.financial_journal enable row level security;
revoke all on private.financial_journal from public,anon,authenticated;
create index financial_pending on private.financial_journal(next_try,seq) where delivered_at is null;

create function private.preview_financial_write(req uuid, cmd jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  actor_id uuid := auth.uid();
  trip uuid;
  rental uuid;
  member public.trip_members;
  pay public.payments;
  budget public.budget_items;
  installment public.payment_schedules;
  previous private.financial_journal;
  op text := cmd->>'op';
  key_id text := cmd->>'id';
  expected bigint;
  cents bigint;
  organizer boolean;
  payer uuid;
  recipient uuid;
  destination text;
  payee text;
  stamp timestamptz;
  reply jsonb;
  allowed text[] := array['op','id','version'];
begin
  if actor_id is null or req is null or op is null or op not in
    ('payment.create','payment.edit','payment.delete','payment.confirm',
     'budget.create','budget.edit','budget.delete') or octet_length(cmd::text)>16000
    then raise exception 'invalid request'; end if;

  -- Single finalized rental. Serialize journal snapshots and same-key retries.
  select id into strict trip from public.trips where legacy_id='TRIP-2027-TN'
    and archived_at is null and stage='finalized' for update;
  select id into strict rental from public.rentals where trip_id=trip
    and legacy_id='CABIN-CAA970CF74' and active and archived_at is null for share;
  perform 1 from private.preview_selection b
    join public.trips t on t.id=b.trip_id and t.version=b.trip_version
    join public.rentals r on r.id=b.rental_id and r.version=b.rental_version
    join public.booking_plans p on p.trip_id=t.id and p.rental_id=r.id and p.archived_at is null
    where b.trip_id=trip and b.rental_id=rental for share;
  if not found then raise exception 'selection requires verification'; end if;
  select * into member from public.trip_members where trip_id=trip
    and auth_user_id=actor_id and active and archived_at is null for share;
  if not found or member.role not in ('organizer','traveler') then raise exception 'membership required'; end if;
  organizer := member.role='organizer';
  if not organizer then
    perform 1 from public.travelers where trip_id=trip and id=member.traveler_id
      and active and archived_at is null for share;
    if not found then raise exception 'linked traveler required'; end if;
  end if;
  select * into previous from private.financial_journal where actor=actor_id and request_id=req;
  if found then
    if previous.command<>cmd then raise exception 'request conflict'; end if;
    return previous.result;
  end if;

  if op like '%.create' then
    if cmd ?| array['id','version'] then raise exception 'server assigns id'; end if;
    key_id := (case when op='payment.create' then 'PAY-' else 'BUDGET-' end)||upper(replace(gen_random_uuid()::text,'-',''));
  else
    expected := (cmd->>'version')::bigint;
    if expected is null or key_id is null then raise exception 'version and id required'; end if;
  end if;
  if op like '%.create' or op like '%.edit' then
    if jsonb_typeof(cmd->'cents') is distinct from 'number'
      or cmd->>'cents' !~ '^[0-9]{1,16}$' then raise exception 'integer cents required'; end if;
    cents := (cmd->>'cents')::bigint;
    if cents>9007199254740991 or (cents=0 and op like 'payment.%') then raise exception 'invalid amount'; end if;
    allowed := allowed || array['cents','notes','date'];
    if op like 'budget.%' then
      allowed := allowed || array['category','description','paidBy','splitMethod','splitBetween','due','status','include'];
    else
      allowed := allowed || array['payer','schedule','recipient','agency'];
    end if;
  elsif op='payment.confirm' then
    allowed := array_append(allowed,'confirmed');
  end if;
  if cmd-allowed <> '{}'::jsonb or exists(
    select 1 from jsonb_each(cmd) f where f.key not in ('cents','version','confirmed','include')
    and jsonb_typeof(f.value)<>'string') then raise exception 'unsupported field'; end if;
  stamp := clock_timestamp();

  if op like 'budget.%' then
    if not organizer then raise exception 'organizer required'; end if;
    if op<>'budget.create' then
      select * into budget from public.budget_items where trip_id=trip and legacy_id=key_id
        and archived_at is null for update;
      if not found or budget.version<>expected then raise exception 'stale record'; end if;
    end if;
    if op='budget.delete' then
      update public.budget_items set archived_at=stamp where id=budget.id returning * into budget;
    else
      if nullif(trim(cmd->>'description'),'') is null or
        jsonb_typeof(cmd->'include') is distinct from 'boolean' then raise exception 'invalid budget'; end if;
      if op='budget.create' then
        insert into public.budget_items(trip_id,legacy_id,description,category,amount_cents,paid_by_text,
          split_method,legacy_date_text,split_between_text,due_date,status,notes,include_in_rental_split)
        values(trip,key_id,cmd->>'description',cmd->>'category',cents,cmd->>'paidBy',
          cmd->>'splitMethod',cmd->>'date',cmd->>'splitBetween',nullif(cmd->>'due','')::date,
          cmd->>'status',cmd->>'notes',(cmd->>'include')::boolean) returning * into budget;
      else
        update public.budget_items set description=cmd->>'description',category=cmd->>'category',
          amount_cents=cents,paid_by_text=cmd->>'paidBy',split_method=cmd->>'splitMethod',
          legacy_date_text=cmd->>'date',split_between_text=cmd->>'splitBetween',
          due_date=nullif(cmd->>'due','')::date,status=cmd->>'status',notes=cmd->>'notes',
          include_in_rental_split=(cmd->>'include')::boolean where id=budget.id returning * into budget;
      end if;
    end if;
    reply := jsonb_build_object('id',key_id,'version',budget.version);
  else
    if op<>'payment.create' then
      select * into pay from public.payments where trip_id=trip and rental_id=rental
        and legacy_id=key_id and archived_at is null for update;
      if not found or pay.version<>expected then raise exception 'stale record'; end if;
      if not organizer and op<>'payment.confirm' and pay.paid_by_traveler_id is distinct from member.traveler_id
        then raise exception 'payer required'; end if;
    end if;
    if op='payment.confirm' then
      if pay.paid_to_type is distinct from 'Traveler' or pay.paid_to_traveler_id is null
        or (not organizer and pay.paid_to_traveler_id<>member.traveler_id)
        or jsonb_typeof(cmd->'confirmed') is distinct from 'boolean'
        then raise exception 'recipient required'; end if;
      update public.payments set
        confirmation_status=case when (cmd->>'confirmed')::boolean then 'Confirmed' else 'Pending' end,
        confirmation_source=case when (cmd->>'confirmed')::boolean then
          case when organizer then 'Organizer' else 'Recipient' end end,
        confirmed_by_traveler_id=case when (cmd->>'confirmed')::boolean and not organizer then member.traveler_id end,
        confirmed_at=case when (cmd->>'confirmed')::boolean then stamp end,
        source_updated_at=stamp where id=pay.id returning * into pay;
    elsif op='payment.delete' then
      update public.payments set archived_at=stamp,source_updated_at=stamp where id=pay.id returning * into pay;
    else
      select id into payer from public.travelers where trip_id=trip and legacy_id=cmd->>'payer'
        and active and archived_at is null for share;
      if payer is null or (not organizer and payer<>member.traveler_id) then raise exception 'payer required'; end if;
      if nullif(cmd->>'schedule','') is not null then
        if cmd ?| array['recipient','agency'] then raise exception 'schedule fixes payee'; end if;
        select * into installment from public.payment_schedules where trip_id=trip and rental_id=rental
          and legacy_id=cmd->>'schedule' and archived_at is null for share;
        if not found or (not organizer and installment.expected_payer_traveler_id is not null
          and installment.expected_payer_traveler_id<>payer) then raise exception 'invalid installment'; end if;
        destination := installment.recipient_type;
        recipient := installment.recipient_traveler_id;
        payee := installment.recipient_name;
      elsif cmd ? 'recipient' then
        if cmd ? 'agency' then raise exception 'ambiguous payee'; end if;
        destination := 'Traveler';
        select v.id,v.name into recipient,payee from public.travelers v
          join public.booking_plan_travelers b on b.traveler_id=v.id
          join public.booking_plans p on p.id=b.booking_plan_id
          where v.trip_id=trip and p.trip_id=trip and p.rental_id=rental and p.archived_at is null
            and v.active and v.archived_at is null and v.legacy_id=cmd->>'recipient' for share;
      else
        destination := 'Agency';
        payee := trim(cmd->>'agency');
      end if;
      if destination='Traveler' then
        perform 1 from public.travelers where id=recipient and trip_id=trip and active and archived_at is null for share;
        if not found or recipient=payer then raise exception 'invalid recipient'; end if;
      elsif destination is distinct from 'Agency' or recipient is not null or nullif(trim(payee),'') is null
        then raise exception 'invalid agency'; end if;
      if op='payment.create' then
        insert into public.payments(trip_id,rental_id,legacy_id,schedule_id,paid_by_traveler_id,
          paid_to_type,paid_to_traveler_id,paid_to_name,amount_cents,payment_date,notes,
          source_created_at,source_updated_at,confirmation_status)
        values(trip,rental,key_id,installment.id,payer,destination,recipient,payee,cents,
          nullif(cmd->>'date','')::date,cmd->>'notes',stamp,stamp,
          case when destination='Traveler' then 'Pending' end) returning * into pay;
      else
        -- A replacement must never inherit a receipt for a different amount or recipient.
        update public.payments set schedule_id=installment.id,paid_by_traveler_id=payer,
          paid_to_type=destination,paid_to_traveler_id=recipient,paid_to_name=payee,amount_cents=cents,
          payment_date=nullif(cmd->>'date','')::date,notes=cmd->>'notes',source_updated_at=stamp,
          confirmation_status=case when destination='Traveler' then 'Pending' end,
          confirmed_by_traveler_id=null,confirmation_source=null,confirmed_at=null
          where id=pay.id returning * into pay;
      end if;
    end if;
    reply := jsonb_build_object('id',key_id,'version',pay.version);
  end if;

  insert into private.financial_journal(actor,request_id,command,result,snapshot)
    values(actor_id,req,cmd,reply,jsonb_build_object('contract','financial-backup-v1',
      'trip','TRIP-2027-TN','rental','CABIN-CAA970CF74','op',op,'result',reply,
      'payments',public.payment_shadow_snapshot(trip,rental),
      'budget',public.budget_shadow_snapshot(trip)));
  return reply;
end;
$$;
revoke all on function private.preview_financial_write(uuid,jsonb) from public,anon,authenticated;
