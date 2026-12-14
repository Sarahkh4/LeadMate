-- Lead Concierge: initial schema (FRD section 7) with row-level security.
--
-- Rules every table follows:
--   * id uuid primary key, org_id uuid not null, created_at.
--     (orgs itself is the exception: its id IS the org id. cron_runs is a
--     system-wide job log with no org.)
--   * Row-level security is on. A signed-in user sees only rows of an org they
--     are a member of. Tables with no policy for a role are invisible to it.
--   * Child rows are tied to their parent's org with composite foreign keys
--     (parent_id, org_id), so a row can never point into another org.
--   * The server's service-role key bypasses RLS; it is only ever used on the
--     server (FRD section 10, Security).

-- ---------------------------------------------------------------- orgs ----
create table public.orgs (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  name text not null check (length(trim(name)) between 2 and 120),
  help_message text not null default 'Reply STOP to opt out. For help, contact us.',
  timezone_default text not null default 'America/New_York',
  retention_days int not null default 730 check (retention_days between 30 and 3650),
  ai_model text,
  ai_fallback_model text,
  ai_monthly_cap_cents int not null default 500 check (ai_monthly_cap_cents >= 0),
  -- FR-C3: which roles may send outside quiet hours (per message, with a warning).
  quiet_override_roles text[] not null default array['owner', 'manager']
);

-- ------------------------------------------------------------- members ----
create table public.members (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null check (role in ('owner', 'manager', 'agent', 'viewer')),
  -- Copied from auth.users so the members list can show who is who
  -- (auth.users is not readable by signed-in users).
  email text,
  display_name text,
  unique (org_id, user_id)
);
create index members_user_idx on public.members (user_id);

-- ------------------------------------------------- role helper functions ----
-- security definer: they read members without tripping members' own RLS.
create or replace function public.is_org_member(_org uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.members m where m.org_id = _org and m.user_id = auth.uid());
$$;

create or replace function public.has_org_role(_org uuid, _roles text[])
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.members m
    where m.org_id = _org and m.user_id = auth.uid() and m.role = any (_roles)
  );
$$;

-- ------------------------------------------------------------ api_keys ----
create table public.api_keys (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  name text not null check (length(trim(name)) between 1 and 80),
  -- sha256 of the key. The key itself is shown once and never stored (FR-U5).
  key_hash text not null unique,
  -- The first characters, so staff can tell keys apart ("lck_AbC1…").
  key_prefix text not null,
  created_by uuid references auth.users (id) on delete set null,
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index api_keys_org_idx on public.api_keys (org_id);

-- ------------------------------------------------------- phone_numbers ----
create table public.phone_numbers (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  e164 text not null check (e164 ~ '^\+1[2-9][0-9]{9}$'),
  telnyx_messaging_profile_id text,
  active boolean not null default true,
  unique (org_id, e164),
  unique (id, org_id)
);

-- ----------------------------------------------------------- campaigns ----
create table public.campaigns (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  key text not null check (key ~ '^[a-z0-9][a-z0-9_-]{1,62}$'),
  name text not null,
  brand_name text not null,
  phone_number_id uuid,
  tone text not null default 'friendly' check (tone in ('friendly', 'professional')),
  booking_url text,
  opening_text text not null default '',
  pass_text text not null default '',
  fail_text text not null default '',
  nudge_1_text text not null default '',
  nudge_2_text text not null default '',
  handoff_agent_ids uuid[] not null default '{}',
  timezone_default text,
  active boolean not null default false,
  current_version int not null default 1,
  unique (org_id, key),
  unique (id, org_id),
  foreign key (phone_number_id, org_id) references public.phone_numbers (id, org_id)
);

create table public.campaign_versions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  campaign_id uuid not null,
  version int not null check (version >= 1),
  questions jsonb not null default '[]',
  faq jsonb not null default '[]',
  rules jsonb not null default '{}',
  unique (campaign_id, version),
  foreign key (campaign_id, org_id) references public.campaigns (id, org_id) on delete cascade
);

-- --------------------------------------------------------------- leads ----
create table public.leads (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  campaign_id uuid not null,
  first_name text not null,
  last_name text,
  phone_e164 text not null,
  email text,
  zip text,
  state text,
  tz text,
  consent_text text not null,
  consent_at timestamptz not null,
  consent_url text,
  source text,
  custom jsonb not null default '{}',
  refused_reason text,
  -- A duplicate lead (same phone, same campaign, last 30 days) points at the
  -- existing conversation instead of starting a new one (FRD 5.1).
  linked_conversation_id uuid,
  unique (id, org_id),
  foreign key (campaign_id, org_id) references public.campaigns (id, org_id)
);
create index leads_org_phone_idx on public.leads (org_id, phone_e164);

-- ------------------------------------------------------- conversations ----
create table public.conversations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  lead_id uuid not null,
  campaign_id uuid not null,
  campaign_version int not null,
  status text not null default 'active'
    check (status in ('active', 'needs_human', 'qualified', 'disqualified', 'no_response', 'opted_out')),
  assigned_to uuid references auth.users (id) on delete set null,
  ai_paused boolean not null default false,
  answers jsonb not null default '{}',
  verdict text check (verdict in ('pass', 'fail', 'review')),
  summary text,
  nudges_sent int not null default 0 check (nudges_sent between 0 and 2),
  last_inbound_at timestamptz,
  last_outbound_at timestamptz,
  unique (id, org_id),
  foreign key (lead_id, org_id) references public.leads (id, org_id) on delete cascade,
  foreign key (campaign_id, org_id) references public.campaigns (id, org_id)
);
create index conversations_org_status_idx on public.conversations (org_id, status, created_at desc);

alter table public.leads
  add foreign key (linked_conversation_id, org_id) references public.conversations (id, org_id);

-- ------------------------------------------------------------ messages ----
create table public.messages (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  conversation_id uuid not null,
  direction text not null check (direction in ('in', 'out')),
  body text not null,
  author text not null check (author in ('ai', 'agent', 'system', 'lead')),
  author_user_id uuid references auth.users (id) on delete set null,
  status text not null default 'queued' check (
    status in ('queued', 'simulated', 'sending', 'sent', 'delivered', 'failed', 'cancelled', 'refused', 'received')
  ),
  telnyx_message_id text,
  segments int,
  cost_cents numeric(10, 4),
  sent_at timestamptz,
  -- FR-C3: an agent chose to send outside quiet hours.
  quiet_override boolean not null default false,
  unique (id, org_id),
  foreign key (conversation_id, org_id) references public.conversations (id, org_id) on delete cascade
);
create index messages_conversation_idx on public.messages (conversation_id, created_at);
create index messages_telnyx_idx on public.messages (telnyx_message_id) where telnyx_message_id is not null;

-- ---------------------------------------------------------- send_queue ----
create table public.send_queue (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  message_id uuid not null unique,
  due_at timestamptz not null,
  claimed_at timestamptz,
  claim_expires_at timestamptz,
  attempts int not null default 0,
  outcome text,
  last_error text,
  foreign key (message_id, org_id) references public.messages (id, org_id) on delete cascade
);
create index send_queue_due_idx on public.send_queue (due_at) where claimed_at is null;

-- ----------------------------------------------------- delivery_events ----
create table public.delivery_events (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  telnyx_event_id text not null unique,
  telnyx_message_id text,
  event_type text not null,
  payload jsonb not null default '{}'
);

-- -------------------------------------------------------- suppressions ----
create table public.suppressions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  phone_e164 text not null,
  reason text not null check (reason in ('stop', 'manual', 'compliance')),
  source_message_id uuid,
  created_by uuid references auth.users (id) on delete set null
);
create unique index suppressions_org_phone_idx on public.suppressions (org_id, phone_e164);

-- ------------------------------------------------------------ ai_calls ----
create table public.ai_calls (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  conversation_id uuid,
  task text not null,
  model text,
  prompt_tokens int,
  completion_tokens int,
  cost_cents numeric(10, 4),
  latency_ms int,
  ok boolean not null,
  error text
);
create index ai_calls_org_created_idx on public.ai_calls (org_id, created_at);

-- ----------------------------------------------------------- audit_log ----
create table public.audit_log (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  actor_id uuid,
  action text not null,
  entity text not null,
  entity_id uuid,
  before jsonb,
  after jsonb
);
create index audit_log_org_created_idx on public.audit_log (org_id, created_at desc);

-- ----------------------------------------------------------- cron_runs ----
create table public.cron_runs (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  job text not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  ok boolean,
  counts jsonb not null default '{}',
  error text
);

-- ======================================================================
-- Row-level security
-- ======================================================================
alter table public.orgs enable row level security;
alter table public.members enable row level security;
alter table public.api_keys enable row level security;
alter table public.phone_numbers enable row level security;
alter table public.campaigns enable row level security;
alter table public.campaign_versions enable row level security;
alter table public.leads enable row level security;
alter table public.conversations enable row level security;
alter table public.messages enable row level security;
alter table public.send_queue enable row level security;
alter table public.delivery_events enable row level security;
alter table public.suppressions enable row level security;
alter table public.ai_calls enable row level security;
alter table public.audit_log enable row level security;
alter table public.cron_runs enable row level security;

-- Logged-out visitors get nothing, whatever a policy says.
revoke all on all tables in schema public from anon;

-- orgs: members read; owner edits settings. New orgs come from create_org().
create policy orgs_select on public.orgs for select to authenticated using (public.is_org_member(id));
create policy orgs_update on public.orgs for update to authenticated
  using (public.has_org_role(id, array['owner'])) with check (public.has_org_role(id, array['owner']));

-- members: everyone in the org sees the team; only the owner changes it.
create policy members_select on public.members for select to authenticated using (public.is_org_member(org_id));
create policy members_write on public.members for all to authenticated
  using (public.has_org_role(org_id, array['owner'])) with check (public.has_org_role(org_id, array['owner']));

-- api_keys: owner only (FRD 3).
create policy api_keys_owner on public.api_keys for all to authenticated
  using (public.has_org_role(org_id, array['owner'])) with check (public.has_org_role(org_id, array['owner']));

-- phone_numbers: everyone reads; owner manages.
create policy phone_numbers_select on public.phone_numbers for select to authenticated using (public.is_org_member(org_id));
create policy phone_numbers_write on public.phone_numbers for all to authenticated
  using (public.has_org_role(org_id, array['owner'])) with check (public.has_org_role(org_id, array['owner']));

-- campaigns + versions: everyone reads; owner/manager edit.
create policy campaigns_select on public.campaigns for select to authenticated using (public.is_org_member(org_id));
create policy campaigns_write on public.campaigns for all to authenticated
  using (public.has_org_role(org_id, array['owner', 'manager']))
  with check (public.has_org_role(org_id, array['owner', 'manager']));
create policy campaign_versions_select on public.campaign_versions for select to authenticated using (public.is_org_member(org_id));
create policy campaign_versions_write on public.campaign_versions for all to authenticated
  using (public.has_org_role(org_id, array['owner', 'manager']))
  with check (public.has_org_role(org_id, array['owner', 'manager']));

-- leads hold the full phone number. Viewers must only ever see it masked
-- (FR-C6), which RLS cannot do per column, so viewers get no direct access:
-- they read leads through server functions that mask the number.
create policy leads_select on public.leads for select to authenticated
  using (public.has_org_role(org_id, array['owner', 'manager', 'agent']));

-- conversations: everyone reads (no phone numbers here); staff update.
create policy conversations_select on public.conversations for select to authenticated using (public.is_org_member(org_id));
create policy conversations_update on public.conversations for update to authenticated
  using (public.has_org_role(org_id, array['owner', 'manager', 'agent']))
  with check (public.has_org_role(org_id, array['owner', 'manager', 'agent']));

-- messages: everyone reads. Sending goes through the server (queue, rules).
create policy messages_select on public.messages for select to authenticated using (public.is_org_member(org_id));

-- suppressions: staff read; owner/manager add or lift manual ones.
create policy suppressions_select on public.suppressions for select to authenticated
  using (public.has_org_role(org_id, array['owner', 'manager', 'agent']));
create policy suppressions_write on public.suppressions for all to authenticated
  using (public.has_org_role(org_id, array['owner', 'manager']))
  with check (public.has_org_role(org_id, array['owner', 'manager']));

-- ai_calls and audit_log: owner/manager read; only the server writes.
create policy ai_calls_select on public.ai_calls for select to authenticated
  using (public.has_org_role(org_id, array['owner', 'manager']));
create policy audit_log_select on public.audit_log for select to authenticated
  using (public.has_org_role(org_id, array['owner', 'manager']));

-- send_queue, delivery_events, cron_runs: server only (no policies).

-- ======================================================================
-- create_org: a signed-in user makes a new org and becomes its owner.
-- ======================================================================
create or replace function public.create_org(_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  _uid uuid := auth.uid();
  _org uuid;
begin
  if _uid is null then
    raise exception 'Not signed in';
  end if;
  insert into public.orgs (name) values (trim(_name)) returning id into _org;
  insert into public.members (org_id, user_id, role, email)
    values (_org, _uid, 'owner', (select u.email from auth.users u where u.id = _uid));
  insert into public.audit_log (org_id, actor_id, action, entity, entity_id, after)
    values (_org, _uid, 'org.create', 'orgs', _org, jsonb_build_object('name', trim(_name)));
  return _org;
end;
$$;

revoke execute on function public.create_org(text) from public, anon;
grant execute on function public.create_org(text) to authenticated;
revoke execute on function public.is_org_member(uuid) from public, anon;
revoke execute on function public.has_org_role(uuid, text[]) from public, anon;
grant execute on function public.is_org_member(uuid) to authenticated;
grant execute on function public.has_org_role(uuid, text[]) to authenticated;
