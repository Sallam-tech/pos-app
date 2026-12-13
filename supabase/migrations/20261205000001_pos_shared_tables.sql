-- Authoritative online checkout. The existing pos schema remains the viewer projection.
-- A reviewed import/cutover must provision a shop here before a counter can connect.
create schema pos_shared;
revoke all on schema pos_shared from public, anon, authenticated;

create table pos_shared.shops (
  shop_id uuid primary key references pos.shops (id),
  salesperson_id uuid not null references auth.users (id),
  enabled boolean not null default false
);

create table pos_shared.counters (
  id uuid primary key,
  shop_id uuid not null references pos_shared.shops (shop_id),
  label text not null check (char_length(label) between 1 and 60),
  secret_hash bytea not null unique check (octet_length(secret_hash) = 32),
  enrolled_by uuid not null references auth.users (id),
  enrolled_at timestamptz not null default now(),
  revoked_at timestamptz,
  unique (shop_id, id)
);

create table pos_shared.products (
  shop_id uuid not null references pos_shared.shops (shop_id),
  id uuid not null,
  code text not null check (char_length(code) between 1 and 32),
  name text not null check (char_length(name) between 1 and 120),
  size_label text check (char_length(size_label) between 1 and 40),
  unit text not null check (unit in ('PACK', 'BOX')),
  selling_active boolean not null,
  selling_price_paisa bigint check (selling_price_paisa between 1 and 99999999999999),
  purchase_cost_paisa bigint not null check (purchase_cost_paisa between 1 and 99999999999999),
  sellable_quantity bigint not null check (sellable_quantity between 0 and 999999999999),
  held_quantity bigint not null default 0 check (held_quantity between 0 and sellable_quantity),
  primary key (shop_id, id),
  unique (shop_id, code),
  check (not selling_active or selling_price_paisa is not null)
);

create table pos_shared.checkouts (
  shop_id uuid not null,
  request_key uuid not null,
  counter_id uuid not null,
  salesperson_id uuid not null references auth.users (id),
  intent jsonb not null,
  preview jsonb not null,
  total_paisa bigint not null check (total_paisa > 0 and total_paisa % 100 = 0),
  cogs_paisa bigint not null check (cogs_paisa between 1 and total_paisa),
  prepared_at timestamptz not null default now(),
  committed_at timestamptz,
  receipt jsonb,
  business_date date,
  recovered_by uuid references auth.users (id),
  recovery_reason text,
  cancelled_at timestamptz,
  cancelled_by uuid references auth.users (id),
  cancellation_reason text,
  primary key (shop_id, request_key),
  foreign key (shop_id, counter_id) references pos_shared.counters (shop_id, id),
  check ((committed_at is null) = (receipt is null) and (committed_at is null) = (business_date is null)),
  check ((recovered_by is null) = (recovery_reason is null) and (recovered_by is null or committed_at is not null)),
  check ((cancelled_at is null) = (cancelled_by is null) and (cancelled_at is null) = (cancellation_reason is null)),
  check (committed_at is null or cancelled_at is null)
);
create unique index checkouts_one_unsettled_per_counter on pos_shared.checkouts (shop_id, counter_id)
  where committed_at is null and cancelled_at is null;

create table pos_shared.checkout_lines (
  shop_id uuid not null,
  request_key uuid not null,
  product_id uuid not null,
  quantity bigint not null check (quantity between 1 and 999999999999),
  purchase_cost_paisa bigint not null check (purchase_cost_paisa between 1 and 99999999999999),
  cogs_paisa bigint generated always as (purchase_cost_paisa * quantity) stored,
  primary key (shop_id, request_key, product_id),
  foreign key (shop_id, request_key) references pos_shared.checkouts (shop_id, request_key),
  foreign key (shop_id, product_id) references pos_shared.products (shop_id, id)
);

create table pos_shared.stock_movements (
  shop_id uuid not null,
  request_key uuid not null,
  product_id uuid not null,
  before_quantity bigint not null,
  after_quantity bigint not null check (after_quantity >= 0 and before_quantity > after_quantity),
  primary key (shop_id, request_key, product_id),
  foreign key (shop_id, request_key, product_id) references pos_shared.checkout_lines (shop_id, request_key, product_id)
);

create table pos_shared.sale_payments (
  shop_id uuid not null,
  request_key uuid not null,
  tendered_paisa bigint not null check (tendered_paisa % 100 = 0),
  change_paisa bigint not null check (change_paisa >= 0 and change_paisa % 100 = 0),
  received_paisa bigint generated always as (tendered_paisa - change_paisa) stored check (received_paisa > 0),
  primary key (shop_id, request_key),
  foreign key (shop_id, request_key) references pos_shared.checkouts (shop_id, request_key)
);

alter table pos_shared.shops enable row level security;
alter table pos_shared.counters enable row level security;
alter table pos_shared.products enable row level security;
alter table pos_shared.checkouts enable row level security;
alter table pos_shared.checkout_lines enable row level security;
alter table pos_shared.stock_movements enable row level security;
alter table pos_shared.sale_payments enable row level security;
revoke all on all tables in schema pos_shared from public, anon, authenticated;
