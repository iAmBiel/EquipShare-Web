# Features

Cada domínio de negócio tem sua própria pasta. Crie apenas as subpastas necessárias:

```
features/<domínio>/
├── components/    # Interface do domínio
├── hooks/         # Queries e mutations (TanStack Query)
├── services/      # Acesso ao Supabase
├── types/         # Tipos do domínio
└── validations/   # Schemas Zod
```

- Componentes usam hooks; hooks usam services; só os services acessam o Supabase.
- Uma feature não importa de outra. O que for comum vai para as pastas de `src/`.
