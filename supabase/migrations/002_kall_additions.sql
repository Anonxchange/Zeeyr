-- 002_kall_additions.sql
-- Workspace approval gating, voice speaker verification & consent, private storage, and Realtime

-- 1. Workspace approval status
alter table public.workspaces
  add column if not exists approved boolean not null default false,
  add column if not exists approval_status text not null default 'pending'
    check (approval_status in ('pending', 'approved', 'suspended')),
  add column if not exists approved_at timestamptz;

-- Keep approved boolean synchronized with approval_status when updated
create or replace function public.sync_workspace_approval()
returns trigger
language plpgsql
as $$
begin
  if new.approved = true and new.approval_status <> 'approved' then
    new.approval_status := 'approved';
    new.approved_at := coalesce(new.approved_at, now());
  elsif new.approval_status = 'approved' and new.approved = false then
    new.approved := true;
    new.approved_at := coalesce(new.approved_at, now());
  elsif new.approval_status in ('pending', 'suspended') then
    new.approved := false;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists trg_sync_workspace_approval on public.workspaces;
create trigger trg_sync_workspace_approval
  before insert or update on public.workspaces
  for each row execute function public.sync_workspace_approval();

-- 2. Voice verification & consent columns on cloned_voices (server-written status)
alter table public.cloned_voices
  add column if not exists sample_storage_path text,
  add column if not exists verification_storage_path text,
  add column if not exists verification_phrase text,
  add column if not exists speaker_similarity_score double precision,
  add column if not exists verification_status text not null default 'pending_verification'
    check (verification_status in ('pending_verification', 'verified', 'rejected')),
  add column if not exists consent_accepted boolean not null default false,
  add column if not exists consent_text text not null default '',
  add column if not exists consent_recorded_at timestamptz,
  add column if not exists consent_ip text;

-- 3. Short-lived server-issued random phrase challenges for live speaker verification
create table if not exists public.voice_verification_challenges (
  id uuid primary key default gen_random_uuid(),
  voice_id uuid not null references public.cloned_voices(id) on delete cascade,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  phrase text not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_voice_challenges_voice_user
  on public.voice_verification_challenges(voice_id, user_id, created_at desc);

alter table public.voice_verification_challenges enable row level security;

drop policy if exists "voice_challenges_owner_select" on public.voice_verification_challenges;
create policy "voice_challenges_owner_select" on public.voice_verification_challenges
  for select to authenticated
  using (user_id = auth.uid());

-- 4. Private Supabase Storage bucket for voice samples and verification clips
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'voice-samples',
  'voice-samples',
  false,
  15728640,
  array['audio/wav', 'audio/x-wav', 'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/aac']
)
on conflict (id) do update
  set public = false,
      file_size_limit = 15728640;

drop policy if exists "voice_samples_owner_read" on storage.objects;
create policy "voice_samples_owner_read" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'voice-samples'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- 5. Enable Supabase Realtime on Kall tables
do $$
declare
  tbl text;
  tables text[] := array[
    'workspaces',
    'workspace_members',
    'staff_invites',
    'contacts',
    'voice_scripts',
    'cloned_voices',
    'phone_numbers',
    'sms_messages',
    'call_logs'
  ];
begin
  foreach tbl in array tables loop
    if not exists (
      select 1
      from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = tbl
    ) then
      execute format('alter publication supabase_realtime add table public.%I', tbl);
    end if;
  end loop;
end;
$$;
