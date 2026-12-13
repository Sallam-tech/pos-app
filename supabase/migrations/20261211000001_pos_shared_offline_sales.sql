-- Offline allowances share the inventory holds used by online checkout.
create table pos_shared.offline_grants (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null,
  counter_id uuid not null,
  salesperson_id uuid not null references auth.users (id),
  issued_by uuid not null references auth.users (id),
  shop_name text not null,
  issued_at timestamptz not null,
  expires_at timestamptz not null,
  last_sequence integer not null default 0,
  last_sale_at timestamptz,
  sealed_at timestamptz,
  released_at timestamptz,
  unique (id, shop_id),
  foreign key (shop_id, counter_id) references pos_shared.counters (shop_id, id),
  check (released_at is null or sealed_at is not null)
);
create unique index offline_one_grant_per_counter on pos_shared.offline_grants (counter_id) where released_at is null;

create table pos_shared.offline_grant_lines (
  grant_id uuid not null,
  shop_id uuid not null,
  product_id uuid not null,
  reserved bigint not null check (reserved between 1 and 999999999999),
  sold bigint not null default 0 check (sold between 0 and reserved),
  display jsonb not null,
  price bigint not null,
  cost bigint not null check (cost between 1 and price),
  primary key (grant_id, product_id),
  foreign key (grant_id, shop_id) references pos_shared.offline_grants (id, shop_id),
  foreign key (shop_id, product_id) references pos_shared.products (shop_id, id)
);
alter table pos_shared.offline_grants enable row level security;
alter table pos_shared.offline_grant_lines enable row level security;
revoke all on pos_shared.offline_grants, pos_shared.offline_grant_lines from public, anon, authenticated;

-- Do not strand an unreconciled counter, including one whose allowance has expired.
create function pos_shared.protect_offline_counter() returns trigger
language plpgsql set search_path = ''
as $$
begin
  if new.revoked_at is not null and old.revoked_at is null and
    exists (select 1 from pos_shared.offline_grants where counter_id = old.id and released_at is null) then
    raise sqlstate 'PT409' using message = 'Reconcile and release the offline stock before revoking this counter.';
  end if;
  return new;
end
$$;
create trigger protect_offline_counter before update of revoked_at on pos_shared.counters
for each row execute function pos_shared.protect_offline_counter();

-- The reservation freezes the cost basis until each reserved unit is sold or released.
create function pos_shared.protect_offline_cost() returns trigger
language plpgsql set search_path = ''
as $$
begin
  if new.purchase_cost_paisa <> old.purchase_cost_paisa and exists (
    select 1 from pos_shared.offline_grant_lines l join pos_shared.offline_grants g on g.id = l.grant_id
    where l.shop_id = old.shop_id and l.product_id = old.id and l.reserved > l.sold and g.released_at is null
  ) then
    raise sqlstate 'PT409' using message = 'Reconcile this product’s offline stock before changing its purchase cost.';
  end if;
  return new;
end
$$;
create trigger protect_offline_cost before update of purchase_cost_paisa on pos_shared.products
for each row execute function pos_shared.protect_offline_cost();

-- The Owner supplies product codes and allowances. Products lock in UUID order,
-- as in the online checkout. Repeating the current allocation is idempotent.
create function public.pos_shared_issue_offline_stock(p_counter uuid, p_lines jsonb) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
  grant_row pos_shared.offline_grants;
  seller uuid;
  row_value jsonb;
  codes text[] := '{}';
  code_value text;
  request_lines jsonb;
  product record;
  matched int := 0;
  at_time timestamptz;
begin
  if jsonb_typeof(p_lines) is distinct from 'array' then
    raise sqlstate 'PT400' using message = 'Enter product codes and quantities.';
  end if;
  if jsonb_array_length(p_lines) not between 1 and 500 then
    raise sqlstate 'PT400' using message = 'Enter between 1 and 500 products.';
  end if;
  for row_value in select value from jsonb_array_elements(p_lines) loop
    code_value := row_value->>'code';
    if jsonb_typeof(row_value) is distinct from 'object' or char_length(coalesce(code_value, '')) not between 1 and 32
      or coalesce(row_value->>'quantity', '') !~ '^[1-9][0-9]{0,11}$' or code_value = any(codes) then
      raise sqlstate 'PT400' using message = 'Enter one positive allowance per product.';
    end if;
    codes := array_append(codes, code_value);
  end loop;
  select jsonb_object_agg(value->>'code', value->>'quantity') into request_lines from jsonb_array_elements(p_lines);

  perform 1 from pos_shared.counters where id = p_counter and shop_id = owner.shop_id and revoked_at is null for update;
  if not found then raise sqlstate 'PT409' using message = 'This counter is unavailable.'; end if;
  select salesperson_id into seller from pos_shared.shops where shop_id = owner.shop_id and enabled for share;
  if not found then raise sqlstate 'PT409' using message = 'Shared sales are unavailable.'; end if;
  select * into grant_row from pos_shared.offline_grants where counter_id = p_counter and released_at is null;
  if found then
    if not exists (select 1 from pos_shared.offline_grant_lines where grant_id = grant_row.id having
      jsonb_object_agg(display->>'code', reserved::text) = request_lines) then
      raise sqlstate 'PT409' using message = 'This counter already has an offline allocation.';
    end if;
    return jsonb_build_object('id', grant_row.id);
  end if;
  at_time := clock_timestamp();
  insert into pos_shared.offline_grants (shop_id, counter_id, salesperson_id, issued_by, shop_name, issued_at, expires_at)
    select owner.shop_id, p_counter, seller, auth.uid(), name, at_time, at_time + interval '72 hours'
    from pos.shops where id = owner.shop_id returning * into grant_row;
  for product in select p.* from pos_shared.products p where shop_id = owner.shop_id and code = any(codes) order by id for update loop
    if not product.selling_active or product.selling_price_paisa % 100 <> 0 or product.selling_price_paisa < product.purchase_cost_paisa
      or product.sellable_quantity - product.held_quantity < (request_lines->>product.code)::bigint then
      raise sqlstate 'PT409' using message = 'A product is unavailable for the requested allocation.';
    end if;
    insert into pos_shared.offline_grant_lines (grant_id, shop_id, product_id, reserved, display, price, cost)
      values (grant_row.id, owner.shop_id, product.id, (request_lines->>product.code)::bigint,
        jsonb_build_object('id', product.id, 'code', product.code, 'name', product.name, 'unit', product.unit, 'sizeLabel', product.size_label),
        product.selling_price_paisa, product.purchase_cost_paisa);
    update pos_shared.products set held_quantity = held_quantity + (request_lines->>product.code)::bigint
      where shop_id = owner.shop_id and id = product.id;
    matched := matched + 1;
  end loop;
  if matched <> cardinality(codes) then raise sqlstate 'PT409' using message = 'A product code could not be found.'; end if;
  return jsonb_build_object('id', grant_row.id);
end
$$;

create function public.pos_shared_offline_allocations() returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
begin
  return coalesce((select jsonb_agg(jsonb_build_object('counterId', c.id, 'label', c.label,
    'grantId', g.id, 'sealed', g.sealed_at is not null, 'expired', g.expires_at <= now()) order by c.label, c.id)
    from pos_shared.counters c
    left join pos_shared.offline_grants g on g.counter_id = c.id and g.released_at is null
    where c.shop_id = owner.shop_id and c.revoked_at is null), '[]'::jsonb);
end
$$;

create function public.pos_shared_offline_inventory(p_counter uuid, p_secret text) returns jsonb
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
  if grant_row.sealed_at is null and at_time < grant_row.expires_at then
    update pos_shared.offline_grants set expires_at = greatest(expires_at, at_time + interval '72 hours')
      where id = grant_row.id returning * into grant_row;
  end if;
  return jsonb_build_object('grant', jsonb_build_object('id', grant_row.id, 'shopName', grant_row.shop_name,
    'sellerId', grant_row.salesperson_id, 'sealed', grant_row.sealed_at is not null, 'sequence', grant_row.last_sequence,
    'serverMs', floor(extract(epoch from at_time) * 1000)::bigint,
    'expiresMs', floor(extract(epoch from grant_row.expires_at) * 1000)::bigint,
    'items', (select jsonb_agg(display || jsonb_build_object('sellingPricePaisa', price::text,
      'allowance', (reserved - sold)::text) order by lower(display->>'name'), product_id)
      from pos_shared.offline_grant_lines where grant_id = grant_row.id)));
end
$$;

create function public.pos_shared_upload_offline_sale(p_counter uuid, p_secret text, p_grant uuid, p_request_key uuid,
  p_sequence integer, p_occurred_ms bigint, p_tender text, p_lines jsonb) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  counter pos_shared.counters := pos_shared.require_counter(p_counter, p_secret);
  grant_row pos_shared.offline_grants;
  checkout pos_shared.checkouts;
  intent jsonb := jsonb_build_object('offlineGrant', p_grant, 'sequence', p_sequence, 'occurredMs', p_occurred_ms,
    'tender', p_tender, 'lines', p_lines);
  row_value jsonb;
  item_id uuid;
  ids uuid[] := '{}';
  count_value bigint;
  item record;
  row_total numeric;
  total numeric := 0;
  total_cost numeric := 0;
  preview_lines jsonb := '[]';
  preview jsonb;
  occurred_at timestamptz;
  day date;
begin
  select * into grant_row from pos_shared.offline_grants where id = p_grant and counter_id = counter.id and salesperson_id = auth.uid();
  if not found then raise sqlstate 'PT409' using message = 'The original offline allocation is unavailable.'; end if;
  select * into checkout from pos_shared.checkouts where shop_id = counter.shop_id and request_key = p_request_key;
  if found then
    if checkout.counter_id <> counter.id or checkout.intent <> intent or checkout.committed_at is null then
      raise sqlstate 'PT409' using message = 'This sale key already has a different outcome.';
    end if;
    return pos_shared.checkout_result(checkout);
  end if;
  if p_request_key is null or p_sequence is distinct from grant_row.last_sequence + 1 or grant_row.sealed_at is not null
    or exists (select 1 from pos_shared.checkouts where counter_id = counter.id and committed_at is null and cancelled_at is null) then
    raise sqlstate 'PT409' using message = 'Reconcile the original cash activity in order.';
  end if;
  if p_occurred_ms is null or p_occurred_ms < floor(extract(epoch from grant_row.issued_at) * 1000)
    or p_occurred_ms >= floor(extract(epoch from grant_row.expires_at) * 1000)
    or p_occurred_ms > floor(extract(epoch from clock_timestamp()) * 1000)
    or p_occurred_ms < extract(epoch from grant_row.last_sale_at) * 1000 then
    raise sqlstate 'PT409' using message = 'The sale timestamp is outside the original offline allowance.';
  end if;
  occurred_at := to_timestamp(p_occurred_ms / 1000.0);
  day := (occurred_at at time zone 'Asia/Karachi')::date;

  if jsonb_typeof(p_lines) is distinct from 'array' then raise sqlstate 'PT400' using message = 'Enter sale lines.'; end if;
  if jsonb_array_length(p_lines) not between 1 and 50 then raise sqlstate 'PT400' using message = 'Enter between 1 and 50 lines.'; end if;
  for row_value in select value from jsonb_array_elements(p_lines) loop
    if jsonb_typeof(row_value) is distinct from 'object' or
      coalesce(row_value->>'productId', '') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      or coalesce(row_value->>'quantity', '') !~ '^[1-9][0-9]{0,11}$' then
      raise sqlstate 'PT400' using message = 'Invalid offline product or quantity.';
    end if;
    item_id := (row_value->>'productId')::uuid;
    if item_id = any(ids) then raise sqlstate 'PT400' using message = 'Use one line per product.'; end if;
    ids := array_append(ids, item_id);
    count_value := (row_value->>'quantity')::bigint;
    select * into item from pos_shared.offline_grant_lines l where l.grant_id = p_grant and l.product_id = item_id;
    if not found or count_value > item.reserved - item.sold then
      raise sqlstate 'PT409' using message = 'The original offline allowance does not cover this sale.';
    end if;
    row_total := item.price::numeric * count_value;
    total := total + row_total;
    total_cost := total_cost + item.cost::numeric * count_value;
    preview_lines := preview_lines || jsonb_build_array((item.display - 'id') || jsonb_build_object(
      'productId', item_id, 'quantity', count_value::text, 'unitPricePaisa', item.price::text, 'discountPercent', '0',
      'unitPayablePaisa', item.price::text, 'totalPaisa', row_total::text));
    update pos_shared.offline_grant_lines l set sold = sold + count_value where grant_id = p_grant and l.product_id = item_id;
  end loop;
  if total > 9223372036854775807 then raise sqlstate 'PT400' using message = 'The sale amount exceeds the supported range.'; end if;
  preview := jsonb_build_object('shopName', grant_row.shop_name, 'policy', 'PKR_UNIT_HALF_UP_V1',
    'customerName', '', 'customerPhone', '', 'totalPaisa', total::text, 'lines', preview_lines);
  insert into pos_shared.checkouts (shop_id, request_key, counter_id, salesperson_id, intent, preview, total_paisa, cogs_paisa, prepared_at)
    values (counter.shop_id, p_request_key, counter.id, auth.uid(), intent, preview, total, total_cost, occurred_at)
    on conflict do nothing returning * into checkout;
  if not found then raise sqlstate 'PT409' using message = 'This sale key already has a different outcome.'; end if;
  insert into pos_shared.checkout_lines (shop_id, request_key, product_id, quantity, purchase_cost_paisa)
    select counter.shop_id, p_request_key, l.product_id, (row.value->>'quantity')::bigint, l.cost
    from jsonb_array_elements(p_lines) row(value)
    join pos_shared.offline_grant_lines l on l.grant_id = p_grant and l.product_id = (row.value->>'productId')::uuid;
  perform pos_shared.commit_checkout(checkout, p_tender, day);
  update pos_shared.checkouts set committed_at = occurred_at,
    receipt = jsonb_set(receipt, '{recordedAtMs}', to_jsonb(p_occurred_ms::text))
    where shop_id = counter.shop_id and request_key = p_request_key returning * into checkout;
  update pos_shared.offline_grants set last_sequence = p_sequence, last_sale_at = occurred_at where id = p_grant;
  return pos_shared.checkout_result(checkout);
end
$$;

create function public.pos_shared_seal_offline_stock(p_counter uuid, p_secret text, p_grant uuid, p_sequence integer) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  counter pos_shared.counters := pos_shared.require_counter(p_counter, p_secret);
begin
  update pos_shared.offline_grants set sealed_at = coalesce(sealed_at, clock_timestamp())
    where id = p_grant and counter_id = counter.id and salesperson_id = auth.uid() and last_sequence = p_sequence;
  if not found then raise sqlstate 'PT409' using message = 'Upload all offline sales before closing this allocation.'; end if;
  return jsonb_build_object('sealed', true);
end
$$;

create function public.pos_shared_release_offline_stock(p_counter uuid, p_grant uuid) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
  grant_row pos_shared.offline_grants;
  product record;
begin
  perform 1 from pos_shared.counters where shop_id = owner.shop_id and id = p_counter for update;
  if not found then raise sqlstate 'PT409' using message = 'The counter could not be found.'; end if;
  select * into grant_row from pos_shared.offline_grants where counter_id = p_counter and id = p_grant and sealed_at is not null;
  if not found then raise sqlstate 'PT409' using message = 'The counter must sync and close its offline allocation first.'; end if;
  if grant_row.released_at is null then
    for product in select p.id, l.reserved - l.sold as remaining from pos_shared.offline_grant_lines l
      join pos_shared.products p on p.shop_id = l.shop_id and p.id = l.product_id
      where l.grant_id = p_grant order by p.id for update of p
    loop
      update pos_shared.products set held_quantity = held_quantity - product.remaining where shop_id = owner.shop_id and id = product.id;
    end loop;
    update pos_shared.offline_grants set released_at = clock_timestamp() where id = p_grant;
  end if;
  return jsonb_build_object('released', true);
end
$$;

revoke all on function pos_shared.protect_offline_counter(), pos_shared.protect_offline_cost() from public, anon, authenticated;
revoke all on function
  public.pos_shared_issue_offline_stock(uuid, jsonb),
  public.pos_shared_offline_allocations(),
  public.pos_shared_offline_inventory(uuid, text),
  public.pos_shared_upload_offline_sale(uuid, text, uuid, uuid, integer, bigint, text, jsonb),
  public.pos_shared_seal_offline_stock(uuid, text, uuid, integer),
  public.pos_shared_release_offline_stock(uuid, uuid) from public, anon, authenticated;
grant execute on function
  public.pos_shared_issue_offline_stock(uuid, jsonb),
  public.pos_shared_offline_allocations(),
  public.pos_shared_offline_inventory(uuid, text),
  public.pos_shared_upload_offline_sale(uuid, text, uuid, uuid, integer, bigint, text, jsonb),
  public.pos_shared_seal_offline_stock(uuid, text, uuid, integer),
  public.pos_shared_release_offline_stock(uuid, uuid) to authenticated;
