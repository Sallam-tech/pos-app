create function pos_shared.enroll_counter_identity(p_shop uuid, p_counter uuid, p_label text, p_secret_hash text)
returns pos_shared.counters
language plpgsql volatile set search_path = ''
as $$
declare
  label text := btrim(coalesce(p_label, ''));
  counter pos_shared.counters;
begin
  if p_counter is null or char_length(label) not between 1 and 60 or label ~ '[[:cntrl:]]'
    or p_secret_hash is null or p_secret_hash !~ '^[0-9a-f]{64}$' then
    raise sqlstate 'PT400' using message = 'Invalid counter setup.';
  end if;

  insert into pos_shared.counters (id, shop_id, label, secret_hash, enrolled_by)
    values (p_counter, p_shop, label, decode(p_secret_hash, 'hex'), auth.uid())
    on conflict do nothing;
  select * into counter from pos_shared.counters where id = p_counter for update;
  if not found or counter.shop_id <> p_shop or counter.revoked_at is not null
    or counter.secret_hash <> decode(p_secret_hash, 'hex') or counter.label <> label then
    raise sqlstate 'PT409' using message = 'This counter registration cannot be reused.';
  end if;
  return counter;
end
$$;

create or replace function public.pos_shared_enroll_counter(p_counter uuid, p_label text, p_secret_hash text) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos_shared.require_owner();
  counter pos_shared.counters;
begin
  perform 1 from pos_shared.shops where shop_id = owner.shop_id and enabled for share;
  if not found then
    raise sqlstate 'PT409' using message = 'This shop has not switched to shared sales.';
  end if;
  counter := pos_shared.enroll_counter_identity(owner.shop_id, p_counter, p_label, p_secret_hash);
  return jsonb_build_object('id', counter.id, 'label', counter.label);
end
$$;

-- Derive the shop from the authenticated cashier assignment. Enrollment gives
-- the PC an online counter identity. The Owner issues offline stock separately.
create function public.pos_shared_enroll_cashier(p_counter uuid, p_label text, p_secret_hash text) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  shop pos_shared.shops;
  counter pos_shared.counters;
begin
  if auth.uid() is null or pos.jwt_is_anonymous()
    or not coalesce(auth.jwt()->'amr' @> '[{"method":"password"}]'::jsonb, false) then
    raise sqlstate 'PT403' using message = 'Sign in with the assigned cashier password.';
  end if;
  select * into shop from pos_shared.shops where salesperson_id = auth.uid() for share;
  if not found then
    raise sqlstate 'PT403' using message = 'This account is not assigned to a shop counter.';
  end if;
  if not shop.enabled then
    raise sqlstate 'PT409' using message = 'This shop has not switched to shared sales.';
  end if;

  counter := pos_shared.enroll_counter_identity(shop.shop_id, p_counter, p_label, p_secret_hash);
  return jsonb_build_object('id', counter.id, 'shopId', counter.shop_id, 'label', counter.label);
end
$$;

revoke all on function pos_shared.enroll_counter_identity(uuid, uuid, text, text),
  public.pos_shared_enroll_cashier(uuid, text, text) from public, anon, authenticated;
grant execute on function public.pos_shared_enroll_cashier(uuid, text, text) to authenticated;
