-- These RPCs use the hosted HTTPS API. A Salesperson needs both their account
-- and the per-counter secret. Owner enrollment uses the existing MFA membership.

create function pos_shared.require_counter(p_counter uuid, p_secret text) returns pos_shared.counters
language plpgsql volatile set search_path = ''
as $$
declare
  counter pos_shared.counters;
begin
  if auth.uid() is null or pos.jwt_is_anonymous()
    or p_counter is null or p_secret is null or p_secret !~ '^[0-9a-f]{64}$' then
    raise sqlstate 'PT403' using message = 'Counter sign-in required.';
  end if;

  select c.* into counter from pos_shared.counters c
  join pos_shared.shops s using (shop_id)
  where c.id = p_counter and c.revoked_at is null
    and c.secret_hash = sha256(decode(p_secret, 'hex'))
    and s.enabled and s.salesperson_id = auth.uid()
  for update of c for share of s;

  if not found then
    raise sqlstate 'PT403' using message = 'This counter or account is not connected.';
  end if;
  return counter;
end
$$;

create function public.pos_shared_setup_shop() returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
begin
  return (select jsonb_build_object('id', shop.id, 'name', shop.name, 'ready',
    exists (select 1 from pos_shared.shops s where s.shop_id = shop.id and s.enabled))
    from pos.shops shop where shop.id = owner.shop_id);
end
$$;

-- The installer generates the random secret locally and sends its digest here.
-- Retrying the exact enrollment does not rotate or re-enable any counter.
create function public.pos_shared_enroll_counter(p_counter uuid, p_label text, p_secret_hash text) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
  label text := btrim(coalesce(p_label, ''));
  counter pos_shared.counters;
begin
  if p_counter is null or char_length(label) not between 1 and 60 or label ~ '[[:cntrl:]]'
    or p_secret_hash is null or p_secret_hash !~ '^[0-9a-f]{64}$' then
    raise sqlstate 'PT400' using message = 'Invalid counter setup.';
  end if;
  perform 1 from pos_shared.shops where shop_id = owner.shop_id and enabled for share;
  if not found then
    raise sqlstate 'PT409' using message = 'This shop has not switched to shared sales.';
  end if;

  insert into pos_shared.counters (id, shop_id, label, secret_hash, enrolled_by)
    values (p_counter, owner.shop_id, label, decode(p_secret_hash, 'hex'), auth.uid())
    on conflict do nothing;
  select * into counter from pos_shared.counters where id = p_counter for update;
  if not found or counter.shop_id <> owner.shop_id or counter.revoked_at is not null
    or counter.secret_hash <> decode(p_secret_hash, 'hex') or counter.label <> label then
    raise sqlstate 'PT409' using message = 'This counter registration cannot be reused.';
  end if;
  return jsonb_build_object('id', counter.id, 'label', counter.label);
end
$$;

create function public.pos_shared_counters() returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
begin
  return coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'label', c.label,
    'revokedAt', c.revoked_at, 'pendingCheckout', p.request_key) order by c.enrolled_at, c.id)
    from pos_shared.counters c
    left join pos_shared.checkouts p on p.shop_id = c.shop_id and p.counter_id = c.id
      and p.committed_at is null and p.cancelled_at is null
    where c.shop_id = owner.shop_id), '[]'::jsonb);
end
$$;

create function public.pos_shared_revoke_counter(p_counter uuid) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
begin
  update pos_shared.counters set revoked_at = now()
    where shop_id = owner.shop_id and id = p_counter and revoked_at is null;
  -- An unsettled checkout still holds stock until its physical cash is reconciled.
  return jsonb_build_object('revoked', found);
end
$$;

create function public.pos_shared_catalog(p_counter uuid, p_secret text, p_query text) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  counter pos_shared.counters := pos_shared.require_counter(p_counter, p_secret);
  term text := lower(btrim(coalesce(p_query, '')));
begin
  if char_length(term) not between 1 and 120 then
    raise sqlstate 'PT400' using message = 'Enter a product name or code.';
  end if;
  return jsonb_build_object('items', coalesce((
    select jsonb_agg(jsonb_build_object('id', p.id, 'code', p.code, 'name', p.name,
      'unit', p.unit, 'sizeLabel', p.size_label, 'sellingPricePaisa', p.selling_price_paisa::text)
      order by lower(p.name), p.code, p.id)
    from (select * from pos_shared.products where shop_id = counter.shop_id and selling_active
      and selling_price_paisa % 100 = 0
      and strpos(lower(name || ' ' || code || ' ' || coalesce(size_label, '')), term) > 0
      order by lower(name), code, id limit 100) p), '[]'::jsonb));
end
$$;

create function pos_shared.checkout_result(p_checkout pos_shared.checkouts) returns jsonb
language sql stable set search_path = ''
as $$
  select case
    when p_checkout.committed_at is not null then jsonb_build_object('state', 'COMMITTED',
      'requestKey', p_checkout.request_key, 'receipt', p_checkout.receipt)
    when p_checkout.cancelled_at is not null then jsonb_build_object('state', 'CANCELLED',
      'requestKey', p_checkout.request_key)
    else jsonb_build_object('state', 'PREPARED', 'requestKey', p_checkout.request_key,
      'preview', p_checkout.preview)
  end
$$;

create function public.pos_shared_inspect_checkout(p_request_key uuid) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
  checkout pos_shared.checkouts;
begin
  select * into checkout from pos_shared.checkouts
    where shop_id = owner.shop_id and request_key = p_request_key;
  if not found then
    raise sqlstate 'PT404' using message = 'The original sale could not be found.';
  end if;
  return pos_shared.checkout_result(checkout) || jsonb_build_object('counterId', checkout.counter_id,
    'preparedOn', (checkout.prepared_at at time zone 'Asia/Karachi')::date);
end
$$;

create function public.pos_shared_checkout_status(p_counter uuid, p_secret text, p_request_key uuid default null) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  counter pos_shared.counters := pos_shared.require_counter(p_counter, p_secret);
  checkout pos_shared.checkouts;
begin
  select * into checkout from pos_shared.checkouts
    where shop_id = counter.shop_id and counter_id = counter.id
      and case when p_request_key is null then committed_at is null and cancelled_at is null
        else request_key = p_request_key end;
  if not found then
    return jsonb_build_object('state', 'UNKNOWN', 'requestKey', p_request_key);
  end if;
  return pos_shared.checkout_result(checkout);
end
$$;

create function public.pos_shared_prepare_checkout(p_counter uuid, p_secret text, p_request_key uuid, p_sale jsonb) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  counter pos_shared.counters := pos_shared.require_counter(p_counter, p_secret);
  checkout pos_shared.checkouts;
  line jsonb;
  product record;
  products_seen uuid[] := '{}';
  line_product_id uuid;
  line_count integer := 0;
  quantity bigint;
  unit_price bigint;
  discount integer;
  payable_unit bigint;
  charged numeric;
  cogs numeric;
  total bigint := 0;
  total_cogs bigint := 0;
  by_position jsonb := '{}'::jsonb;
  preview jsonb;
  shop_name text;
begin
  if p_request_key is null or jsonb_typeof(p_sale) is distinct from 'object' or pg_column_size(p_sale) > 32768 then
    raise sqlstate 'PT400' using message = 'Invalid sale.';
  end if;
  if (p_sale - array['lines', 'customerName', 'customerPhone']) <> '{}'::jsonb
    or jsonb_typeof(p_sale->'lines') is distinct from 'array'
    or jsonb_typeof(p_sale->'customerName') is distinct from 'string'
    or char_length(p_sale->>'customerName') > 120 or p_sale->>'customerName' ~ '[[:cntrl:]]'
    or jsonb_typeof(p_sale->'customerPhone') is distinct from 'string'
    or char_length(p_sale->>'customerPhone') > 40 or p_sale->>'customerPhone' ~ '[[:cntrl:]]' then
    raise sqlstate 'PT400' using message = 'Invalid sale.';
  end if;
  if jsonb_array_length(p_sale->'lines') not between 1 and 50 then
    raise sqlstate 'PT400' using message = 'Enter 1 to 50 sale lines.';
  end if;

  select * into checkout from pos_shared.checkouts
    where shop_id = counter.shop_id and request_key = p_request_key;
  if found then
    if checkout.counter_id <> counter.id or checkout.intent <> p_sale then
      raise sqlstate 'PT409' using message = 'This sale key has already been used.';
    end if;
    return pos_shared.checkout_result(checkout);
  end if;
  if exists (select 1 from pos_shared.checkouts where shop_id = counter.shop_id and counter_id = counter.id
    and committed_at is null and cancelled_at is null) then
    raise sqlstate 'PT409' using message = 'Finish checking the original sale first.';
  end if;

  for line in select value from jsonb_array_elements(p_sale->'lines') loop
    if jsonb_typeof(line) is distinct from 'object' then
      raise sqlstate 'PT400' using message = 'Invalid sale line.';
    end if;
    if (line - array['productId', 'quantity', 'unitPricePaisa', 'discountPercent']) <> '{}'::jsonb
      or jsonb_typeof(line->'productId') is distinct from 'string'
      or line->>'productId' !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      or jsonb_typeof(line->'quantity') is distinct from 'string' or line->>'quantity' !~ '^[1-9][0-9]{0,11}$'
      or jsonb_typeof(line->'unitPricePaisa') is distinct from 'string'
      or line->>'unitPricePaisa' !~ '^[1-9][0-9]{0,11}00$'
      or jsonb_typeof(line->'discountPercent') is distinct from 'string'
      or line->>'discountPercent' !~ '^(0|[1-9][0-9]?|100)$' then
      raise sqlstate 'PT400' using message = 'Invalid sale line.';
    end if;
    line_product_id := (line->>'productId')::uuid;
    if line_product_id = any(products_seen) then
      raise sqlstate 'PT400' using message = 'Use one line per product.';
    end if;
    products_seen := array_append(products_seen, line_product_id);
  end loop;

  -- All checkout transitions lock inventory in product ID order, regardless of cart order.
  for product in select p.*, items.line, items.position
    from jsonb_array_elements(p_sale->'lines') with ordinality as items(line, position)
    join pos_shared.products p on p.shop_id = counter.shop_id and p.id = (items.line->>'productId')::uuid
    order by p.id for update of p
  loop
    quantity := (product.line->>'quantity')::bigint;
    unit_price := (product.line->>'unitPricePaisa')::bigint;
    discount := (product.line->>'discountPercent')::integer;
    if not product.selling_active or quantity > product.sellable_quantity - product.held_quantity then
      raise sqlstate 'PT409' using message = 'A product is unavailable in the requested quantity.';
    end if;
    -- PKR_UNIT_HALF_UP_V1, the existing billing policy. Reject oversized totals before casting.
    payable_unit := ((unit_price / 100 * (100 - discount) + 50) / 100) * 100;
    charged := payable_unit::numeric * quantity;
    cogs := product.purchase_cost_paisa::numeric * quantity;
    if charged < cogs then
      raise sqlstate 'PT400' using message = 'This selling price or discount is unavailable.';
    end if;
    if unit_price::numeric * quantity > 9223372036854775807 or charged + total > 9223372036854775807 then
      raise sqlstate 'PT400' using message = 'The sale amount exceeds the supported range.';
    end if;
    total := total + charged::bigint;
    total_cogs := total_cogs + cogs::bigint;
    by_position := by_position || jsonb_build_object(product.position::text,
      jsonb_build_object('productId', product.id, 'code', product.code, 'name', product.name,
        'unit', product.unit, 'sizeLabel', product.size_label, 'quantity', quantity::text,
        'unitPricePaisa', unit_price::text, 'discountPercent', discount::text,
        'unitPayablePaisa', payable_unit::text, 'totalPaisa', charged::text));
    line_count := line_count + 1;
  end loop;
  if line_count <> cardinality(products_seen) then
    raise sqlstate 'PT409' using message = 'A product is unavailable.';
  end if;

  select name into shop_name from pos.shops where pos.shops.id = counter.shop_id;
  preview := jsonb_build_object('shopName', shop_name, 'policy', 'PKR_UNIT_HALF_UP_V1',
    'customerName', p_sale->>'customerName', 'customerPhone', p_sale->>'customerPhone', 'totalPaisa', total::text,
    'lines', (select jsonb_agg(value order by key::integer) from jsonb_each(by_position)));

  insert into pos_shared.checkouts (shop_id, request_key, counter_id, salesperson_id, intent, preview, total_paisa, cogs_paisa)
    values (counter.shop_id, p_request_key, counter.id, auth.uid(), p_sale, preview, total, total_cogs)
    on conflict (shop_id, request_key) do nothing returning * into checkout;
  if not found then
    raise sqlstate 'PT409' using message = 'This sale key has already been used.';
  end if;
  insert into pos_shared.checkout_lines (shop_id, request_key, product_id, quantity, purchase_cost_paisa)
    select counter.shop_id, p_request_key, p.id, (items.line->>'quantity')::bigint, p.purchase_cost_paisa
    from jsonb_array_elements(p_sale->'lines') as items(line)
    join pos_shared.products p on p.shop_id = counter.shop_id and p.id = (items.line->>'productId')::uuid;
  update pos_shared.products p set held_quantity = p.held_quantity + l.quantity
    from pos_shared.checkout_lines l where l.shop_id = counter.shop_id and l.request_key = p_request_key
      and p.shop_id = l.shop_id and p.id = l.product_id;

  return pos_shared.checkout_result(checkout);
end
$$;

-- Callers serialize against the counter first. This function owns the stock,
-- original receipt and payment writes in the same database transaction.
create function pos_shared.commit_checkout(p_checkout pos_shared.checkouts, p_tender text,
  p_paid_on date, p_recovery_reason text default null) returns jsonb
language plpgsql volatile set search_path = ''
as $$
declare
  checkout pos_shared.checkouts := p_checkout;
  tender bigint;
  product record;
  settled_at timestamptz := clock_timestamp();
  day date := coalesce(p_paid_on, (settled_at at time zone 'Asia/Karachi')::date);
  saved_receipt jsonb;
begin
  if p_tender is null or p_tender !~ '^[1-9][0-9]{0,16}00$' then
    raise sqlstate 'PT400' using message = 'Invalid cash amount.';
  end if;
  if p_tender::numeric > 9223372036854775807 then
    raise sqlstate 'PT400' using message = 'Invalid cash amount.';
  end if;
  tender := p_tender::bigint;
  if checkout.cancelled_at is not null then
    raise sqlstate 'PT409' using message = 'This sale was cancelled.';
  end if;
  if checkout.committed_at is not null then
    if checkout.receipt #>> '{payment,tenderedPaisa}' <> p_tender
      or p_paid_on is not null and checkout.business_date <> p_paid_on then
      raise sqlstate 'PT409' using message = 'This sale has different cash details on record.';
    end if;
    return pos_shared.checkout_result(checkout);
  end if;
  if tender < checkout.total_paisa then
    raise sqlstate 'PT400' using message = 'Cash received must cover the invoice.';
  end if;
  if p_recovery_reason is null and day <> (checkout.prepared_at at time zone 'Asia/Karachi')::date then
    raise sqlstate 'PT409' using message = 'Ask an Admin to verify when cash was received.';
  end if;
  if day < (checkout.prepared_at at time zone 'Asia/Karachi')::date
    or day > (settled_at at time zone 'Asia/Karachi')::date then
    raise sqlstate 'PT400' using message = 'The cash date is outside this sale’s date range.';
  end if;

  for product in select p.id, p.sellable_quantity, l.quantity
    from pos_shared.checkout_lines l join pos_shared.products p on p.shop_id = l.shop_id and p.id = l.product_id
    where l.shop_id = checkout.shop_id and l.request_key = checkout.request_key order by p.id for update of p
  loop
    update pos_shared.products set sellable_quantity = sellable_quantity - product.quantity,
      held_quantity = held_quantity - product.quantity
      where shop_id = checkout.shop_id and id = product.id;
    insert into pos_shared.stock_movements (shop_id, request_key, product_id, before_quantity, after_quantity)
      values (checkout.shop_id, checkout.request_key, product.id, product.sellable_quantity,
        product.sellable_quantity - product.quantity);
  end loop;

  insert into pos_shared.sale_payments (shop_id, request_key, tendered_paisa, change_paisa)
    values (checkout.shop_id, checkout.request_key, tender, tender - checkout.total_paisa);
  saved_receipt := checkout.preview || jsonb_build_object('id', checkout.request_key, 'number', checkout.request_key,
    'recordedAtMs', floor(extract(epoch from settled_at) * 1000)::bigint::text, 'businessDate', day,
    'payment', jsonb_build_object('tenderedPaisa', p_tender, 'changePaisa', (tender - checkout.total_paisa)::text,
      'receivedPaisa', checkout.total_paisa::text));
  update pos_shared.checkouts set committed_at = settled_at, receipt = saved_receipt, business_date = day,
    recovered_by = case when p_recovery_reason is not null then auth.uid() end,
    recovery_reason = p_recovery_reason
    where shop_id = checkout.shop_id and request_key = checkout.request_key returning * into checkout;
  return pos_shared.checkout_result(checkout);
end
$$;

create function public.pos_shared_commit_checkout(p_counter uuid, p_secret text, p_request_key uuid, p_tender text) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  counter pos_shared.counters := pos_shared.require_counter(p_counter, p_secret);
  checkout pos_shared.checkouts;
begin
  select * into checkout from pos_shared.checkouts
    where shop_id = counter.shop_id and counter_id = counter.id and request_key = p_request_key;
  if not found then
    raise sqlstate 'PT404' using message = 'The original sale could not be found.';
  end if;
  return pos_shared.commit_checkout(checkout, p_tender, null);
end
$$;

create function public.pos_shared_reconcile_checkout(p_request_key uuid, p_action text, p_reason text,
  p_tender text default null, p_paid_on date default null) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
  checkout pos_shared.checkouts;
  reason text := btrim(coalesce(p_reason, ''));
begin
  if char_length(reason) not between 1 and 200 or reason ~ '[[:cntrl:]]'
    or p_action is null or p_action not in ('CANCEL_NO_CASH', 'RECORD_CASH_RECEIVED')
    or (p_action = 'CANCEL_NO_CASH' and (p_tender is not null or p_paid_on is not null))
    or (p_action = 'RECORD_CASH_RECEIVED' and (p_tender is null or p_paid_on is null)) then
    raise sqlstate 'PT400' using message = 'Enter the verified outcome and evidence for the original sale.';
  end if;

  perform 1 from pos_shared.counters c join pos_shared.checkouts t on t.shop_id = c.shop_id and t.counter_id = c.id
    where t.shop_id = owner.shop_id and t.request_key = p_request_key for update of c;
  if not found then
    raise sqlstate 'PT404' using message = 'The original sale could not be found.';
  end if;
  select * into checkout from pos_shared.checkouts where shop_id = owner.shop_id and request_key = p_request_key;

  if p_action = 'RECORD_CASH_RECEIVED' then
    return pos_shared.commit_checkout(checkout, p_tender, p_paid_on, reason);
  end if;
  if checkout.committed_at is not null then
    raise sqlstate 'PT409' using message = 'This sale has already recorded payment.';
  end if;
  if checkout.cancelled_at is null then
    perform 1 from pos_shared.products p join pos_shared.checkout_lines l on l.shop_id = p.shop_id and l.product_id = p.id
      where l.shop_id = checkout.shop_id and l.request_key = checkout.request_key order by p.id for update of p;
    update pos_shared.products p set held_quantity = p.held_quantity - l.quantity
      from pos_shared.checkout_lines l where l.shop_id = checkout.shop_id and l.request_key = checkout.request_key
        and p.shop_id = l.shop_id and p.id = l.product_id;
    update pos_shared.checkouts set cancelled_at = clock_timestamp(), cancelled_by = auth.uid(), cancellation_reason = reason
      where shop_id = checkout.shop_id and request_key = checkout.request_key returning * into checkout;
  end if;
  return pos_shared.checkout_result(checkout);
end
$$;

revoke all on all functions in schema pos_shared from public, anon, authenticated;
revoke all on function
  public.pos_shared_setup_shop(),
  public.pos_shared_enroll_counter(uuid, text, text),
  public.pos_shared_counters(),
  public.pos_shared_revoke_counter(uuid),
  public.pos_shared_catalog(uuid, text, text),
  public.pos_shared_inspect_checkout(uuid),
  public.pos_shared_checkout_status(uuid, text, uuid),
  public.pos_shared_prepare_checkout(uuid, text, uuid, jsonb),
  public.pos_shared_commit_checkout(uuid, text, uuid, text),
  public.pos_shared_reconcile_checkout(uuid, text, text, text, date)
from public, anon;
grant execute on function
  public.pos_shared_setup_shop(),
  public.pos_shared_enroll_counter(uuid, text, text),
  public.pos_shared_counters(),
  public.pos_shared_revoke_counter(uuid),
  public.pos_shared_catalog(uuid, text, text),
  public.pos_shared_inspect_checkout(uuid),
  public.pos_shared_checkout_status(uuid, text, uuid),
  public.pos_shared_prepare_checkout(uuid, text, uuid, jsonb),
  public.pos_shared_commit_checkout(uuid, text, uuid, text),
  public.pos_shared_reconcile_checkout(uuid, text, text, text, date)
to authenticated;
