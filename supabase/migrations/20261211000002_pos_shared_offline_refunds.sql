-- A paid invoice belongs to its original counter for refund purposes. This
-- prevents two disconnected counters from spending the same refund balance.
create table pos_shared.refunds (
  shop_id uuid not null,
  request_key uuid not null,
  invoice_id uuid not null,
  grant_id uuid not null,
  sequence integer not null check (sequence > 0),
  salesperson_id uuid not null references auth.users (id),
  business_date date not null,
  paid_at timestamptz not null,
  synced_at timestamptz not null default clock_timestamp(),
  total_paisa bigint not null check (total_paisa > 0 and total_paisa % 100 = 0),
  intent jsonb not null,
  receipt jsonb not null,
  primary key (shop_id, request_key),
  unique (grant_id, sequence),
  unique (shop_id, request_key, invoice_id),
  foreign key (shop_id, invoice_id) references pos_shared.checkouts (shop_id, request_key),
  foreign key (grant_id, shop_id) references pos_shared.offline_grants (id, shop_id)
);

create table pos_shared.refund_lines (
  shop_id uuid not null,
  refund_id uuid not null,
  invoice_id uuid not null,
  product_id uuid not null,
  quantity bigint not null check (quantity > 0),
  refund_paisa bigint not null check (refund_paisa > 0 and refund_paisa % 100 = 0),
  primary key (shop_id, refund_id, product_id),
  foreign key (shop_id, refund_id, invoice_id) references pos_shared.refunds (shop_id, request_key, invoice_id),
  foreign key (shop_id, invoice_id, product_id) references pos_shared.checkout_lines (shop_id, request_key, product_id)
);
-- The return is pending inspection until a separate, audited disposition.
-- Neither payment nor upload puts returned units back on the selling shelf.
create index refund_lines_invoice on pos_shared.refund_lines (shop_id, invoice_id, product_id);
create index refunds_business_date on pos_shared.refunds (shop_id, business_date);
create index checkouts_counter_refund_history on pos_shared.checkouts (shop_id, counter_id, business_date desc, committed_at desc, request_key)
  where committed_at is not null;
alter table pos_shared.refunds enable row level security;
alter table pos_shared.refund_lines enable row level security;
revoke all on pos_shared.refunds, pos_shared.refund_lines from public, anon, authenticated;

-- Page the counter's receipt lines in committed order. Only refundable units
-- and their original customer prices leave the database. Invoice IDs are the
-- keyset cursor so pages stay bounded even after a busy trading month.
create function public.pos_shared_offline_refund_catalog(p_counter uuid, p_secret text,
  p_grant uuid, p_after uuid default null) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  counter pos_shared.counters := pos_shared.require_counter(p_counter, p_secret);
  pivot pos_shared.checkouts;
  today date := (clock_timestamp() at time zone 'Asia/Karachi')::date;
begin
  perform 1 from pos_shared.offline_grants
    where id = p_grant and counter_id = counter.id and salesperson_id = auth.uid() and sealed_at is null;
  if not found then raise sqlstate 'PT409' using message = 'This counter has no active refund allowance.'; end if;
  if p_after is not null then
    select * into pivot from pos_shared.checkouts where shop_id = counter.shop_id and counter_id = counter.id
      and request_key = p_after and committed_at is not null;
    if not found then raise sqlstate 'PT400' using message = 'Invalid invoice page.'; end if;
  end if;
  return (
    with page as materialized (
      select c.request_key, c.business_date, c.committed_at, c.receipt
      from pos_shared.checkouts c
      join pos_shared.sale_payments p using (shop_id, request_key)
      where c.shop_id = counter.shop_id and c.counter_id = counter.id and c.committed_at is not null
        and c.business_date between today - 29 and today and p.received_paisa = c.total_paisa
        and (p_after is null or (c.business_date, c.committed_at, c.request_key)
          < (pivot.business_date, pivot.committed_at, pivot.request_key))
      order by c.business_date desc, c.committed_at desc, c.request_key desc limit 101
    ), entries as (
      select page.*, (select jsonb_agg(jsonb_build_object('productId', l.product_id, 'name', snapshot.line->>'name',
        'code', snapshot.line->>'code', 'remaining', (l.quantity - coalesce(prior.quantity, 0))::text,
        'unitPaisa', snapshot.line->>'unitPayablePaisa') order by snapshot.position)
        from jsonb_array_elements(page.receipt->'lines') with ordinality snapshot(line, position)
        join pos_shared.checkout_lines l on l.shop_id = counter.shop_id and l.request_key = page.request_key
          and l.product_id = (snapshot.line->>'productId')::uuid
        left join lateral (select sum(rl.quantity) as quantity from pos_shared.refund_lines rl
          where rl.shop_id = l.shop_id and rl.invoice_id = l.request_key and rl.product_id = l.product_id) prior on true
        where l.quantity > coalesce(prior.quantity, 0)) as lines
      from page order by business_date desc, committed_at desc, request_key desc limit 100
    )
    select jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object('id', request_key,
      'number', receipt->>'number', 'businessDate', business_date, 'lines', lines)
      order by business_date desc, committed_at desc, request_key desc) filter (where lines is not null), '[]'::jsonb),
      'next', case when (select count(*) from page) = 101 then
        (select request_key from entries order by business_date, committed_at, request_key limit 1) end)
    from entries
  );
end
$$;

create function public.pos_shared_upload_offline_refund(p_counter uuid, p_secret text, p_grant uuid,
  p_request_key uuid, p_sequence integer, p_occurred_ms bigint, p_invoice uuid, p_lines jsonb) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  counter pos_shared.counters := pos_shared.require_counter(p_counter, p_secret);
  grant_row pos_shared.offline_grants;
  original pos_shared.checkouts;
  existing pos_shared.refunds;
  intent jsonb := jsonb_build_object('invoice', p_invoice, 'sequence', p_sequence, 'occurredMs', p_occurred_ms, 'lines', p_lines);
  row_value jsonb;
  item_id uuid;
  item_ids uuid[] := '{}';
  item_count bigint;
  line_total numeric;
  original_line record;
  occurred_at timestamptz;
  day date;
  total bigint := 0;
  previously_paid numeric;
  receipt_lines jsonb := '[]';
  saved_receipt jsonb;
begin
  select * into grant_row from pos_shared.offline_grants where id = p_grant and counter_id = counter.id and salesperson_id = auth.uid();
  if not found then raise sqlstate 'PT409' using message = 'The original offline allocation is unavailable.'; end if;
  select * into existing from pos_shared.refunds where shop_id = counter.shop_id and request_key = p_request_key;
  if found then
    if existing.grant_id <> p_grant or existing.intent <> intent then
      raise sqlstate 'PT409' using message = 'This refund key has a different outcome.';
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
    raise sqlstate 'PT409' using message = 'The refund is outside the original offline allowance.';
  end if;
  occurred_at := to_timestamp(p_occurred_ms / 1000.0);
  day := (occurred_at at time zone 'Asia/Karachi')::date;
  select c.* into original from pos_shared.checkouts c join pos_shared.sale_payments p using (shop_id, request_key)
    where c.shop_id = counter.shop_id and c.counter_id = counter.id and c.request_key = p_invoice
      and c.committed_at is not null and floor(extract(epoch from c.committed_at) * 1000) <= p_occurred_ms
      and c.business_date between day - 29 and day and p.received_paisa = c.total_paisa;
  if not found then raise sqlstate 'PT409' using message = 'This paid invoice is unavailable for refund at this counter.'; end if;
  select coalesce(sum(total_paisa), 0) into previously_paid from pos_shared.refunds
    where shop_id = counter.shop_id and invoice_id = p_invoice;
  if jsonb_typeof(p_lines) is distinct from 'array' then raise sqlstate 'PT400' using message = 'Enter refund lines.'; end if;
  if jsonb_array_length(p_lines) not between 1 and 50 then raise sqlstate 'PT400' using message = 'Enter between 1 and 50 lines.'; end if;
  for row_value in select value from jsonb_array_elements(p_lines) loop
    if jsonb_typeof(row_value) is distinct from 'object' or
      coalesce(row_value->>'productId', '') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      or coalesce(row_value->>'quantity', '') !~ '^[1-9][0-9]{0,11}$' then
      raise sqlstate 'PT400' using message = 'Invalid refund product or quantity.';
    end if;
    item_id := (row_value->>'productId')::uuid;
    if item_id = any(item_ids) then raise sqlstate 'PT400' using message = 'Use one line per product.'; end if;
    item_ids := array_append(item_ids, item_id);
    item_count := (row_value->>'quantity')::bigint;
    select l.quantity, snapshot.line->>'name' as name, (snapshot.line->>'unitPayablePaisa')::bigint as unit_paisa,
      (select coalesce(sum(rl.quantity), 0) from pos_shared.refund_lines rl where rl.shop_id = l.shop_id
        and rl.invoice_id = l.request_key and rl.product_id = l.product_id) as returned
      into original_line
      from jsonb_array_elements(original.receipt->'lines') snapshot(line)
      join pos_shared.checkout_lines l on l.shop_id = counter.shop_id and l.request_key = original.request_key
        and l.product_id = (snapshot.line->>'productId')::uuid where l.product_id = item_id;
    if not found or item_count > original_line.quantity - original_line.returned then
      raise sqlstate 'PT409' using message = 'The original paid quantity does not cover the refund.';
    end if;
    line_total := original_line.unit_paisa::numeric * item_count;
    if line_total <= 0 or previously_paid + total + line_total > original.total_paisa then
      raise sqlstate 'PT409' using message = 'The refund exceeds the original amount paid.';
    end if;
    total := total + line_total::bigint;
    receipt_lines := receipt_lines || jsonb_build_array(jsonb_build_object('productId', item_id, 'name', original_line.name,
      'quantity', item_count::text, 'refundPaisa', line_total::text));
  end loop;
  saved_receipt := jsonb_build_object('id', p_request_key, 'invoiceId', p_invoice,
    'businessDate', day, 'lines', receipt_lines, 'totalPaisa', total::text);
  insert into pos_shared.refunds (shop_id, request_key, invoice_id, grant_id, sequence, salesperson_id,
    business_date, paid_at, total_paisa, intent, receipt)
    values (counter.shop_id, p_request_key, p_invoice, p_grant, p_sequence, auth.uid(), day,
      occurred_at, total, intent, saved_receipt) on conflict do nothing;
  if not found then raise sqlstate 'PT409' using message = 'This refund key has a different outcome.'; end if;
  insert into pos_shared.refund_lines (shop_id, refund_id, invoice_id, product_id, quantity, refund_paisa)
    select counter.shop_id, p_request_key, p_invoice, (value->>'productId')::uuid, (value->>'quantity')::bigint,
      (value->>'refundPaisa')::bigint from jsonb_array_elements(receipt_lines);
  update pos_shared.offline_grants set last_sequence = p_sequence, last_sale_at = occurred_at where id = p_grant;
  return saved_receipt;
end
$$;

revoke all on function public.pos_shared_offline_refund_catalog(uuid, text, uuid, uuid),
  public.pos_shared_upload_offline_refund(uuid, text, uuid, uuid, integer, bigint, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.pos_shared_offline_refund_catalog(uuid, text, uuid, uuid),
  public.pos_shared_upload_offline_refund(uuid, text, uuid, uuid, integer, bigint, uuid, jsonb) to authenticated;

create or replace function public.pos_shared_admin_overview() returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
  shop_name text;
  day date := (now() at time zone 'Asia/Karachi')::date;
  refunded numeric;
begin
  select name into strict shop_name from pos.shops where id = owner.shop_id;
  if not exists (select 1 from pos_shared.shops where shop_id = owner.shop_id and enabled) then
    return jsonb_build_object('shopName', shop_name, 'ready', false);
  end if;
  select coalesce(sum(total_paisa), 0) into refunded from pos_shared.refunds
    where shop_id = owner.shop_id and business_date = day;
  return (select jsonb_build_object('shopName', shop_name, 'ready', true, 'businessDate', day,
    'invoiceCount', count(*)::text, 'salesPaisa', coalesce(sum(total_paisa), 0)::text, 'refundsPaisa', refunded::text,
    'netSalesPaisa', (coalesce(sum(total_paisa), 0) - refunded)::text,
    'activeProducts', (select count(*)::text from pos_shared.products where shop_id = owner.shop_id and selling_active))
    from pos_shared.checkouts where shop_id = owner.shop_id and business_date = day and committed_at is not null);
end
$$;
