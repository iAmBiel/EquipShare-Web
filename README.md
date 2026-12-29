# EquipShare Web

Aplicação web do EquipShare, uma plataforma SaaS para gerenciamento e compartilhamento de equipamentos entre empresas, departamentos e funcionários. O aplicativo mobile (Flutter) fica em outro repositório.

## Stack

Next.js (App Router), React, TypeScript, Tailwind CSS, shadcn/ui, Supabase, TanStack Query, React Hook Form, Zod e Zustand.

## Requisitos

- Node.js 20.9 ou superior
- npm
- Um projeto no [Supabase](https://supabase.com)

## Instalação

1. Instale as dependências:

   ```bash
   npm install
   ```

2. Crie o arquivo de ambiente:

   ```bash
   cp .env.example .env.local
   ```

3. Preencha o `.env.local`:

   | Variável                               | Descrição                                      |
   | -------------------------------------- | ---------------------------------------------- |
   | `NEXT_PUBLIC_SUPABASE_URL`             | URL do projeto Supabase                        |
   | `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Chave pública (`publishable`) do mesmo projeto |

4. Inicie o servidor e acesse <http://localhost:3000>:

   ```bash
   npm run dev
   ```

As variáveis são validadas em `src/config/env.ts` quando um cliente Supabase é importado. Se faltar alguma, o erro indica qual.

## Comandos

| Comando                | Descrição                     |
| ---------------------- | ----------------------------- |
| `npm run dev`          | Servidor de desenvolvimento   |
| `npm run build`        | Build de produção             |
| `npm start`            | Executa o build de produção   |
| `npm run lint`         | Verifica o código com ESLint  |
| `npm run lint:fix`     | Corrige problemas do ESLint   |
| `npm run format`       | Formata o código com Prettier |
| `npm run format:check` | Verifica a formatação         |
| `npm run typecheck`    | Verifica os tipos             |

## Estrutura

```
src/
├── app/            # Rotas, páginas e layouts
├── components/
│   ├── ui/         # Componentes shadcn/ui
│   ├── shared/     # Componentes próprios reutilizáveis
│   └── providers/  # Providers globais
├── features/       # Módulos de negócio, um por domínio
├── hooks/          # Hooks compartilhados
├── services/       # Acesso a dados compartilhado
├── stores/         # Estado global de UI (Zustand)
├── validations/    # Schemas Zod compartilhados
├── types/          # Tipos globais e do banco
├── lib/            # Supabase, TanStack Query e utilitários
└── config/         # Variáveis de ambiente
```

### Convenções

- O fluxo é interface → hooks → services → Supabase. Componentes não acessam o banco diretamente.
- Código de um único domínio fica em `src/features/<domínio>`. As pastas da raiz de `src/` guardam só o que é compartilhado.
- Dados do servidor ficam no TanStack Query; o Zustand guarda apenas estado de interface.

## shadcn/ui

Para adicionar um componente:

```bash
npx shadcn@latest add <componente>
```

## Supabase

- `src/lib/supabase/client.ts`: Client Components.
- `src/lib/supabase/server.ts`: Server Components, Server Actions e Route Handlers.

O arquivo `src/types/database.ts` é gerado a partir do banco; não o edite à mão. Depois de cada migration aplicada, gere-o de novo:

```bash
npx supabase login
npx supabase link --project-ref <id-do-projeto>
npx supabase gen types typescript --remote --schema public > src/types/database.ts
npx prettier --write src/types/database.ts
```

No Windows, use o Git Bash para gerar o arquivo ou confira se ele foi salvo em UTF-8.

### Primeiro Super Admin

O Super Admin suspende e reativa qualquer empresa. Por isso, nenhuma tela ou chamada da API cria um: o primeiro é cadastrado à mão, uma única vez, por quem administra o projeto no Supabase. A migration da Fase 1 precisa estar aplicada.

Antes de começar:

- Crie a conta pelo cadastro normal, com e-mail próprio e senha forte e exclusiva, e confirme o e-mail **pelo link recebido**. Não use a confirmação automática do painel: ela não prova que a pessoa controla o e-mail.
- Confira se o painel está aberto no projeto certo.
- Use o SQL Editor com o papel `postgres`. Troque `<uuid-da-conta>` e `<email-da-conta>` em cada bloco, e não salve os valores reais no repositório.

1. **Confira o UUID.** Em Authentication > Users, abra a conta e copie o UUID. Depois, execute:

   ```sql
   select id, email, email_confirmed_at is not null as email_confirmado, created_at
   from auth.users
   where id = '<uuid-da-conta>';
   ```

   Só continue se houver uma linha, com o e-mail esperado e `email_confirmado` igual a `true`. Se algo não bater, pare: você pode estar com o UUID de outra pessoa.

2. **Cadastre.** O bloco exige que o UUID e o e-mail sejam da mesma conta confirmada e que ainda não exista um Super Admin. Se falhar, nada é gravado.

   ```sql
   do $$
   declare
     v_id    uuid := '<uuid-da-conta>';
     v_email text := lower(btrim('<email-da-conta>'));
   begin
     if exists (select 1 from public.platform_admins) then
       raise exception 'Já existe um Super Admin; nada foi cadastrado';
     end if;
     insert into public.platform_admins (user_id)
     select id from auth.users
     where id = v_id and lower(email) = v_email and email_confirmed_at is not null;
     if not found then
       raise exception 'UUID, e-mail ou confirmação não conferem; nada foi cadastrado';
     end if;
   end;
   $$;
   ```

3. **Verifique.** O resultado deve ter exatamente uma linha, com o UUID e o e-mail conferidos, `email_confirmado` igual a `true` e a data do registro na auditoria:

   ```sql
   select a.user_id, u.email, u.email_confirmed_at is not null as email_confirmado,
     (select max(l.occurred_at) from public.audit_logs l
      where l.action = 'platform_admins.insert' and l.target_id = a.user_id
     ) as cadastro_auditado_em
   from public.platform_admins a
   join auth.users u on u.id = a.user_id;
   ```

   Na auditoria, `actor_id` fica vazio, porque o SQL Editor não usa uma sessão de usuário. Anote fora do banco quem fez o cadastro e quando.

Se a conta cadastrada for a errada, remova-a imediatamente e recomece. A remoção também fica na auditoria:

```sql
delete from public.platform_admins
where user_id = '<uuid-da-conta>'
returning user_id;
```
