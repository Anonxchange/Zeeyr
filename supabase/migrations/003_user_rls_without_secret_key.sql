-- 003_user_rls_without_secret_key.sql
-- Enables authenticated server requests to operate using only VITE_SUPABASE_URL + VITE_SUPABASE_ANON_KEY
-- while keeping strict workspace membership, role, owner-only voice, and approval protections in Postgres RLS.

-- 1. Prevent authenticated clients from self-approving or altering workspace approval columns directly
create or replace function public.protect_workspace_approval_columns()
returns trigger
language plpgsql
as $$
begin
  if current_user in ('authenticated', 'anon') then
    if new.approved is distinct from old.approved
       or new.approval_status is distinct from old.approval_status
       or new.approved_at is distinct from old.approved_at then
      raise exception 'Workspace approval status can only be changed by an administrator in Supabase SQL.';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_protect_workspace_approval on public.workspaces;
create trigger trg_protect_workspace_approval
  before update on public.workspaces
  for each row execute function public.protect_workspace_approval_columns();

-- 2. Workspaces update policy for owner/admin
drop policy if exists "workspaces_admin_update" on public.workspaces;
create policy "workspaces_admin_update" on public.workspaces
  for update to authenticated
  using (public.has_workspace_role(id, array['owner', 'admin']))
  with check (public.has_workspace_role(id, array['owner', 'admin']));

-- 3. Workspace members update policy for owner/admin
drop policy if exists "members_admin_update" on public.workspace_members;
create policy "members_admin_update" on public.workspace_members
  for update to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'admin']))
  with check (public.has_workspace_role(workspace_id, array['owner', 'admin']));

-- 4. Staff invites insert/update/delete for owner/admin
drop policy if exists "invites_admin_insert" on public.staff_invites;
create policy "invites_admin_insert" on public.staff_invites
  for insert to authenticated
  with check (public.has_workspace_role(workspace_id, array['owner', 'admin']));

drop policy if exists "invites_admin_update" on public.staff_invites;
create policy "invites_admin_update" on public.staff_invites
  for update to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'admin']))
  with check (public.has_workspace_role(workspace_id, array['owner', 'admin']));

drop policy if exists "invites_admin_delete" on public.staff_invites;
create policy "invites_admin_delete" on public.staff_invites
  for delete to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'admin']));

-- 5. Contacts insert/update/delete for active workspace members
drop policy if exists "contacts_member_insert" on public.contacts;
create policy "contacts_member_insert" on public.contacts
  for insert to authenticated
  with check (public.is_active_member(workspace_id));

drop policy if exists "contacts_member_update" on public.contacts;
create policy "contacts_member_update" on public.contacts
  for update to authenticated
  using (public.is_active_member(workspace_id))
  with check (public.is_active_member(workspace_id));

drop policy if exists "contacts_member_delete" on public.contacts;
create policy "contacts_member_delete" on public.contacts
  for delete to authenticated
  using (public.is_active_member(workspace_id));

-- 6. Voice scripts insert/update/delete for active workspace members
drop policy if exists "voice_scripts_member_insert" on public.voice_scripts;
create policy "voice_scripts_member_insert" on public.voice_scripts
  for insert to authenticated
  with check (public.is_active_member(workspace_id));

drop policy if exists "voice_scripts_member_update" on public.voice_scripts;
create policy "voice_scripts_member_update" on public.voice_scripts
  for update to authenticated
  using (public.is_active_member(workspace_id))
  with check (public.is_active_member(workspace_id));

drop policy if exists "voice_scripts_member_delete" on public.voice_scripts;
create policy "voice_scripts_member_delete" on public.voice_scripts
  for delete to authenticated
  using (public.is_active_member(workspace_id));

-- 7. Cloned voices insert/update/delete strictly for the voice owner in the workspace
drop policy if exists "cloned_voices_owner_insert" on public.cloned_voices;
create policy "cloned_voices_owner_insert" on public.cloned_voices
  for insert to authenticated
  with check (public.is_active_member(workspace_id) and owner_id = auth.uid());

drop policy if exists "cloned_voices_owner_update" on public.cloned_voices;
create policy "cloned_voices_owner_update" on public.cloned_voices
  for update to authenticated
  using (public.is_active_member(workspace_id) and owner_id = auth.uid())
  with check (public.is_active_member(workspace_id) and owner_id = auth.uid());

drop policy if exists "cloned_voices_owner_delete" on public.cloned_voices;
create policy "cloned_voices_owner_delete" on public.cloned_voices
  for delete to authenticated
  using (public.is_active_member(workspace_id) and owner_id = auth.uid());

-- 8. Voice verification challenges for the owning user
drop policy if exists "voice_challenges_owner_insert" on public.voice_verification_challenges;
create policy "voice_challenges_owner_insert" on public.voice_verification_challenges
  for insert to authenticated
  with check (public.is_active_member(workspace_id) and user_id = auth.uid());

drop policy if exists "voice_challenges_owner_update" on public.voice_verification_challenges;
create policy "voice_challenges_owner_update" on public.voice_verification_challenges
  for update to authenticated
  using (public.is_active_member(workspace_id) and user_id = auth.uid())
  with check (public.is_active_member(workspace_id) and user_id = auth.uid());

-- 9. Phone numbers insert/update for owner/admin
drop policy if exists "phone_numbers_admin_insert" on public.phone_numbers;
create policy "phone_numbers_admin_insert" on public.phone_numbers
  for insert to authenticated
  with check (public.has_workspace_role(workspace_id, array['owner', 'admin']));

drop policy if exists "phone_numbers_admin_update" on public.phone_numbers;
create policy "phone_numbers_admin_update" on public.phone_numbers
  for update to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'admin']))
  with check (public.has_workspace_role(workspace_id, array['owner', 'admin']));

-- 10. SMS messages & Call logs scoped by active workspace / user ownership
drop policy if exists "sms_messages_member_insert" on public.sms_messages;
create policy "sms_messages_member_insert" on public.sms_messages
  for insert to authenticated
  with check (public.is_active_member(workspace_id));

drop policy if exists "call_logs_own_insert" on public.call_logs;
create policy "call_logs_own_insert" on public.call_logs
  for insert to authenticated
  with check (public.is_active_member(workspace_id) and user_id = auth.uid());

drop policy if exists "call_logs_own_update" on public.call_logs;
create policy "call_logs_own_update" on public.call_logs
  for update to authenticated
  using (public.is_active_member(workspace_id) and user_id = auth.uid())
  with check (public.is_active_member(workspace_id) and user_id = auth.uid());

-- 11. Private voice-samples storage bucket permissions for owning user
drop policy if exists "voice_samples_owner_insert" on storage.objects;
create policy "voice_samples_owner_insert" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'voice-samples'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "voice_samples_owner_update" on storage.objects;
create policy "voice_samples_owner_update" on storage.objects
  for update to authenticated
  using (
    bucket_id = 'voice-samples'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "voice_samples_owner_delete" on storage.objects;
create policy "voice_samples_owner_delete" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'voice-samples'
    and (storage.foldername(name))[1] = auth.uid()::text
  );
