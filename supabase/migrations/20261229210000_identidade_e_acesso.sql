-- =============================================================================
-- EquipShare | Fase 1: identidade e acesso
--
-- Requisitos: PostgreSQL 13 ou superior e "Confirm email" ativado no Supabase Auth.
-- Nenhuma extensão é necessária: sha256(bytea) e gen_random_uuid() são nativas e ficam
-- em pg_catalog. Testes: docs/database/fase-1.test.mjs
-- =============================================================================

-- 0. PRÉ-REQUISITOS -----------------------------------------------------------
-- O corpo das funções só é resolvido na execução; sem isto, a falta apareceria no uso.

do $$
begin
  if to_regprocedure('pg_catalog.sha256(bytea)') is null
     or to_regprocedure('pg_catalog.gen_random_uuid()') is null then
    raise exception 'PostgreSQL 13 ou superior é necessário';
  end if;
end;
$$;

-- 1. SCHEMA E TIPOS -----------------------------------------------------------

-- Funções internas. Não deve ser exposto na API (Settings > API > Exposed schemas).
create schema private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

-- Super Admin não é um valor deste tipo: nenhum vínculo ou convite o representa.
create type public.membership_role as enum ('org_admin', 'manager', 'operator', 'employee');
create type public.membership_status as enum ('active', 'inactive');
create type public.organization_status as enum ('active', 'suspended');

-- 2. TABELAS ------------------------------------------------------------------
-- Nomes: o máximo conta o texto como será gravado; o mínimo ignora espaços nas pontas.

create table public.profiles (
  id         uuid primary key references auth.users (id) on delete cascade,
  email      text, -- cópia de auth.users, sincronizada por trigger
  full_name  text check (char_length(full_name) <= 120 and char_length(btrim(full_name)) >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.platform_admins (
  user_id    uuid primary key references public.profiles (id) on delete restrict,
  created_at timestamptz not null default now()
);

create table public.organizations (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(name) <= 120 and char_length(btrim(name)) >= 2),
  status     public.organization_status not null default 'active',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.units (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  name            text not null check (char_length(name) <= 120 and char_length(btrim(name)) >= 1),
  is_active       boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (organization_id, id) -- alvo das FKs compostas
);

create table public.departments (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  unit_id         uuid not null,
  name            text not null check (char_length(name) <= 120 and char_length(btrim(name)) >= 1),
  is_active       boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (organization_id, id),
  -- FK composta: a unidade tem de ser da mesma empresa.
  foreign key (organization_id, unit_id)
    references public.units (organization_id, id) on delete restrict
);

create table public.memberships (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  user_id         uuid not null references public.profiles (id) on delete restrict,
  role            public.membership_role not null,
  status          public.membership_status not null default 'active',
  deactivated_at  timestamptz, -- preenchido por trigger; invalida convites anteriores
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (organization_id, user_id), -- um vínculo por empresa
  unique (organization_id, id),
  check ((status = 'inactive') = (deactivated_at is not null))
);

create table public.membership_departments (
  organization_id uuid not null,
  membership_id   uuid not null,
  department_id   uuid not null,
  created_at      timestamptz not null default now(),
  primary key (membership_id, department_id),
  foreign key (organization_id, membership_id)
    references public.memberships (organization_id, id) on delete restrict,
  foreign key (organization_id, department_id)
    references public.departments (organization_id, id) on delete restrict
);

create table public.invitations (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  email           text not null check (email = lower(btrim(email)) and email like '_%@_%'
                    and char_length(email) <= 254),
  role            public.membership_role not null,
  department_id   uuid,
  token_hash      bytea not null unique, -- o token original nunca é gravado
  invited_by      uuid not null references public.profiles (id) on delete restrict,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null default now() + interval '7 days',
  accepted_at     timestamptz,
  accepted_by     uuid references public.profiles (id) on delete restrict,
  revoked_at      timestamptz,
  foreign key (organization_id, department_id)
    references public.departments (organization_id, id) on delete restrict,
  -- Administrador atua na empresa toda; os demais perfis exigem departamento.
  check ((role = 'org_admin') = (department_id is null)),
  check (expires_at > created_at and expires_at <= created_at + interval '7 days'),
  check ((accepted_at is null) = (accepted_by is null)),
  check (accepted_at is null or revoked_at is null)
);

-- Sem FKs de propósito: o histórico não depende da existência dos registros.
--
-- Origem dos campos de contexto (nenhum vem de header, parâmetro ou variável do cliente):
--   actor_id        "sub" do JWT, com a assinatura já verificada pela API. Em SQL direto
--                   o dono do banco pode simulá-lo.
--   action "rpc.*"  linha gravada pela própria função do backend. Só o dono das funções
--                   insere nesta tabela.
--   transaction_id  liga a linha "rpc.*" às alterações que ela causou. Uma alteração sem
--                   "rpc.*" na mesma transação foi escrita direta (RLS ou SQL).
--   connection_role papel que abriu a conexão. É só diagnóstico: NÃO identifica a origem
--                   nem o autor (toda a API usa a mesma conexão, "authenticator").
create table public.audit_logs (
  id              bigint generated always as identity primary key,
  occurred_at     timestamptz not null default clock_timestamp(),
  organization_id uuid, -- nulo em eventos da plataforma
  actor_id        uuid, -- nulo quando executado fora de uma sessão de usuário
  transaction_id  xid8 not null default pg_current_xact_id(),
  connection_role text not null default session_user,
  action          text not null, -- ex.: rpc.accept_invitation, memberships.insert
  target_type     text not null,
  target_id       uuid,
  old_data        jsonb,
  new_data        jsonb
);

-- 3. ÍNDICES (além dos criados por PK e UNIQUE) -------------------------------

create unique index units_name_key on public.units (organization_id, lower(btrim(name)));
create unique index departments_name_key on public.departments (unit_id, lower(btrim(name)));
create index departments_unit_idx on public.departments (organization_id, unit_id);
create index memberships_user_idx on public.memberships (user_id);
create index memberships_active_admins_idx on public.memberships (organization_id)
  where role = 'org_admin' and status = 'active';
create index membership_departments_membership_idx
  on public.membership_departments (organization_id, membership_id);
create index membership_departments_department_idx
  on public.membership_departments (organization_id, department_id);
-- No máximo um convite em aberto por e-mail em cada empresa.
create unique index invitations_open_key on public.invitations (organization_id, email)
  where accepted_at is null and revoked_at is null;
create index invitations_inviter_idx on public.invitations (organization_id, invited_by)
  where accepted_at is null and revoked_at is null;
create index invitations_department_idx on public.invitations (organization_id, department_id);
create index audit_logs_org_idx on public.audit_logs (organization_id, occurred_at desc);

-- 4. FUNÇÕES DE AUTORIZAÇÃO ---------------------------------------------------
-- SECURITY DEFINER evita recursão de RLS. O search_path fixo, com pg_temp por último,
-- e os nomes qualificados evitam sequestro de nomes.

-- Estar em platform_admins não basta: o e-mail da conta precisa estar confirmado.
create function private.is_platform_admin()
returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1
    from public.platform_admins a
    join auth.users u on u.id = a.user_id
    where a.user_id = auth.uid() and u.email_confirmed_at is not null
  );
$$;

-- Exige vínculo ativo E empresa ativa: suspender a empresa corta o acesso de todos.
create function private.has_role(p_org uuid, p_roles public.membership_role[])
returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1
    from public.memberships m
    join public.organizations o on o.id = m.organization_id
    where m.organization_id = p_org and m.user_id = auth.uid()
      and m.status = 'active' and m.role = any (p_roles) and o.status = 'active'
  );
$$;

create function private.is_org_member(p_org uuid)
returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select private.has_role(p_org, enum_range(null::public.membership_role));
$$;

create function private.is_org_admin(p_org uuid)
returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select private.has_role(p_org, array['org_admin']::public.membership_role[]);
$$;

-- O usuário atual é Gestor ativo, com este departamento sob sua responsabilidade.
create function private.manages_department(p_department uuid)
returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1
    from public.membership_departments md
    join public.memberships m on m.id = md.membership_id
    join public.organizations o on o.id = m.organization_id
    where md.department_id = p_department and m.user_id = auth.uid()
      and m.role = 'manager' and m.status = 'active' and o.status = 'active'
  );
$$;

-- Administrador vê todos os vínculos; Gestor, só os ativos dos seus departamentos.
create function private.can_view_membership(p_membership uuid)
returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from public.memberships target
    where target.id = p_membership
      and (
        private.is_org_admin(target.organization_id)
        or (target.status = 'active' and exists (
          select 1 from public.membership_departments td
          where td.membership_id = target.id and private.manages_department(td.department_id)
        ))
      )
  );
$$;

create function private.can_view_profile(p_user uuid)
returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from public.memberships m
    where m.user_id = p_user and private.can_view_membership(m.id)
  );
$$;

-- Regra única de convite. Recebe o usuário porque o aceite reavalia quem convidou;
-- por isso é interna e não pode ser executada por usuários.
create function private.member_can_invite(
  p_user uuid, p_org uuid, p_role public.membership_role, p_department uuid
)
returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1
    from public.memberships m
    join public.organizations o on o.id = m.organization_id
    where m.organization_id = p_org and m.user_id = p_user
      and m.status = 'active' and o.status = 'active'
      and (
        m.role = 'org_admin'
        or (
          m.role = 'manager' and p_role in ('operator', 'employee')
          and exists (
            select 1 from public.membership_departments md
            where md.membership_id = m.id and md.department_id = p_department
          )
        )
      )
  );
$$;

-- Versão exposta às políticas: só responde sobre o próprio usuário.
create function private.can_invite(
  p_org uuid, p_role public.membership_role, p_department uuid
)
returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select private.member_can_invite(auth.uid(), p_org, p_role, p_department);
$$;

create function private.is_department_available(p_org uuid, p_department uuid)
returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from public.departments d
    join public.units u on u.id = d.unit_id
    where d.id = p_department and d.organization_id = p_org and d.is_active and u.is_active
  );
$$;

-- Coloca em fila as mudanças de uma mesma empresa, inclusive a suspensão. As
-- permissões são sempre verificadas DEPOIS da trava, com os dados já confirmados.
-- Em manutenção por SQL direto, chame esta função antes de alterar vínculos.
create function private.lock_organization(p_org uuid)
returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  -- Em REPEATABLE READ a validação usaria uma fotografia antiga dos dados.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Alterações da empresa exigem isolamento READ COMMITTED';
  end if;
  perform 1 from public.organizations where id = p_org for no key update;
end;
$$;

-- Registra na auditoria qual função do backend foi executada.
create function private.log_operation(
  p_org uuid, p_operation text, p_target_type text, p_target_id uuid
)
returns void language sql security definer set search_path = pg_catalog, pg_temp as $$
  insert into public.audit_logs (organization_id, actor_id, action, target_type, target_id)
  values (p_org, auth.uid(), 'rpc.' || p_operation, p_target_type, p_target_id);
$$;

-- E-mail confirmado do usuário atual; falha se não houver.
create function private.require_verified_email()
returns text language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_email text;
begin
  select lower(btrim(u.email)) into v_email from auth.users u
  where u.id = auth.uid() and u.email_confirmed_at is not null;
  if v_email is null then
    raise exception 'É necessário entrar com um e-mail confirmado' using errcode = '42501';
  end if;
  return v_email;
end;
$$;

-- 5. TRIGGERS -----------------------------------------------------------------

create function private.set_updated_at()
returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger set_updated_at before update on public.profiles
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.organizations
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.units
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.departments
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.memberships
  for each row execute function private.set_updated_at();

-- Última barreira para todas as tabelas da empresa, seja qual for a origem (RPC, RLS
-- ou SQL direto): trava a empresa ANTES da alteração e exige que ela esteja ativa.
create function private.guard_organization()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_org uuid;
begin
  if tg_op = 'DELETE' then v_org := old.organization_id; else v_org := new.organization_id; end if;
  if tg_op = 'UPDATE' then
    if new.organization_id <> old.organization_id then
      raise exception 'Um registro não pode mudar de empresa' using errcode = '42501';
    end if;
  end if;
  perform private.lock_organization(v_org);
  if not exists (
    select 1 from public.organizations where id = v_org and status = 'active'
  ) then
    raise exception 'Operação indisponível para esta empresa' using errcode = '42501';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

create trigger guard_organization before insert or update or delete on public.units
  for each row execute function private.guard_organization();
create trigger guard_organization before insert or update or delete on public.departments
  for each row execute function private.guard_organization();
create trigger guard_organization before insert or update or delete on public.memberships
  for each row execute function private.guard_organization();
create trigger guard_organization before insert or update or delete on public.membership_departments
  for each row execute function private.guard_organization();
create trigger guard_organization before insert or update or delete on public.invitations
  for each row execute function private.guard_organization();

-- O mesmo para a própria empresa, em alterações diretas (RLS ou SQL): entra na fila das
-- demais operações, recusa isolamento com fotografia antiga e, se suspensa, só aceita a
-- mudança de situação. OLD já é a versão mais recente da linha neste ponto.
create function private.guard_organization_row()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform private.lock_organization(old.id);
  if tg_op = 'DELETE' then return old; end if;
  if new.id <> old.id then
    raise exception 'O identificador da empresa não pode mudar' using errcode = '42501';
  end if;
  if old.status = 'suspended' and new.name <> old.name then
    raise exception 'Operação indisponível para esta empresa' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger guard_organization before update or delete on public.organizations
  for each row execute function private.guard_organization_row();

-- As políticas RLS usam a fotografia do início do comando. Se ele esperou a trava, o
-- usuário pode ter deixado de ser administrador nesse intervalo. Este trigger roda depois
-- da trava e confere de novo, com dados atuais; a trava segue até o commit, então a
-- resposta não muda mais.
--
-- Falha fechada: só quem tem o papel do dono da tabela é dispensado (as RPCs, que são
-- SECURITY DEFINER e já conferiram a permissão, e a manutenção por SQL). Qualquer outro
-- papel, atual ou futuro, precisa ser um usuário administrador. Por isso esta função é
-- SECURITY INVOKER: current_user precisa ser quem de fato escreve.
-- A mensagem é igual à de guard_organization para não revelar a situação da empresa.
create function private.recheck_org_admin()
returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_org uuid;
begin
  if pg_has_role(current_user, (select relowner from pg_class where oid = tg_relid), 'MEMBER') then
    return new;
  end if;
  if tg_table_name = 'organizations' then v_org := new.id; else v_org := new.organization_id; end if;
  if not private.is_org_admin(v_org) then
    raise exception 'Operação indisponível para esta empresa' using errcode = '42501';
  end if;
  return new;
end;
$$;

-- Triggers do mesmo tipo rodam em ordem alfabética: guard_* (trava) antes de recheck_*.
create trigger recheck_org_admin before insert or update on public.units
  for each row execute function private.recheck_org_admin();
create trigger recheck_org_admin before insert or update on public.departments
  for each row execute function private.recheck_org_admin();
create trigger recheck_org_admin before update on public.organizations
  for each row execute function private.recheck_org_admin();

create function private.set_membership_state()
returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if new.user_id <> old.user_id then
      raise exception 'Um vínculo não pode mudar de usuário' using errcode = '42501';
    end if;
    if new.status = old.status then
      new.deactivated_at := old.deactivated_at;
      return new;
    end if;
  end if;
  new.deactivated_at := case when new.status = 'inactive' then clock_timestamp() end;
  return new;
end;
$$;

create trigger set_membership_state before insert or update on public.memberships
  for each row execute function private.set_membership_state();

-- Perfil criado e sincronizado a partir do Auth. Os metadados são editáveis pelo
-- usuário: servem apenas para o nome, nunca para permissões.
create function private.sync_profile()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  insert into public.profiles (id, email, full_name)
  values (
    new.id, lower(btrim(new.email)),
    nullif(left(btrim(new.raw_user_meta_data ->> 'full_name'), 120), '')
  )
  on conflict (id) do update set email = excluded.email;
  return new;
end;
$$;

create trigger on_auth_user_changed after insert or update of email on auth.users
  for each row execute function private.sync_profile();

insert into public.profiles (id, email) -- usuários que já existirem
select id, lower(btrim(email)) from auth.users on conflict (id) do nothing;

-- A empresa nunca fica sem administrador ativo. guard_organization já travou a empresa
-- antes da alteração; aqui, na mesma transação, o resultado final é validado.
-- Só não se aplica se a própria empresa já não existir, isto é, se foi excluída.
create function private.ensure_org_admin()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_org uuid;
begin
  if tg_table_name = 'organizations' then
    v_org := new.id;
  else
    v_org := old.organization_id;
  end if;
  perform private.lock_organization(v_org);
  if not exists (select 1 from public.organizations where id = v_org) then
    return null;
  end if;
  if not exists (
    select 1 from public.memberships
    where organization_id = v_org and role = 'org_admin' and status = 'active'
  ) then
    raise exception 'A empresa precisa ter ao menos um administrador ativo'
      using errcode = '23514';
  end if;
  return null;
end;
$$;

-- Validação ao fim do comando. SQL direto pode adiá-la até o commit com
-- SET CONSTRAINTS (para trocar administradores), mas nunca evitá-la.
--
-- Excluir uma empresa só é possível por SQL direto, com ela ativa e em uma transação:
-- SET CONSTRAINTS ALL DEFERRED, private.lock_organization(id) e DELETE em invitations,
-- membership_departments, memberships, departments, units e organizations. A auditoria fica.
create constraint trigger ensure_org_admin_on_update after update on public.memberships
  deferrable initially immediate
  for each row when (
    old.role = 'org_admin' and old.status = 'active'
    and (new.role <> 'org_admin' or new.status <> 'active')
  ) execute function private.ensure_org_admin();
create constraint trigger ensure_org_admin_on_delete after delete on public.memberships
  deferrable initially immediate
  for each row when (old.role = 'org_admin' and old.status = 'active')
  execute function private.ensure_org_admin();
-- Verificado no commit: não é possível criar uma empresa sem administrador.
create constraint trigger ensure_org_admin_on_create after insert on public.organizations
  deferrable initially deferred
  for each row execute function private.ensure_org_admin();

-- Registra somente as colunas listadas em cada trigger. Uma coluna nova não entra na
-- auditoria sem decisão explícita, e nem token_hash nem e-mails são copiados para cá.
create function private.write_audit_log()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_old jsonb;
  v_new jsonb;
  v_row jsonb;
begin
  if tg_op <> 'INSERT' then
    v_row := to_jsonb(old);
    select jsonb_object_agg(c, v_row -> c) into v_old from unnest(tg_argv) c;
  end if;
  if tg_op <> 'DELETE' then
    v_row := to_jsonb(new);
    select jsonb_object_agg(c, v_row -> c) into v_new from unnest(tg_argv) c;
  end if;
  if tg_op = 'UPDATE' and v_old = v_new then return null; end if;

  insert into public.audit_logs
    (organization_id, actor_id, action, target_type, target_id, old_data, new_data)
  values (
    case when tg_table_name = 'organizations' then (v_row ->> 'id')::uuid
         else (v_row ->> 'organization_id')::uuid end,
    auth.uid(), tg_table_name || '.' || lower(tg_op), tg_table_name,
    coalesce(v_row ->> 'id', v_row ->> 'membership_id', v_row ->> 'user_id')::uuid,
    v_old, v_new
  );
  return null;
end;
$$;

create trigger audit after insert or update or delete on public.platform_admins
  for each row execute function private.write_audit_log('user_id');
create trigger audit after insert or update or delete on public.organizations
  for each row execute function private.write_audit_log('name', 'status');
create trigger audit after insert or update or delete on public.units
  for each row execute function private.write_audit_log('name', 'is_active');
create trigger audit after insert or update or delete on public.departments
  for each row execute function private.write_audit_log('unit_id', 'name', 'is_active');
create trigger audit after insert or update or delete on public.memberships
  for each row execute function private.write_audit_log('user_id', 'role', 'status');
create trigger audit after insert or update or delete on public.membership_departments
  for each row execute function private.write_audit_log('membership_id', 'department_id');
create trigger audit after insert or update or delete on public.invitations
  for each row execute function private.write_audit_log(
    'role', 'department_id', 'invited_by', 'expires_at', 'accepted_at', 'accepted_by', 'revoked_at'
  );

create function private.reject_audit_change()
returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  raise exception 'audit_logs aceita somente inclusão' using errcode = '42501';
end;
$$;

create trigger append_only before update or delete or truncate on public.audit_logs
  for each statement execute function private.reject_audit_change();

-- TRUNCATE não dispara triggers de linha: ignoraria a auditoria e a regra do
-- último administrador.
create function private.reject_truncate()
returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  raise exception 'TRUNCATE não é permitido em %', tg_table_name using errcode = '42501';
end;
$$;

create trigger no_truncate before truncate on public.platform_admins
  for each statement execute function private.reject_truncate();
create trigger no_truncate before truncate on public.organizations
  for each statement execute function private.reject_truncate();
create trigger no_truncate before truncate on public.units
  for each statement execute function private.reject_truncate();
create trigger no_truncate before truncate on public.departments
  for each statement execute function private.reject_truncate();
create trigger no_truncate before truncate on public.memberships
  for each statement execute function private.reject_truncate();
create trigger no_truncate before truncate on public.membership_departments
  for each statement execute function private.reject_truncate();
create trigger no_truncate before truncate on public.invitations
  for each statement execute function private.reject_truncate();

-- 6. OPERAÇÕES DO BACKEND (RPC) -----------------------------------------------
-- Único caminho para usuários alterarem vínculos, convites e situação da empresa.

create function public.create_organization(p_name text)
returns uuid language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_org uuid;
begin
  perform private.require_verified_email();
  insert into public.organizations (name) values (btrim(p_name)) returning id into v_org;
  insert into public.memberships (organization_id, user_id, role)
  values (v_org, auth.uid(), 'org_admin');
  perform private.log_operation(v_org, 'create_organization', 'organizations', v_org);
  return v_org;
end;
$$;

-- O token só é devolvido aqui, para o servidor montar o link do e-mail.
create function public.create_invitation(
  p_organization_id uuid, p_email text,
  p_role public.membership_role, p_department_id uuid default null
)
returns table (invitation_id uuid, token text, expires_at timestamptz)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_email  text := lower(btrim(p_email));
  v_token  text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  v_status public.membership_status;
  v_now    timestamptz;
  v_id     uuid;
begin
  perform private.lock_organization(p_organization_id);
  v_now := clock_timestamp(); -- now() é o início da transação, anterior à espera da trava
  if not private.can_invite(p_organization_id, p_role, p_department_id) then
    raise exception 'Sem permissão para este convite' using errcode = '42501';
  end if;
  if p_role is null or (p_role = 'org_admin') <> (p_department_id is null) then
    raise exception 'Informe o departamento para todos os perfis, exceto administrador';
  end if;
  if p_role <> 'org_admin'
     and not private.is_department_available(p_organization_id, p_department_id) then
    raise exception 'Departamento inválido ou inativo';
  end if;

  select m.status into v_status
  from public.memberships m join public.profiles p on p.id = m.user_id
  where m.organization_id = p_organization_id and p.email = v_email
  order by m.status limit 1;
  if v_status = 'active' then
    raise exception 'Esta pessoa já participa da empresa';
  elsif v_status = 'inactive' and not private.is_org_admin(p_organization_id) then
    raise exception 'Somente um administrador pode reativar esta pessoa' using errcode = '42501';
  end if;

  -- Um convite vencido não impede um novo; um válido precisa ser revogado antes.
  update public.invitations i set revoked_at = v_now
  where i.organization_id = p_organization_id and i.email = v_email
    and i.accepted_at is null and i.revoked_at is null and i.expires_at <= v_now;
  if exists (
    select 1 from public.invitations i
    where i.organization_id = p_organization_id and i.email = v_email
      and i.accepted_at is null and i.revoked_at is null
  ) then
    raise exception 'Já existe um convite em aberto para este e-mail';
  end if;

  insert into public.invitations as i
    (organization_id, email, role, department_id, token_hash, invited_by, created_at, expires_at)
  values (p_organization_id, v_email, p_role, p_department_id,
          pg_catalog.sha256(convert_to(v_token, 'UTF8')), auth.uid(), v_now, v_now + interval '7 days')
  returning i.id into v_id;
  perform private.log_operation(p_organization_id, 'create_invitation', 'invitations', v_id);
  return query select v_id, v_token, v_now + interval '7 days';
end;
$$;

create function public.revoke_invitation(p_invitation_id uuid)
returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_inv public.invitations;
begin
  perform private.lock_organization(
    (select organization_id from public.invitations where id = p_invitation_id)
  );
  select * into v_inv from public.invitations where id = p_invitation_id;
  if v_inv.id is null or not private.can_invite(
    v_inv.organization_id, v_inv.role, v_inv.department_id
  ) then
    raise exception 'Convite não encontrado ou sem permissão' using errcode = '42501';
  end if;
  update public.invitations set revoked_at = clock_timestamp()
  where id = p_invitation_id and accepted_at is null and revoked_at is null;
  if not found then
    raise exception 'O convite não está mais em aberto';
  end if;
  perform private.log_operation(
    v_inv.organization_id, 'revoke_invitation', 'invitations', v_inv.id);
end;
$$;

create function public.accept_invitation(p_token text)
returns uuid language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_email      text;
  v_hash       bytea := pg_catalog.sha256(convert_to(p_token, 'UTF8'));
  v_inv        public.invitations;
  v_membership public.memberships;
begin
  perform private.lock_organization(
    (select organization_id from public.invitations where token_hash = v_hash)
  );
  v_email := private.require_verified_email();
  select * into v_inv from public.invitations where token_hash = v_hash for update;

  if v_inv.id is null or v_inv.accepted_at is not null
     or v_inv.revoked_at is not null or v_inv.expires_at <= clock_timestamp() then
    raise exception 'Convite inválido ou expirado';
  end if;
  if v_inv.email <> v_email then
    raise exception 'Este convite foi enviado para outro e-mail' using errcode = '42501';
  end if;
  -- Quem convidou ainda precisa ter essa permissão no momento do aceite.
  if not private.member_can_invite(
    v_inv.invited_by, v_inv.organization_id, v_inv.role, v_inv.department_id
  ) then
    raise exception 'Convite inválido ou expirado';
  end if;
  if v_inv.role <> 'org_admin'
     and not private.is_department_available(v_inv.organization_id, v_inv.department_id) then
    raise exception 'O departamento deste convite não está mais disponível';
  end if;

  select * into v_membership from public.memberships
  where organization_id = v_inv.organization_id and user_id = auth.uid();
  if v_membership.status = 'active' then
    raise exception 'Você já participa desta empresa';
  elsif v_membership.status = 'inactive' then
    -- Reativação: só por convite de administrador, criado DEPOIS da desativação, e com
    -- o acesso antigo descartado. Um convite esquecido não devolve o acesso a ninguém.
    if v_inv.created_at <= v_membership.deactivated_at then
      raise exception 'Convite inválido ou expirado';
    end if;
    if not private.member_can_invite(v_inv.invited_by, v_inv.organization_id, 'org_admin', null) then
      raise exception 'Somente um administrador pode reativar este acesso' using errcode = '42501';
    end if;
    delete from public.membership_departments where membership_id = v_membership.id;
    update public.memberships set role = v_inv.role, status = 'active'
    where id = v_membership.id;
  else
    insert into public.memberships (organization_id, user_id, role)
    values (v_inv.organization_id, auth.uid(), v_inv.role)
    returning * into v_membership;
  end if;

  if v_inv.department_id is not null then
    insert into public.membership_departments (organization_id, membership_id, department_id)
    values (v_inv.organization_id, v_membership.id, v_inv.department_id);
  end if;
  update public.invitations set accepted_at = clock_timestamp(), accepted_by = auth.uid()
  where id = v_inv.id;
  perform private.log_operation(
    v_inv.organization_id, 'accept_invitation', 'invitations', v_inv.id);
  return v_inv.organization_id;
end;
$$;

-- Trava a empresa e confirma que o usuário atual administra o vínculo de OUTRA pessoa.
create function private.authorize_member_change(p_membership_id uuid)
returns public.memberships language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_target public.memberships;
begin
  perform private.lock_organization(
    (select organization_id from public.memberships where id = p_membership_id)
  );
  select * into v_target from public.memberships where id = p_membership_id;
  if v_target.id is null or not private.is_org_admin(v_target.organization_id) then
    raise exception 'Vínculo não encontrado ou sem permissão' using errcode = '42501';
  end if;
  if v_target.user_id = auth.uid() then
    raise exception 'Você não pode alterar o próprio acesso' using errcode = '42501';
  end if;
  return v_target;
end;
$$;

-- Revoga de vez os convites que a pessoa não poderia mais fazer. Sem isso, eles
-- voltariam a valer se ela recuperasse o perfil.
create function private.revoke_lost_invitations(p_org uuid, p_user uuid)
returns void language sql security definer set search_path = pg_catalog, pg_temp as $$
  update public.invitations i set revoked_at = clock_timestamp()
  where i.organization_id = p_org and i.invited_by = p_user
    and i.accepted_at is null and i.revoked_at is null
    and not private.member_can_invite(p_user, p_org, i.role, i.department_id);
$$;

create function public.update_member_access(
  p_membership_id uuid, p_role public.membership_role, p_department_ids uuid[] default '{}'
)
returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_target public.memberships := private.authorize_member_change(p_membership_id);
  v_departments uuid[] := coalesce(p_department_ids, '{}');
begin
  if p_role is null or (p_role = 'org_admin') <> (cardinality(v_departments) = 0) then
    raise exception 'Informe departamentos para todos os perfis, exceto administrador';
  end if;
  if exists (
    select 1 from unnest(v_departments) d
    where not private.is_department_available(v_target.organization_id, d)
  ) then
    raise exception 'Departamento inválido ou inativo';
  end if;

  update public.memberships set role = p_role where id = p_membership_id;
  delete from public.membership_departments
  where membership_id = p_membership_id and department_id <> all (v_departments);
  insert into public.membership_departments (organization_id, membership_id, department_id)
  select v_target.organization_id, p_membership_id, d from unnest(v_departments) d
  on conflict do nothing;
  perform private.log_operation(
    v_target.organization_id, 'update_member_access', 'memberships', v_target.id);
  perform private.revoke_lost_invitations(v_target.organization_id, v_target.user_id);
end;
$$;

create function public.set_member_status(
  p_membership_id uuid, p_status public.membership_status
)
returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_target public.memberships := private.authorize_member_change(p_membership_id);
begin
  update public.memberships set status = p_status where id = p_membership_id;
  perform private.log_operation(
    v_target.organization_id, 'set_member_status', 'memberships', v_target.id);
  perform private.revoke_lost_invitations(v_target.organization_id, v_target.user_id);
end;
$$;

create function public.set_organization_status(
  p_organization_id uuid, p_status public.organization_status
)
returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  -- Mesma trava das demais operações: espera as que estão em curso e segura as novas.
  perform private.lock_organization(p_organization_id);
  -- Autorização conferida depois da espera. FOR SHARE impede que o Super Admin seja
  -- removido entre esta conferência e o commit.
  perform 1 from public.platform_admins where user_id = auth.uid() for share;
  if not found then
    raise exception 'Operação restrita ao Super Admin' using errcode = '42501';
  end if;
  perform private.require_verified_email();
  update public.organizations set status = p_status where id = p_organization_id;
  if not found then
    raise exception 'Empresa não encontrada';
  end if;
  perform private.log_operation(
    p_organization_id, 'set_organization_status', 'organizations', p_organization_id);
end;
$$;

-- 7. PRIVILÉGIOS --------------------------------------------------------------
-- O Supabase pode conceder acesso amplo a objetos novos. Aqui tudo é retirado e
-- só o necessário é devolvido, coluna a coluna.

revoke all on
  public.profiles, public.platform_admins, public.organizations, public.units,
  public.departments, public.memberships, public.membership_departments,
  public.invitations, public.audit_logs
from anon, authenticated, service_role;
-- A coluna identity cria uma sequence, que também recebe os privilégios padrão.
revoke all on sequence public.audit_logs_id_seq from public, anon, authenticated, service_role;

grant select on
  public.profiles, public.platform_admins, public.organizations, public.units,
  public.departments, public.memberships, public.membership_departments, public.audit_logs
to authenticated, service_role;
-- Todas as colunas, menos token_hash.
grant select (id, organization_id, email, role, department_id, invited_by, created_at,
  expires_at, accepted_at, accepted_by, revoked_at) on public.invitations to authenticated, service_role;

grant update (full_name) on public.profiles to authenticated;
grant update (name) on public.organizations to authenticated;
grant insert (organization_id, name), update (name, is_active)
  on public.units to authenticated;
grant insert (organization_id, unit_id, name), update (unit_id, name, is_active)
  on public.departments to authenticated;

-- service_role ignora RLS, mas não privilégios: fica só com leitura. Nem a chave secreta
-- da API grava vínculos, convites, empresas, Super Admins ou auditoria.

revoke execute on all functions in schema private from public, anon, authenticated, service_role;
grant execute on function
  private.is_platform_admin(), private.has_role(uuid, public.membership_role[]),
  private.is_org_member(uuid), private.is_org_admin(uuid),
  private.can_view_membership(uuid), private.can_view_profile(uuid),
  private.manages_department(uuid),
  private.can_invite(uuid, public.membership_role, uuid)
to authenticated;

revoke execute on function
  public.create_organization(text),
  public.create_invitation(uuid, text, public.membership_role, uuid),
  public.revoke_invitation(uuid), public.accept_invitation(text),
  public.update_member_access(uuid, public.membership_role, uuid[]),
  public.set_member_status(uuid, public.membership_status),
  public.set_organization_status(uuid, public.organization_status)
from public, anon, service_role;
grant execute on function
  public.create_organization(text),
  public.create_invitation(uuid, text, public.membership_role, uuid),
  public.revoke_invitation(uuid), public.accept_invitation(text),
  public.update_member_access(uuid, public.membership_role, uuid[]),
  public.set_member_status(uuid, public.membership_status),
  public.set_organization_status(uuid, public.organization_status)
to authenticated;

-- 8. ROW LEVEL SECURITY -------------------------------------------------------
-- Sem política = negado. Vínculos, convites, Super Admins e auditoria só têm leitura.

alter table public.profiles enable row level security;
alter table public.platform_admins enable row level security;
alter table public.organizations enable row level security;
alter table public.units enable row level security;
alter table public.departments enable row level security;
alter table public.memberships enable row level security;
alter table public.membership_departments enable row level security;
alter table public.invitations enable row level security;
alter table public.audit_logs enable row level security;

create policy profiles_select on public.profiles for select to authenticated
  using (id = (select auth.uid()) or private.can_view_profile(id));
create policy profiles_update on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

create policy platform_admins_select on public.platform_admins for select to authenticated
  using (user_id = (select auth.uid()));

-- Membros continuam vendo a empresa suspensa, para a interface informar a situação.
create policy organizations_select on public.organizations for select to authenticated
  using (
    (select private.is_platform_admin())
    or exists (
      select 1 from public.memberships m
      where m.organization_id = organizations.id
        and m.user_id = (select auth.uid()) and m.status = 'active'
    )
  );
create policy organizations_update on public.organizations for update to authenticated
  using (private.is_org_admin(id)) with check (private.is_org_admin(id));

create policy units_select on public.units for select to authenticated
  using (private.is_org_member(organization_id));
create policy units_insert on public.units for insert to authenticated
  with check (private.is_org_admin(organization_id));
create policy units_update on public.units for update to authenticated
  using (private.is_org_admin(organization_id))
  with check (private.is_org_admin(organization_id));

create policy departments_select on public.departments for select to authenticated
  using (private.is_org_member(organization_id));
create policy departments_insert on public.departments for insert to authenticated
  with check (private.is_org_admin(organization_id));
create policy departments_update on public.departments for update to authenticated
  using (private.is_org_admin(organization_id))
  with check (private.is_org_admin(organization_id));

create policy memberships_select on public.memberships for select to authenticated
  using (user_id = (select auth.uid()) or private.can_view_membership(id));

-- O Gestor vê a ligação das pessoas com os SEUS departamentos, não com os demais.
create policy membership_departments_select on public.membership_departments
  for select to authenticated
  using (
    private.is_org_admin(organization_id)
    or (private.manages_department(department_id)
        and private.can_view_membership(membership_id))
    or (private.is_org_member(organization_id) and exists (
      select 1 from public.memberships m
      where m.id = membership_id and m.user_id = (select auth.uid())
    ))
  );

create policy invitations_select on public.invitations for select to authenticated
  using (private.can_invite(organization_id, role, department_id));

-- Super Admin vê somente eventos de empresas e da própria plataforma.
create policy audit_logs_select on public.audit_logs for select to authenticated
  using (
    private.is_org_admin(organization_id)
    or (target_type in ('organizations', 'platform_admins')
        and (select private.is_platform_admin()))
  );
