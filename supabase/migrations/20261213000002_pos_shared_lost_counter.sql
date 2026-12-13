alter table pos_shared.offline_grants
  add column missing_at timestamptz,
  add column missing_by uuid references auth.users (id),
  add column missing_note text,
  add check ((missing_at is null) = (missing_by is null) and (missing_at is null) = (missing_note is null));

create table pos_shared.lost_counter_reconciliations (
  grant_id uuid primary key,
  shop_id uuid not null,
  owner_id uuid not null references auth.users (id),
  business_date date not null,
  recorded_at timestamptz not null,
  cash_difference_paisa bigint not null,
  reason text not null,
  intent jsonb not null,
  result jsonb not null,
  foreign key (grant_id, shop_id) references pos_shared.offline_grants (id, shop_id)
);
create table pos_shared.lost_counter_stock (
  grant_id uuid not null references pos_shared.lost_counter_reconciliations (grant_id),
  product_id uuid not null,
  returned bigint not null check (returned >= 0),
  missing bigint not null check (missing >= 0),
  stock_before bigint not null,
  stock_after bigint not null check (stock_after >= 0 and stock_before - stock_after = missing),
  primary key (grant_id, product_id),
  foreign key (grant_id, product_id) references pos_shared.offline_grant_lines (grant_id, product_id)
);
alter table pos_shared.lost_counter_reconciliations enable row level security;
alter table pos_shared.lost_counter_stock enable row level security;
revoke all on pos_shared.lost_counter_reconciliations, pos_shared.lost_counter_stock from public, anon, authenticated;

-- The original device may safely submit records up to final reconciliation,
-- but a reported device cannot renew its allowance or start online payments.
create function pos_shared.freeze_missing_allowance() returns trigger
language plpgsql set search_path = ''
as $$
begin
  if old.missing_at is not null then new.expires_at := old.expires_at; end if;
  return new;
end
$$;
create trigger freeze_missing_allowance before update of expires_at on pos_shared.offline_grants
for each row execute function pos_shared.freeze_missing_allowance();

create function pos_shared.block_missing_checkout() returns trigger
language plpgsql set search_path = ''
as $$
begin
  if not (new.intent ? 'offlineGrant') and exists (
    select 1 from pos_shared.offline_grants g where g.counter_id = new.counter_id
    and g.missing_at is not null and g.released_at is null
  ) then raise sqlstate 'PT409' using message = 'This counter was reported missing.'; end if;
  return new;
end
$$;
create trigger block_missing_checkout before insert on pos_shared.checkouts
for each row execute function pos_shared.block_missing_checkout();

create or replace function public.pos_shared_offline_inventory(p_counter uuid, p_secret text) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  counter pos_shared.counters := pos_shared.require_counter(p_counter, p_secret);
  grant_row pos_shared.offline_grants;
  at_time timestamptz := clock_timestamp();
begin
  select * into grant_row from pos_shared.offline_grants where counter_id = counter.id and released_at is null;
  if not found then return jsonb_build_object('grant', null); end if;
  if grant_row.salesperson_id <> auth.uid() then raise sqlstate 'PT409' using message = 'Ask the Owner to reconcile this allocation.'; end if;
  if grant_row.missing_at is null and grant_row.sealed_at is null and at_time < grant_row.expires_at then
    update pos_shared.offline_grants set expires_at = greatest(expires_at, at_time + interval '72 hours')
      where id = grant_row.id returning * into grant_row;
  end if;
  return jsonb_build_object('grant', jsonb_build_object('id', grant_row.id, 'shopName', grant_row.shop_name,
    'sellerId', grant_row.salesperson_id, 'sealed', grant_row.sealed_at is not null or grant_row.missing_at is not null, 'sequence', grant_row.last_sequence,
    'serverMs', floor(extract(epoch from at_time) * 1000)::bigint,
    'expiresMs', floor(extract(epoch from grant_row.expires_at) * 1000)::bigint,
    'items', (select jsonb_agg(display || jsonb_build_object('sellingPricePaisa', price::text,
      'allowance', (reserved - sold)::text) order by lower(display->>'name'), product_id)
      from pos_shared.offline_grant_lines where grant_id = grant_row.id)));
end
$$;

create function public.pos_shared_recovery_counters() returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare owner pos.memberships := pos.require_owner();
begin
  return coalesce((select jsonb_agg(jsonb_build_object('counterId', c.id, 'counter', c.label,
    'grantId', g.id, 'missing', g.missing_at is not null, 'expiresAt', g.expires_at,
    'canReconcile', g.missing_at is not null and g.expires_at <= now() and p.request_key is null,
    'sequence', g.last_sequence, 'pendingCheckout', p.request_key, 'reconciledAt', audit.recorded_at,
    'result', audit.result, 'reconciliationNote', audit.reason,
    'lines', (select jsonb_agg(jsonb_build_object('productId', l.product_id, 'name', l.display->>'name',
      'code', l.display->>'code', 'unaccounted', (l.reserved - l.sold)::text) order by l.display->>'name', l.product_id)
      from pos_shared.offline_grant_lines l where l.grant_id = g.id)) order by c.label, c.id)
    from pos_shared.counters c left join pos_shared.offline_grants g on g.counter_id = c.id and (g.released_at is null or exists (
      select 1 from pos_shared.lost_counter_reconciliations a where a.grant_id = g.id))
    left join pos_shared.lost_counter_reconciliations audit on audit.grant_id = g.id
    left join pos_shared.checkouts p on p.shop_id = c.shop_id and p.counter_id = c.id and p.committed_at is null and p.cancelled_at is null
    where c.shop_id = owner.shop_id and (c.revoked_at is null or audit.grant_id is not null)), '[]'::jsonb);
end
$$;

create function public.pos_shared_report_missing_counter(p_grant uuid, p_note text) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
  target uuid;
  note text := btrim(coalesce(p_note, ''));
begin
  if char_length(note) not between 1 and 160 then raise sqlstate 'PT400' using message = 'Describe why the counter is missing.'; end if;
  select counter_id into target from pos_shared.offline_grants where id = p_grant and shop_id = owner.shop_id;
  perform 1 from pos_shared.counters where id = target for update;
  update pos_shared.offline_grants set missing_at = coalesce(missing_at, clock_timestamp()),
    missing_by = coalesce(missing_by, auth.uid()), missing_note = coalesce(missing_note, note)
    where id = p_grant and shop_id = owner.shop_id and released_at is null and (missing_note is null or missing_note = note);
  if not found then raise sqlstate 'PT409' using message = 'The missing counter could not be reported.'; end if;
  return jsonb_build_object('reported', true);
end
$$;

create function public.pos_shared_reconcile_missing_counter(p_grant uuid, p_sequence integer, p_cash_difference text,
  p_note text, p_lines jsonb) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
  target uuid;
  grant_row pos_shared.offline_grants;
  saved pos_shared.lost_counter_reconciliations;
  note text := btrim(coalesce(p_note, ''));
  intent jsonb := jsonb_build_object('sequence', p_sequence, 'cash', p_cash_difference, 'note', note, 'lines', p_lines);
  item record;
  evidence jsonb;
  recovered bigint;
  remaining bigint;
  missing bigint;
  total_missing numeric := 0;
  reconciliation_result jsonb;
begin
  select counter_id into target from pos_shared.offline_grants where id = p_grant and shop_id = owner.shop_id;
  perform 1 from pos_shared.counters where id = target for update;
  select * into saved from pos_shared.lost_counter_reconciliations where grant_id = p_grant and shop_id = owner.shop_id;
  if found then
    if saved.intent <> intent then raise sqlstate 'PT409' using message = 'This lost counter was already reconciled.'; end if;
    return saved.result;
  end if;
  select * into grant_row from pos_shared.offline_grants where id = p_grant and shop_id = owner.shop_id and released_at is null;
  if not found or grant_row.missing_at is null or clock_timestamp() < grant_row.expires_at
    or grant_row.last_sequence is distinct from p_sequence or exists (select 1 from pos_shared.checkouts
      where counter_id = target and committed_at is null and cancelled_at is null) then
    raise sqlstate 'PT409' using message = 'Wait for the allowance to expire and reconcile any open checkout before final review.';
  end if;
  if char_length(note) not between 1 and 160 or coalesce(p_cash_difference, '') !~ '^(0|-?[1-9][0-9]{0,13})$'
    or jsonb_typeof(p_lines) is distinct from 'object' then
    raise sqlstate 'PT400' using message = 'Enter the verified cash difference and stock count.';
  end if;
  if (select count(*) from jsonb_object_keys(p_lines)) <> (select count(*) from pos_shared.offline_grant_lines where grant_id = p_grant) then
    raise sqlstate 'PT400' using message = 'Count each originally allocated product.';
  end if;
  -- Deferred input checks roll back this audit record and every stock update together.
  insert into pos_shared.lost_counter_reconciliations (grant_id, shop_id, owner_id, business_date, recorded_at,
    cash_difference_paisa, reason, intent, result)
    values (p_grant, owner.shop_id, auth.uid(), (clock_timestamp() at time zone 'Asia/Karachi')::date,
      clock_timestamp(), p_cash_difference::bigint, note, intent, '{}'::jsonb);
  for item in select p.id, p.sellable_quantity, l.reserved, l.sold from pos_shared.offline_grant_lines l
    join pos_shared.products p on p.shop_id = l.shop_id and p.id = l.product_id
    where l.grant_id = p_grant order by p.id for update of p
  loop
    evidence := p_lines->(item.id::text);
    if jsonb_typeof(evidence) is distinct from 'string' or (evidence #>> '{}') !~ '^(0|[1-9][0-9]{0,11})$' then
      raise sqlstate 'PT400' using message = 'Enter the units physically recovered for each product.';
    end if;
    recovered := (evidence #>> '{}')::bigint;
    remaining := item.reserved - item.sold;
    if recovered > remaining then raise sqlstate 'PT400' using message = 'Recovered units exceed the outstanding allowance.'; end if;
    missing := remaining - recovered;
    update pos_shared.products set held_quantity = held_quantity - remaining, sellable_quantity = sellable_quantity - missing
      where shop_id = owner.shop_id and id = item.id;
    insert into pos_shared.lost_counter_stock values (p_grant, item.id, recovered, missing, item.sellable_quantity, item.sellable_quantity - missing);
    total_missing := total_missing + missing;
  end loop;
  update pos_shared.offline_grants set sealed_at = coalesce(sealed_at, clock_timestamp()), released_at = clock_timestamp() where id = p_grant;
  update pos_shared.counters set revoked_at = clock_timestamp() where id = target;
  reconciliation_result := jsonb_build_object('reconciled', true, 'missingUnits', total_missing::text, 'cashDifferencePaisa', p_cash_difference);
  update pos_shared.lost_counter_reconciliations set result = reconciliation_result
    where grant_id = p_grant;
  return reconciliation_result;
end
$$;

revoke all on function pos_shared.freeze_missing_allowance(), pos_shared.block_missing_checkout(),
  public.pos_shared_recovery_counters(), public.pos_shared_report_missing_counter(uuid, text),
  public.pos_shared_reconcile_missing_counter(uuid, integer, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.pos_shared_recovery_counters(), public.pos_shared_report_missing_counter(uuid, text),
  public.pos_shared_reconcile_missing_counter(uuid, integer, text, text, jsonb) to authenticated;
