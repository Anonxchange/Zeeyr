-- 001_kall_schema.sql
-- Core Kall multi-tenant schema, RLS policies, and onboarding RPCs

create extension if not exists pgcrypto;

-- 1. Workspaces
create table if not exists public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 120),
  owner_id uuid not null references auth.users(id) on delete cascade,
  owner_name text not null default '',
  phone_number text not null default '',
  telephony_provider text not null default 'signalwire' check (telephony_provider in ('telnyx', 'twilio', 'signalwire', 'plivo')),
  voice_provider text not null default 'self-hosted' check (voice_provider in ('fish-audio', 'cartesia', 'elevenlabs', 'self-hosted', 'gemini-voice-design')),
  voice_id text not null default '',
  voice_name text not null default 'My Voice',
  voice_style_prompt text not null default 'Warm, grounded, conversational tone',
  voice_transcript text not null default '',
  base_voice_name text not null default 'Charon' check (base_voice_name in ('Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr')),
  active_voice_doc_id uuid,
  monthly_budget_cents integer not null default 5000 check (monthly_budget_cents >= 0),
  balance_cents integer not null default 0 check (balance_cents >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 2. Workspace Members
create table if not exists public.workspace_members (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  email text not null,
  display_name text not null default '',
  role text not null check (role in ('owner', 'admin', 'staff')),
  active boolean not null default true,
  invite_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, user_id)
);

-- 3. Staff Invites
create table if not exists public.staff_invites (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  email text not null,
  name text not null default '',
  role text not null default 'staff' check (role in ('staff', 'admin')),
  token text not null unique default encode(gen_random_bytes(16), 'hex'),
  status text not null default 'pending' check (status in ('pending', 'accepted', 'revoked')),
  created_by uuid not null references auth.users(id),
  accepted_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 4. Contacts
create table if not exists public.contacts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 120),
  phone text not null check (char_length(phone) between 4 and 32),
  company text not null default '',
  notes text not null default '',
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 5. Voice Scripts
create table if not exists public.voice_scripts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 120),
  category text not null default 'greeting' check (category in ('greeting', 'appointment', 'follow-up', 'billing', 'support')),
  text text not null check (char_length(text) between 1 and 1000),
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 6. Cloned Voices
create table if not exists public.cloned_voices (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 120),
  voice_provider text not null default 'self-hosted',
  voice_id text not null default '',
  style_prompt text not null default '',
  transcript text not null default '',
  base_voice_name text not null default 'Charon' check (base_voice_name in ('Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr')),
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 7. Owned Phone Numbers (Server-written)
create table if not exists public.phone_numbers (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  phone_number text not null check (char_length(phone_number) between 4 and 32),
  friendly_name text not null default '',
  telephony_provider text not null check (telephony_provider in ('telnyx', 'twilio', 'signalwire', 'plivo')),
  provider_number_id text not null default '',
  monthly_cost_cents integer not null default 0,
  status text not null default 'active' check (status in ('active', 'released')),
  voice_enabled boolean not null default true,
  sms_enabled boolean not null default true,
  purchased_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 8. SMS Messages (Server-written)
create table if not exists public.sms_messages (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  contact_phone text not null check (char_length(contact_phone) between 4 and 32),
  contact_name text not null default '',
  direction text not null check (direction in ('inbound', 'outbound')),
  body text not null check (char_length(body) between 1 and 2000),
  status text not null check (status in ('received', 'queued', 'sent', 'delivered', 'failed')),
  provider text not null default 'signalwire',
  provider_message_id text not null default '',
  cost_cents numeric not null default 0,
  handled_by_uid uuid references auth.users(id),
  handled_by_name text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 9. Call Logs (Server-written)
create table if not exists public.call_logs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id),
  contact_phone text not null check (char_length(contact_phone) between 1 and 40),
  contact_name text not null default '',
  direction text not null check (direction in ('outbound', 'inbound')),
  status text not null check (status in ('ringing', 'active', 'completed', 'failed', 'local-preview')),
  voice_mode text not null default 'cloned-live' check (voice_mode in ('cloned-live', 'scripted-tts')),
  script_text text not null default '',
  duration_sec integer not null default 0,
  telephony_provider text not null default 'signalwire',
  voice_provider text not null default 'self-hosted',
  provider_call_id text not null default '',
  estimated_cost_cents numeric not null default 0,
  staff_uid uuid not null references auth.users(id),
  staff_name text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_workspace_members_user on public.workspace_members(user_id);
create index if not exists idx_workspace_members_ws on public.workspace_members(workspace_id);
create index if not exists idx_contacts_ws on public.contacts(workspace_id, created_at desc);
create index if not exists idx_voice_scripts_ws on public.voice_scripts(workspace_id, created_at desc);
create index if not exists idx_cloned_voices_ws_owner on public.cloned_voices(workspace_id, owner_id);
create index if not exists idx_phone_numbers_ws on public.phone_numbers(workspace_id, created_at desc);
create index if not exists idx_sms_messages_ws on public.sms_messages(workspace_id, created_at desc);
create index if not exists idx_call_logs_ws_user on public.call_logs(workspace_id, user_id, created_at desc);
create index if not exists idx_call_logs_provider_id on public.call_logs(provider_call_id);

-- Helper membership checks
create or replace function public.is_active_member(ws_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.workspace_members wm
    where wm.workspace_id = ws_id
      and wm.user_id = auth.uid()
      and wm.active = true
  );
$$;

create or replace function public.has_workspace_role(ws_id uuid, allowed_roles text[])
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.workspace_members wm
    where wm.workspace_id = ws_id
      and wm.user_id = auth.uid()
      and wm.active = true
      and wm.role = any(allowed_roles)
  );
$$;

-- Onboarding RPC: create_workspace
create or replace function public.create_workspace(workspace_name text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_name text;
  v_existing_ws uuid;
  v_ws_id uuid;
  v_clean_name text;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select wm.workspace_id into v_existing_ws
  from public.workspace_members wm
  where wm.user_id = v_uid
  limit 1;

  if v_existing_ws is not null then
    return jsonb_build_object('workspace_id', v_existing_ws, 'already_member', true);
  end if;

  select
    coalesce(u.email, ''),
    coalesce(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name', split_part(coalesce(u.email, ''), '@', 1), 'Owner')
  into v_email, v_name
  from auth.users u
  where u.id = v_uid;

  v_clean_name := coalesce(nullif(trim(workspace_name), ''), split_part(v_name, ' ', 1) || ' Workspace');

  insert into public.workspaces (name, owner_id, owner_name)
  values (left(v_clean_name, 120), v_uid, left(v_name, 120))
  returning id into v_ws_id;

  insert into public.workspace_members (workspace_id, user_id, email, display_name, role, active)
  values (v_ws_id, v_uid, lower(v_email), left(v_name, 120), 'owner', true);

  return jsonb_build_object('workspace_id', v_ws_id, 'role', 'owner');
end;
$$;

-- Onboarding RPC: accept_invite
create or replace function public.accept_invite(invite_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_name text;
  v_inv record;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select
    lower(coalesce(u.email, '')),
    coalesce(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name', split_part(coalesce(u.email, ''), '@', 1), 'Member')
  into v_email, v_name
  from auth.users u
  where u.id = v_uid;

  select * into v_inv
  from public.staff_invites si
  where si.token = trim(invite_token)
    and si.status = 'pending'
  limit 1;

  if v_inv is null then
    raise exception 'Invite token is invalid or no longer pending';
  end if;

  if v_inv.email <> '' and lower(v_inv.email) <> v_email then
    raise exception 'This invite was issued for a different email address';
  end if;

  insert into public.workspace_members (workspace_id, user_id, email, display_name, role, active, invite_id)
  values (v_inv.workspace_id, v_uid, v_email, left(coalesce(nullif(v_inv.name, ''), v_name), 120), v_inv.role, true, v_inv.id)
  on conflict (workspace_id, user_id) do update
    set active = true,
        role = excluded.role,
        updated_at = now();

  update public.staff_invites
  set status = 'accepted',
      accepted_by = v_uid,
      updated_at = now()
  where id = v_inv.id;

  return jsonb_build_object('workspace_id', v_inv.workspace_id, 'role', v_inv.role);
end;
$$;

-- Enable Row Level Security
alter table public.workspaces enable row level security;
alter table public.workspace_members enable row level security;
alter table public.staff_invites enable row level security;
alter table public.contacts enable row level security;
alter table public.voice_scripts enable row level security;
alter table public.cloned_voices enable row level security;
alter table public.phone_numbers enable row level security;
alter table public.sms_messages enable row level security;
alter table public.call_logs enable row level security;

-- Read policies (all mutations on sensitive entities happen via server secret key)
drop policy if exists "workspaces_member_select" on public.workspaces;
create policy "workspaces_member_select" on public.workspaces
  for select to authenticated
  using (public.is_active_member(id));

drop policy if exists "members_workspace_select" on public.workspace_members;
create policy "members_workspace_select" on public.workspace_members
  for select to authenticated
  using (public.is_active_member(workspace_id) or user_id = auth.uid());

drop policy if exists "invites_admin_select" on public.staff_invites;
create policy "invites_admin_select" on public.staff_invites
  for select to authenticated
  using (
    public.has_workspace_role(workspace_id, array['owner', 'admin'])
    or lower(email) = lower(coalesce(auth.jwt()->>'email', ''))
  );

drop policy if exists "contacts_member_select" on public.contacts;
create policy "contacts_member_select" on public.contacts
  for select to authenticated
  using (public.is_active_member(workspace_id));

drop policy if exists "voice_scripts_member_select" on public.voice_scripts;
create policy "voice_scripts_member_select" on public.voice_scripts
  for select to authenticated
  using (public.is_active_member(workspace_id));

drop policy if exists "cloned_voices_owner_select" on public.cloned_voices;
create policy "cloned_voices_owner_select" on public.cloned_voices
  for select to authenticated
  using (public.is_active_member(workspace_id) and owner_id = auth.uid());

drop policy if exists "phone_numbers_member_select" on public.phone_numbers;
create policy "phone_numbers_member_select" on public.phone_numbers
  for select to authenticated
  using (public.is_active_member(workspace_id));

drop policy if exists "sms_messages_member_select" on public.sms_messages;
create policy "sms_messages_member_select" on public.sms_messages
  for select to authenticated
  using (public.is_active_member(workspace_id));

drop policy if exists "call_logs_own_select" on public.call_logs;
create policy "call_logs_own_select" on public.call_logs
  for select to authenticated
  using (public.is_active_member(workspace_id) and user_id = auth.uid());
