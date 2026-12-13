-- The first-publisher path never retires a publisher. Keep the original claim
-- endpoint for the Remote app's explicit replacement workflow.
create function public.pos_claim_first_device_enrollment(p_code text, p_label text) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_norm text := upper(regexp_replace(coalesce(p_code, ''), '[^0-9A-Za-z]', '', 'g'));
  v_shop uuid;
  v_next_generation bigint;
begin
  if auth.uid() is null or not pos.jwt_is_anonymous() then
    raise sqlstate 'PT403' using message = 'Shop computer sign-in required.';
  end if;
  -- Take the same locks, in the same order, as the original claim endpoint.
  select e.shop_id into v_shop from pos.device_enrollments e
    where e.code_hash = sha256(convert_to(v_norm, 'UTF8')) and e.used_at is null and e.expires_at > now()
    for update;
  if not found then
    raise sqlstate 'PT403' using message = 'The connection code is not valid or has expired.';
  end if;
  select next_generation into strict v_next_generation from pos.shops where id = v_shop for update;
  if to_regclass('pos_shared.shops') is not null then
    if exists (select 1 from pos_shared.shops where shop_id = v_shop and enabled) then
      raise sqlstate 'PT409' using message = 'This shop uses shared counter setup.';
    end if;
  end if;
  if v_next_generation <> 1 then
    raise sqlstate 'PT409' using message = 'A shop computer has already been set up for this cloud copy.';
  end if;
  return public.pos_claim_device_enrollment(p_code, p_label);
end
$$;

revoke all on function public.pos_claim_first_device_enrollment(text, text) from public, anon;
grant execute on function public.pos_claim_first_device_enrollment(text, text) to authenticated;
