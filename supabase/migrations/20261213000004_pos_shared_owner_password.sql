-- Authorize password sessions for the shared Windows app. The legacy viewer
-- and first-owner setup keep their existing authorization functions.
create function pos_shared.require_owner() returns pos.memberships
language plpgsql stable set search_path = ''
as $$
declare
  member pos.memberships;
begin
  if auth.uid() is null or pos.jwt_is_anonymous()
    or not coalesce(auth.jwt()->'amr' @> '[{"method":"password"}]'::jsonb, false) then
    raise sqlstate 'PT403' using message = 'Sign in with the shop owner password.';
  end if;
  select * into member from pos.memberships where user_id = auth.uid() and kind = 'OWNER' and active;
  if not found then
    raise sqlstate 'PT403' using message = 'This account is not the shop owner.';
  end if;
  return member;
end
$$;

revoke all on function pos_shared.require_owner() from public, anon, authenticated;

-- Preserve the deployed RPC bodies, signatures and grants. Switch only the
-- explicitly listed shared Owner RPCs to the new guard.
do $$
declare
  endpoint regprocedure;
  definition text;
begin
  foreach endpoint in array array[
    'public.pos_shared_setup_shop()'::regprocedure,
    'public.pos_shared_enroll_counter(uuid,text,text)'::regprocedure,
    'public.pos_shared_counters()'::regprocedure,
    'public.pos_shared_revoke_counter(uuid)'::regprocedure,
    'public.pos_shared_inspect_checkout(uuid)'::regprocedure,
    'public.pos_shared_reconcile_checkout(uuid,text,text,text,date)'::regprocedure,
    'public.pos_shared_admin_overview()'::regprocedure,
    'public.pos_shared_issue_offline_stock(uuid,jsonb)'::regprocedure,
    'public.pos_shared_offline_allocations()'::regprocedure,
    'public.pos_shared_release_offline_stock(uuid,uuid)'::regprocedure,
    'public.pos_shared_admin_drawers(date)'::regprocedure,
    'public.pos_shared_approve_drawer(uuid,text)'::regprocedure,
    'public.pos_shared_recovery_counters()'::regprocedure,
    'public.pos_shared_report_missing_counter(uuid,text)'::regprocedure,
    'public.pos_shared_reconcile_missing_counter(uuid,integer,text,text,jsonb)'::regprocedure,
    'public.pos_shared_pending_inspections(text)'::regprocedure,
    'public.pos_shared_save_inspection(uuid,integer,text,jsonb)'::regprocedure
  ] loop
    definition := pg_get_functiondef(endpoint);
    if strpos(definition, 'pos.require_owner()') = 0 then
      raise exception 'Unexpected owner authorization for %', endpoint;
    end if;
    execute replace(definition, 'pos.require_owner()', 'pos_shared.require_owner()');
  end loop;
end
$$;

-- New desktop clients can distinguish a database awaiting this migration
-- from a signed-in account without the Owner role.
create function public.pos_shared_owner_connection() returns jsonb
language sql stable security definer set search_path = ''
as $$ select public.pos_shared_setup_shop() $$;

revoke all on function public.pos_shared_owner_connection() from public, anon, authenticated;
grant execute on function public.pos_shared_owner_connection() to authenticated;
