create table pos_shared.drawer_events (
  shop_id uuid not null,
  counter_id uuid not null,
  request_key uuid not null,
  grant_id uuid not null,
  sequence integer not null check (sequence > 0),
  salesperson_id uuid not null references auth.users (id),
  kind text not null check (kind in ('expense', 'close')),
  business_date date not null,
  occurred_at timestamptz not null,
  synced_at timestamptz not null default clock_timestamp(),
  expense_paisa bigint check (expense_paisa > 0),
  intent jsonb not null,
  receipt jsonb not null,
  expected_paisa numeric,
  variance_paisa numeric,
  approved_at timestamptz,
  approved_by uuid references auth.users (id),
  approval_note text,
  primary key (shop_id, request_key),
  unique (grant_id, sequence),
  foreign key (shop_id, counter_id) references pos_shared.counters (shop_id, id),
  foreign key (grant_id, shop_id) references pos_shared.offline_grants (id, shop_id),
  check ((kind = 'expense') = (expense_paisa is not null)),
  check ((kind = 'close') = (expected_paisa is not null and variance_paisa is not null)),
  check ((approved_by is null) = (approved_at is null) and (approved_by is null) = (approval_note is null))
);
create unique index drawer_one_close_per_day on pos_shared.drawer_events (shop_id, counter_id, business_date) where kind = 'close';
create index drawer_events_day on pos_shared.drawer_events (shop_id, counter_id, business_date, kind);
alter table pos_shared.drawer_events enable row level security;
revoke all on pos_shared.drawer_events from public, anon, authenticated;

create function pos_shared.require_open_drawer(p_shop uuid, p_counter uuid, p_day date) returns void
language plpgsql stable set search_path = ''
as $$
begin
  if exists (select 1 from pos_shared.drawer_events
      where shop_id = p_shop and counter_id = p_counter and business_date = p_day and kind = 'close') then
    raise sqlstate 'PT409' using message = 'This drawer is closed for the business date.';
  end if;
end
$$;

create function pos_shared.enforce_checkout_drawer() returns trigger
language plpgsql set search_path = ''
as $$
begin
  perform pos_shared.require_open_drawer(new.shop_id, new.counter_id,
    coalesce(new.business_date, (new.prepared_at at time zone 'Asia/Karachi')::date));
  return new;
end
$$;
create trigger checkout_open_drawer before insert or update of committed_at on pos_shared.checkouts
for each row execute function pos_shared.enforce_checkout_drawer();

create function pos_shared.enforce_refund_drawer() returns trigger
language plpgsql set search_path = ''
as $$
declare
  counter uuid;
begin
  select counter_id into strict counter from pos_shared.offline_grants where id = new.grant_id;
  perform pos_shared.require_open_drawer(new.shop_id, counter, new.business_date);
  return new;
end
$$;
create trigger refund_open_drawer before insert on pos_shared.refunds
for each row execute function pos_shared.enforce_refund_drawer();

create function public.pos_shared_drawer_state(p_counter uuid, p_secret text) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  counter pos_shared.counters := pos_shared.require_counter(p_counter, p_secret);
  today date := (clock_timestamp() at time zone 'Asia/Karachi')::date;
  closing pos_shared.drawer_events;
begin
  select * into closing from pos_shared.drawer_events where shop_id = counter.shop_id and counter_id = counter.id
    and business_date = today and kind = 'close';
  return jsonb_build_object('businessDate', today, 'closed', found, 'approved', closing.approved_at is not null);
end
$$;

-- Cashiers record an actual expense or counted cash. Closing blocks new cash
-- activity that day immediately. Owner approval records a separate audit step.
create function public.pos_shared_upload_drawer_event(p_counter uuid, p_secret text, p_grant uuid,
  p_request_key uuid, p_sequence integer, p_occurred_ms bigint, p_kind text, p_details jsonb) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  counter pos_shared.counters := pos_shared.require_counter(p_counter, p_secret);
  grant_row pos_shared.offline_grants;
  existing pos_shared.drawer_events;
  at_time timestamptz;
  day date;
  amount bigint;
  opening bigint;
  counted bigint;
  expected numeric;
  description text := btrim(p_details->>'description');
  original jsonb := jsonb_build_object('occurredMs', p_occurred_ms, 'details', p_details);
  result jsonb;
begin
  select * into grant_row from pos_shared.offline_grants where id = p_grant and counter_id = counter.id and salesperson_id = auth.uid();
  if not found then raise sqlstate 'PT409' using message = 'The original offline allocation is unavailable.'; end if;
  select * into existing from pos_shared.drawer_events where shop_id = counter.shop_id and request_key = p_request_key;
  if found then
    if existing.grant_id <> p_grant or existing.sequence <> p_sequence or existing.kind is distinct from p_kind or existing.intent <> original then
      raise sqlstate 'PT409' using message = 'This drawer request already has a different outcome.';
    end if;
    return existing.receipt;
  end if;
  if p_request_key is null or p_sequence is distinct from grant_row.last_sequence + 1 or grant_row.sealed_at is not null
    or exists (select 1 from pos_shared.checkouts where counter_id = counter.id and committed_at is null and cancelled_at is null) then
    raise sqlstate 'PT409' using message = 'Reconcile the original cash activity in order.';
  end if;
  if p_occurred_ms is null or p_occurred_ms < floor(extract(epoch from grant_row.issued_at) * 1000)
    or p_occurred_ms >= floor(extract(epoch from grant_row.expires_at) * 1000)
    or p_occurred_ms > floor(extract(epoch from clock_timestamp()) * 1000)
    or p_occurred_ms < floor(extract(epoch from grant_row.last_sale_at) * 1000) then
    raise sqlstate 'PT409' using message = 'This event is outside the original offline allocation.';
  end if;
  at_time := to_timestamp(p_occurred_ms / 1000.0);
  day := (at_time at time zone 'Asia/Karachi')::date;
  perform pos_shared.require_open_drawer(counter.shop_id, counter.id, day);
  if jsonb_typeof(p_details) is distinct from 'object' or description is null or char_length(description) > 160 then
    raise sqlstate 'PT400' using message = 'Invalid drawer details.';
  end if;
  if p_kind = 'expense' then
    if description = '' or coalesce(p_details->>'amountPaisa', '') !~ '^[1-9][0-9]{0,13}$'
      or (p_details - array['description', 'amountPaisa']) <> '{}'::jsonb then
      raise sqlstate 'PT400' using message = 'Enter an expense description and amount.';
    end if;
    amount := (p_details->>'amountPaisa')::bigint;
  elsif p_kind = 'close' then
    if coalesce(p_details->>'openingPaisa', '') !~ '^(0|[1-9][0-9]{0,13}00)$'
      or coalesce(p_details->>'countedPaisa', '') !~ '^(0|[1-9][0-9]{0,13}00)$'
      or (p_details - array['description', 'openingPaisa', 'countedPaisa']) <> '{}'::jsonb then
      raise sqlstate 'PT400' using message = 'Enter opening and counted cash in whole rupees.';
    end if;
    opening := (p_details->>'openingPaisa')::bigint;
    counted := (p_details->>'countedPaisa')::bigint;
    expected := opening
      + (select coalesce(sum(p.received_paisa), 0) from pos_shared.checkouts c join pos_shared.sale_payments p using (shop_id, request_key)
         where c.shop_id = counter.shop_id and c.counter_id = counter.id and c.business_date = day)
      - (select coalesce(sum(r.total_paisa), 0) from pos_shared.refunds r join pos_shared.offline_grants g on g.id = r.grant_id
         where r.shop_id = counter.shop_id and g.counter_id = counter.id and r.business_date = day)
      - (select coalesce(sum(expense_paisa), 0) from pos_shared.drawer_events
         where shop_id = counter.shop_id and counter_id = counter.id and business_date = day and kind = 'expense');
  else
    raise sqlstate 'PT400' using message = 'Invalid drawer action.';
  end if;
  result := jsonb_build_object('id', p_request_key, 'kind', p_kind, 'businessDate', day, 'details', p_details);
  insert into pos_shared.drawer_events (shop_id, counter_id, request_key, grant_id, sequence, salesperson_id, kind,
    business_date, occurred_at, expense_paisa, intent, receipt, expected_paisa, variance_paisa)
    values (counter.shop_id, counter.id, p_request_key, p_grant, p_sequence, auth.uid(), p_kind, day, at_time,
      amount, original, result, expected, counted - expected) on conflict do nothing;
  if not found then raise sqlstate 'PT409' using message = 'This drawer action already has a different outcome.'; end if;
  update pos_shared.offline_grants set last_sequence = p_sequence, last_sale_at = at_time where id = p_grant;
  return result;
end
$$;

create function public.pos_shared_admin_drawers(p_date date) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
begin
  return (select jsonb_build_object('expensesPaisa', coalesce(sum(e.expense_paisa), 0)::text,
    'expenses', (select coalesce(jsonb_agg(entry), '[]'::jsonb) from (
      select dc.label as counter, de.expense_paisa::text as amount, de.receipt #>> '{details,description}' as description
      from pos_shared.drawer_events de join pos_shared.counters dc on dc.id = de.counter_id
      where de.shop_id = owner.shop_id and de.business_date = p_date and de.kind = 'expense'
      order by de.occurred_at desc, de.request_key limit 100
    ) entry),
    'closings', coalesce(jsonb_agg(jsonb_build_object('id', e.request_key, 'counter', c.label, 'businessDate', e.business_date,
      'openingPaisa', e.receipt #>> '{details,openingPaisa}', 'countedPaisa', e.receipt #>> '{details,countedPaisa}',
      'note', e.receipt #>> '{details,description}', 'expectedPaisa', e.expected_paisa::text, 'variancePaisa', e.variance_paisa::text,
      'approved', e.approved_at is not null, 'approvalNote', e.approval_note) order by c.label) filter (where e.kind = 'close'), '[]'::jsonb))
    from pos_shared.drawer_events e join pos_shared.counters c on c.id = e.counter_id
    where e.shop_id = owner.shop_id and e.business_date = p_date);
end
$$;

create function public.pos_shared_approve_drawer(p_closing uuid, p_note text) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
  closing pos_shared.drawer_events;
  note text := btrim(coalesce(p_note, ''));
begin
  select * into closing from pos_shared.drawer_events where shop_id = owner.shop_id and request_key = p_closing and kind = 'close' for update;
  if not found then raise sqlstate 'PT409' using message = 'The drawer closing is unavailable.'; end if;
  if char_length(note) > 160 or (closing.variance_paisa <> 0 and note = '') then
    raise sqlstate 'PT400' using message = 'Enter the reason for the cash difference.';
  end if;
  if closing.approved_at is not null and closing.approval_note is distinct from note then
    raise sqlstate 'PT409' using message = 'This closing has already been approved.';
  end if;
  if closing.approved_at is null then
    update pos_shared.drawer_events set approved_at = clock_timestamp(), approved_by = auth.uid(), approval_note = note
      where shop_id = owner.shop_id and request_key = p_closing;
  end if;
  return jsonb_build_object('approved', true);
end
$$;

revoke all on function pos_shared.require_open_drawer(uuid, uuid, date), pos_shared.enforce_checkout_drawer(), pos_shared.enforce_refund_drawer(),
  public.pos_shared_drawer_state(uuid, text), public.pos_shared_upload_drawer_event(uuid, text, uuid, uuid, integer, bigint, text, jsonb),
  public.pos_shared_admin_drawers(date), public.pos_shared_approve_drawer(uuid, text) from public, anon, authenticated;
grant execute on function public.pos_shared_drawer_state(uuid, text),
  public.pos_shared_upload_drawer_event(uuid, text, uuid, uuid, integer, bigint, text, jsonb),
  public.pos_shared_admin_drawers(date), public.pos_shared_approve_drawer(uuid, text) to authenticated;
