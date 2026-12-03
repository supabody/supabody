import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { api } from "../api.js";
import { isAssistantSignIn, signInCallback } from "../oauth.js";

export function SignInPage() {
  const config = useQuery({ queryKey: ["config"], queryFn: api.config });
  const [email, setEmail] = useState("");
  const magicLink = useMutation({ mutationFn: api.requestMagicLink });
  const social = useMutation({
    mutationFn: api.socialSignInUrl,
    onSuccess: ({ url }) => window.location.assign(url),
  });
  const methods = config.data?.signInMethods;

  function submit(event: FormEvent) {
    event.preventDefault();
    magicLink.mutate({ email, callbackURL: signInCallback() });
  }

  return (
    <main className="page narrow">
      <h1>Sign in to Dynadash</h1>
      {isAssistantSignIn && <p className="hint">Sign in to connect your AI assistant. Next, you choose what it may access.</p>}
      {magicLink.isSuccess ? (
        <p role="status">
          Check your inbox: we sent a sign-in link to <strong>{email}</strong>. It is valid for 15 minutes.{isAssistantSignIn && " Open it in this browser to continue connecting your assistant."}
        </p>
      ) : (
        <form onSubmit={submit} className="stack">
          <label>
            Email address
            <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <button type="submit" disabled={magicLink.isPending}>
            Email me a sign-in link
          </button>
          {magicLink.isError && <p role="alert">Could not send the link. Check the address and try again.</p>}
        </form>
      )}
      {(methods?.google || methods?.apple) && (
        <div className="stack divider">
          {methods.google && (
            <button className="secondary" onClick={() => social.mutate({ provider: "google", callbackURL: signInCallback() })} disabled={social.isPending}>
              Continue with Google
            </button>
          )}
          {methods.apple && (
            <button className="secondary" onClick={() => social.mutate({ provider: "apple", callbackURL: signInCallback() })} disabled={social.isPending}>
              Continue with Apple
            </button>
          )}
        </div>
      )}
    </main>
  );
}
