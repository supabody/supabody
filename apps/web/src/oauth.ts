/**
 * The query string the page was opened with, captured before the router can
 * re-encode it. An assistant's sign-in request is signed, so it must be passed
 * on byte for byte.
 */
export const INITIAL_SEARCH = window.location.search;

/** True when the page was opened as part of connecting an AI assistant. */
export const isAssistantSignIn = new URLSearchParams(INITIAL_SEARCH).has("sig");

/** Where a sign-in link should bring the user back to. */
export function signInCallback(): string {
  if (isAssistantSignIn) return `/login${INITIAL_SEARCH}`;
  const path = window.location.pathname;
  return path === "/login" ? "/" : path;
}
