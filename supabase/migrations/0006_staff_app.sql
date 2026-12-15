-- M5: staff notes on conversations, and live updates for the inbox (FR-U1).

create table public.conversation_notes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_at timestamptz not null default now(),
  conversation_id uuid not null,
  author_id uuid references auth.users (id) on delete set null,
  body text not null check (length(trim(body)) between 1 and 4000),
  foreign key (conversation_id, org_id) references public.conversations (id, org_id) on delete cascade
);
create index conversation_notes_conv_idx on public.conversation_notes (conversation_id, created_at);
alter table public.conversation_notes enable row level security;
-- Everyone in the org reads notes; writes go through the server (role checked there).
create policy conversation_notes_select on public.conversation_notes for select to authenticated
  using (public.is_org_member(org_id));

-- Supabase Realtime: changes to these tables are pushed to signed-in browsers,
-- still filtered by each table's row-level security. (Skipped where the
-- publication doesn't exist, e.g. the offline test database.)
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.conversations, public.messages, public.notifications;
  end if;
end;
$$;
