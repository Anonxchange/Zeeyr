-- Run after 001_kall_schema.sql.

-- Fields your current app uses
alter table public.calls
  add column staff_name text not null default '',
  add column script_text text not null default '',
  add column voice_mode text not null default 'cloned-live'
    check (voice_mode in ('cloned-live','scripted-tts')),
  add column telephony_provider text not null default '',
  add column voice_provider text not null default '';

alter table public.messages
  add column contact_name text not null default '',
  add column provider text not null default '',
  add column cost_cents int not null default 0,
  add column handled_by_name text not null default '';

-- Only needed for the speech-to-text voice mode
alter table public.voices
  add column provider text not null default 'seed-vc',
  add column provider_voice_id text not null default '',
  add column style_prompt text not null default '',
  add column transcript text not null default '',
  add column base_voice_name text not null default '';

-- Let users change their own display name
create function public.set_display_name(ws uuid, new_name text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_member(ws) then raise exception 'Not a member'; end if;
  update public.members set display_name = left(new_name, 80)
    where workspace_id = ws and user_id = auth.uid();
end $$;
revoke execute on function public.set_display_name(uuid, text) from public, anon;
grant execute on function public.set_display_name(uuid, text) to authenticated;

-- Speed up lookups
create index on public.members (user_id);
create index on public.staff_invites (email);
create index on public.staff_invites (workspace_id);
create index on public.voices (workspace_id);
create index on public.phone_numbers (workspace_id);
create index on public.contacts (workspace_id);
create index on public.calls (workspace_id, created_at desc);
create index on public.messages (workspace_id, created_at desc);
create index on public.voice_scripts (workspace_id);

-- Live updates (replaces Firestore onSnapshot)
alter publication supabase_realtime add table
  public.workspaces, public.members, public.staff_invites, public.voices,
  public.phone_numbers, public.contacts, public.calls, public.messages, public.voice_scripts;
