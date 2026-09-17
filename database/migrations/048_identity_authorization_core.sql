-- Batch 1 candidate: single-use invitations. Not for use before isolated gates.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create function public.core_platform_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists(select 1 from public.profiles where id=auth.uid() and role='super_admin' and is_active=true);
$$;
create function public.core_company_id()
returns uuid language sql stable security definer set search_path = public as $$
  select company_id from public.profiles where id=auth.uid() and is_active=true;
$$;

-- INVOKER is intentional: trusted function ownership, not caller-set GUCs,
-- distinguishes validated enrollment/admin writes from direct client updates.
create or replace function public.guard_profile_sensitive_update()
returns trigger language plpgsql security invoker set search_path = public as $$
begin
  if current_user not in ('postgres','supabase_admin','service_role') and (
    new.id is distinct from old.id or new.role is distinct from old.role
    or new.company_id is distinct from old.company_id or new.branch_id is distinct from old.branch_id
    or new.is_active is distinct from old.is_active or new.created_at is distinct from old.created_at
    or new.is_branch_manager is distinct from old.is_branch_manager or new.region_id is distinct from old.region_id
  ) then raise exception 'Administrative profile fields require a controlled server operation' using errcode='42501'; end if;
  return new;
end;
$$;

do $$ declare p record; begin
  for p in select policyname from pg_policies where schemaname='public' and tablename='profiles' loop
    execute format('drop policy %I on public.profiles',p.policyname);
  end loop;
end $$;
create policy core_profile_read on public.profiles for select to authenticated
  using(id=auth.uid() or company_id=public.core_company_id() or public.core_platform_admin());
create policy core_profile_update on public.profiles for update to authenticated
  using(id=auth.uid() or public.core_platform_admin())
  with check(id=auth.uid() or public.core_platform_admin());
revoke insert,update,delete on public.profiles from anon,authenticated;
grant update(full_name,avatar_initials,employee_id,avatar_url) on public.profiles to authenticated;

create function public.admin_update_profile(p_user_id uuid,p_updates jsonb)
returns public.profiles language plpgsql security definer set search_path = public as $$
declare old_p public.profiles%rowtype; new_p public.profiles%rowtype;
begin
  if not public.core_platform_admin() or p_user_id=auth.uid() then
    raise exception 'Platform administrator permission required; self administration is forbidden' using errcode='42501';
  end if;
  if p_updates is null or jsonb_typeof(p_updates)<>'object' then raise exception 'Invalid updates'; end if;
  if exists(select 1 from jsonb_object_keys(p_updates) k where k not in ('role','company_id','branch_id','is_active')) then
    raise exception 'Unsupported administrative field';
  end if;
  select * into old_p from public.profiles where id=p_user_id for update;
  if not found then raise exception 'Profile not found'; end if;
  new_p:=jsonb_populate_record(old_p,p_updates);
  if new_p.role not in ('super_admin','manager','area_manager','store_manager','vm') or new_p.role is null then raise exception 'Invalid role'; end if;
  if new_p.company_id is not null and not exists(select 1 from public.companies where id=new_p.company_id and is_active=true) then raise exception 'Invalid company'; end if;
  if new_p.role in ('manager','area_manager','super_admin') then new_p.branch_id:=null; end if;
  if new_p.branch_id is not null and not exists(select 1 from public.branches where id=new_p.branch_id and company_id=new_p.company_id and is_active=true) then raise exception 'Invalid company branch'; end if;
  update public.profiles set role=new_p.role,company_id=new_p.company_id,branch_id=new_p.branch_id,is_active=new_p.is_active,updated_at=now()
    where id=p_user_id returning * into new_p;
  if old_p.company_id is distinct from new_p.company_id or new_p.role<>'area_manager' then
    delete from public.manager_branches where manager_id=p_user_id;
  end if;
  return new_p;
end;
$$;
create function public.admin_delete_profile(p_user_id uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.core_platform_admin() or p_user_id=auth.uid() then raise exception 'Platform administrator permission required' using errcode='42501'; end if;
  delete from public.profiles where id=p_user_id;
end;
$$;

do $$ declare p record; begin
  for p in select policyname from pg_policies where schemaname='public' and tablename='manager_branches' loop
    execute format('drop policy %I on public.manager_branches',p.policyname);
  end loop;
end $$;
create policy core_manager_branch_read on public.manager_branches for select to authenticated
  using(public.core_platform_admin() or (manager_id=auth.uid() and public.core_company_id() is not null)
    or exists(select 1 from public.profiles p where p.id=manager_id and p.company_id=public.core_company_id() and public.is_head_vm()));
revoke insert,update,delete on public.manager_branches from anon,authenticated;
create function public.admin_set_manager_branches(p_manager_id uuid,p_branch_ids uuid[])
returns void language plpgsql security definer set search_path = public as $$
declare p public.profiles%rowtype;
begin
  if not public.core_platform_admin() then raise exception 'Platform administrator permission required' using errcode='42501'; end if;
  select * into p from public.profiles where id=p_manager_id for update;
  if not found or p.role<>'area_manager' or p.company_id is null or p.is_active is not true then raise exception 'Active scoped Area Manager required'; end if;
  if exists(select 1 from unnest(coalesce(p_branch_ids,'{}'::uuid[])) x where x is null or not exists(select 1 from public.branches b where b.id=x and b.company_id=p.company_id and b.is_active=true)) then
    raise exception 'Invalid company branch assignment' using errcode='42501';
  end if;
  delete from public.manager_branches where manager_id=p_manager_id;
  insert into public.manager_branches(manager_id,branch_id) select p_manager_id,x from (select distinct unnest(coalesce(p_branch_ids,'{}'::uuid[])) x) s;
end;
$$;

-- A code is a bearer enrollment credential, not arbitrary company_id access.
create function public.lookup_enrollment_branches(p_code text)
returns table(id uuid,name text,region text)
language sql stable security definer set search_path = public as $$
  select b.id,b.name,b.region from public.invites i
  join public.companies c on c.id=i.company_id and c.is_active=true
  join public.branches b on b.company_id=c.id and b.is_active=true
  where upper(trim(i.code))=upper(trim(coalesce(p_code,''))) and i.used_by is null and i.used_at is null
    and i.expires_at>now() and i.role in ('vm','store_manager','area_manager')
    and (i.branch_ids is null or b.id=any(i.branch_ids))
    and (nullif(trim(i.region),'') is null or lower(trim(b.region))=any(select lower(trim(x)) from unnest(string_to_array(i.region,',')) x));
$$;
create function public.lookup_enrollment_regions(p_code text)
returns table(region text) language sql stable security definer set search_path = public as $$
  select distinct b.region from public.lookup_enrollment_branches(p_code) b where nullif(trim(b.region),'') is not null order by 1;
$$;

create or replace function public.lookup_scoped_invite(p_code text)
returns table(id uuid,company_id uuid,role text,branch_ids uuid[],region text,company_name text,company_logo_url text,company_accent_color text)
language sql stable security definer set search_path = public as $$
  select i.id,i.company_id,i.role,i.branch_ids,i.region,c.name,c.logo_url,c.accent_color from public.invites i
  join public.companies c on c.id=i.company_id and c.is_active=true
  where upper(trim(i.code))=upper(trim(coalesce(p_code,''))) and i.used_by is null and i.used_at is null
    and i.expires_at>now() and i.role in ('vm','store_manager','area_manager','manager') limit 1;
$$;
create or replace function public.lookup_company_by_code(p_code text)
returns table(id uuid,name text,logo_url text,accent_color text,role text)
language sql stable security definer set search_path = public as $$
  select i.company_id,i.company_name,i.company_logo_url,i.company_accent_color,i.role from public.lookup_scoped_invite(p_code) i;
$$;

create or replace function public.complete_profile_from_invite(p_code text,p_branch_id uuid default null,p_branch_ids uuid[] default null,p_employee_id text default null)
returns public.profiles language plpgsql security definer set search_path = public as $$
declare i public.invites%rowtype; p public.profiles%rowtype; allowed uuid[];
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode='42501'; end if;
  select * into p from public.profiles where id=auth.uid() for update;
  if not found or p.company_id is not null or p.branch_id is not null or p.role<>'vm' or p.is_active is not false then
    raise exception 'Only a new unbound profile may enroll' using errcode='42501';
  end if;
  if not exists(select 1 from auth.users where id=auth.uid() and email_confirmed_at is not null) then raise exception 'Email confirmation required' using errcode='42501'; end if;
  select * into i from public.invites where upper(trim(code))=upper(trim(coalesce(p_code,''))) for update;
  if not found or i.used_by is not null or i.used_at is not null or i.expires_at is null or i.expires_at<=now()
    or i.role not in ('vm','store_manager','area_manager','manager') then raise exception 'Invalid, expired, or used invite' using errcode='42501'; end if;
  if not exists(select 1 from public.companies where id=i.company_id and is_active=true) then raise exception 'Invalid enrollment company'; end if;
  select array_agg(b.id) into allowed from public.lookup_enrollment_branches(p_code) b;
  if i.role in ('vm','store_manager') then
    if p_branch_id is null or not coalesce(p_branch_id=any(allowed),false) or coalesce(cardinality(p_branch_ids),0)>0 then raise exception 'Branch outside invite scope' using errcode='42501'; end if;
  elsif i.role='area_manager' then
    if p_branch_id is not null or coalesce(cardinality(p_branch_ids),0)=0 or exists(select 1 from unnest(p_branch_ids) x where x is null or not coalesce(x=any(allowed),false)) then
      raise exception 'Managed branches outside invite scope' using errcode='42501';
    end if;
  elsif p_branch_id is not null or coalesce(cardinality(p_branch_ids),0)>0 then raise exception 'Company-wide invite does not accept branch assignment'; end if;
  update public.profiles set company_id=i.company_id,role=i.role,branch_id=case when i.role in ('vm','store_manager') then p_branch_id else null end,
    employee_id=nullif(trim(coalesce(p_employee_id,'')),''),is_active=true,updated_at=now() where id=auth.uid() returning * into p;
  if i.role='area_manager' then
    insert into public.manager_branches(manager_id,branch_id) select p.id,x from (select distinct unnest(p_branch_ids) x) s;
  end if;
  update public.invites set used_by=p.id,used_at=now() where id=i.id;
  return p;
end;
$$;

-- Existing ID-based RPCs remain useful only inside the active caller's scope.
create or replace function public.lookup_active_branches(p_company_id uuid)
returns table(id uuid,name text) language sql stable security definer set search_path = public as $$
  select b.id,b.name from public.branches b join public.profiles p on p.id=auth.uid() and p.is_active=true
  where b.company_id=p_company_id and p.company_id=p_company_id and b.is_active=true
    and (p.role in ('manager','super_admin') or (p.role='area_manager' and exists(select 1 from public.manager_branches m where m.manager_id=p.id and m.branch_id=b.id)) or b.id=p.branch_id) order by b.sort_order;
$$;
create or replace function public.lookup_regions(p_company_id uuid)
returns table(region text) language sql stable security definer set search_path = public as $$
  select distinct b.region from public.branches b join public.lookup_active_branches(p_company_id) a on a.id=b.id where nullif(trim(b.region),'') is not null order by 1;
$$;
create or replace function public.lookup_branches_by_region(p_company_id uuid,p_region text)
returns table(id uuid,name text) language sql stable security definer set search_path = public as $$
  select a.id,a.name from public.lookup_active_branches(p_company_id) a join public.branches b on b.id=a.id
  where lower(trim(b.region))=any(select lower(trim(x)) from unnest(string_to_array(p_region,',')) x);
$$;

alter table public.invites drop constraint invites_role_check;
alter table public.invites add constraint invites_role_check check(role in ('vm','store_manager','area_manager','manager'));
create unique index invites_code_normalized_unique_idx on public.invites(upper(trim(code)));
do $$ declare p record; begin
  for p in select policyname from pg_policies where schemaname='public' and tablename='invites' loop
    execute format('drop policy %I on public.invites',p.policyname);
  end loop;
end $$;
create policy core_invite_admin on public.invites for all to authenticated
  using(public.core_platform_admin()) with check(public.core_platform_admin());

-- Hide role-bearing company codes from normal session/company reads.
revoke select on public.companies from anon,authenticated;
grant select(id,name,slug,logo_url,accent_color,primary_color,is_active,created_at,updated_at) on public.companies to authenticated;
create function public.admin_list_companies()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.core_platform_admin() then raise exception 'Platform administrator permission required' using errcode='42501'; end if;
  return coalesce((select jsonb_agg(to_jsonb(c)||jsonb_build_object('settings',(select to_jsonb(s) from public.company_settings s where s.company_id=c.id)) order by c.created_at) from public.companies c),'[]'::jsonb);
end;
$$;

do $$ declare p record; begin
  for p in select policyname from pg_policies where schemaname='public' and tablename='companies' loop
    execute format('drop policy %I on public.companies',p.policyname);
  end loop;
end $$;
create policy core_company_read on public.companies for select to authenticated using(id=public.core_company_id() or public.core_platform_admin());
create policy core_company_admin on public.companies for all to authenticated using(public.core_platform_admin()) with check(public.core_platform_admin());

revoke all on function public.core_platform_admin(),public.core_company_id(),public.admin_update_profile(uuid,jsonb),public.admin_delete_profile(uuid),
 public.admin_set_manager_branches(uuid,uuid[]),public.admin_list_companies(),public.complete_profile_from_invite(text,uuid,uuid[],text),
 public.lookup_active_branches(uuid),public.lookup_regions(uuid),public.lookup_branches_by_region(uuid,text),
 public.lookup_company_by_code(text),public.lookup_scoped_invite(text),public.lookup_enrollment_branches(text),public.lookup_enrollment_regions(text)
 from public,anon,authenticated;
grant execute on function public.core_platform_admin(),public.core_company_id(),public.admin_update_profile(uuid,jsonb),public.admin_delete_profile(uuid),
 public.admin_set_manager_branches(uuid,uuid[]),public.admin_list_companies(),public.complete_profile_from_invite(text,uuid,uuid[],text),
 public.lookup_active_branches(uuid),public.lookup_regions(uuid),public.lookup_branches_by_region(uuid,text) to authenticated;
grant execute on function public.lookup_company_by_code(text),public.lookup_scoped_invite(text),public.lookup_enrollment_branches(text),public.lookup_enrollment_regions(text) to anon,authenticated;
notify pgrst,'reload schema';
commit;
