/**
 * Testes da Fase 1 em um PostgreSQL 17 local e descartável. Não acessa o Supabase.
 *
 *   npm install --no-save embedded-postgres@17.12.0-beta.19 pg
 *   node docs/database/fase-1.test.mjs              # testes
 *   node docs/database/fase-1.test.mjs --mutacoes   # desliga cada proteção e exige falha
 *   node docs/database/fase-1.test.mjs --sql=outro.sql
 *
 * O ambiente imita o Supabase: o SQL é aplicado por "postgres" sem superusuário, a API
 * conecta como "authenticator" e assume anon/authenticated/service_role, e os objetos
 * novos em "public" recebem os privilégios padrão amplos.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";

const PORT = Number(process.env.PGTEST_PORT ?? 54390);
const MIGRATION = "20261229210000_identidade_e_acesso.sql";
const here = path.dirname(fileURLToPath(import.meta.url));
const sqlArg = process.argv.find((a) => a.startsWith("--sql="))?.slice(6);
const SQL = fs
  .readFileSync(
    sqlArg ?? path.join(here, "../../supabase/migrations", MIGRATION),
    "utf8",
  )
  .replaceAll("\r\n", "\n");
const README = fs
  .readFileSync(path.join(here, "../../README.md"), "utf8")
  .replaceAll("\r\n", "\n");

const connections = new Set();
const connect = async (user, database) => {
  const c = new pg.Client({
    host: "127.0.0.1",
    port: PORT,
    user,
    password: "x",
    database,
  });
  c.on("error", () => {});
  await c.connect();
  connections.add(c);
  // Uma espera inesperada vira falha, em vez de travar os testes.
  await c.query("set statement_timeout = '15s'");
  c.pid = (await c.query("select pg_backend_pid() p")).rows[0].p;
  return c;
};

const ROLES = `
  create role anon nologin; create role authenticated nologin;
  create role service_role nologin bypassrls;
  create role authenticator login noinherit password 'x';
  grant anon, authenticated, service_role to authenticator;
  create role postgres login createrole bypassrls password 'x';
  create role supabase_auth_admin login password 'x';`;

const ENVIRONMENT = `
  grant create on database "%DB%" to postgres;
  grant create, usage on schema public to postgres;
  grant usage on schema public to anon, authenticated, service_role;
  create schema auth authorization supabase_auth_admin;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text,
    email_confirmed_at timestamptz, raw_user_meta_data jsonb,
    created_at timestamptz default now());
  alter table auth.users owner to supabase_auth_admin;
  create function auth.uid() returns uuid language sql stable as
    $$ select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$;
  grant usage on schema auth to postgres, anon, authenticated, service_role;
  grant all on auth.users to postgres;
  alter default privileges for role postgres in schema public
    grant all on tables to anon, authenticated, service_role;
  alter default privileges for role postgres in schema public
    grant all on functions to anon, authenticated, service_role;
  alter default privileges for role postgres in schema public
    grant all on sequences to anon, authenticated, service_role;`;

async function suite(root, database, sql, verbose) {
  await root.query(`create database "${database}"`);
  const su = await connect("supabase_admin", database);
  await su.query(ENVIRONMENT.replace("%DB%", database));
  // Detecta deadlocks em 50 ms (o padrão é 1 s), para a carga da seção 8 não ficar parada.
  await su.query(`alter database "${database}" set deadlock_timeout = '50ms'`);
  const db = await connect("postgres", database); // dono do banco (SQL direto)
  const db2 = await connect("postgres", database);
  const auth = await connect("supabase_auth_admin", database);
  const api = await connect("authenticator", database);
  const api2 = await connect("authenticator", database);

  const failures = [];
  let passed = 0;
  const check = (name, ok, detail = "") => {
    if (ok) passed++;
    else failures.push(name);
    // No modo de mutações, a primeira falha já basta como prova.
    if (!ok && !verbose) throw new Error("mutação detectada");
    if (verbose)
      console.log(
        `${ok ? "ok   " : "FALHA"} ${name}${ok ? "" : ` | ${detail}`}`,
      );
  };

  const U = {};
  const begin = async (c, user, role = "authenticated") => {
    await c.query("begin");
    await c.query(`set local role ${role}`);
    const claims = JSON.stringify({ sub: user ? U[user] : undefined, role });
    await c.query("select set_config('request.jwt.claims', $1, true)", [
      claims,
    ]);
  };
  const as = async (user, q, p = [], c = api, role) => {
    await begin(c, user, role);
    try {
      const { rows } = await c.query(q, p);
      await c.query("commit");
      return rows;
    } catch (e) {
      await c.query("rollback");
      throw e;
    }
  };
  const one = async (...a) => Object.values((await as(...a))[0])[0];
  const sql1 = async (q, p) =>
    Object.values((await db.query(q, p)).rows[0] ?? {})[0];
  const settle = (promise) =>
    promise.then(
      () => "ok",
      (e) => e.message,
    );
  const denied = async (name, pattern, ...a) => {
    const r = await settle(as(...a));
    check(name, r !== "ok" && pattern.test(r), r);
  };
  const deniedSql = async (name, pattern, q, p) => {
    const r = await settle(db.query(q, p));
    check(name, r !== "ok" && pattern.test(r), r);
  };
  /**
   * Espera até `c` estar parada em uma trava que pertence a uma das conexões `by`.
   * Conferir o dono da trava evita aprovar uma espera causada por outra coisa.
   */
  const blocked = async (c, ...by) => {
    const pids = by.map((b) => b.pid);
    for (let i = 0; i < (verbose ? 200 : 20); i++) {
      const { rows } = await su.query("select pg_blocking_pids($1) p", [c.pid]);
      if (rows[0].p.some((p) => pids.includes(p))) return true;
      await new Promise((r) => setTimeout(r, 10));
    }
    return false;
  };

  const addUser = async (name, confirmed = true) => {
    const { rows } = await auth.query(
      `insert into auth.users (email, email_confirmed_at, raw_user_meta_data)
       values ($1, $2, $3) returning id`,
      [`${name}@x.com`, confirmed ? new Date() : null, { full_name: name }],
    );
    U[name] = rows[0].id;
  };
  const invite = async (by, org, name, role, dep = null, c = api) =>
    (
      await as(
        by,
        "select * from create_invitation($1, $2, $3, $4)",
        [org, `${name}@x.com`, role, dep],
        c,
      )
    )[0];
  const accept = (user, token, c = api) =>
    as(user, "select accept_invitation($1)", [token], c);
  const memberId = (org, name) =>
    sql1(
      "select id from memberships where organization_id = $1 and user_id = $2",
      [org, U[name]],
    );
  const join = async (by, org, name, role, dep) => {
    await accept(name, (await invite(by, org, name, role, dep)).token);
    return memberId(org, name);
  };
  const newOrg = async (admin) => {
    const org = await one(admin, "select create_organization('Empresa')");
    const unit = await one(
      admin,
      "insert into units (organization_id, name) values ($1, 'Matriz') returning id",
      [org],
    );
    const deps = [];
    for (const n of ["TI", "RH"])
      deps.push(
        await one(
          admin,
          "insert into departments (organization_id, unit_id, name) values ($1, $2, $3) returning id",
          [org, unit, n],
        ),
      );
    return { org, unit, d1: deps[0], d2: deps[1] };
  };
  const activeAdmins = async (org) =>
    Number(
      await sql1(
        `select count(*) from memberships
         where organization_id = $1 and role = 'org_admin' and status = 'active'`,
        [org],
      ),
    );

  try {
    await db.query("begin");
    await db.query(sql);
    await db.query("commit");
    for (const n of [
      "ana",
      "bia",
      "caio",
      "davi",
      "eva",
      "gil",
      "leo",
      "root",
      "root2",
    ])
      await addUser(n);
    await addUser("semconf", false);
    await db.query("insert into platform_admins (user_id) values ($1), ($2)", [
      U.root,
      U.root2,
    ]);

    // === 1. PRIVILÉGIOS EFETIVOS (consultados no catálogo) ======================
    const tables = [
      ...[
        "profiles",
        "platform_admins",
        "organizations",
        "units",
        "departments",
      ],
      ...["memberships", "membership_departments", "invitations", "audit_logs"],
    ];
    const { rows: privileges } = await su.query(
      `select r.r role, t.t tab, p.p priv from unnest($1::text[]) t(t)
       cross join (values ('anon'), ('authenticated'), ('service_role')) r(r)
       cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'),
         ('REFERENCES'), ('TRIGGER'), ('MAINTAIN')) p(p)
       where has_table_privilege(r.r, 'public.' || t.t, p.p)`,
      [tables],
    );
    const expected = ["authenticated", "service_role"].flatMap((r) =>
      tables.filter((t) => t !== "invitations").map((t) => `${r}.${t}.SELECT`),
    );
    const actual = privileges.map((p) => `${p.role}.${p.tab}.${p.priv}`);
    check(
      "1.1 privilégios de tabela: só SELECT, e nada para anon",
      actual.sort().join() === expected.sort().join(),
      actual.filter((x) => !expected.includes(x)).join(),
    );
    const { rows: cols } = await su.query(
      `select r.r || ':' || lower(p.p) || ':' || c.relname || '.' || a.attname v
       from pg_attribute a join pg_class c on c.oid = a.attrelid
       cross join (values ('anon'), ('authenticated'), ('service_role')) r(r)
       cross join (values ('INSERT'), ('UPDATE')) p(p)
       where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and a.attnum > 0
         and has_column_privilege(r.r, c.oid, a.attnum, p.p) order by 1`,
    );
    const writable = [
      ...["insert:departments.name", "insert:departments.organization_id"],
      ...[
        "insert:departments.unit_id",
        "insert:units.name",
        "insert:units.organization_id",
      ],
      ...[
        "update:departments.is_active",
        "update:departments.name",
        "update:departments.unit_id",
      ],
      ...["update:organizations.name", "update:profiles.full_name"],
      ...["update:units.is_active", "update:units.name"],
    ].map((v) => `authenticated:${v}`);
    check(
      "1.2 colunas graváveis: exatamente as 12 previstas, só para authenticated",
      cols
        .map((c) => c.v)
        .sort()
        .join() === writable.sort().join(),
      cols.map((c) => c.v).join(),
    );
    check(
      "1.3 token_hash ilegível para todos os papéis da API",
      (
        await su.query(
          `select 1 from (values ('anon'), ('authenticated'), ('service_role')) r(r)
           where has_column_privilege(r, 'public.invitations', 'token_hash', 'SELECT')`,
        )
      ).rowCount === 0,
    );
    check(
      "1.4 sequences sem privilégio para os papéis da API",
      (
        await su.query(
          `select 1 from pg_class c
           cross join (values ('anon'), ('authenticated'), ('service_role')) r(r)
           cross join (values ('USAGE'), ('SELECT'), ('UPDATE')) p(p)
           where c.relkind = 'S' and c.relnamespace = 'public'::regnamespace
             and has_sequence_privilege(r.r, c.oid, p.p)`,
        )
      ).rowCount === 0,
    );
    const { rows: fns } = await su.query(
      `select n.nspname || '.' || p.proname f, p.prosecdef d, p.proconfig::text cfg,
         has_function_privilege('anon', p.oid, 'EXECUTE') an,
         has_function_privilege('authenticated', p.oid, 'EXECUTE') au,
         has_function_privilege('service_role', p.oid, 'EXECUTE') sr
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname in ('public', 'private')`,
    );
    check(
      "1.5 anon e service_role não executam nenhuma função",
      fns.every((f) => !f.an && !f.sr),
    );
    const callable = [
      ...[
        "private.can_invite",
        "private.can_view_membership",
        "private.can_view_profile",
      ],
      ...["private.has_role", "private.is_org_admin", "private.is_org_member"],
      ...["private.is_platform_admin", "private.manages_department"],
      ...[
        "public.accept_invitation",
        "public.create_invitation",
        "public.create_organization",
      ],
      ...["public.revoke_invitation", "public.set_member_status"],
      ...["public.set_organization_status", "public.update_member_access"],
    ];
    check(
      "1.6 authenticated executa exatamente as 15 funções previstas",
      fns
        .filter((f) => f.au)
        .map((f) => f.f)
        .sort()
        .join() === callable.join(),
      fns
        .filter((f) => f.au)
        .map((f) => f.f)
        .join(),
    );
    check(
      "1.7 toda função tem search_path fixo com pg_temp por último",
      fns.every((f) => /search_path=pg_catalog, pg_temp/.test(f.cfg)),
    );
    check(
      "1.8 RLS ativo em todas as tabelas",
      await sql1(
        `select bool_and(relrowsecurity) from pg_class
         where relkind = 'r' and relnamespace = 'public'::regnamespace`,
      ),
    );
    check(
      "1.9 dono das funções não é superusuário",
      !(await sql1(
        "select rolsuper from pg_roles where rolname = current_user",
      )),
    );

    // === 2. ISOLAMENTO E ESCOPO (RLS) ===========================================
    const A = await newOrg("ana");
    const B = await newOrg("bia");
    const mCaio = await join("ana", A.org, "caio", "manager", A.d1);
    const mDavi = await join("ana", A.org, "davi", "employee", A.d1);
    const mEva = await join("ana", A.org, "eva", "operator", A.d2);
    await as("ana", "select update_member_access($1, 'operator', $2)", [
      mEva,
      [A.d1, A.d2],
    ]);
    await join("bia", B.org, "caio", "employee", B.d1);
    const rowsOf = (user, table) => as(user, `select * from ${table}`);
    let leaked = 0;
    for (const t of [
      "units",
      "departments",
      "memberships",
      "membership_departments",
      "audit_logs",
    ])
      leaked += (await rowsOf("bia", t)).filter(
        (r) => r.organization_id !== B.org,
      ).length;
    check("2.1 administrador de B não lê nada de A", leaked === 0, leaked);
    check(
      "2.2 mesma conta com perfis independentes por empresa",
      (await sql1(
        "select count(distinct role) from memberships where user_id = $1",
        [U.caio],
      )) === "2",
    );
    const indisp = /indispon|row-level/;
    const insUnit =
      "insert into units (organization_id, name) values ($1, 'X')";
    const insDep =
      "insert into departments (organization_id, unit_id, name) values ($1, $2, 'X')";
    await denied(
      "2.3 administrador não grava em outra empresa",
      indisp,
      "ana",
      insUnit,
      [B.org],
    );
    await denied(
      "2.4 FK composta barra unidade de outra empresa",
      /foreign key/,
      "ana",
      insDep,
      [A.org, B.unit],
    );
    await deniedSql(
      "2.5 FK composta barra vínculo com departamento de outra empresa (SQL direto)",
      /foreign key/,
      `insert into membership_departments (organization_id, membership_id, department_id)
       values ($1, $2, $3)`,
      [A.org, mDavi, B.d1],
    );
    await deniedSql(
      "2.6 registro não muda de empresa",
      /mudar de empresa/,
      "update units set organization_id = $1 where id = $2",
      [B.org, A.unit],
    );
    await deniedSql(
      "2.7 vínculo não muda de usuário",
      /mudar de usu/,
      "update memberships set user_id = $1 where id = $2",
      [U.leo, mDavi],
    );
    const caioA = (await rowsOf("caio", "memberships")).filter(
      (m) => m.organization_id === A.org,
    );
    check(
      "2.8 gestor vê só pessoas dos seus departamentos",
      caioA
        .map((m) => m.id)
        .sort()
        .join() === [mCaio, mDavi, mEva].sort().join(),
    );
    check(
      "2.9 gestor não vê os outros departamentos dessas pessoas",
      (await rowsOf("caio", "membership_departments")).every(
        (r) => r.department_id !== A.d2,
      ),
    );
    for (const n of ["eva", "davi"])
      check(
        `2.10 ${n === "eva" ? "operador" : "funcionário"} vê só o próprio vínculo e perfil`,
        (await rowsOf(n, "memberships")).length === 1 &&
          (await rowsOf(n, "profiles")).length === 1,
      );
    check(
      "2.11 can_view_profile funciona na política: administrador vê perfis da empresa",
      (await rowsOf("ana", "profiles")).length === 4,
    );
    for (const n of ["caio", "eva", "davi"]) {
      await denied(`2.12 ${n} não cria departamento`, indisp, n, insDep, [
        A.org,
        A.unit,
      ]);
      check(
        `2.13 ${n} não renomeia departamento nem lê auditoria`,
        (await as(n, "update departments set name = 'H' returning id"))
          .length === 0 && (await rowsOf(n, "audit_logs")).length === 0,
      );
    }
    const rootLogs = await rowsOf("root", "audit_logs");
    check(
      "2.14 Super Admin vê empresas, mas nenhum dado interno",
      (await rowsOf("root", "organizations")).length === 2 &&
        (await rowsOf("root", "units")).length === 0 &&
        (await rowsOf("root", "memberships")).length === 0 &&
        rootLogs.every((l) =>
          ["organizations", "platform_admins"].includes(l.target_type),
        ),
    );

    // === 3. ELEVAÇÃO DE PRIVILÉGIO ==============================================
    const noPerm = /permission denied/;
    const attacks = {
      "tornar-se administrador (UPDATE)":
        "update memberships set role = 'org_admin'",
      "criar vínculo": `insert into memberships (organization_id, user_id, role) values ('${B.org}', '${U.ana}', 'org_admin')`,
      "tornar-se Super Admin": `insert into platform_admins (user_id) values ('${U.ana}')`,
      "forjar convite": "insert into invitations (email) values ('a@x.com')",
      "forjar auditoria":
        "insert into audit_logs (action, target_type) values ('x', 'x')",
      "mudar situação da empresa": "update organizations set status = 'active'",
      "trocar e-mail do perfil": "update profiles set email = 'x@x.com'",
      "chamar função interna": `select private.log_operation(null, 'x', 'x', null)`,
    };
    for (const role of ["authenticated", "service_role", "anon"])
      for (const [n, q] of Object.entries(attacks))
        await denied(
          `3.1 ${role} não consegue: ${n}`,
          noPerm,
          "ana",
          q,
          [],
          api,
          role,
        );
    await denied(
      "3.2 funcionário não se promove por RPC",
      /permiss/,
      "davi",
      "select update_member_access($1, 'org_admin')",
      [mDavi],
    );
    await denied(
      "3.3 administrador não altera o próprio acesso",
      /pr.prio acesso/,
      "ana",
      "select set_member_status($1, 'inactive')",
      [await memberId(A.org, "ana")],
    );
    await denied(
      "3.4 administrador não altera vínculo de outra empresa",
      /permiss/,
      "ana",
      "select set_member_status($1, 'inactive')",
      [await memberId(B.org, "bia")],
    );
    await denied(
      "3.5 administrador não suspende empresa",
      /Super Admin/,
      "ana",
      "select set_organization_status($1, 'suspended')",
      [A.org],
    );
    await denied(
      "3.6 Super Admin não é perfil válido",
      /enum/,
      "ana",
      "select * from create_invitation($1, 'z@x.com', 'super_admin')",
      [A.org],
    );
    await denied(
      "3.7 cadastro exige e-mail confirmado",
      /confirmado/,
      "semconf",
      "select create_organization('Xis')",
    );

    // === 4. HASH E CONVITES =====================================================
    check(
      "4.1 sha256(bytea) é nativa (pg_catalog), sem extensão",
      (await sql1(
        "select pronamespace::regnamespace::text from pg_proc where proname = 'sha256'",
      )) === "pg_catalog" &&
        (await sql1(
          "select count(*) from pg_extension where extname = 'pgcrypto'",
        )) === "0",
    );
    const i1 = await invite("ana", A.org, "gil", "employee", A.d1);
    check(
      "4.2 o banco guarda o SHA-256 do token (conferido com o Node), nunca o token",
      Buffer.compare(
        await sql1("select token_hash from invitations where id = $1", [
          i1.invitation_id,
        ]),
        createHash("sha256").update(i1.token).digest(),
      ) === 0 && /^[0-9a-f]{64}$/.test(i1.token),
    );
    check("4.3 sem vínculo antes do aceite", !(await memberId(A.org, "gil")));
    const acc = "select accept_invitation($1)";
    await denied("4.4 outro e-mail não aceita", /outro e-mail/, "leo", acc, [
      i1.token,
    ]);
    const double = await Promise.all([
      settle(accept("gil", i1.token, api)),
      settle(accept("gil", i1.token, api2)),
    ]);
    check(
      "4.5 aceite duplo simultâneo: só um vence",
      double.filter((r) => r === "ok").length === 1,
    );
    const newInv = "select * from create_invitation($1, 'z@x.com', $2, $3)";
    for (const [r, d] of [
      ["manager", A.d1],
      ["org_admin", null],
      ["employee", A.d2],
    ])
      await denied(
        `4.6 gestor não convida ${r} fora do permitido`,
        /permiss/,
        "caio",
        newInv,
        [A.org, r, d],
      );
    await denied("4.7 operador não convida", /permiss/, "eva", newInv, [
      A.org,
      "employee",
      A.d1,
    ]);
    const ghost = await invite("caio", A.org, "leo", "employee", A.d1);
    for (const role of ["employee", "manager"])
      await as("ana", "select update_member_access($1, $2, $3)", [
        mCaio,
        role,
        [A.d1],
      ]);
    await denied(
      "4.8 convite de gestor rebaixado não renasce",
      /inv.lido/,
      "leo",
      acc,
      [ghost.token],
    );
    const stale = await invite("ana", A.org, "davi2", "employee", A.d2);
    await as("ana", "select set_member_status($1, 'inactive')", [mDavi]);
    await auth.query(
      "update auth.users set email = 'davi2@x.com' where id = $1",
      [U.davi],
    );
    await denied(
      "4.9 desativado não volta com convite antigo",
      /inv.lido/,
      "davi",
      acc,
      [stale.token],
    );
    await as("ana", "select revoke_invitation($1)", [stale.invitation_id]);
    await denied("4.10 convite revogado", /inv.lido/, "davi", acc, [
      stale.token,
    ]);
    await denied(
      "4.11 gestor não reativa",
      /administrador/,
      "caio",
      "select * from create_invitation($1, 'davi2@x.com', 'employee', $2)",
      [A.org, A.d1],
    );
    await accept(
      "davi",
      (await invite("ana", A.org, "davi2", "employee", A.d2)).token,
    );
    check(
      "4.12 convite novo reativa, só com o novo departamento",
      (await sql1(
        "select string_agg(department_id::text, ',') from membership_departments where membership_id = $1",
        [mDavi],
      )) === A.d2,
    );
    let incoherent = 0;
    for (let k = 0; k < 10; k++) {
      const o = await newOrg("ana");
      const i = await invite("ana", o.org, "leo", "employee", o.d1);
      const r = await Promise.all([
        settle(accept("leo", i.token, api)),
        settle(
          as("ana", "select revoke_invitation($1)", [i.invitation_id], api2),
        ),
      ]);
      const joined = !!(await memberId(o.org, "leo"));
      if (
        r.filter((x) => x === "ok").length !== 1 ||
        (r[0] === "ok") !== joined
      )
        incoherent++;
    }
    check(
      "4.13 aceitar x revogar (10 corridas): só um vence",
      incoherent === 0,
      incoherent,
    );
    const late = await invite("ana", A.org, "leo", "employee", A.d1);
    await db.query(
      `update invitations set created_at = now() - interval '6 days',
       expires_at = clock_timestamp() + interval '500 ms' where id = $1`,
      [late.invitation_id],
    );
    await db.query("begin");
    await db.query(
      "select 1 from organizations where id = $1 for no key update",
      [A.org],
    );
    const lateResult = settle(accept("leo", late.token));
    await new Promise((r) => setTimeout(r, 700));
    await db.query("commit");
    check(
      "4.14 convite que vence durante a espera é recusado",
      /expirado/.test(await lateResult),
    );

    // === 5. ÚLTIMO ADMINISTRADOR ================================================
    const lastAdmin = /administrador ativo/;
    await db.query("begin");
    await db.query("insert into organizations (name) values ('Sem admin')");
    check(
      "5.1 empresa sem administrador falha no commit",
      lastAdmin.test(await settle(db.query("commit"))),
    );
    const mBia = await memberId(B.org, "bia");
    const sqlOps = {
      desativar: "update memberships set status = 'inactive' where id = $1",
      rebaixar: "update memberships set role = 'employee' where id = $1",
      remover: "delete from memberships where id = $1",
    };
    for (const [n, q] of Object.entries(sqlOps))
      await deniedSql(
        `5.2 SQL direto não consegue ${n} o último`,
        lastAdmin,
        q,
        [mBia],
      );
    await deniedSql(
      "5.3 TRUNCATE não contorna a regra",
      /TRUNCATE/,
      "truncate memberships cascade",
    );

    // Dois administradores; cada operação atinge um deles. Uma terceira conexão segura a
    // empresa até as duas estarem em espera, uma atrás da outra. A primeira da fila deve
    // vencer, e a segunda deve falhar pelo motivo certo, não por um erro qualquer.
    const twoAdmins = async () => {
      const org = await one("ana", "select create_organization('Disputa')");
      const gil = await sql1(
        `insert into memberships (organization_id, user_id, role)
         values ($1, $2, 'org_admin') returning id`,
        [org, U.gil],
      );
      const dep = await sql1(
        `with u as (insert into units (organization_id, name) values ($1, 'U') returning id)
         select id from u`,
        [org],
      ).then((u) =>
        sql1(
          "insert into departments (organization_id, unit_id, name) values ($1, $2, 'D') returning id",
          [org, u],
        ),
      );
      return { org, dep, ana: await memberId(org, "ana"), gil };
    };
    const rpcOps = {
      desativar: (by, id, c) =>
        as(by, "select set_member_status($1, 'inactive')", [id], c),
      rebaixar: (by, id, c, dep) =>
        as(
          by,
          "select update_member_access($1, 'employee', $2)",
          [id, [dep]],
          c,
        ),
    };
    const sqlConn = await connect("postgres", database);
    const ops = [
      ...Object.entries(rpcOps).map(([n, f]) => ({
        n: `RPC ${n}`,
        rpc: true,
        f,
      })),
      ...Object.entries(sqlOps).map(([n, q]) => ({
        n: `SQL ${n}`,
        f: (_, id, c) => c.query(q, [id]),
      })),
    ];
    for (const x of ops)
      for (const y of ops) {
        const t = await twoAdmins();
        const cx = x.rpc ? api : db2;
        const cy = y.rpc ? api2 : sqlConn;
        await db.query("begin");
        await db.query(
          "select 1 from organizations where id = $1 for no key update",
          [t.org],
        );
        const px = settle(x.f("gil", t.ana, cx, t.dep)); // Gil atinge Ana
        const firstWaits = await blocked(cx, db);
        const py = settle(y.f("ana", t.gil, cy, t.dep)); // Ana atinge Gil
        const secondWaits = await blocked(cy, db, cx);
        await db.query("commit");
        const [rx, ry] = await Promise.all([px, py]);
        const n = await activeAdmins(t.org);
        const reason = y.rpc ? /sem permissão/ : lastAdmin;
        check(
          `5.4 simultâneo ${x.n} x ${y.n}: a primeira vence, resta 1`,
          firstWaits &&
            secondWaits &&
            n === 1 &&
            rx === "ok" &&
            reason.test(ry),
          JSON.stringify({ firstWaits, secondWaits, n, rx, ry }),
        );
      }

    // Substituição
    const s1 = await twoAdmins();
    await as("ana", "select set_member_status($1, 'inactive')", [s1.gil]);
    const leoM = await sql1(
      "insert into memberships (organization_id, user_id, role) values ($1, $2, 'employee') returning id",
      [s1.org, U.leo],
    );
    await as("ana", "select update_member_access($1, 'org_admin')", [leoM]);
    await as("leo", "select set_member_status($1, 'inactive')", [s1.ana]);
    check(
      "5.5 substituição por RPC: promove o novo, que desativa o antigo",
      (await activeAdmins(s1.org)) === 1,
    );
    const swap = async (c, out, into, deferred) => {
      await c.query("begin");
      if (deferred) await c.query("set constraints all deferred");
      const r = await settle(
        (async () => {
          await c.query(
            "update memberships set status = 'inactive' where id = $1",
            [out],
          );
          await c.query(
            "update memberships set status = 'active', role = 'org_admin' where id = $1",
            [into],
          );
          await c.query("commit");
        })(),
      );
      if (r !== "ok") await c.query("rollback");
      return r;
    };
    check(
      "5.6 substituição por SQL sem adiar: remover antes de incluir é recusado",
      lastAdmin.test(await swap(db, leoM, s1.ana, false)),
    );
    check(
      "5.7 substituição por SQL com validação adiada funciona",
      (await swap(db, leoM, s1.ana, true)) === "ok" &&
        (await activeAdmins(s1.org)) === 1,
    );
    await db.query("begin");
    await db.query("set constraints all deferred");
    await db.query(
      "update memberships set status = 'inactive' where organization_id = $1 and status = 'active'",
      [s1.org],
    );
    const r58 = await settle(db.query("commit"));
    check(
      "5.8 adiar não evita a validação: falha no commit",
      lastAdmin.test(r58) && (await activeAdmins(s1.org)) === 1,
      r58,
    );
    for (const via of ["RPC", "SQL"])
      for (const swapFirst of [true, false]) {
        // Troca Ana -> Gil (SQL) enquanto outra operação desativa Gil, o substituto.
        const t = await twoAdmins();
        const c = via === "RPC" ? api : db2;
        const kick = () =>
          via === "RPC"
            ? c.query("select set_member_status($1, 'inactive')", [t.gil])
            : c.query(
                "update memberships set status = 'inactive' where id = $1",
                [t.gil],
              );
        const start = () =>
          via === "RPC" ? begin(c, "ana") : c.query("begin");
        const removeAna =
          "update memberships set status = 'inactive' where id = $1";
        let r;
        let waited;
        if (swapFirst) {
          await db.query("begin");
          await db.query(removeAna, [t.ana]);
          await start();
          const p = settle(kick());
          waited = await blocked(c, db);
          await db.query("commit");
          r = await p;
          await c.query(r === "ok" ? "commit" : "rollback");
        } else {
          await start();
          await kick();
          const p = settle(db.query(removeAna, [t.ana]));
          waited = await blocked(db, c);
          await c.query("commit");
          r = await p;
        }
        const reason = swapFirst && via === "RPC" ? /sem permissão/ : lastAdmin;
        check(
          `5.9 substituto desativado durante a troca (${via}, ${swapFirst ? "troca" : "desativação"} primeiro)`,
          waited && reason.test(r) && (await activeAdmins(t.org)) === 1,
          r,
        );
      }
    const inv = await twoAdmins();
    await db.query("begin");
    await db.query(
      "select 1 from organizations where id = $1 for no key update",
      [inv.org],
    );
    const p1 = settle(db2.query(sqlOps.desativar, [inv.gil]));
    await blocked(db2, db);
    const p2 = settle(db.query(sqlOps.rebaixar, [inv.gil]));
    const r2 = await p2;
    await db.query(r2 === "ok" ? "commit" : "rollback");
    const r1 = await p1;
    check(
      "5.10 travas em ordem inversa: deadlock abortado, regra preservada",
      [r1, r2].some((r) => /deadlock/.test(r)) &&
        (await activeAdmins(inv.org)) >= 1,
      `${r1} | ${r2}`,
    );
    await db.query("begin isolation level repeatable read");
    const rr = await settle(db.query(sqlOps.desativar, [inv.ana]));
    await db.query("rollback");
    check("5.11 REPEATABLE READ é recusado", /READ COMMITTED/.test(rr), rr);

    // === 6. SUSPENSÃO ===========================================================
    const suspend = "select set_organization_status($1, 'suspended')";
    const scenario = async () => {
      const o = await newOrg("ana");
      const member = await join("ana", o.org, "eva", "employee", o.d1);
      const i = await invite("ana", o.org, "leo", "employee", o.d1);
      return { ...o, member, i };
    };
    const business = {
      create_invitation: (o) => [
        "ana",
        "select * from create_invitation($1, 'n@x.com', 'employee', $2)",
        [o.org, o.d1],
      ],
      revoke_invitation: (o) => [
        "ana",
        "select revoke_invitation($1)",
        [o.i.invitation_id],
      ],
      accept_invitation: (o) => ["leo", acc, [o.i.token]],
      update_member_access: (o) => [
        "ana",
        "select update_member_access($1, 'operator', $2)",
        [o.member, [o.d1]],
      ],
      set_member_status: (o) => [
        "ana",
        "select set_member_status($1, 'inactive')",
        [o.member],
      ],
      "INSERT unidade": (o) => ["ana", insUnit, [o.org]],
      "UPDATE unidade": (o) => [
        "ana",
        "update units set name = 'Y' where id = $1",
        [o.unit],
      ],
      "INSERT departamento": (o) => ["ana", insDep, [o.org, o.unit]],
      "UPDATE departamento": (o) => [
        "ana",
        "update departments set name = 'Y' where id = $1",
        [o.d1],
      ],
      "UPDATE nome da empresa": (o) => [
        "ana",
        "update organizations set name = 'Novo' where id = $1",
        [o.org],
      ],
    };
    const refused = /indispon|permissão|inválido/;
    // A auditoria é gravada dentro da trava: o que vier depois da suspensão é violação.
    const afterSuspension = async (org) =>
      Number(
        await sql1(
          `select count(*) from audit_logs where organization_id = $1
             and action <> 'rpc.set_organization_status'
             and id > (select max(id) from audit_logs where organization_id = $1
               and action = 'organizations.update' and new_data ->> 'status' = 'suspended')`,
          [org],
        ),
      );
    const lastLog = async (org) =>
      Number(
        await sql1(
          "select max(id) from audit_logs where organization_id = $1",
          [org],
        ),
      );
    const statusOf = (org) =>
      sql1("select status from organizations where id = $1", [org]);
    for (const [name, op] of Object.entries(business)) {
      const o = await scenario();
      await begin(api2, "root");
      await api2.query(suspend, [o.org]);
      const p = settle(as(...op(o)));
      const waited = await blocked(api, api2);
      await api2.query("commit");
      const r = await p;
      check(
        `6.1 suspensão em curso: ${name} espera por ela e é recusada`,
        waited && refused.test(r) && (await afterSuspension(o.org)) === 0,
        `${waited} ${r}`,
      );
      // UPDATE direto não dá erro aqui: a RLS não encontra a linha.
      const again = await settle(as(...op(o)));
      check(
        `6.2 já suspensa: ${name} não altera nada`,
        (refused.test(again) ||
          (again === "ok" && name.startsWith("UPDATE"))) &&
          (await afterSuspension(o.org)) === 0,
        again,
      );
      const q = await scenario();
      const [user, text, params] = op(q);
      const before = await lastLog(q.org);
      await begin(api, user);
      await api.query(text, params);
      const s = settle(as("root", suspend, [q.org], api2));
      const suspensionWaited = await blocked(api2, api);
      await api.query("commit");
      const rs = await s;
      const own = await sql1(
        `select count(*) from audit_logs where organization_id = $1 and id > $2
           and actor_id = $3`,
        [q.org, before, U[user]],
      );
      check(
        `6.3 ${name} em curso: conclui, e a suspensão espera o commit`,
        suspensionWaited &&
          rs === "ok" &&
          Number(own) > 0 &&
          (await statusOf(q.org)) === "suspended" &&
          (await afterSuspension(q.org)) === 0,
        rs,
      );
    }

    // Super Admin removido durante a espera
    const o6 = await scenario();
    await db.query("begin");
    await db.query(
      "select 1 from organizations where id = $1 for no key update",
      [o6.org],
    );
    const pending = settle(as("root2", suspend, [o6.org]));
    const rootWaited = await blocked(api, db);
    await db2.query("delete from platform_admins where user_id = $1", [
      U.root2,
    ]);
    await db.query("commit");
    const r64 = await pending;
    check(
      "6.4 Super Admin removido durante a espera não conclui a suspensão",
      rootWaited &&
        /Super Admin/.test(r64) &&
        (await statusOf(o6.org)) === "active",
      r64,
    );
    await begin(api, "root");
    await api.query(suspend, [o6.org]);
    const removal = settle(
      db2.query("delete from platform_admins where user_id = $1", [U.root]),
    );
    check(
      "6.5 remoção do Super Admin espera a suspensão em curso",
      await blocked(db2, api),
    );
    await api.query("rollback");
    await removal;
    await db.query("insert into platform_admins (user_id) values ($1)", [
      U.root,
    ]);

    // Escritas diretas de Ana x perda do perfil de administrador, causada por Gil ou SQL
    const directWrites = Object.entries(business).filter(([n]) =>
      /^(INSERT|UPDATE)/.test(n),
    );
    const withGil = async () => {
      const o = await newOrg("ana");
      await db.query(
        "insert into memberships (organization_id, user_id, role) values ($1, $2, 'org_admin')",
        [o.org, U.gil],
      );
      return { ...o, ana: await memberId(o.org, "ana") };
    };
    const demotions = {
      "RPC desativar": ["select set_member_status($1, 'inactive')"],
      "RPC rebaixar": [
        "select update_member_access($1, 'employee', array[$2::uuid])",
        true,
      ],
      "SQL desativar": [sqlOps.desativar],
      "SQL remover": [sqlOps.remover],
    };
    const demote = async (kind, o, finish) => {
      const c = kind.startsWith("RPC") ? api2 : db;
      const [q, dep] = demotions[kind];
      if (c === api2) await begin(c, "gil");
      else await c.query("begin");
      await c.query(q, dep ? [o.ana, o.d1] : [o.ana]);
      return { c, end: () => c.query(finish) };
    };
    const byAna = (org) =>
      sql1(
        "select count(*) from audit_logs where organization_id = $1 and actor_id = $2",
        [org, U.ana],
      );
    for (const [name, op] of directWrites) {
      for (const kind of Object.keys(demotions)) {
        const o = await withGil();
        const before = await byAna(o.org);
        const d = await demote(kind, o, "commit");
        const w = settle(as(...op(o)));
        const waited = await blocked(api, d.c);
        await d.end();
        const r = await w;
        check(
          `6.6 ${kind} em curso: ${name} espera, reconfere e é recusado`,
          waited && /indispon/.test(r) && (await byAna(o.org)) === before,
          `${waited} ${r}`,
        );
      }
      const o = await withGil();
      const before = Number(await byAna(o.org));
      const d = await demote("RPC desativar", o, "rollback");
      const w = settle(as(...op(o)));
      const waited = await blocked(api, d.c);
      await d.end();
      const r = await w;
      check(
        `6.7 perda de perfil desfeita (rollback): ${name} conclui normalmente`,
        waited && r === "ok" && Number(await byAna(o.org)) === before + 1,
        `${waited} ${r}`,
      );
      const [user, text, params] = op(o);
      await begin(api, user);
      await api.query(
        text
          .replace("'Y'", "'W'")
          .replace("'X'", "'V'")
          .replace("'Novo'", "'Novo 2'"),
        params,
      );
      const lost = settle(
        as("gil", "select set_member_status($1, 'inactive')", [o.ana], api2),
      );
      const lostWaited = await blocked(api2, api);
      await api.query("commit");
      check(
        `6.8 ${name} em curso: a perda de perfil espera o commit`,
        lostWaited &&
          (await lost) === "ok" &&
          Number(await byAna(o.org)) === before + 2,
      );
    }

    // Alterações diretas em organizations, duas a duas
    const orgOps = {
      "API renomear": {
        c: "api",
        start: (c) => begin(c, "ana"),
        q: "update organizations set name = 'Nome API' where id = $1",
      },
      "SQL renomear": {
        c: "db",
        start: (c) => c.query("begin"),
        q: "update organizations set name = 'Nome SQL' where id = $1",
      },
      "RPC suspender": {
        c: "api",
        start: (c) => begin(c, "root"),
        q: suspend,
        suspends: true,
      },
      "SQL suspender": {
        c: "db",
        start: (c) => c.query("begin"),
        q: "update organizations set status = 'suspended' where id = $1",
        suspends: true,
      },
    };
    for (const [n1, a] of Object.entries(orgOps))
      for (const [n2, b] of Object.entries(orgOps)) {
        const o = await newOrg("ana");
        const c1 = a.c === "api" ? api : db;
        const c2 = b.c === "api" ? api2 : db2;
        await a.start(c1);
        await c1.query(a.q, [o.org]);
        await b.start(c2);
        const p = settle(c2.query(b.q, [o.org]));
        const waited = await blocked(c2, c1);
        await c1.query("commit");
        const r = await p;
        await c2.query(r === "ok" ? "commit" : "rollback");
        const name = await sql1(
          "select name from organizations where id = $1",
          [o.org],
        );
        const renameAfterSuspension = a.suspends && !b.suspends;
        check(
          `6.9 organizations: ${n1} e depois ${n2}${renameAfterSuspension ? " (recusado)" : ""}`,
          waited &&
            (renameAfterSuspension
              ? /indispon/.test(r) && name === "Empresa"
              : r === "ok") &&
            (await statusOf(o.org)) ===
              (a.suspends || b.suspends ? "suspended" : "active"),
          `${waited} ${r} ${name}`,
        );
      }

    // Isolamento com fotografia antiga: Ana já foi desativada, mas a transação não sabe
    for (const level of ["repeatable read", "serializable"])
      for (const [name, op] of directWrites) {
        const o = await withGil();
        const [, text, params] = op(o);
        await api.query(`begin isolation level ${level}`);
        await api.query("set local role authenticated");
        await api.query("select set_config('request.jwt.claims', $1, true)", [
          JSON.stringify({ sub: U.ana, role: "authenticated" }),
        ]);
        await api.query("select 1 from organizations");
        await as(
          "gil",
          "select set_member_status($1, 'inactive')",
          [o.ana],
          api2,
        );
        const r = await settle(api.query(text, params));
        await api.query("rollback");
        check(
          `6.10 ${level}: ${name} com permissão antiga é recusado`,
          /READ COMMITTED/.test(r),
          r,
        );
      }
    await db.query("begin isolation level repeatable read");
    const rrStatus = await settle(
      db.query(orgOps["SQL suspender"].q, [o6.org]),
    );
    await db.query("rollback");
    check(
      "6.11 repeatable read: SQL direto não suspende",
      /READ COMMITTED/.test(rrStatus),
      rrStatus,
    );

    // recheck_org_admin não pode depender do nome do papel
    const others = "units, departments, organizations";
    // Recebe tudo de que precisaria para escrever; só a reconferência pode barrar.
    await db.query(`grant update (name) on ${others} to service_role;
      grant usage on schema private to service_role;
      grant execute on function private.is_org_admin(uuid) to service_role`);
    for (const t of others.split(", "))
      await denied(
        `6.12 outro papel com GRANT de escrita e sem RLS também é conferido em ${t}`,
        /indispon/,
        "davi",
        `update ${t} set name = 'Outro' where id = $1`,
        [{ units: o6.unit, departments: o6.d1, organizations: o6.org }[t]],
        api,
        "service_role",
      );
    await db.query(`revoke update (name) on ${others} from service_role;
      revoke usage on schema private from service_role;
      revoke execute on function private.is_org_admin(uuid) from service_role`);
    await deniedSql(
      "6.13 identificador da empresa não muda",
      /identificador/,
      "update organizations set id = gen_random_uuid() where id = $1",
      [o6.org],
    );

    await as("root", suspend, [o6.org]);
    await deniedSql(
      "6.14 SQL direto também é recusado em empresa suspensa",
      /indispon/,
      "update units set name = 'Z' where id = $1",
      [o6.unit],
    );
    let visible = 0;
    for (const t of [
      "units",
      "departments",
      "membership_departments",
      "audit_logs",
    ])
      visible += (await rowsOf("ana", t)).filter(
        (r) => r.organization_id === o6.org,
      ).length;
    check(
      "6.15 suspensa: administrador não lê dados internos",
      visible === 0,
      visible,
    );
    const msg = async (org) => settle(as("davi", insUnit, [org]));
    check(
      "6.16 estranho não distingue empresa ativa, suspensa ou inexistente",
      new Set([await msg(B.org), await msg(o6.org), await msg(U.ana)]).size ===
        1,
    );
    await as("root", "select set_organization_status($1, 'active')", [o6.org]);
    check(
      "6.17 reativada volta a operar",
      (await settle(as("ana", insUnit, [o6.org]))) === "ok",
    );

    // === 7. AUDITORIA ===========================================================
    const { rows: logs } = await db.query(
      "select *, transaction_id::text tx from audit_logs",
    );
    const rpcTx = new Map(
      logs
        .filter((l) => l.action.startsWith("rpc."))
        .map((l) => [l.tx, l.action]),
    );
    check(
      "7.1 as 7 funções do backend ficam registradas, com autor",
      new Set(rpcTx.values()).size === 7 &&
        logs
          .filter((l) => l.action.startsWith("rpc."))
          .every((l) => l.actor_id),
      [...new Set(rpcTx.values())].join(),
    );
    const accepted = logs
      .filter((l) => rpcTx.get(l.tx) === "rpc.accept_invitation")
      .map((l) => l.action);
    check(
      "7.2 transaction_id liga a função às alterações que ela causou",
      [
        "memberships.insert",
        "membership_departments.insert",
        "invitations.update",
      ].every((a) => accepted.includes(a)),
    );
    await begin(api, "ana");
    await api.query(
      "select set_config('app.operation', 'rpc.falsa', true), set_config('application_name', 'falso', true)",
    );
    const u7 = (
      await api.query(
        "insert into units (organization_id, name) values ($1, 'Auditada') returning id",
        [A.org],
      )
    ).rows[0].id;
    await api.query("commit");
    const { rows: direct } = await db.query(
      "select *, transaction_id::text tx from audit_logs where target_id = $1",
      [u7],
    );
    check(
      "7.3 variáveis de sessão alteradas não afetam o contexto; escrita direta fica sem rpc.*",
      direct.length === 1 &&
        direct[0].actor_id === U.ana &&
        !rpcTx.has(direct[0].tx) &&
        !/fals/.test(JSON.stringify(direct)),
    );
    check(
      "7.4 connection_role é igual para toda a API: não serve como identificação",
      new Set(
        logs
          .filter((l) => l.action.startsWith("rpc."))
          .map((l) => l.connection_role),
      ).size === 1,
    );
    check(
      "7.5 nenhum e-mail, token ou hash na auditoria",
      !/@x\.com|token|hash/.test(JSON.stringify(logs)),
    );
    const change = logs.find(
      (l) => l.action === "memberships.update" && l.target_id === mCaio,
    );
    check(
      "7.6 registra antes e depois",
      change?.old_data.role === "manager" &&
        change?.new_data.role === "employee",
    );
    for (const q of [
      "update audit_logs set action = 'x'",
      "delete from audit_logs",
      "truncate audit_logs",
    ])
      await deniedSql(
        `7.7 imutável até para o dono: ${q.split(" ")[0]}`,
        /somente inclus/,
        q,
      );

    // === 8. CARGA ALEATÓRIA, CONFERIDA PELA AUDITORIA ===========================
    // Seis conexões disputam uma empresa sem coordenação. Como a auditoria é gravada
    // dentro da trava, reproduzi-la na ordem dos ids mostra o que cada transação
    // encontrou ao rodar, e permite conferir as regras em TODOS os estados.
    const z = await newOrg("ana");
    const people = ["ana", "bia", "gil", "leo"];
    for (const n of people.slice(1))
      await db.query(
        "insert into memberships (organization_id, user_id, role) values ($1, $2, 'org_admin')",
        [z.org, U[n]],
      );
    const ids = [];
    for (const n of people) ids.push(await memberId(z.org, n));
    const pick = (a) => a[Math.floor(Math.random() * a.length)];
    const label = () => `N${Math.random().toString(36).slice(2)}`;
    const direct8 = [
      () => ["update units set name = $2 where id = $1", [z.unit, label()]],
      () => ["update departments set name = $2 where id = $1", [z.d1, label()]],
      () => [
        "update organizations set name = $2 where id = $1",
        [z.org, label()],
      ],
      () => [
        "insert into units (organization_id, name) values ($1, $2)",
        [z.org, label()],
      ],
    ];
    const members8 = [
      () => [
        "select set_member_status($1, $2)",
        [pick(ids), pick(["active", "active", "inactive"])],
      ],
      () => ["select update_member_access($1, 'org_admin')", [pick(ids)]],
      () => [
        "select update_member_access($1, 'employee', array[$2::uuid])",
        [pick(ids), z.d1],
      ],
    ];
    const sql8 = [
      ...direct8,
      () => [
        "update memberships set status = $2 where id = $1",
        [pick(ids), pick(["active", "inactive"])],
      ],
      () => [
        "update memberships set role = $2 where id = $1",
        [pick(ids), pick(["org_admin", "employee"])],
      ],
      () => [
        "update organizations set status = $2 where id = $1",
        [z.org, pick(["active", "active", "suspended"])],
      ],
    ];
    const start8 = Number(await sql1("select max(id) from audit_logs"));
    const tolerated =
      /indispon|permissão|row-level|administrador ativo|próprio acesso/;
    const unexpected = new Set();
    let deadlocks = 0;
    /** Repete operações ao acaso em todas as conexões até confirmar `target` delas. */
    const runLoad = async (target, workers) => {
      const deadline = Date.now() + 20000;
      let done = 0;
      await Promise.all(
        workers.map(async ([c, next]) => {
          while (done < target && Date.now() < deadline) {
            const r = await settle(next(c));
            if (r === "ok") done++;
            else if (/deadlock/.test(r)) deadlocks++;
            else if (!tolerated.test(r)) unexpected.add(r);
          }
        }),
      );
      return done >= target;
    };
    const viaApi = (c) =>
      as(pick(people), ...pick([...direct8, ...members8])(), c);
    const viaRoot = (c) =>
      as(
        "root",
        "select set_organization_status($1, $2)",
        [z.org, pick(["active", "active", "suspended"])],
        c,
      );
    const viaSql = (c) => c.query(...pick(sql8)());
    const api3 = await connect("authenticator", database);
    const api4 = await connect("authenticator", database);
    const apiWorkers = [
      [api, viaApi],
      [api2, viaApi],
      [api3, viaApi],
      [api4, viaRoot],
    ];
    const apiDone = await runLoad(500, apiWorkers);
    const apiDeadlocks = deadlocks;
    const allDone = await runLoad(500, [
      ...apiWorkers,
      [db, viaSql],
      [db2, viaSql],
    ]);

    const { rows: history } = await db.query(
      `select id, transaction_id::text tx, actor_id, action, target_id, old_data, new_data
       from audit_logs where organization_id = $1 and id > $2 order by id`,
      [z.org, start8],
    );
    const state = new Map(
      ids.map((id, i) => [
        id,
        { user: U[people[i]], role: "org_admin", status: "active" },
      ]),
    );
    const isAdmin = (m) => m.role === "org_admin" && m.status === "active";
    let suspended = false;
    const seen = new Set();
    const bad = { interleaved: 0, noAdmin: 0, whileSuspended: 0, notAdmin: 0 };
    for (let i = 0; i < history.length;) {
      const { tx, actor_id: actor } = history[i];
      if (seen.has(tx)) bad.interleaved++;
      seen.add(tx);
      const events = [];
      for (; i < history.length && history[i].tx === tx; i++)
        events.push(history[i]);
      const isStatus =
        events.some(
          (e) =>
            e.action === "organizations.update" &&
            e.old_data.status !== e.new_data.status,
        ) || events.some((e) => e.action === "rpc.set_organization_status");
      if (suspended && !isStatus) bad.whileSuspended++;
      if (
        actor &&
        !isStatus &&
        ![...state.values()].some((m) => m.user === actor && isAdmin(m))
      )
        bad.notAdmin++;
      for (const e of events) {
        if (e.action === "memberships.update")
          Object.assign(state.get(e.target_id), e.new_data);
        if (e.action === "organizations.update")
          suspended = e.new_data.status === "suspended";
      }
      if (![...state.values()].some(isAdmin)) bad.noAdmin++;
    }
    const kinds = new Set(history.map((e) => e.action));
    if (verbose)
      console.log(
        `      carga: ${seen.size} transações confirmadas, ${history.length} eventos, ${deadlocks} deadlocks com SQL direto`,
      );
    check("8.0 só pela API não há deadlock", apiDeadlocks === 0, apiDeadlocks);
    check(
      "8.1 nenhum erro inesperado",
      unexpected.size === 0,
      [...unexpected].join(" | "),
    );
    check(
      "8.2 a carga exercitou todas as operações",
      apiDone &&
        allDone &&
        [
          "memberships.update",
          "organizations.update",
          "units.insert",
          "units.update",
          "departments.update",
          "rpc.set_member_status",
          "rpc.update_member_access",
          "rpc.set_organization_status",
        ].every((k) => kinds.has(k)),
      `${seen.size} ${[...kinds]}`,
    );
    check(
      "8.3 transações da empresa nunca se intercalam (serialização)",
      bad.interleaved === 0,
      bad.interleaved,
    );
    check(
      "8.4 sempre houve administrador ativo",
      bad.noAdmin === 0,
      bad.noAdmin,
    );
    check(
      "8.5 nada foi alterado com a empresa suspensa",
      bad.whileSuspended === 0,
      bad.whileSuspended,
    );
    check(
      "8.6 todo autor era administrador ativo no momento da escrita",
      bad.notAdmin === 0,
      bad.notAdmin,
    );
    const final = await db.query(
      "select id, role, status from memberships where organization_id = $1",
      [z.org],
    );
    check(
      "8.7 o estado reproduzido é igual ao estado real",
      final.rows.every(
        (m) =>
          state.get(m.id).role === m.role &&
          state.get(m.id).status === m.status,
      ) && suspended === ((await statusOf(z.org)) === "suspended"),
    );

    // === 9. FOTOGRAFIA USADA NA RECONFERÊNCIA, DEPOIS DA TRAVA ==================
    // is_org_admin() é STABLE: usa a fotografia da consulta que a chama. Aqui, quem chama
    // é uma função VOLATILE, que tira uma fotografia nova a cada comando. O cenário:
    //   1. T2 (que vai retirar o perfil de Ana) segura a trava, sem alterar nada ainda.
    //   2. T1 confirma que Ana é administradora e inicia a operação, que fica esperando.
    //   3. Só então T2 retira o perfil de Ana e confirma.
    //   4. T1 continua. A fotografia do seu comando é anterior a tudo que T2 fez.
    const removals = {
      "RPC desativar": {
        c: api2,
        lock: async (o) => {
          await begin(api2, "gil");
          await api2.query(
            "update organizations set name = name where id = $1",
            [o.org],
          );
        },
        q: "select set_member_status($1, 'inactive')",
      },
      "SQL remover": {
        c: db,
        lock: async (o) => {
          await db.query("begin");
          await db.query("select private.lock_organization($1)", [o.org]);
        },
        q: sqlOps.remover,
      },
    };
    const loseWhileWaiting = async (op, removal) => {
      const o = await scenario();
      await db.query(
        "insert into memberships (organization_id, user_id, role) values ($1, $2, 'org_admin')",
        [o.org, U.gil],
      );
      const ana = await memberId(o.org, "ana");
      const [user, text, params] = op(o);
      const written = () =>
        sql1(
          "select count(*) from audit_logs where organization_id = $1 and actor_id = $2",
          [o.org, U[user]],
        );
      const before = await written();
      await removal.lock(o);
      await begin(api, user);
      const authorized =
        user !== "ana" ||
        (await api.query("select private.is_org_admin($1) v", [o.org])).rows[0]
          .v;
      const operation = settle(api.query(text, params));
      const waited = await blocked(api, removal.c);
      await removal.c.query(removal.q, [ana]);
      const stillWaiting = await blocked(api, removal.c);
      await removal.c.query("commit");
      const r = await operation;
      await api.query(r === "ok" ? "commit" : "rollback");
      return {
        r,
        reproduced: authorized && waited && stillWaiting,
        wrote: (await written()) !== before,
      };
    };
    for (const [kind, removal] of Object.entries(removals))
      for (const [name, op] of Object.entries(business)) {
        const t = await loseWhileWaiting(op, removal);
        const who =
          name === "accept_invitation"
            ? "convite de quem perdeu o perfil"
            : "perfil perdido";
        check(
          `9.1 ${kind} durante a espera: ${name} é recusado (${who})`,
          t.reproduced && refused.test(t.r) && !t.wrote,
          JSON.stringify(t),
        );
      }
    // Controle: com a função STABLE, a reconferência passa a usar a fotografia antiga. Se a
    // operação não passasse aqui, o teste 9.1 não estaria reproduzindo o risco.
    await db.query("alter function private.recheck_org_admin() stable");
    for (const [name, op] of directWrites) {
      const t = await loseWhileWaiting(op, removals["SQL remover"]);
      check(
        `9.2 controle com recheck_org_admin STABLE: ${name} passaria indevidamente`,
        t.reproduced && t.r === "ok" && t.wrote,
        JSON.stringify(t),
      );
    }
    await db.query("alter function private.recheck_org_admin() volatile");
    const { rows: notVolatile } = await db.query(
      `select p.oid::regprocedure::text f from pg_proc p
       where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
         and p.provolatile <> 'v'
         and (p.prorettype = 'trigger'::regtype or p.pronamespace = 'public'::regnamespace
           or p.prosrc ~ 'lock_organization|for (no key )?update|for share')`,
    );
    check(
      "9.3 toda função que decide depois da trava é VOLATILE",
      notVolatile.length === 0,
      notVolatile.map((x) => x.f).join(),
    );

    // === 10. LIMITE REAL DOS TEXTOS =============================================
    // O limite vale para o texto gravado, com espaços. Tamanhos em caracteres (code points).
    const o10 = await newOrg("ana");
    const o10b = await newOrg("ana"); // inclusões à parte, para os nomes não se repetirem
    const textTargets = {
      "organizations.name (UPDATE)": [
        "update organizations set name = $2 where id = $1 returning id, name v",
        o10.org,
      ],
      "units.name (UPDATE)": [
        "update units set name = $2 where id = $1 returning id, name v",
        o10.unit,
      ],
      "units.name (INSERT)": [
        "insert into units (organization_id, name) values ($1, $2) returning id, name v",
        o10b.org,
      ],
      "departments.name (UPDATE)": [
        "update departments set name = $2 where id = $1 returning id, name v",
        o10.d1,
      ],
      "departments.name (INSERT)": [
        `insert into departments (organization_id, unit_id, name)
         select organization_id, id, $2 from units where id = $1 returning id, name v`,
        o10b.unit,
      ],
      "profiles.full_name (UPDATE)": [
        "update profiles set full_name = $2 where id = $1 returning id, full_name v",
        U.ana,
      ],
    };
    const tooLong = {
      "5 milhões de espaços no fim": "AB" + " ".repeat(5e6),
      "5 milhões de espaços no início": " ".repeat(5e6) + "CD",
      "120 letras e 1 espaço": "a".repeat(120) + " ",
      "121 letras": "a".repeat(121),
      "119 letras, tabulação e quebra de linha": "a".repeat(119) + "\t\n",
      "121 emojis": "😀".repeat(121),
      "61 letras com acento combinado (122)": "e\u0301".repeat(61),
      "só espaços": "   ",
    };
    const allowed = {
      "120 letras": "a".repeat(120),
      "120 emojis (480 bytes)": "😀".repeat(120),
      "118 letras entre espaços (120)": ` ${"b".repeat(118)} `,
      "aspas, HTML, barra e outros alfabetos": `<b>D'Água & "Cia"</b> \\ %_;-- 日本 مرحبا`,
    };
    for (const [target, [q, id]] of Object.entries(textTargets)) {
      for (const [n, value] of Object.entries(tooLong)) {
        const r = await settle(as("ana", q, [id, value]));
        check(
          `10.1 ${target} recusa ${n}`,
          /violates check constraint/.test(r),
          r,
        );
      }
      for (const [n, value] of Object.entries(allowed)) {
        const r = await as("ana", q, [id, value]).catch((e) => [
          { v: e.message },
        ]);
        check(
          `10.2 ${target} aceita e preserva ${n}`,
          r[0]?.v === value,
          r[0]?.v,
        );
      }
    }
    await deniedSql(
      "10.3 o limite também vale para SQL direto",
      /violates check constraint/,
      "update organizations set name = $2 where id = $1",
      [o10.org, tooLong["5 milhões de espaços no fim"]],
    );
    const { rows: unlimited } = await su.query(
      `select c.relname || '.' || a.attname v
       from pg_attribute a join pg_class c on c.oid = a.attrelid
       where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and a.attnum > 0
         and a.atttypid in ('text'::regtype, 'varchar'::regtype, 'jsonb'::regtype)
         and (has_column_privilege('authenticated', c.oid, a.attnum, 'INSERT')
           or has_column_privilege('authenticated', c.oid, a.attnum, 'UPDATE'))
         and not exists (
           select 1 from pg_constraint k where k.conrelid = c.oid and k.contype = 'c'
             and pg_get_constraintdef(k.oid) ~ ('char_length\\(' || a.attname || '\\) <= \\d'))`,
    );
    check(
      "10.4 toda coluna de texto gravável pela API limita o texto bruto (catálogo)",
      unlimited.length === 0,
      unlimited.map((x) => x.v).join(),
    );
    const biggest = await sql1(
      `select max(octet_length(coalesce(old_data::text, '') || coalesce(new_data::text, '')))
       from audit_logs`,
    );
    check(
      "10.5 nenhum evento da auditoria passa de 4 kB",
      biggest < 4096,
      biggest,
    );
    const createOrg = "select create_organization($1)";
    await denied(
      "10.6 create_organization recusa 121 caracteres",
      /violates check constraint/,
      "ana",
      createOrg,
      ["a".repeat(121)],
    );
    check(
      "10.7 create_organization descarta os espaços das pontas",
      (await sql1("select name from organizations where id = $1", [
        await one("ana", createOrg, [tooLong["5 milhões de espaços no fim"]]),
      ])) === "AB",
    );
    await denied(
      "10.8 convite recusa e-mail com mais de 254 caracteres",
      /violates check constraint/,
      "ana",
      "select * from create_invitation($1, $2, 'org_admin')",
      [o10.org, `${"a".repeat(249)}@x.com`],
    );
    for (const [n, value] of [
      ["5 milhões de espaços", tooLong["5 milhões de espaços no fim"]],
      ["200 emojis", "😀".repeat(200)],
    ]) {
      const signup = await auth
        .query(
          `insert into auth.users (email, email_confirmed_at, raw_user_meta_data)
           values ($1, now(), $2) returning id`,
          [`longo${value.length}@x.com`, { full_name: value }],
        )
        .catch((e) => e);
      const size = await sql1(
        "select char_length(full_name) from profiles where id = $1",
        [signup.rows?.[0].id ?? null],
      );
      check(
        `10.9 cadastro com nome de ${n} funciona e grava no máximo 120`,
        size >= 1 && size <= 120,
        signup.message ?? size,
      );
    }

    // === 11. EXCLUSÃO DE EMPRESA (só SQL direto) ================================
    /** Exclui tudo da empresa, sem confirmar a transação. */
    const eraseOrg = async (c, org) => {
      await c.query("begin");
      await c.query("set constraints all deferred");
      await c.query("select private.lock_organization($1)", [org]);
      for (const t of [
        ...["invitations", "membership_departments", "memberships"],
        ...["departments", "units"],
      ])
        await c.query(`delete from ${t} where organization_id = $1`, [org]);
      await c.query("delete from organizations where id = $1", [org]);
    };
    /** Confirma; em caso de erro, desfaz e devolve a mensagem. */
    const finish = async (c, work = Promise.resolve()) => {
      const r = await settle(work.then(() => c.query("commit")));
      if (r !== "ok") await c.query("rollback");
      return r;
    };
    const leftovers = (org) =>
      sql1(
        `select (select count(*) from organizations where id = $1)
           + (select count(*) from units where organization_id = $1)
           + (select count(*) from departments where organization_id = $1)
           + (select count(*) from memberships where organization_id = $1)
           + (select count(*) from membership_departments where organization_id = $1)
           + (select count(*) from invitations where organization_id = $1)`,
        [org],
      ).then(Number);
    const e1 = await scenario();
    const logsBefore = Number(
      await sql1("select count(*) from audit_logs where organization_id = $1", [
        e1.org,
      ]),
    );
    const r111 = await finish(db, eraseOrg(db, e1.org));
    check(
      "11.1 o dono do banco exclui uma empresa completa",
      r111 === "ok" && (await leftovers(e1.org)) === 0,
      r111,
    );
    const kept = (
      await db.query(
        "select action from audit_logs where organization_id = $1",
        [e1.org],
      )
    ).rows.map((l) => l.action);
    check(
      "11.2 a auditoria anterior é mantida e a exclusão fica registrada",
      kept.length > logsBefore &&
        kept.includes("organizations.delete") &&
        kept.includes("memberships.delete"),
    );
    const e2 = await scenario();
    const dropMembers = async (org) => {
      await db.query(
        "delete from membership_departments where organization_id = $1",
        [org],
      );
      await db.query("delete from memberships where organization_id = $1", [
        org,
      ]);
    };
    const intact = async (o, r) =>
      lastAdmin.test(r) && (await activeAdmins(o.org)) === 1;
    let rx = await finish(
      db,
      (async () => {
        await db.query("begin");
        await db.query("set constraints all deferred");
        await dropMembers(e2.org);
      })(),
    );
    check(
      "11.3 remover todos os vínculos sem excluir a empresa falha no commit",
      await intact(e2, rx),
      rx,
    );
    const e3 = await scenario();
    rx = await finish(
      db,
      (async () => {
        await eraseOrg(db, e3.org);
        await dropMembers(e2.org);
      })(),
    );
    check(
      "11.4 excluir uma empresa não libera outra: tudo é desfeito",
      (await intact(e2, rx)) && (await activeAdmins(e3.org)) === 1,
      rx,
    );
    rx = await finish(
      db,
      (async () => {
        await db.query("begin");
        await db.query("set constraints all deferred");
        await db.query("delete from invitations where organization_id = $1", [
          e3.org,
        ]);
        await dropMembers(e3.org);
        await db.query("savepoint s");
        for (const t of ["departments", "units"])
          await db.query(`delete from ${t} where organization_id = $1`, [
            e3.org,
          ]);
        await db.query("delete from organizations where id = $1", [e3.org]);
        const validated = await settle(
          db.query("set constraints all immediate"),
        );
        await db.query("rollback to savepoint s");
        if (validated !== "ok")
          throw new Error(`não reproduzido: ${validated}`);
      })(),
    );
    check(
      "11.5 validar durante a exclusão e desfazê-la com SAVEPOINT não evita a regra",
      !/não reproduzido/.test(rx) && (await intact(e3, rx)),
      rx,
    );
    rx = await finish(
      db,
      (async () => {
        await eraseOrg(db, e3.org);
        await db.query(
          "insert into organizations (id, name) values ($1, 'Recriada')",
          [e3.org],
        );
      })(),
    );
    check(
      "11.6 recriar a empresa com o mesmo id, sem administrador, falha",
      await intact(e3, rx),
      rx,
    );
    await db.query("begin");
    rx = await finish(db, dropMembers(e3.org));
    check(
      "11.7 sem adiar a validação, a remoção é recusada na hora",
      await intact(e3, rx),
      rx,
    );
    await deniedSql(
      "11.8 empresa com registros vinculados não é excluída",
      /foreign key/,
      "delete from organizations where id = $1",
      [e3.org],
    );
    for (const role of ["authenticated", "service_role", "anon"])
      await denied(
        `11.9 ${role} não exclui empresa`,
        noPerm,
        "ana",
        "delete from organizations where id = $1",
        [e3.org],
        api,
        role,
      );
    await as("root", suspend, [e3.org]);
    rx = await finish(db, eraseOrg(db, e3.org));
    check(
      "11.10 empresa suspensa não é excluída sem reativação",
      /indispon/.test(rx) && (await activeAdmins(e3.org)) === 1,
      rx,
    );
    const countBy = (org, user) =>
      sql1(
        "select count(*) from audit_logs where organization_id = $1 and actor_id = $2",
        [org, U[user]],
      );
    for (const [name, op] of Object.entries(business)) {
      const o = await scenario();
      const [user] = op(o);
      const before = await countBy(o.org, user);
      await eraseOrg(db, o.org);
      const p = settle(as(...op(o)));
      const waited = await blocked(api, db);
      const erased = await finish(db);
      const r = await p;
      check(
        `11.11 exclusão em curso: ${name} espera e não altera nada`,
        waited &&
          erased === "ok" &&
          (refused.test(r) || (r === "ok" && name.startsWith("UPDATE"))) &&
          (await leftovers(o.org)) === 0 &&
          (await countBy(o.org, user)) === before,
        `${waited} ${erased} ${r}`,
      );
      const q = await scenario();
      const [by, text, params] = op(q);
      await begin(api, by);
      await api.query(text, params);
      const e = finish(db, eraseOrg(db, q.org));
      const eraseWaited = await blocked(db, api);
      await api.query("commit");
      const re = await e;
      check(
        `11.12 ${name} em curso: a exclusão espera e remove tudo`,
        eraseWaited && re === "ok" && (await leftovers(q.org)) === 0,
        `${eraseWaited} ${re}`,
      );
    }
    const e4 = await scenario();
    await eraseOrg(db, e4.org);
    const suspending = settle(as("root", suspend, [e4.org]));
    const suspendingWaited = await blocked(api, db);
    await finish(db);
    rx = await suspending;
    check(
      "11.13 suspensão que esperou a exclusão não encontra a empresa",
      suspendingWaited && /não encontrada/.test(rx),
      rx,
    );

    // === 12. SUPER ADMIN COM E-MAIL CONFIRMADO E PRIMEIRO CADASTRO ==============
    const o12 = await newOrg("ana");
    const reactivate = "select set_organization_status($1, 'active')";
    await db.query("insert into platform_admins (user_id) values ($1)", [
      U.semconf,
    ]);
    await denied(
      "12.1 Super Admin sem e-mail confirmado não suspende",
      /confirmado/,
      "semconf",
      suspend,
      [o12.org],
    );
    await as("root", suspend, [o12.org]);
    await denied(
      "12.2 Super Admin sem e-mail confirmado não reativa",
      /confirmado/,
      "semconf",
      reactivate,
      [o12.org],
    );
    check(
      "12.3 as tentativas não alteram a empresa nem a auditoria",
      (await statusOf(o12.org)) === "suspended" &&
        (await countBy(o12.org, "semconf")) === "0",
    );
    const visibleTo = async (user) =>
      (await rowsOf(user, "organizations")).length +
      (await rowsOf(user, "audit_logs")).length;
    const seenBefore = await visibleTo("semconf");
    check(
      "12.4 Super Admin sem e-mail confirmado não lê empresas nem auditoria",
      seenBefore === 0,
      seenBefore,
    );
    const confirmEmail = (value) =>
      auth.query(
        "update auth.users set email_confirmed_at = $2 where id = $1",
        [U.semconf, value],
      );
    await confirmEmail(new Date());
    rx = [
      await settle(as("semconf", reactivate, [o12.org])),
      await settle(as("semconf", suspend, [o12.org])),
      await settle(as("semconf", reactivate, [o12.org])),
    ].join();
    check(
      "12.5 depois de confirmar, o mesmo Super Admin lê, reativa e suspende",
      rx === "ok,ok,ok" && (await visibleTo("semconf")) > 0,
      rx,
    );
    await db.query("begin");
    await db.query("select private.lock_organization($1)", [o12.org]);
    const unconfirmed = settle(as("semconf", suspend, [o12.org]));
    const unconfirmedWaited = await blocked(api, db);
    await confirmEmail(null);
    await db.query("commit");
    rx = await unconfirmed;
    check(
      "12.6 confirmação perdida durante a espera: a suspensão é recusada",
      unconfirmedWaited &&
        /confirmado/.test(rx) &&
        (await statusOf(o12.org)) === "active",
      rx,
    );

    // Executa os blocos SQL do próprio README, para o documento não divergir do banco.
    const section = README.split(/^### /m).find((s) =>
      s.startsWith("Primeiro Super Admin"),
    );
    const blocks = [
      ...(section ?? "").matchAll(/^ *```sql\n([\s\S]*?)^ *```/gm),
    ].map((m) => m[1]);
    check(
      "12.7 o README traz conferir, cadastrar, verificar e desfazer",
      blocks.length === 4,
      blocks.length,
    );
    if (blocks.length === 4) {
      const [inspect, register, verify, undo] = blocks.map(
        (b) => (id, email) =>
          db.query(
            b
              .replaceAll("<uuid-da-conta>", id)
              .replaceAll("<email-da-conta>", email),
          ),
      );
      const admins = () =>
        sql1("select string_agg(user_id::text, ',') from platform_admins");
      await db.query("delete from platform_admins");
      const wrong = {
        "marcadores não preenchidos": ["<uuid-da-conta>", "<email-da-conta>"],
        "UUID inexistente": [A.org, "root@x.com"],
        "UUID de outra conta": [U.leo, "root@x.com"],
        "e-mail não confirmado": [U.semconf, "semconf@x.com"],
      };
      for (const [n, args] of Object.entries(wrong)) {
        const r = await settle(register(...args));
        check(
          `12.8 cadastro recusado: ${n}`,
          /não conferem|invalid input syntax/.test(r) &&
            (await admins()) === null,
          r,
        );
      }
      const account = (await inspect(U.root, "root@x.com")).rows;
      check(
        "12.9 a conferência mostra a conta e se o e-mail está confirmado",
        account.length === 1 &&
          account[0].email === "root@x.com" &&
          account[0].email_confirmado === true &&
          (await inspect(U.semconf, "")).rows[0].email_confirmado === false,
      );
      rx = await settle(register(U.root, " Root@X.com "));
      check(
        "12.10 com os dados corretos, cadastra exatamente a conta conferida",
        rx === "ok" && (await admins()) === U.root,
        rx,
      );
      const verified = (await verify(U.root, "root@x.com")).rows;
      check(
        "12.11 a verificação mostra um único Super Admin e o registro na auditoria",
        verified.length === 1 &&
          verified[0].user_id === U.root &&
          verified[0].email_confirmado === true &&
          verified[0].cadastro_auditado_em instanceof Date,
        JSON.stringify(verified),
      );
      check(
        "12.12 o Super Admin cadastrado suspende e reativa",
        (await settle(as("root", suspend, [o12.org]))) === "ok" &&
          (await settle(as("root", reactivate, [o12.org]))) === "ok",
      );
      rx = await settle(register(U.leo, "leo@x.com"));
      check(
        "12.13 repetir o procedimento não cria um segundo Super Admin",
        /Já existe/.test(rx) && (await admins()) === U.root,
        rx,
      );
      const undone = await undo(U.root, "root@x.com");
      check(
        "12.14 desfazer remove o cadastro e o acesso",
        undone.rowCount === 1 &&
          (await admins()) === null &&
          /Super Admin/.test(await settle(as("root", suspend, [o12.org]))),
      );
    }
  } catch (e) {
    if (verbose || failures.length === 0) failures.push(`ERRO: ${e.message}`);
    if (verbose) console.error(e);
  }
  return { passed, failures };
}

/** Cada mutação desliga uma proteção. Se nenhum teste falhar, o teste não prova nada. */
const MUTATIONS = {
  "trava da empresa sem efeito": [
    /perform 1 from public\.organizations where id = p_org for no key update;/,
    "",
  ],
  "sem validação do último administrador": [
    /raise exception 'A empresa precisa ter[^;]*;/,
    "null;",
  ],
  "sem exigir empresa ativa no trigger": [
    /(create function private\.guard_organization[\s\S]*?)raise exception 'Operação indisponível[^;]*;/,
    "$1null;",
  ],
  "sem reconferir o administrador após a trava": [
    /if not private\.is_org_admin\(v_org\) then/,
    "if false then",
  ],
  "reconferência só para o papel authenticated (v3)": [
    /if pg_has_role\(current_user[^\n]*then/,
    "if current_user <> 'authenticated' then",
  ],
  "reconferência com fotografia antiga (STABLE)": [
    /(create function private\.recheck_org_admin\(\)\s+returns trigger language plpgsql) set/,
    "$1 stable set",
  ],
  "organizations sem a trava (v3)": [
    /perform private\.lock_organization\(old\.id\);/,
    "",
  ],
  "renomear empresa suspensa": [
    /if old\.status = 'suspended' and new\.name <> old\.name then/,
    "if false then",
  ],
  "sem reconferir o Super Admin": [
    /perform 1 from public\.platform_admins where user_id = auth\.uid\(\) for share;/,
    "perform 1;",
  ],
  "sem data de desativação no aceite": [
    /if v_inv\.created_at <= v_membership\.deactivated_at then/,
    "if false then",
  ],
  "sem revogar convites perdidos": [
    /and not private\.member_can_invite\(p_user, p_org, i\.role, i\.department_id\)/,
    "and false",
  ],
  "RLS desligado em departments": [
    /alter table public\.departments enable row level security;/,
    "",
  ],
  "sequence com privilégio padrão": [/revoke all on sequence [^;]*;/, ""],
  "service_role com escrita": [
    /from anon, authenticated, service_role;/,
    "from anon, authenticated;",
  ],
  "funções abertas a anon": [
    /from public, anon, service_role;/,
    "from service_role;",
  ],
  "limite de texto sem contar os espaços das pontas": [
    /char_length\((name|full_name)\) <= 120 and /g,
    "",
  ],
  "exclusão de empresa dispensa sempre o administrador": [
    /if not exists \(select 1 from public\.organizations where id = v_org\) then/,
    "if true then",
  ],
  "sem permitir a exclusão de empresa": [
    /if not exists \(select 1 from public\.organizations where id = v_org\) then/,
    "if false then",
  ],
  "Super Admin sem e-mail confirmado altera empresas": [
    /perform private\.require_verified_email\(\);(\s+update public\.organizations)/,
    "$1",
  ],
  "Super Admin sem e-mail confirmado lê empresas": [
    /and u\.email_confirmed_at is not null(\s+\);\s+\$\$;)/,
    "$1",
  ],
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equipshare-pg-"));
const server = new EmbeddedPostgres({
  databaseDir: dir,
  user: "supabase_admin",
  password: "x",
  port: PORT,
  persistent: true, // a pasta temporária é apagada no fim, com novas tentativas
  initdbFlags: ["--encoding=UTF8", "--locale=C"],
  postgresFlags: ["-c", "max_connections=300"], // as mutações usam um banco cada
  onLog() {},
  onError() {},
});
let failed = false;
await server.initialise();
await server.start();
try {
  const root = await connect("supabase_admin", "postgres");
  await root.query(ROLES);
  if (process.argv.includes("--mutacoes")) {
    const queue = Object.entries(MUTATIONS).map(([name, m], i) => ({
      name,
      m,
      i,
    }));
    const worker = async () => {
      for (let job; (job = queue.shift());) {
        const mutated = SQL.replace(...job.m);
        if (mutated === SQL)
          throw new Error(`Mutação não aplicada: ${job.name}`);
        const { failures } = await suite(root, `m${job.i}`, mutated, false);
        failed ||= failures.length === 0;
        console.log(
          `${failures.length ? "detectada" : "NÃO DETECTADA"} | ${job.name} | ${failures[0]}`,
        );
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  } else {
    const { passed, failures } = await suite(root, "fase1", SQL, true);
    console.log(`\n${passed} ok, ${failures.length} falhas`);
    failed = failures.length > 0;
  }
} finally {
  // Inclui as de suítes interrompidas por erro; uma conexão aberta impediria o fim.
  for (const c of connections) c.connection.stream.destroy();
  await server.stop();
  try {
    // No Windows, os arquivos podem continuar presos por instantes após a parada.
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 100,
    });
  } catch {
    console.warn(
      `Não foi possível apagar ${dir}; pode ser removida manualmente.`,
    );
  }
}
process.exitCode = failed ? 1 : 0;
