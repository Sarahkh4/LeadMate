-- The database, not just the screens, enforces who sees what.
--
-- 1. FR-C6: messages.to_e164 (added in 0003) holds the lead's full phone
--    number, and Viewers can read messages directly and through Realtime.
--    RLS cannot hide a column, so signed-in users lose table-wide SELECT and
--    get every column EXCEPT to_e164. The server (service role) is unaffected.
--    A column added to messages later is hidden until it is granted here.
revoke select on public.messages from authenticated;
grant select (
  id, org_id, created_at, conversation_id, direction, body, author, author_user_id,
  status, telnyx_message_id, segments, cost_cents, sent_at, quiet_override, kind
) on public.messages to authenticated;

-- 2. FRD 3: an agent sees only conversations assigned to them or to nobody,
--    and only those conversations' messages, notes and leads.
drop policy conversations_select on public.conversations;
create policy conversations_select on public.conversations for select to authenticated using (
  public.has_org_role(org_id, array['owner', 'manager', 'viewer'])
  or (public.has_org_role(org_id, array['agent']) and (assigned_to is null or assigned_to = auth.uid()))
);

-- The subqueries below run under the policy above, so they inherit its rule.
drop policy messages_select on public.messages;
create policy messages_select on public.messages for select to authenticated using (
  public.is_org_member(org_id)
  and exists (select 1 from public.conversations c where c.id = conversation_id)
);

drop policy conversation_notes_select on public.conversation_notes;
create policy conversation_notes_select on public.conversation_notes for select to authenticated using (
  public.is_org_member(org_id)
  and exists (select 1 from public.conversations c where c.id = conversation_id)
);

drop policy leads_select on public.leads;
create policy leads_select on public.leads for select to authenticated using (
  public.has_org_role(org_id, array['owner', 'manager'])
  or (public.has_org_role(org_id, array['agent']) and exists (select 1 from public.conversations c where c.lead_id = leads.id))
);

-- 3. Conversations change only through the server, which checks the role and
--    writes the audit log (FR-C5). No page updates them directly.
drop policy conversations_update on public.conversations;
