-- M7 ERP — Equipe da empresa (convites e permissões feitos pelo dono/administrador)
-- Rode no Supabase: SQL Editor > New query > cole tudo > Run.
-- ATENÇÃO: teste primeiro em um projeto de homologação. Este arquivo assume que existe
-- public.company_memberships(company_id uuid, user_id uuid, role text, status text).
-- Se essa tabela tiver outras colunas obrigatórias (NOT NULL sem default), ajuste os INSERTs abaixo.

create table if not exists public.company_team_invites (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null,
  email       text not null,
  role        text not null,
  invited_by  uuid,
  created_at  timestamptz not null default now(),
  claimed_at  timestamptz
);
create unique index if not exists company_team_invites_pending_uq
  on public.company_team_invites (company_id, lower(email)) where claimed_at is null;
alter table public.company_team_invites enable row level security;  -- sem policies: só as funções abaixo acessam

-- Papel do usuário logado na empresa (somente vínculo ativo)
create or replace function public._team_caller_role(p_company_id uuid)
returns text language sql stable security definer set search_path = public as $$
  select m.role from public.company_memberships m
   where m.company_id = p_company_id and m.user_id = auth.uid() and m.status = 'active' limit 1
$$;

create or replace function public.company_list_members_v1(p_company_id uuid)
returns table(email text, role text, status text, is_me boolean)
language plpgsql stable security definer set search_path = public, auth as $$
begin
  if coalesce(public._team_caller_role(p_company_id),'') not in ('owner','admin') then
    raise exception 'insufficient permission' using errcode = '42501';
  end if;
  return query
    select u.email::text, m.role::text, m.status::text, (m.user_id = auth.uid())
      from public.company_memberships m join auth.users u on u.id = m.user_id
     where m.company_id = p_company_id
    union all
    select i.email, i.role, 'invited', false
      from public.company_team_invites i
     where i.company_id = p_company_id and i.claimed_at is null
    order by 1;
end $$;

create or replace function public.company_invite_member_v1(p_company_id uuid, p_email text, p_role text)
returns text language plpgsql security definer set search_path = public, auth as $$
declare caller text := public._team_caller_role(p_company_id); v_email text := lower(trim(p_email)); v_uid uuid;
begin
  if coalesce(caller,'') not in ('owner','admin') then raise exception 'insufficient permission' using errcode='42501'; end if;
  if p_role not in ('admin','manager','cashier','salesperson','stock_operator','read_only') then raise exception 'invalid role'; end if;
  if p_role = 'admin' and caller <> 'owner' then raise exception 'insufficient permission' using errcode='42501'; end if;
  if v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' then raise exception 'invalid email'; end if;

  select id into v_uid from auth.users where lower(email) = v_email limit 1;
  if v_uid is not null then
    if exists (select 1 from public.company_memberships where company_id = p_company_id and user_id = v_uid and role = 'owner') then
      raise exception 'insufficient permission' using errcode='42501';
    end if;
    if exists (select 1 from public.company_memberships where company_id = p_company_id and user_id = v_uid) then
      update public.company_memberships set role = p_role, status = 'active' where company_id = p_company_id and user_id = v_uid;
    else
      insert into public.company_memberships(company_id, user_id, role, status) values (p_company_id, v_uid, p_role, 'active');
    end if;
    return 'linked';
  end if;

  delete from public.company_team_invites where company_id = p_company_id and lower(email) = v_email and claimed_at is null;
  insert into public.company_team_invites(company_id, email, role, invited_by) values (p_company_id, v_email, p_role, auth.uid());
  return 'invited';
end $$;

create or replace function public.company_set_member_status_v1(p_company_id uuid, p_email text, p_status text)
returns void language plpgsql security definer set search_path = public, auth as $$
declare caller text := public._team_caller_role(p_company_id); v_email text := lower(trim(p_email)); v_uid uuid; v_role text;
begin
  if coalesce(caller,'') not in ('owner','admin') then raise exception 'insufficient permission' using errcode='42501'; end if;
  if p_status not in ('active','disabled') then raise exception 'invalid status'; end if;
  select id into v_uid from auth.users where lower(email) = v_email limit 1;
  if v_uid is null then
    -- convite ainda não aceito: desativar = cancelar
    if p_status = 'disabled' then
      delete from public.company_team_invites where company_id = p_company_id and lower(email) = v_email and claimed_at is null;
    end if;
    return;
  end if;
  if v_uid = auth.uid() then raise exception 'insufficient permission' using errcode='42501'; end if;
  select role into v_role from public.company_memberships where company_id = p_company_id and user_id = v_uid;
  if v_role is null then raise exception 'member not found'; end if;
  if v_role = 'owner' or (v_role = 'admin' and caller <> 'owner') then raise exception 'insufficient permission' using errcode='42501'; end if;
  update public.company_memberships set status = p_status where company_id = p_company_id and user_id = v_uid;
end $$;

create or replace function public.company_set_member_role_v1(p_company_id uuid, p_email text, p_role text)
returns void language plpgsql security definer set search_path = public, auth as $$
declare caller text := public._team_caller_role(p_company_id); v_uid uuid; v_role text;
begin
  if coalesce(caller,'') not in ('owner','admin') then raise exception 'insufficient permission' using errcode='42501'; end if;
  if p_role not in ('admin','manager','cashier','salesperson','stock_operator','read_only') then raise exception 'invalid role'; end if;
  if p_role = 'admin' and caller <> 'owner' then raise exception 'insufficient permission' using errcode='42501'; end if;
  select id into v_uid from auth.users where lower(email) = lower(trim(p_email)) limit 1;
  if v_uid is null or v_uid = auth.uid() then raise exception 'insufficient permission' using errcode='42501'; end if;
  select role into v_role from public.company_memberships where company_id = p_company_id and user_id = v_uid;
  if v_role is null then raise exception 'member not found'; end if;
  if v_role = 'owner' or (v_role = 'admin' and caller <> 'owner') then raise exception 'insufficient permission' using errcode='42501'; end if;
  update public.company_memberships set role = p_role where company_id = p_company_id and user_id = v_uid;
end $$;

-- Chamada pelo app logo após o login: transforma convites pendentes do e-mail do usuário em vínculo ativo.
create or replace function public.claim_team_invites_v1()
returns integer language plpgsql security definer set search_path = public, auth as $$
declare r record; n integer := 0; v_email text := lower(coalesce(auth.jwt() ->> 'email',''));
begin
  if auth.uid() is null or v_email = '' then return 0; end if;
  for r in select * from public.company_team_invites where lower(email) = v_email and claimed_at is null loop
    if exists (select 1 from public.company_memberships where company_id = r.company_id and user_id = auth.uid()) then
      update public.company_memberships set role = r.role, status = 'active'
       where company_id = r.company_id and user_id = auth.uid() and role <> 'owner';
    else
      insert into public.company_memberships(company_id, user_id, role, status) values (r.company_id, auth.uid(), r.role, 'active');
    end if;
    update public.company_team_invites set claimed_at = now() where id = r.id;
    n := n + 1;
  end loop;
  return n;
end $$;

revoke all on function public._team_caller_role(uuid), public.company_list_members_v1(uuid),
  public.company_invite_member_v1(uuid,text,text), public.company_set_member_status_v1(uuid,text,text),
  public.company_set_member_role_v1(uuid,text,text), public.claim_team_invites_v1() from public, anon;
grant execute on function public.company_list_members_v1(uuid), public.company_invite_member_v1(uuid,text,text),
  public.company_set_member_status_v1(uuid,text,text), public.company_set_member_role_v1(uuid,text,text),
  public.claim_team_invites_v1() to authenticated;
