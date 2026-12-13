create table pos_shared.return_inspections (
  shop_id uuid not null,
  refund_id uuid not null,
  revision integer not null check (revision >= 0),
  owner_id uuid not null references auth.users (id),
  recorded_at timestamptz not null default clock_timestamp(),
  note text not null,
  intent jsonb not null,
  primary key (shop_id, refund_id, revision),
  foreign key (shop_id, refund_id) references pos_shared.refunds (shop_id, request_key)
);
create table pos_shared.return_inspection_lines (
  shop_id uuid not null,
  refund_id uuid not null,
  revision integer not null,
  product_id uuid not null,
  restocked bigint not null check (restocked >= 0),
  written_off bigint not null check (written_off >= 0 and restocked + written_off > 0),
  before_stock bigint not null,
  after_stock bigint not null check (after_stock = before_stock + restocked),
  primary key (shop_id, refund_id, revision, product_id),
  foreign key (shop_id, refund_id, revision) references pos_shared.return_inspections (shop_id, refund_id, revision),
  foreign key (shop_id, refund_id, product_id) references pos_shared.refund_lines (shop_id, refund_id, product_id)
);
create index inspection_product on pos_shared.return_inspection_lines (shop_id, refund_id, product_id);
alter table pos_shared.return_inspections enable row level security;
alter table pos_shared.return_inspection_lines enable row level security;
revoke all on pos_shared.return_inspections, pos_shared.return_inspection_lines from public, anon, authenticated;

create function public.pos_shared_pending_inspections(p_query text default '') returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
  term text := lower(btrim(coalesce(p_query, '')));
begin
  if char_length(term) > 120 then raise sqlstate 'PT400' using message = 'Search text is too long.'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id', pending.request_key, 'invoiceId', pending.invoice_id,
    'invoiceNumber', pending.invoice_number, 'businessDate', pending.business_date, 'lines', pending.lines, 'revision', pending.revision)
    order by pending.paid_at desc, pending.request_key), '[]'::jsonb)
    from (
      select r.request_key, r.invoice_id, c.receipt->>'number' as invoice_number, r.business_date, r.paid_at, l.lines,
        (select count(*) from pos_shared.return_inspections i where i.shop_id = r.shop_id and i.refund_id = r.request_key) as revision
      from pos_shared.refunds r join pos_shared.checkouts c on c.shop_id = r.shop_id and c.request_key = r.invoice_id
      cross join lateral (
        select jsonb_agg(jsonb_build_object('productId', rl.product_id, 'name', line.value->>'name',
          'remaining', (rl.quantity - prior.inspected)::text) order by line.value->>'name', rl.product_id) as lines
        from jsonb_array_elements(r.receipt->'lines') line(value)
        join pos_shared.refund_lines rl on rl.shop_id = r.shop_id and rl.refund_id = r.request_key and rl.product_id = (line.value->>'productId')::uuid
        cross join lateral (select coalesce(sum(restocked + written_off), 0) as inspected from pos_shared.return_inspection_lines i
          where i.shop_id = rl.shop_id and i.refund_id = rl.refund_id and i.product_id = rl.product_id) prior
        where rl.quantity > prior.inspected) l
      where r.shop_id = owner.shop_id and l.lines is not null
        and (term = '' or strpos(lower(r.request_key::text || ' ' || coalesce(c.receipt->>'number', r.invoice_id::text)), term) > 0
          or exists (select 1 from jsonb_array_elements(l.lines) item(value) where strpos(lower(item.value->>'name'), term) > 0))
      order by r.paid_at desc, r.request_key limit 40
    ) pending);
end
$$;

create function public.pos_shared_save_inspection(p_refund uuid, p_revision integer, p_note text, p_lines jsonb) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
  prior pos_shared.return_inspections;
  note_text text := btrim(coalesce(p_note, ''));
  request jsonb := jsonb_build_object('note', note_text, 'lines', p_lines);
  line jsonb;
  products uuid[] := '{}';
  product uuid;
  item record;
  restock bigint;
  write_off bigint;
  matched integer := 0;
begin
  perform 1 from pos_shared.refunds where shop_id = owner.shop_id and request_key = p_refund for update;
  if not found then raise sqlstate 'PT409' using message = 'The refund is unavailable.'; end if;
  select * into prior from pos_shared.return_inspections where shop_id = owner.shop_id and refund_id = p_refund and revision = p_revision;
  if found then
    if prior.intent <> request then raise sqlstate 'PT409' using message = 'The inspection has already changed. Reload the return.'; end if;
    return jsonb_build_object('saved', true);
  end if;
  if p_revision is distinct from (select count(*)::integer from pos_shared.return_inspections where shop_id = owner.shop_id and refund_id = p_refund) then
    raise sqlstate 'PT409' using message = 'The inspection has already changed. Reload the return.';
  end if;
  if char_length(note_text) not between 1 and 160 or jsonb_typeof(p_lines) is distinct from 'array' then
    raise sqlstate 'PT400' using message = 'Record inspection quantities and a note.';
  end if;
  if jsonb_array_length(p_lines) not between 1 and 50 then raise sqlstate 'PT400' using message = 'Enter between 1 and 50 lines.'; end if;
  for line in select value from jsonb_array_elements(p_lines) loop
    if jsonb_typeof(line) is distinct from 'object'
      or coalesce(line->>'productId', '') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      or coalesce(line->>'restock', '') !~ '^(0|[1-9][0-9]{0,11})$'
      or coalesce(line->>'writeOff', '') !~ '^(0|[1-9][0-9]{0,11})$' then
      raise sqlstate 'PT400' using message = 'Invalid inspection line.';
    end if;
    product := (line->>'productId')::uuid;
    if product = any(products) then raise sqlstate 'PT400' using message = 'Use one line per product.'; end if;
    products := array_append(products, product);
  end loop;
  insert into pos_shared.return_inspections (shop_id, refund_id, revision, owner_id, note, intent)
    values (owner.shop_id, p_refund, p_revision, auth.uid(), note_text, request);
  for item in select p.id, p.sellable_quantity, rl.quantity, requested.value as line
    from jsonb_array_elements(p_lines) requested(value)
    join pos_shared.refund_lines rl on rl.shop_id = owner.shop_id and rl.refund_id = p_refund
      and rl.product_id = (requested.value->>'productId')::uuid
    join pos_shared.products p on p.shop_id = rl.shop_id and p.id = rl.product_id order by p.id for update of p
  loop
    restock := (item.line->>'restock')::bigint;
    write_off := (item.line->>'writeOff')::bigint;
    if restock + write_off <= 0 or item.sellable_quantity + restock > 999999999999 or restock + write_off > item.quantity -
      (select coalesce(sum(i.restocked + i.written_off), 0) from pos_shared.return_inspection_lines i
        where i.shop_id = owner.shop_id and i.refund_id = p_refund and i.product_id = item.id) then
      raise sqlstate 'PT409' using message = 'The inspection exceeds the stock or outstanding return quantity.';
    end if;
    update pos_shared.products set sellable_quantity = sellable_quantity + restock where shop_id = owner.shop_id and id = item.id;
    insert into pos_shared.return_inspection_lines values (owner.shop_id, p_refund, p_revision, item.id, restock,
      write_off, item.sellable_quantity, item.sellable_quantity + restock);
    matched := matched + 1;
  end loop;
  if matched <> cardinality(products) then raise sqlstate 'PT409' using message = 'A product is unavailable in this return.'; end if;
  return jsonb_build_object('saved', true);
end
$$;

revoke all on function public.pos_shared_pending_inspections(text), public.pos_shared_save_inspection(uuid, integer, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.pos_shared_pending_inspections(text), public.pos_shared_save_inspection(uuid, integer, text, jsonb) to authenticated;
