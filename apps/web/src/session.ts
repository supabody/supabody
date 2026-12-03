import type { QueryClient } from "@tanstack/react-query";

/**
 * Call after sign-out or account deletion: shows the sign-in page at once and
 * drops every cached piece of the previous user's data.
 */
export function clearSession(queryClient: QueryClient) {
  queryClient.setQueryData(["account"], null);
  queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== "account" && query.queryKey[0] !== "config" });
}
