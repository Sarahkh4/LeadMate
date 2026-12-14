-- M3: lead intake, the send queue's claim, and the API rate counter.
--
-- Everything here is called by the server with the service-role key only.
-- Signed-in staff and logged-out visitors cannot run these functions.

-- ------------------------------------------------------------------ columns --
-- Who a text goes to, on the message itself: the daily cap and "one text in
-- flight per number" count by phone across all campaigns (FRD 5.4).
alter table public.messages add column to_e164 text;
create index messages_org_to_sent_idx on public.messages (org_id, to_e164, sent_at) where direction = 'out';

-- The claim token: only the worker holding it may finish the row (Risen's
-- queue.server.ts pattern). Null = not claimed.
alter table public.send_queue add column claim_token uuid;
alter table public.send_queue add column finished_at timestamptz;

-- Which kind of outgoing text this is. The daily cap and nudges care.
alter table public.messages add column kind text
  check (kind in ('opening', 'reply', 'nudge', 'keyword', 'result', 'agent'));

-- -------------------------------------------------------- api rate counter --
-- FR-L3: requests per API key per minute. One row per key per minute.
create table public.api_rate_counters (
  org_id uuid not null references public.orgs (id) on delete cascade,
  key_id uuid not null references public.api_keys (id) on delete cascade,
  window_start timestamptz not null,
  count int not null default 0,
  created_at timestamptz not null default now(),
  primary key (key_id, window_start)
);
alter table public.api_rate_counters enable row level security; -- server only (no policies)

create or replace function public.bump_api_rate(p_org uuid, p_key uuid, p_window timestamptz)
returns int language sql security invoker set search_path = public as $$
  insert into public.api_rate_counters (org_id, key_id, window_start, count)
  values (p_org, p_key, p_window, 1)
  on conflict (key_id, window_start) do update set count = public.api_rate_counters.count + 1
  returning count;
$$;

-- -------------------------------------------------------------- intake_lead --
-- FRD 5.1 steps 3-4 in ONE transaction, under a lock on (org, phone), so two
-- copies of the same lead arriving together cannot both start a conversation.
-- The caller has already validated the lead, checked consent, worked out the
-- time zone and written the finished opening text.
--
-- Returns jsonb: { status: 'queued' | 'suppressed' | 'duplicate', lead_id,
--                  conversation_id, message_id, due_at }
create or replace function public.intake_lead(
  p_org uuid,
  p_campaign uuid,
  p_lead jsonb,
  p_opening text,
  p_due_at timestamptz,
  p_duplicate_days int default 30
) returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  v_phone text := p_lead ->> 'phone_e164';
  v_version int;
  v_lead uuid;
  v_conv uuid;
  v_msg uuid;
  v_existing uuid;
begin
  if v_phone is null or v_phone !~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$' then
    raise exception 'intake_lead: phone must be US E.164';
  end if;
  perform pg_advisory_xact_lock(hashtext('intake:' || p_org::text || ':' || v_phone));

  select current_version into v_version
    from public.campaigns where id = p_campaign and org_id = p_org;
  if v_version is null then
    raise exception 'intake_lead: campaign not in org';
  end if;

  -- Insert the lead first: refused leads are logged too (FRD 5.1 step 3).
  insert into public.leads (
    org_id, campaign_id, first_name, last_name, phone_e164, email, zip, state, tz,
    consent_text, consent_at, consent_url, source, custom
  ) values (
    p_org, p_campaign, p_lead ->> 'first_name', p_lead ->> 'last_name', v_phone,
    p_lead ->> 'email', p_lead ->> 'zip', p_lead ->> 'state', p_lead ->> 'tz',
    p_lead ->> 'consent_text', (p_lead ->> 'consent_at')::timestamptz, p_lead ->> 'consent_url',
    p_lead ->> 'source', coalesce(p_lead -> 'custom', '{}'::jsonb)
  ) returning id into v_lead;

  if exists (select 1 from public.suppressions s where s.org_id = p_org and s.phone_e164 = v_phone) then
    update public.leads set refused_reason = 'suppressed' where id = v_lead;
    return jsonb_build_object('status', 'suppressed', 'lead_id', v_lead);
  end if;

  select c.id into v_existing
    from public.conversations c
    join public.leads l on l.id = c.lead_id
   where c.org_id = p_org and c.campaign_id = p_campaign and l.phone_e164 = v_phone
     and c.created_at > now() - make_interval(days => p_duplicate_days)
   order by c.created_at desc
   limit 1;
  if v_existing is not null then
    update public.leads set refused_reason = 'duplicate', linked_conversation_id = v_existing where id = v_lead;
    return jsonb_build_object('status', 'duplicate', 'lead_id', v_lead, 'conversation_id', v_existing);
  end if;

  insert into public.conversations (org_id, lead_id, campaign_id, campaign_version, status)
  values (p_org, v_lead, p_campaign, v_version, 'active')
  returning id into v_conv;

  insert into public.messages (org_id, conversation_id, direction, body, author, status, to_e164, kind)
  values (p_org, v_conv, 'out', p_opening, 'system', 'queued', v_phone, 'opening')
  returning id into v_msg;

  insert into public.send_queue (org_id, message_id, due_at)
  values (p_org, v_msg, p_due_at);

  return jsonb_build_object(
    'status', 'queued', 'lead_id', v_lead, 'conversation_id', v_conv,
    'message_id', v_msg, 'due_at', p_due_at
  );
end;
$$;

-- --------------------------------------------------------- claim_send_queue --
-- FR-M4 / FRD 10: each queued text is sent at most once, even with two
-- workers running. The claim takes due rows FOR UPDATE SKIP LOCKED, stamps
-- them with a fresh token and a lease, and returns them. The worker then
-- re-checks every rule and finishes the row with that token.
--
-- Also (Risen's claim_sms_jobs ideas):
--  * one claimer at a time (advisory lock), so the in-flight check is honest;
--  * one text in flight per phone number;
--  * a lease that ran out is NEVER resent (the text may already have gone):
--    the row is closed as 'expired' and the message marked failed.
create or replace function public.claim_send_queue(
  p_limit int default 25,
  p_lease_seconds int default 120,
  p_now timestamptz default now()
) returns table (queue_id uuid, message_id uuid, claim_token uuid, attempts int)
language plpgsql security invoker set search_path = public as $$
#variable_conflict use_column
declare
  v_token uuid := gen_random_uuid();
  v_phones text[] := '{}';
  v_n int := 0;
  r record;
begin
  if p_limit is null or p_limit < 1 then return; end if;
  perform pg_advisory_xact_lock(hashtext('public.claim_send_queue'));

  -- Expired leases: closed, never resent.
  with expired as (
    update public.send_queue q
       set outcome = 'expired', finished_at = p_now,
           last_error = 'claim expired before the worker reported back; not resent, because the text may already have gone'
     where q.claimed_at is not null and q.outcome is null and q.claim_expires_at < p_now
     returning q.message_id
  ), failed as (
    update public.messages m set status = 'failed'
      from expired e
     where m.id = e.message_id and m.status in ('queued', 'sending')
     returning m.conversation_id
  )
  update public.conversations c set status = 'needs_human'
    from failed f
   where c.id = f.conversation_id and c.status = 'active';

  for r in
    select q.id, q.message_id, q.attempts, m.to_e164
      from public.send_queue q
      join public.messages m on m.id = q.message_id
     where q.claimed_at is null and q.outcome is null and q.due_at <= p_now
     order by q.due_at, q.id
     limit p_limit * 4
       for update of q skip locked
  loop
    -- One text in flight per number: a later row waits for the next claim.
    if r.to_e164 = any (v_phones) or exists (
      select 1 from public.send_queue q2 join public.messages m2 on m2.id = q2.message_id
       where q2.claimed_at is not null and q2.outcome is null and m2.to_e164 = r.to_e164
    ) then
      continue;
    end if;
    v_phones := v_phones || r.to_e164;

    update public.send_queue q
       set claimed_at = p_now,
           claim_expires_at = p_now + make_interval(secs => greatest(p_lease_seconds, 30)),
           claim_token = v_token
     where q.id = r.id;

    queue_id := r.id; message_id := r.message_id; claim_token := v_token; attempts := r.attempts;
    return next;
    v_n := v_n + 1;
    exit when v_n >= p_limit;
  end loop;
end;
$$;

-- Server only.
revoke execute on function public.bump_api_rate(uuid, uuid, timestamptz) from public, anon, authenticated;
revoke execute on function public.intake_lead(uuid, uuid, jsonb, text, timestamptz, int) from public, anon, authenticated;
revoke execute on function public.claim_send_queue(int, int, timestamptz) from public, anon, authenticated;
grant execute on function public.bump_api_rate(uuid, uuid, timestamptz) to service_role;
grant execute on function public.intake_lead(uuid, uuid, jsonb, text, timestamptz, int) to service_role;
grant execute on function public.claim_send_queue(int, int, timestamptz) to service_role;
grant select, insert, update, delete on public.api_rate_counters to service_role;
