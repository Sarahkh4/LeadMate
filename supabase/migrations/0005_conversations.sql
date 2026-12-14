-- M4: inbound texts, keywords, the AI conversation and hand-off.

-- Why a conversation needs a person (shown in the inbox, M5).
alter table public.conversations add column needs_human_reason text;
-- When the lead was handed to a person or a booking link.
alter table public.conversations add column handed_off_at timestamptz;
-- Bumped by every AI turn that changes the conversation. Two replies arriving
-- together each run a turn; the one that finds the counter moved redoes its
-- work with the newer messages instead of overwriting the other (optimistic lock).
alter table public.conversations add column turn_version int not null default 0;

-- A Telnyx inbound message is stored once, however often Telnyx delivers it.
create unique index messages_inbound_telnyx_idx on public.messages (telnyx_message_id)
  where direction = 'in' and telnyx_message_id is not null;

-- ------------------------------------------------------------ notifications --
-- FRD 5.3: "notify the assigned agent with the AI summary". In-app for now;
-- user_id null = everyone in the org who can take over.
create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  user_id uuid references auth.users (id) on delete cascade,
  conversation_id uuid,
  kind text not null check (kind in ('qualified', 'review', 'needs_human', 'escalated')),
  body text not null,
  read_at timestamptz,
  foreign key (conversation_id, org_id) references public.conversations (id, org_id) on delete cascade
);
create index notifications_org_idx on public.notifications (org_id, created_at desc);
alter table public.notifications enable row level security;
create policy notifications_select on public.notifications for select to authenticated
  using (public.has_org_role(org_id, array['owner', 'manager', 'agent']) and (user_id is null or user_id = auth.uid()));
create policy notifications_update on public.notifications for update to authenticated
  using (public.has_org_role(org_id, array['owner', 'manager', 'agent']) and (user_id is null or user_id = auth.uid()))
  with check (public.has_org_role(org_id, array['owner', 'manager', 'agent']));

-- ---------------------------------------------------------------- handle_stop --
-- FR-C2 STOP, atomically: suppress the number for the whole org, cancel every
-- text still queued to it, and close its conversations as opted out.
-- A manual or compliance suppression already there is kept as it is (START
-- must not be able to lift it). Returns true when this STOP created the
-- suppression (so exactly one confirmation is sent).
create or replace function public.handle_stop(p_org uuid, p_phone text, p_source_message uuid)
returns boolean language plpgsql security invoker set search_path = public as $$
declare
  v_new boolean;
begin
  perform pg_advisory_xact_lock(hashtext('intake:' || p_org::text || ':' || p_phone));

  insert into public.suppressions (org_id, phone_e164, reason, source_message_id)
  values (p_org, p_phone, 'stop', p_source_message)
  on conflict (org_id, phone_e164) do nothing;
  v_new := found;

  update public.send_queue q set outcome = 'cancelled', finished_at = now(), last_error = 'recipient replied STOP'
    from public.messages m
   where q.message_id = m.id and m.org_id = p_org and m.to_e164 = p_phone
     and q.outcome is null and q.claimed_at is null and coalesce(m.kind, '') <> 'keyword';
  update public.messages m set status = 'cancelled'
   where m.org_id = p_org and m.to_e164 = p_phone and m.status = 'queued' and coalesce(m.kind, '') <> 'keyword';

  update public.conversations c set status = 'opted_out', needs_human_reason = null
    from public.leads l
   where c.lead_id = l.id and c.org_id = p_org and l.phone_e164 = p_phone and c.status <> 'opted_out';

  return v_new;
end;
$$;

revoke execute on function public.handle_stop(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.handle_stop(uuid, text, uuid) to service_role;
