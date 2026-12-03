import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api.js";
import { INITIAL_SEARCH } from "../oauth.js";

const OPTIONAL: Record<string, { label: string; detail: string }> = {
  "data:write": { label: "Add and change data", detail: "Log measurements and workouts you tell it about, fix or delete activities, set your thresholds, keep notes. Every change is recorded and can be undone." },
  "clinical:read": { label: "Read clinical readings", detail: "Blood pressure, blood glucose and similar readings, if you store them here." },
};

export function ConsentPage() {
  const params = new URLSearchParams(INITIAL_SEARCH);
  const clientId = params.get("client_id") ?? "";
  const requested = (params.get("scope") ?? "").split(" ").filter(Boolean);
  const client = useQuery({ queryKey: ["oauth-client", clientId], queryFn: () => api.oauthClient(clientId), enabled: Boolean(clientId) });
  // Clinical readings are the most sensitive part, so sharing them starts switched off.
  const [chosen, setChosen] = useState(() => new Set(requested.filter((scope) => scope in OPTIONAL && scope !== "clinical:read")));
  const decide = useMutation({
    mutationFn: async (accept: boolean) => {
      const oauth_query = INITIAL_SEARCH.slice(1);
      if (!accept) return api.oauthConsent({ accept: false, oauth_query });
      // Standing permission for assistants in general; the grant below is for this one.
      await api.setConsent({ category: "assistant_access", granted: true });
      const scope = requested.filter((item) => !(item in OPTIONAL) || chosen.has(item)).join(" ");
      return api.oauthConsent({ accept: true, scope, oauth_query });
    },
    onSuccess: ({ url }) => window.location.assign(url),
  });

  if (!clientId || !params.has("sig")) {
    return (
      <main className="page narrow">
        <h1>Nothing to approve</h1>
        <p>This page is shown when an AI assistant asks to connect. Start from your assistant's settings.</p>
      </main>
    );
  }
  const name = client.data?.client_name?.trim() || "An AI assistant";
  const host = (() => {
    try {
      return new URL(params.get("redirect_uri") ?? "").host;
    } catch {
      return null;
    }
  })();
  const toggle = (scope: string) =>
    setChosen((current) => {
      const next = new Set(current);
      if (!next.delete(scope)) next.add(scope);
      return next;
    });

  return (
    <main className="page narrow">
      <h1>Connect {name} to Dynadash?</h1>
      {host && (
        <p className="hint">
          You will be sent back to <strong>{host}</strong>. Only continue if you started this from your assistant.
        </p>
      )}
      <ul className="consents">
        {requested.includes("data:read") && (
          <li>
            <strong>Read your data</strong>
            <div className="hint">Workouts, daily health metrics, sleep, body measurements, thresholds and notes that you store in Dynadash.</div>
          </li>
        )}
        {requested
          .filter((scope) => scope in OPTIONAL)
          .map((scope) => (
            <li key={scope}>
              <label className="check">
                <input type="checkbox" checked={chosen.has(scope)} onChange={() => toggle(scope)} />
                <span>
                  <strong>{OPTIONAL[scope]!.label}</strong>
                  <span className="hint block">{OPTIONAL[scope]!.detail}</span>
                </span>
              </label>
            </li>
          ))}
        {requested.includes("offline_access") && (
          <li>
            <strong>Stay connected</strong>
            <div className="hint">So you do not have to sign in again for every chat. You can disconnect at any time.</div>
          </li>
        )}
      </ul>
      <p className="notice">
        What {name} reads is sent to the company that runs it and handled under that company's terms and privacy policy, not Dynadash's. Allowing this also switches on “AI assistant access” in your privacy settings.
      </p>
      <div className="row">
        <button onClick={() => decide.mutate(true)} disabled={decide.isPending}>
          Allow
        </button>
        <button className="secondary" onClick={() => decide.mutate(false)} disabled={decide.isPending}>
          Deny
        </button>
      </div>
      {decide.isError && <p role="alert">That did not work. Go back to your assistant and start connecting again.</p>}
    </main>
  );
}
