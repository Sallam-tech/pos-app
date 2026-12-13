do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'pos_backup_reader') then
    create role pos_backup_reader nologin;
  elsif exists (select 1 from pg_roles where rolname = 'pos_backup_reader'
    and (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication)) then
    raise exception 'The Shop POS backup group has unexpected permissions.';
  end if;
end
$$;
create schema pos_backup;
revoke all on schema pos_backup from public, anon, authenticated;
grant usage on schema pos_backup, pos, pos_shared to pos_backup_reader;
grant select on all tables in schema pos, pos_shared to pos_backup_reader;
grant select on all sequences in schema pos, pos_shared to pos_backup_reader;

-- Limit the export login to this application's data. Future migrations
-- that add app tables must explicitly extend this backup access.
do $$
declare
  item record;
begin
  for item in select n.nspname, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('pos', 'pos_shared') and c.relkind in ('r', 'p')
  loop
    execute format('create policy pos_backup_select on %I.%I for select to pos_backup_reader using (true)', item.nspname, item.relname);
  end loop;
end
$$;

-- Operational bookkeeping is kept outside the two schemas in the archive.
create table pos_backup.requests (
  shop_id uuid not null references pos_shared.shops (shop_id),
  event_key text not null,
  reason text not null check (reason in ('nightly', 'drawer closing')),
  requested_at timestamptz not null default clock_timestamp(),
  lease_id uuid,
  lease_until timestamptz,
  saved_at timestamptz,
  snapshot_at timestamptz,
  artifact_id text,
  archive_sha256 text,
  primary key (shop_id, event_key),
  check ((lease_id is null) = (lease_until is null)),
  check ((saved_at is null) = (artifact_id is null) and (saved_at is null) = (archive_sha256 is null)
    and (saved_at is null) = (snapshot_at is null))
);
create index requests_due on pos_backup.requests (requested_at) where saved_at is null;
create index requests_completed on pos_backup.requests (shop_id, snapshot_at desc) where saved_at is not null;
alter table pos_backup.requests enable row level security;
revoke all on pos_backup.requests from public, anon, authenticated, pos_backup_reader;

create function pos_backup.request_drawer_backup() returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.kind = 'close' then
    insert into pos_backup.requests (shop_id, event_key, reason)
      values (new.shop_id, 'closing:' || new.request_key::text, 'drawer closing') on conflict do nothing;
  end if;
  return new;
end
$$;
revoke all on function pos_backup.request_drawer_backup() from public, anon, authenticated;
create trigger request_backup_after_drawer_close after insert on pos_shared.drawer_events
for each row execute function pos_backup.request_drawer_backup();

create function pos_backup.claim() returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  checked_at timestamptz := clock_timestamp();
  local_clock timestamp := checked_at at time zone 'Asia/Karachi';
  nightly_date date := (local_clock - interval '2 hours 15 minutes')::date;
  claim_id uuid := gen_random_uuid();
  claimed jsonb;
begin
  insert into pos_backup.requests (shop_id, event_key, reason)
    select shop_id, 'nightly:' || nightly_date::text, 'nightly' from pos_shared.shops where enabled
    on conflict do nothing;

  -- A failed runner leaves its requests eligible once its lease expires.
  -- The repository also serializes scheduled runs.
  with due as (
    select shop_id, event_key from pos_backup.requests
    where saved_at is null and (lease_until is null or lease_until <= checked_at)
    order by requested_at, event_key limit 250 for update skip locked
  ), reserved as (
    update pos_backup.requests r set lease_id = claim_id, lease_until = checked_at + interval '30 minutes'
    from due d where r.shop_id = d.shop_id and r.event_key = d.event_key
    returning r.reason, r.event_key
  )
  select jsonb_agg(jsonb_build_object('reason', reason, 'key', event_key) order by event_key)
    into claimed from reserved;

  if claimed is null then return null; end if;
  return jsonb_build_object('id', claim_id, 'events', claimed);
end
$$;

create function pos_backup.complete(p_claim uuid, p_snapshot timestamptz, p_artifact_id text, p_sha256 text)
returns boolean language plpgsql security definer set search_path = ''
as $$
declare
  checked_at timestamptz := clock_timestamp();
begin
  if p_claim is null or p_snapshot is null or p_snapshot > checked_at
    or coalesce(p_artifact_id, '') !~ '^[1-9][0-9]{0,24}$' or coalesce(p_sha256, '') !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid backup confirmation.';
  end if;
  if exists (select 1 from pos_backup.requests where lease_id = p_claim and saved_at is null
    and (lease_until <= checked_at or requested_at > p_snapshot)) then
    return false;
  end if;
  update pos_backup.requests set saved_at = checked_at, snapshot_at = p_snapshot, artifact_id = p_artifact_id, archive_sha256 = p_sha256
    where lease_id = p_claim and saved_at is null and lease_until > checked_at;
  if found then return true; end if;
  return exists (select 1 from pos_backup.requests where lease_id = p_claim and saved_at is not null
    and snapshot_at = p_snapshot and artifact_id = p_artifact_id and archive_sha256 = p_sha256);
end
$$;

revoke all on function pos_backup.claim(), pos_backup.complete(uuid, timestamptz, text, text) from public, anon, authenticated;
grant execute on function pos_backup.claim(), pos_backup.complete(uuid, timestamptz, text, text) to pos_backup_reader;

create or replace function public.pos_shared_admin_overview() returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos_shared.require_owner();
  shop_name text;
  day date := (now() at time zone 'Asia/Karachi')::date;
  refunded numeric;
  backup jsonb;
begin
  select name into strict shop_name from pos.shops where id = owner.shop_id;
  if not exists (select 1 from pos_shared.shops where shop_id = owner.shop_id and enabled) then
    return jsonb_build_object('shopName', shop_name, 'ready', false);
  end if;
  select jsonb_build_object(
    'lastSnapshotAt', max(snapshot_at),
    'pending', count(*) filter (where saved_at is null)::text
  ) into backup from pos_backup.requests where shop_id = owner.shop_id;
  select coalesce(sum(total_paisa), 0) into refunded from pos_shared.refunds
    where shop_id = owner.shop_id and business_date = day;
  return (select jsonb_build_object('shopName', shop_name, 'ready', true, 'businessDate', day,
    'invoiceCount', count(*)::text, 'salesPaisa', coalesce(sum(total_paisa), 0)::text, 'refundsPaisa', refunded::text,
    'netSalesPaisa', (coalesce(sum(total_paisa), 0) - refunded)::text, 'backup', backup,
    'activeProducts', (select count(*)::text from pos_shared.products where shop_id = owner.shop_id and selling_active))
    from pos_shared.checkouts where shop_id = owner.shop_id and business_date = day and committed_at is not null);
end
$$;
