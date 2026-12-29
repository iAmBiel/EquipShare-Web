import { z } from "zod";

const envSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: z.url(),
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: z.string().min(1),
});

// O Next.js só substitui variáveis NEXT_PUBLIC_* no bundle do navegador quando
// elas são lidas explicitamente; por isso não usamos `envSchema.parse(process.env)`.
const parsed = envSchema.safeParse({
  NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
});

if (!parsed.success) {
  throw new Error(
    `Variáveis de ambiente inválidas. Confira o .env.local:\n${z.prettifyError(parsed.error)}`,
  );
}

export const env = parsed.data;
