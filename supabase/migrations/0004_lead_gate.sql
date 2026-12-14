-- The lead webhook's first round trip, in one call (FRD 10: answer in < 500 ms).
-- Looks up the API key by its hash; if it is live, counts this request against
-- the key's minute (FR-L3) and loads the campaign. Returns jsonb:
--   { key: null }                                   unknown key
--   { key: { id, org_id, revoked: true } }          revoked key (not counted)
--   { key: {...}, count, campaign: {...} | null }   live key
create or replace function public.lead_gate(p_key_hash text, p_campaign_key text, p_window timestamptz)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  k record;
  v_count int;
  v_campaign jsonb;
begin
  select id, org_id, revoked_at into k from public.api_keys where key_hash = p_key_hash;
  if not found then
    return jsonb_build_object('key', null);
  end if;
  if k.revoked_at is not null then
    return jsonb_build_object('key', jsonb_build_object('id', k.id, 'org_id', k.org_id, 'revoked', true));
  end if;

  insert into public.api_rate_counters (org_id, key_id, window_start, count)
  values (k.org_id, k.id, p_window, 1)
  on conflict (key_id, window_start) do update set count = public.api_rate_counters.count + 1
  returning count into v_count;

  if p_campaign_key is not null then
    select jsonb_build_object(
             'id', c.id, 'brand_name', c.brand_name, 'opening_text', c.opening_text, 'active', c.active,
             'zone', coalesce(nullif(c.timezone_default, ''), nullif(o.timezone_default, ''), 'America/New_York'))
      into v_campaign
      from public.campaigns c join public.orgs o on o.id = c.org_id
     where c.org_id = k.org_id and c.key = p_campaign_key;
  end if;

  return jsonb_build_object(
    'key', jsonb_build_object('id', k.id, 'org_id', k.org_id, 'revoked', false),
    'count', v_count,
    'campaign', v_campaign
  );
end;
$$;

revoke execute on function public.lead_gate(text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.lead_gate(text, text, timestamptz) to service_role;
