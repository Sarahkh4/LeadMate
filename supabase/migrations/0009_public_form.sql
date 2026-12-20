-- M7 stage 2: the public lead form at /f/<campaign key>.

-- A campaign only gets a public form page when someone turns it on (off by
-- default: a form invites anyone to send leads, and each lead is texted).
alter table public.campaigns add column form_enabled boolean not null default false;

-- Campaign keys are unique per organisation, but a form link names only the
-- key, so a key with its form on must be unique across ALL organisations.
create unique index campaigns_form_key on public.campaigns (key) where form_enabled;

-- ------------------------------------------------------- form rate counter --
-- Form submissions per visitor (a hash of their IP address, never the address
-- itself) per 10-minute window. Server only: no policies, no grants to users.
create table public.form_rate_counters (
  ip_hash text not null,
  window_start timestamptz not null,
  count int not null default 0,
  primary key (ip_hash, window_start)
);
create index form_rate_counters_window on public.form_rate_counters (window_start);
alter table public.form_rate_counters enable row level security;

-- Counts this submission and returns the visitor's count for the window.
-- Rows older than a day are cleared as it goes, so the table stays small.
create or replace function public.bump_form_rate(p_ip_hash text, p_window timestamptz)
returns int language plpgsql security invoker set search_path = public as $$
declare
  v_count int;
begin
  delete from public.form_rate_counters where window_start < p_window - interval '1 day';
  insert into public.form_rate_counters (ip_hash, window_start, count)
  values (p_ip_hash, p_window, 1)
  on conflict (ip_hash, window_start) do update set count = public.form_rate_counters.count + 1
  returning count into v_count;
  return v_count;
end;
$$;

revoke execute on function public.bump_form_rate(text, timestamptz) from public, anon, authenticated;
grant execute on function public.bump_form_rate(text, timestamptz) to service_role;
revoke all on public.form_rate_counters from public, anon, authenticated;
grant select, insert, update, delete on public.form_rate_counters to service_role;
