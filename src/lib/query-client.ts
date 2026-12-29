import { QueryClient } from "@tanstack/react-query";

export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // Evita refazer no navegador, logo após a hidratação, a busca do servidor.
        staleTime: 60 * 1000,
      },
    },
  });
}
