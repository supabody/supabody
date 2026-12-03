import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { type ProviderInfo, request } from "../api.js";
import { dateTime } from "../format.js";

/** What /api/connections/apple_health answers. The token itself is only in the answer that creates it. */
interface AppleHealthStatus {
  urls: { sync: string; nutrition: string; nutritionAck: string };
  token: null | { createdAt: string; lastUsedAt: string | null; expiresAt: string; expired: boolean };
  nutrition: { enabled: boolean; includeWater: boolean; from: string | null; sentThrough: string | null; allowed: boolean };
  newToken?: string;
}

const send = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const appleHealth = {
  status: () => request<AppleHealthStatus>("/api/connections/apple_health"),
  createToken: () => request<AppleHealthStatus>("/api/connections/apple_health/token", send("POST")),
  saveNutrition: (settings: { enabled: boolean; includeWater: boolean; backfillDays: number }) => request<AppleHealthStatus>("/api/connections/apple_health/nutrition", send("PUT", settings)),
  disconnect: () => request<{ ok: true }>("/api/connections/apple_health", send("DELETE")),
};

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });
const localDay = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { dateStyle: "medium" });

function Copyable({ value, testId }: { value: string; testId: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // Clipboard blocked: the text is selectable on the page.
    }
  }
  return (
    <div className="copy-row">
      <code data-testid={testId}>{value}</code>
      <button type="button" className="secondary" onClick={() => void copy()}>
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function Nutrition({ status, onSaved }: { status: AppleHealthStatus; onSaved: (next: AppleHealthStatus) => void }) {
  const current = status.nutrition;
  const save = useMutation({ mutationFn: appleHealth.saveNutrition, onSuccess: onSaved });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    save.mutate({ enabled: form.get("enabled") === "on", includeWater: form.get("includeWater") === "on", backfillDays: Number(form.get("backfillDays") ?? 0) });
  }
  return (
    <form className="stack" onSubmit={submit} aria-label="Nutrition totals for Apple Health">
      <h3>Write nutrition totals to Apple Health</h3>
      <p className="hint">
        Optional, and needs a second shortcut. Each finished day is written once, the morning after: energy, protein, carbohydrates, fat, fibre and caffeine. Today is never written. Apple Health can be added to but
        not corrected from outside, so a day you lower later has to be corrected by hand; the shortcut tells you how.
      </p>
      {!current.allowed && <p role="alert">Storing nutrition data is switched off under Settings → Privacy and data, so there is nothing to write.</p>}
      <label className="check">
        <input type="checkbox" name="enabled" defaultChecked={current.enabled} />
        <span>Let my shortcut fetch my daily nutrition totals</span>
      </label>
      <label className="check">
        <input type="checkbox" name="includeWater" defaultChecked={current.includeWater} />
        <span>Also water (leave off if a watch or another app already logs water)</span>
      </label>
      {!current.enabled && (
        <label>
          Start with
          <select name="backfillDays" defaultValue="0">
            <option value="0">Today</option>
            <option value="7">The last 7 days as well</option>
          </select>
        </label>
      )}
      <div>
        <button type="submit" className="secondary" disabled={save.isPending}>
          {save.isPending ? "Saving…" : "Save"}
        </button>
      </div>
      {save.isSuccess && <p role="status">Saved.</p>}
      {save.isError && <p role="alert">That did not work. Try again.</p>}
      {current.enabled && (
        <p className="hint small">
          {current.sentThrough ? `Written to Apple Health through ${localDay(current.sentThrough)}.` : "Nothing has been written to Apple Health yet."}
          {current.from ? ` Days from ${localDay(current.from)} on are sent.` : ""}
        </p>
      )}
    </form>
  );
}

function Steps({ status }: { status: AppleHealthStatus }) {
  return (
    <details className="runs">
      <summary>How to set up the shortcut</summary>
      <ol>
        <li>
          On your iPhone, open <strong>Shortcuts</strong>, create a new shortcut and name it <strong>Dynadash Sync</strong>.
        </li>
        <li>
          Add a <strong>Text</strong> action with your sync token and one with this address:
          <Copyable value={status.urls.sync} testId="sync-url" />
        </li>
        <li>
          For today and the two days before, add <strong>Find Health Samples</strong> for each value you want to send (for example Active Energy, Steps, Weight), grouped by day.
        </li>
        <li>
          Put the days into a <strong>Text</strong> action as JSON, for example <code>{'{"tz":"Europe/Helsinki","days":[{"date":"2026-12-02","active_kcal":412,"weight_kg":"70,4"}]}'}</code>.
        </li>
        <li>
          Send it with <strong>Get Contents of URL</strong>: method POST, header <code>Authorization</code> set to <code>Bearer</code>, a space and your token, the Text as the request body.
        </li>
        <li>Run it once by hand and allow the Health access it asks for. Then add an automation, for example when you open your assistant app or connect the charger.</li>
      </ol>
      <p className="hint small">
        The complete steps, every field the shortcut may send and the second shortcut for nutrition totals are in <code>docs/providers/apple-health.md</code>. Sending the same days again does no harm: each day is
        replaced, never added to. Keep the token to yourself: anyone who has it can send data into your account until you replace or revoke it.
      </p>
    </details>
  );
}

/** The Apple Health card on the Data sources page: a sync token for an iPhone Shortcut the user builds. */
export function AppleHealthSource({ provider }: { provider: ProviderInfo }) {
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: ["apple-health"], queryFn: appleHealth.status });
  const [newToken, setNewToken] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<"replace" | "revoke" | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["connections"] });
  const keep = (next: AppleHealthStatus) => queryClient.setQueryData(["apple-health"], { ...next, newToken: undefined });
  const create = useMutation({
    mutationFn: appleHealth.createToken,
    onSuccess: (next) => {
      setNewToken(next.newToken ?? null);
      setConfirming(null);
      keep(next);
      void refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: appleHealth.disconnect,
    onSuccess: () => {
      setNewToken(null);
      setConfirming(null);
      void queryClient.invalidateQueries({ queryKey: ["apple-health"] });
      void refresh();
    },
  });
  const link = provider.connection;
  const token = status.data?.token ?? null;
  const runs = link?.recentRuns ?? [];

  return (
    <section className="card" aria-label={provider.name}>
      <h2>{provider.name}</h2>
      <p className="hint">{provider.description}</p>
      {!link ? (
        <div className="stack">
          <p>
            Apple Health has no web service to connect to. Until the Dynadash app exists, a Shortcut on your iPhone can send the data. You build it once; it takes about fifteen minutes. Start by creating a sync
            token for it.
          </p>
          <div>
            <button onClick={() => create.mutate()} disabled={create.isPending}>
              {create.isPending ? "Creating…" : "Create sync token"}
            </button>
          </div>
        </div>
      ) : (
        <>
          <p>
            <span className={`badge ${token?.expired ? "error" : link.status}`}>{token?.expired ? "Token expired" : link.status === "active" ? "Connected" : "Needs attention"}</span>{" "}
            {link.lastSyncedAt ? `last update ${dateTime(link.lastSyncedAt)}` : "waiting for the shortcut's first run"}
          </p>
          {token && (
            <p className="hint small">
              Sync token created {day(token.createdAt)} · {token.lastUsedAt ? `last used ${dateTime(token.lastUsedAt)}` : "not used yet"} · {token.expired ? "expired" : "valid until"} {day(token.expiresAt)}. It
              stays valid for 90 days after each use, and for a year at most.
            </p>
          )}
          {token?.expired && <p role="alert">The sync token has expired. Replace it and put the new one into the shortcut.</p>}
          {newToken && (
            <div role="status" aria-label="New sync token">
              <p>
                <strong>Your sync token.</strong> Copy it into the shortcut now. It is not shown again; if you lose it, replace it.
              </p>
              <Copyable value={newToken} testId="sync-token" />
            </div>
          )}
          <div className="row">
            {confirming === "replace" ? (
              <>
                <button className="danger" onClick={() => create.mutate()} disabled={create.isPending}>
                  Replace the token
                </button>
                <button className="link" onClick={() => setConfirming(null)}>
                  Keep this one
                </button>
              </>
            ) : confirming === "revoke" ? (
              <>
                <button className="danger" onClick={() => revoke.mutate()} disabled={revoke.isPending}>
                  Revoke and disconnect
                </button>
                <button className="link" onClick={() => setConfirming(null)}>
                  Keep connected
                </button>
              </>
            ) : (
              <>
                <button className="secondary" onClick={() => setConfirming("replace")}>
                  Replace token
                </button>
                <button className="link" onClick={() => setConfirming("revoke")}>
                  Revoke token
                </button>
              </>
            )}
          </div>
          {confirming === "replace" && <p className="hint small">The token in your shortcut stops working at once. You then put the new one in.</p>}
          {confirming === "revoke" && <p className="hint small">Revoking disconnects Apple Health: the shortcut can no longer send or fetch anything. Data already here stays until you delete it.</p>}
          {status.data && <Steps status={status.data} />}
          {status.data && token && <Nutrition status={status.data} onSaved={keep} />}
          {runs.length > 0 && (
            <details className="runs" open={runs[0]!.outcome === "failed"}>
              <summary>Recent updates</summary>
              <ul>
                {runs.map((run) => (
                  <li key={`${run.startedAt}-${run.message}`}>
                    <div>
                      {run.outcome === "failed" ? <span className="badge error">Failed</span> : <strong>{run.records > 0 ? `${run.records.toLocaleString()} ${run.records === 1 ? "value" : "values"}` : "Update"}</strong>}{" "}
                      <span className="hint">{dateTime(run.startedAt)}</span>
                    </div>
                    {run.message && <div className="hint small">{run.message}</div>}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      {(create.isError || revoke.isError) && <p role="alert">That did not work. Try again.</p>}
    </section>
  );
}
