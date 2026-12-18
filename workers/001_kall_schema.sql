-- Kall: first Supabase migration. Run once in a NEW project (SQL Editor).
-- The browser gets limited access. Calls, SMS, numbers, voices status and consent
-- are written only by your server using the service role key.

create table public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 120),
  owner_id uuid not null references auth.users(id),
  approved boolean not null default false,  -- you set this; server must check it before spending money
  phone_number text not null default '',
  telephony_provider text not null default 'signalwire'
    check (telephony_provider in ('telnyx','twilio','signalwire')),
  monthly_budget_cents int not null default 0 check (monthly_budget_cents >= 0),
  balance_cents int not null default 0 check (balance_cents >= 0),
  created_at timestamptz not null default now()
);

create table public.members (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  email text not null,
  display_name text not null default '',
  role text not null check (role in ('owner','admin','staff')),
  active boolean not null default true,
  active_voice_id uuid,
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create table public.staff_invites (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  email text not null check (email = lower(email)),
  name text not null default '',
  role text not null default 'staff' check (role in ('admin','staff')),
  status text not null default 'pending' check (status in ('pending','accepted','revoked')),
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now()
);

create table public.voices (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  sample_path text not null,
  status text not null default 'pending' check (status in ('pending','verified','rejected')),
  created_at timestamptz not null default now(),
  unique (id, owner_id)
);

-- A member can only select a voice they own.
alter table public.members add foreign key (active_voice_id, user_id)
  references public.voices (id, owner_id) on delete set null (active_voice_id);

create table public.voice_consents (
  id uuid primary key default gen_random_uuid(),
  voice_id uuid not null references public.voices(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  sentence text not null,
  recording_path text not null,
  created_at timestamptz not null default now()
);

create table public.phone_numbers (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  phone_number text not null unique,
  friendly_name text not null default '',
  provider text not null,
  provider_number_id text not null default '',
  monthly_cost_cents int not null default 0,
  status text not null default 'active' check (status in ('active','released')),
  purchased_by uuid references auth.users(id),
  created_at timestamptz not null default now()
);

create table public.contacts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null,
  phone text not null,
  company text not null default '',
  notes text not null default '',
  created_by uuid not null default auth.uid() references auth.users(id),
  created_at timestamptz not null default now()
);

create table public.calls (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  staff_id uuid references auth.users(id),
  voice_id uuid references public.voices(id) on delete set null,
  contact_phone text not null,
  contact_name text not null default '',
  direction text not null check (direction in ('inbound','outbound')),
  status text not null check (status in ('ringing','active','completed','failed')),
  provider_call_id text unique,
  duration_sec int not null default 0,
  estimated_cost_cents int not null default 0,
  created_at timestamptz not null default now()
);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  contact_phone text not null,
  direction text not null check (direction in ('inbound','outbound')),
  body text not null check (char_length(body) <= 1600),
  status text not null check (status in ('received','queued','sent','delivered','failed')),
  provider_message_id text,
  handled_by uuid references auth.users(id),
  created_at timestamptz not null default now()
);

create table public.voice_scripts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  title text not null,
  category text not null check (category in ('greeting','appointment','follow-up','billing','support')),
  text text not null check (char_length(text) <= 1000),
  created_by uuid not null default auth.uid() references auth.users(id),
  created_at timestamptz not null default now()
);

-- Helper checks
create function public.is_member(ws uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.members
    where workspace_id = ws and user_id = auth.uid() and active) $$;

create function public.has_role(ws uuid, roles text[]) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.members
    where workspace_id = ws and user_id = auth.uid() and active and role = any(roles)) $$;

create function public.create_workspace(ws_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare ws uuid;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  if exists (select 1 from public.workspaces where owner_id = auth.uid())
    then raise exception 'You already have a workspace'; end if;
  insert into public.workspaces (name, owner_id) values (ws_name, auth.uid()) returning id into ws;
  insert into public.members (workspace_id, user_id, email, role)
    values (ws, auth.uid(), auth.jwt()->>'email', 'owner');
  return ws;
end $$;

create function public.accept_invite(invite uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare i public.staff_invites; mail text;
begin
  select lower(email) into mail from auth.users
    where id = auth.uid() and email_confirmed_at is not null;
  select * into i from public.staff_invites
    where id = invite and status = 'pending' and email = mail for update;
  if i.id is null then raise exception 'No valid invite'; end if;
  insert into public.members (workspace_id, user_id, email, display_name, role)
    values (i.workspace_id, auth.uid(), mail, i.name, i.role)
    on conflict (workspace_id, user_id) do update set active = true, role = excluded.role
    where public.members.role <> 'owner';
  update public.staff_invites set status = 'accepted' where id = i.id;
  return i.workspace_id;
end $$;

create function public.set_active_voice(ws uuid, voice uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_member(ws) then raise exception 'Not a member'; end if;
  if voice is not null and not exists (select 1 from public.voices
      where id = voice and workspace_id = ws and owner_id = auth.uid() and status = 'verified')
    then raise exception 'Voice not available'; end if;
  update public.members set active_voice_id = voice where workspace_id = ws and user_id = auth.uid();
end $$;

revoke execute on function public.create_workspace(text), public.accept_invite(uuid),
  public.set_active_voice(uuid, uuid) from public, anon;
grant execute on function public.create_workspace(text), public.accept_invite(uuid),
  public.set_active_voice(uuid, uuid) to authenticated;

-- Lock everything, then open only what the browser needs
do $$
declare t text;
begin
  foreach t in array array['workspaces','members','staff_invites','voices','voice_consents',
    'phone_numbers','contacts','calls','messages','voice_scripts'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;

grant select on public.workspaces, public.members, public.staff_invites, public.voices,
  public.phone_numbers, public.contacts, public.calls, public.messages, public.voice_scripts to authenticated;
grant update (name, monthly_budget_cents) on public.workspaces to authenticated;
grant update (display_name, role, active) on public.members to authenticated;
grant insert (workspace_id, email, name, role, created_by), update (status) on public.staff_invites to authenticated;
grant delete on public.contacts, public.voice_scripts to authenticated;
grant insert (workspace_id, name, phone, company, notes), update (name, phone, company, notes)
  on public.contacts to authenticated;
grant insert (workspace_id, title, category, text), update (title, category, text)
  on public.voice_scripts to authenticated;

create policy ws_read on public.workspaces for select to authenticated using (public.is_member(id));
create policy ws_update on public.workspaces for update to authenticated
  using (public.has_role(id, array['owner'])) with check (public.has_role(id, array['owner']));

create policy members_read on public.members for select to authenticated using (public.is_member(workspace_id));
create policy members_update on public.members for update to authenticated
  using (role <> 'owner' and public.has_role(workspace_id, array['owner']))
  with check (role <> 'owner' and public.has_role(workspace_id, array['owner']));

create policy invites_read on public.staff_invites for select to authenticated
  using (public.has_role(workspace_id, array['owner']) or email = lower(auth.jwt()->>'email'));
create policy invites_insert on public.staff_invites for insert to authenticated
  with check (created_by = auth.uid() and public.has_role(workspace_id, array['owner']));
create policy invites_revoke on public.staff_invites for update to authenticated
  using (status = 'pending' and public.has_role(workspace_id, array['owner']))
  with check (status = 'revoked');

create policy voices_read on public.voices for select to authenticated
  using (public.is_member(workspace_id)
    and (owner_id = auth.uid() or public.has_role(workspace_id, array['owner','admin'])));

create policy numbers_read on public.phone_numbers for select to authenticated using (public.is_member(workspace_id));
create policy calls_read on public.calls for select to authenticated
  using (public.is_member(workspace_id)
    and (staff_id = auth.uid() or public.has_role(workspace_id, array['owner','admin'])));
create policy messages_read on public.messages for select to authenticated using (public.is_member(workspace_id));

create policy contacts_all on public.contacts for all to authenticated
  using (public.is_member(workspace_id))
  with check (public.is_member(workspace_id));
create policy scripts_all on public.voice_scripts for all to authenticated
  using (public.is_member(workspace_id)) with check (public.is_member(workspace_id));

-- Private buckets. No browser policies: the server uploads and reads with the service role.
insert into storage.buckets (id, name, public) values
  ('voice-samples','voice-samples',false), ('voice-consents','voice-consents',false);
