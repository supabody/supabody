import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { ApiError, type ConnectMethod, type ProviderInfo, type SyncRun, api } from "../api.js";
import { dateTime } from "../format.js";
import { AppleHealthSource } from "./AppleHealthSource.js";
import { Loading } from "./parts.js";

const ACCEPT = ".fit,.gpx,.tcx,.zip,.gz";
const STATUS: Record<string, string> = { pending: "Waiting", processed: "Imported", failed: "Failed", skipped: "Skipped" };

function Upload() {
  const queryClient = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const imports = useQuery({
    queryKey: ["imports"],
    queryFn: api.imports,
    // Keep checking while files are still being read.
    refetchInterval: (query) => (query.state.data?.imports.some((row) => row.status === "pending") ? 2000 : false),
  });
  const [progress, setProgress] = useState<string | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);

  async function uploadAll(files: File[]) {
    setSummary(null);
    setProblems([]);
    let accepted = 0;
    let known = 0;
    const failed: string[] = [];
    for (const [index, file] of files.entries()) {
      const label = `Uploading ${index + 1} of ${files.length}: ${file.name}`;
      setProgress(label);
      try {
        const result = await api.upload(file, (share) => setProgress(`${label} (${Math.floor(share * 100)}%)`));
        accepted += result.accepted;
        known += result.alreadyImported;
        if (result.accepted + result.alreadyImported === 0) failed.push(`${file.name}: no activity files found in it.`);
      } catch (error) {
        const code = error instanceof ApiError ? error.code : "";
        failed.push(`${file.name}: ${code === "file_too_large" ? "the file is too large." : code === "unreadable_file" ? "the file could not be read." : code === "too_many_uploads" ? "other uploads are still running; try again when they have finished." : "the upload failed."}`);
      }
    }
    setProgress(null);
    setProblems(failed);
    setSummary(`${accepted} ${accepted === 1 ? "file" : "files"} received${known ? `, ${known} already imported earlier` : ""}.`);
    if (input.current) input.current.value = "";
    await queryClient.invalidateQueries({ queryKey: ["imports"] });
    // New activities change the dashboard and lists.
    await queryClient.invalidateQueries({ predicate: (query) => ["activities", "training-load", "metrics", "sleep"].includes(String(query.queryKey[0])) });
  }

  const rows = imports.data?.imports ?? [];
  return (
    <section className="card">
      <h2>Upload activity files</h2>
      <p className="hint">
        FIT, GPX and TCX files, or a zip of them, such as the export your watch maker offers. Files are stored unchanged; uploading the same file twice does no harm.
      </p>
      <label className="upload">
        Choose files
        <input ref={input} type="file" multiple accept={ACCEPT} disabled={progress !== null} onChange={(event) => event.target.files?.length && void uploadAll([...event.target.files])} />
      </label>
      {progress && <p role="status">{progress}</p>}
      {summary && !progress && <p role="status">{summary}</p>}
      {problems.map((problem) => (
        <p role="alert" key={problem}>
          {problem}
        </p>
      ))}
      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>File</th>
                <th>Received</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td className="break">{row.filename ?? row.kind}</td>
                  <td className="nowrap">{dateTime(row.receivedAt)}</td>
                  <td>
                    {STATUS[row.status] ?? row.status}
                    {row.error && <div className="hint small">{row.error}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function KeyForm({ provider, method, onDone }: { provider: ProviderInfo; method: ConnectMethod; onDone: () => void }) {
  const connect = useMutation({ mutationFn: (fields: Record<string, string>) => api.connectPersonal(provider.id, fields), onSuccess: onDone });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    connect.mutate(Object.fromEntries((method.fields ?? []).map((field) => [field.name, String(form.get(field.name) ?? "").trim()])));
  }
  const failure = connect.error instanceof ApiError ? (connect.error.detail ?? "Could not connect. Check the values and try again.") : connect.error ? "Could not connect. Try again." : null;
  return (
    <form className="stack" onSubmit={submit}>
      {(method.fields ?? []).map((field) => (
        <label key={field.name}>
          {field.label}
          <input name={field.name} type={field.secret ? "password" : "text"} required autoComplete="off" spellCheck={false} />
          {field.help && <span className="hint small">{field.help}</span>}
        </label>
      ))}
      {method.helpUrl && (
        <a href={method.helpUrl} target="_blank" rel="noreferrer">
          Where do I find this?
        </a>
      )}
      <div>
        <button type="submit" disabled={connect.isPending}>
          {connect.isPending ? "Checking…" : `Connect ${provider.name}`}
        </button>
      </div>
      {failure && <p role="alert">{failure}</p>}
    </form>
  );
}

const TRIGGER: Record<SyncRun["trigger"], string> = { schedule: "Regular check", manual: "Update you asked for", push: "Sent by the service", backfill: "Request for past data" };

/** The last few updates of a connection, so it is clear what arrived and why an update failed. */
function RecentRuns({ runs }: { runs: SyncRun[] }) {
  if (runs.length === 0) return null;
  return (
    <details className="runs" open={runs[0]!.outcome === "failed"}>
      <summary>Recent updates</summary>
      <ul>
        {runs.map((run) => (
          <li key={`${run.startedAt}-${run.trigger}`}>
            <div>
              {run.outcome === "failed" ? (
                <span className="badge error">Failed</span>
              ) : (
                <strong>{run.outcome === "skipped" ? "Nothing fetched" : run.trigger === "backfill" ? "Requested" : run.records === 0 ? "Nothing new" : `${run.records.toLocaleString()} ${run.records === 1 ? "record" : "records"}`}</strong>
              )}{" "}
              <span className="hint">
                {TRIGGER[run.trigger]} · {dateTime(run.startedAt)}
              </span>
            </div>
            {run.message && <div className="hint small">{run.message}</div>}
          </li>
        ))}
      </ul>
    </details>
  );
}

function Provider({ provider }: { provider: ProviderInfo }) {
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["connections"] });
  const authorize = useMutation({ mutationFn: () => api.connectUrl(provider.id), onSuccess: ({ url }) => window.location.assign(url) });
  const sync = useMutation({ mutationFn: () => api.syncConnection(provider.id), onSuccess: refresh });
  const disconnect = useMutation({ mutationFn: () => api.disconnect(provider.id), onSuccess: refresh });
  const [confirming, setConfirming] = useState(false);
  const link = provider.connection;
  const oauth = provider.methods.find((method) => method.kind === "oauth");
  const key = provider.methods.find((method) => method.kind === "api_key");

  return (
    <section className="card" aria-label={provider.name}>
      <h2>{provider.name}</h2>
      <p className="hint">{provider.description}</p>
      {link ? (
        <>
          <p>
            <span className={`badge ${link.status}`}>{link.status === "active" ? "Connected" : link.status === "error" ? "Needs attention" : "Access withdrawn"}</span>{" "}
            {link.mode === "personal" ? "with your own key" : "through Supabody"} · {link.lastSyncedAt ? `last updated ${dateTime(link.lastSyncedAt)}` : "first update in progress"}
          </p>
          {link.statusDetail && <p role="alert">{link.statusDetail}</p>}
          <div className="row">
            <button className="secondary" onClick={() => sync.mutate()} disabled={sync.isPending}>
              {sync.isPending ? "Starting…" : "Update now"}
            </button>
            {confirming ? (
              <>
                <button className="danger" onClick={() => disconnect.mutate()} disabled={disconnect.isPending}>
                  Disconnect {provider.name}
                </button>
                <button className="link" onClick={() => setConfirming(false)}>
                  Keep connected
                </button>
              </>
            ) : (
              <button className="link" onClick={() => setConfirming(true)}>
                Disconnect
              </button>
            )}
          </div>
          {sync.isSuccess && <p role="status">Update started. New data appears within a few minutes.</p>}
          {(sync.isError || disconnect.isError) && <p role="alert">That did not work. Try again.</p>}
          {confirming && <p className="hint small">Disconnecting stops new data arriving and ends Supabody's access at {provider.name}. Data already here stays; to delete it, switch its kinds off under Privacy and data, or delete your account.</p>}
          <RecentRuns runs={link.recentRuns ?? []} />
        </>
      ) : provider.methods.length === 0 ? (
        <p>Not available on this server.</p>
      ) : (
        <div className="stack">
          {oauth && (
            <div>
              <button onClick={() => authorize.mutate()} disabled={authorize.isPending}>
                Connect {provider.name}
              </button>
              {authorize.isError && <p role="alert">Could not start connecting. Try again.</p>}
            </div>
          )}
          {oauth && key && <p className="hint">Or use your own key:</p>}
          {key && <KeyForm provider={provider} method={key} onDone={refresh} />}
        </div>
      )}
    </section>
  );
}

export function ConnectionsPage() {
  const connections = useQuery({ queryKey: ["connections"], queryFn: api.connections });
  const params = new URLSearchParams(window.location.search);
  const connected = params.get("connected");
  const failure = params.get("error");
  const providers = connections.data?.providers ?? [];
  return (
    <>
      <h1>Data sources</h1>
      <p className="hint">Connect the services your devices sync to, or upload files. Supabody only reads from them; it never changes anything there.</p>
      {connected && <p role="status">{providers.find((provider) => provider.id === connected)?.name ?? "The service"} is connected. Your data is being fetched.</p>}
      {failure && <p role="alert">Connecting did not work: {failure}</p>}
      {connections.isPending ? <Loading /> : connections.isError ? <p className="hint">Connected services are not available on this server yet. You can still upload files.</p> : providers.map((provider) => (provider.methods.some((method) => method.kind === "sync_token") ? <AppleHealthSource key={provider.id} provider={provider} /> : <Provider key={provider.id} provider={provider} />))}
      <Upload />
    </>
  );
}
