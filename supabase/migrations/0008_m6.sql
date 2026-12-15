-- M6: nudges, dashboard figures, AI spend total, data retention, and no more
-- direct writes around the audit log.

-- ---------------------------------------------------------------- nudges --
-- FRD 5.4. Which conversations are due their next step, decided in one place:
--   nudge 1: 2 h after our last unanswered text;
--   nudge 2: 24 h after it (and at least 4 h after nudge 1, which quiet hours
--            may have pushed late);
--   close:   24 h after the last thing we sent, once both nudges are used
--            (or without nudges, when the campaign has been switched off).
-- Only active conversations the AI is running, where the lead has not replied
-- since our last text and nothing of ours is still waiting to go.
create or replace function public.nudges_due(p_now timestamptz default now(), p_limit int default 500)
returns table (
  conversation_id uuid, org_id uuid, step text, nudges_sent int, phone text, first_name text, tz text,
  brand_name text, nudge_1_text text, nudge_2_text text, campaign_active boolean, booking_url text
) language sql stable security invoker set search_path = public as $$
  with c as (
    select cv.id, cv.org_id, cv.nudges_sent as n, cv.lead_id, cv.campaign_id, k.active as on_air,
           max(m.sent_at) filter (where m.direction = 'out' and m.kind is distinct from 'nudge') as out_at,
           max(m.sent_at) filter (where m.direction = 'out' and m.kind = 'nudge') as nudge_at,
           max(m.created_at) filter (where m.direction = 'in') as in_at,
           bool_or(m.direction = 'out' and m.status in ('queued', 'sending')) as pending
      from public.conversations cv
      join public.messages m on m.conversation_id = cv.id
      join public.campaigns k on k.id = cv.campaign_id
     where cv.status = 'active' and not cv.ai_paused
       and (m.direction = 'in' or m.status in ('queued', 'sending', 'sent', 'delivered', 'simulated'))
     group by cv.id, k.active
  ), due as (
    select c.*,
           case
             when not c.on_air then
               case when greatest(c.out_at, c.nudge_at) <= p_now - interval '24 hours' then 'close' end
             when c.n = 0 and c.out_at <= p_now - interval '2 hours' then 'nudge_1'
             when c.n = 1 and c.out_at <= p_now - interval '24 hours'
                  and coalesce(c.nudge_at, '-infinity') <= p_now - interval '4 hours' then 'nudge_2'
             when c.n >= 2 and greatest(c.out_at, c.nudge_at) <= p_now - interval '24 hours' then 'close'
           end as step
      from c
     where c.out_at is not null and not c.pending
       and (c.in_at is null or c.in_at < greatest(c.out_at, c.nudge_at))
  )
  select d.id, d.org_id, d.step, d.n, l.phone_e164, l.first_name,
         coalesce(nullif(l.tz, ''), nullif(k.timezone_default, ''), o.timezone_default),
         k.brand_name, k.nudge_1_text, k.nudge_2_text, k.active, k.booking_url
    from due d
    join public.leads l on l.id = d.lead_id
    join public.campaigns k on k.id = d.campaign_id
    join public.orgs o on o.id = d.org_id
   where d.step is not null
   order by d.out_at
   limit p_limit;
$$;

-- Count the nudge and queue its text together, only if nothing changed since
-- it was found due. Two runs at once cannot both queue it.
create or replace function public.queue_nudge(p_conversation uuid, p_expected int, p_body text, p_due_at timestamptz)
returns uuid language plpgsql security invoker set search_path = public as $$
declare
  v record;
  v_msg uuid;
begin
  update public.conversations c set nudges_sent = c.nudges_sent + 1
   where c.id = p_conversation and c.nudges_sent = p_expected and c.nudges_sent < 2
     and c.status = 'active' and not c.ai_paused
  returning c.org_id, c.lead_id into v;
  if not found then return null; end if;
  insert into public.messages (org_id, conversation_id, direction, body, author, status, to_e164, kind)
  select v.org_id, p_conversation, 'out', p_body, 'system', 'queued', l.phone_e164, 'nudge'
    from public.leads l where l.id = v.lead_id
  returning id into v_msg;
  insert into public.send_queue (org_id, message_id, due_at) values (v.org_id, v_msg, p_due_at);
  return v_msg;
end;
$$;

-- ------------------------------------------------------------- dashboard --
-- When a text was FIRST allowed to go. due_at moves on a retry or a hold, so
-- "time to first text" needs the original to stay honest about delays.
alter table public.send_queue add column first_due_at timestamptz;
update public.send_queue set first_due_at = due_at;
create or replace function public.set_first_due_at() returns trigger language plpgsql as $$
begin
  new.first_due_at := new.due_at;
  return new;
end;
$$;
create trigger send_queue_first_due before insert on public.send_queue
  for each row execute function public.set_first_due_at();

-- FR-U4, per campaign plus a total row (campaign_id null). Lead figures are
-- for leads that ARRIVED in the range; AI cost is for calls made in it.
create or replace function public.dashboard_stats(p_org uuid, p_from timestamptz, p_to timestamptz)
returns table (
  campaign_id uuid, leads_in bigint, refused bigint, texted bigint, first_text_median_s float8,
  first_text_p90_s float8, replied bigint, qualified bigint, handed_off bigint, opted_out bigint, ai_cost_cents numeric
) language sql stable security invoker set search_path = public as $$
  with l as (
    select ld.id, ld.campaign_id, ld.refused_reason is not null as refused, cv.id as conv_id, cv.status, cv.verdict, cv.handed_off_at,
           (select greatest(0, extract(epoch from m.sent_at - greatest(ld.created_at, q.first_due_at)))
              from public.messages m left join public.send_queue q on q.message_id = m.id
             where m.conversation_id = cv.id and m.kind = 'opening' and m.sent_at is not null limit 1) as first_s,
           exists (select 1 from public.messages m where m.conversation_id = cv.id and m.direction = 'in') as replied
      from public.leads ld
      left join public.conversations cv on cv.lead_id = ld.id
     where ld.org_id = p_org and ld.created_at >= p_from and ld.created_at < p_to
  ), s as (
    select l.campaign_id, grouping(l.campaign_id) as total, count(*) as leads_in, count(*) filter (where l.refused) as refused,
           count(l.first_s) as texted,
           percentile_cont(0.5) within group (order by l.first_s) as med,
           percentile_cont(0.9) within group (order by l.first_s) as p90,
           count(*) filter (where l.replied) as replied,
           count(*) filter (where l.status = 'qualified' or l.verdict = 'pass') as qualified,
           count(*) filter (where l.handed_off_at is not null) as handed_off,
           count(*) filter (where l.status = 'opted_out') as opted_out
      from l group by grouping sets ((l.campaign_id), ())
  ), a as (
    select cv.campaign_id, grouping(cv.campaign_id) as total, sum(ac.cost_cents) as cost
      from public.ai_calls ac left join public.conversations cv on cv.id = ac.conversation_id
     where ac.org_id = p_org and ac.created_at >= p_from and ac.created_at < p_to
     group by grouping sets ((cv.campaign_id), ())
  ), ids as (
    select k.id, 0 as total from public.campaigns k where k.org_id = p_org
    union all select null::uuid, 1
  )
  select ids.id, coalesce(s.leads_in, 0), coalesce(s.refused, 0), coalesce(s.texted, 0), s.med, s.p90,
         coalesce(s.replied, 0), coalesce(s.qualified, 0), coalesce(s.handed_off, 0), coalesce(s.opted_out, 0), coalesce(a.cost, 0)
    from ids
    left join s on s.total = ids.total and s.campaign_id is not distinct from ids.id
    left join a on a.total = ids.total and a.campaign_id is not distinct from ids.id;
$$;

-- The newest text of each listed conversation (the inbox preview).
create or replace function public.last_messages(p_conversations uuid[])
returns table (conversation_id uuid, body text, direction text)
language sql stable security invoker set search_path = public as $$
  select distinct on (m.conversation_id) m.conversation_id, m.body, m.direction
    from public.messages m where m.conversation_id = any (p_conversations)
   order by m.conversation_id, m.created_at desc;
$$;

-- --------------------------------------------------------------- AI spend --
-- FR-A3: summed in the database. Fetching rows to add them up stops at the
-- API's 1,000-row limit, which would under-count a busy month.
create or replace function public.ai_spend_cents(p_org uuid, p_since timestamptz)
returns numeric language sql stable security invoker set search_path = public as $$
  select coalesce(sum(cost_cents), 0) from public.ai_calls where org_id = p_org and created_at >= p_since;
$$;

-- -------------------------------------------------------------- retention --
-- FR-C6: delete leads (with their conversations, texts and notes) whose last
-- activity is older than the org's retention_days. Opt-outs are KEPT: a
-- number that said STOP must never be texted again, however old.
create or replace function public.purge_expired(p_now timestamptz default now(), p_limit int default 1000)
returns int language plpgsql security invoker set search_path = public as $$
declare
  v_ids uuid[];
begin
  select array_agg(x.id) into v_ids from (
    select l.id from public.leads l
      join public.orgs o on o.id = l.org_id
      left join public.conversations c on c.lead_id = l.id
     where greatest(l.created_at, c.last_inbound_at, c.last_outbound_at) < p_now - make_interval(days => o.retention_days)
     order by l.created_at limit p_limit
  ) x;
  delete from public.delivery_events d using public.orgs o
   where o.id = d.org_id and d.created_at < p_now - make_interval(days => o.retention_days);
  if v_ids is null then return 0; end if;
  -- A newer duplicate lead may point at a conversation that is about to go.
  update public.leads set linked_conversation_id = null
   where linked_conversation_id in (select id from public.conversations where lead_id = any (v_ids));
  delete from public.leads where id = any (v_ids);
  return cardinality(v_ids);
end;
$$;

-- ---------------------------------------------------- writes via the server --
-- FR-C5: every change is audited. The app already writes only through the
-- server (which checks the role and logs it); these policies let a signed-in
-- user change the same rows directly, unlogged. Reading is unchanged.
drop policy orgs_update on public.orgs;
drop policy members_write on public.members;
drop policy phone_numbers_write on public.phone_numbers;
drop policy campaigns_write on public.campaigns;
drop policy campaign_versions_write on public.campaign_versions;
drop policy suppressions_write on public.suppressions;
drop policy api_keys_owner on public.api_keys;
create policy api_keys_select on public.api_keys for select to authenticated
  using (public.has_org_role(org_id, array['owner']));

do $$
declare f text;
begin
  foreach f in array array[
    'nudges_due(timestamptz, int)', 'queue_nudge(uuid, int, text, timestamptz)',
    'dashboard_stats(uuid, timestamptz, timestamptz)', 'ai_spend_cents(uuid, timestamptz)', 'last_messages(uuid[])', 'purge_expired(timestamptz, int)'
  ] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;
