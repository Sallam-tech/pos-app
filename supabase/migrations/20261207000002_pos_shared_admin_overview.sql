-- The Shop POS desktop Admin dashboard reads the authoritative cloud records. Owner
-- authorization is rechecked in this RPC each time the dashboard opens.
create index checkouts_committed_business_date on pos_shared.checkouts (shop_id, business_date)
  where committed_at is not null;

create function public.pos_shared_admin_overview() returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  owner pos.memberships := pos.require_owner();
  shop_name text;
  sale_day date := (now() at time zone 'Asia/Karachi')::date;
begin
  select name into strict shop_name from pos.shops where id = owner.shop_id;
  if not exists (select 1 from pos_shared.shops where shop_id = owner.shop_id and enabled) then
    return jsonb_build_object('shopName', shop_name, 'ready', false);
  end if;
  return (select jsonb_build_object('shopName', shop_name, 'ready', true, 'businessDate', sale_day,
    'invoiceCount', count(*)::text, 'salesPaisa', coalesce(sum(total_paisa), 0)::text,
    'activeProducts', (select count(*)::text from pos_shared.products where shop_id = owner.shop_id and selling_active))
    from pos_shared.checkouts where shop_id = owner.shop_id and business_date = sale_day and committed_at is not null);
end
$$;

revoke all on function public.pos_shared_admin_overview() from public, anon;
grant execute on function public.pos_shared_admin_overview() to authenticated;
