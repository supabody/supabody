import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { type ConnectedAssistant, api } from "../api.js";
import { dateTime } from "../format.js";

/** What the user allowed, in the words of the consent screen. */
function accessText(access: ConnectedAssistant["access"]): string {
  const parts = [access.write ? "Can read and change your data" : "Can read your data"];
  parts.push(access.clinical ? "including clinical readings" : "not clinical readings");
  return `${parts.join(", ")}.`;
}

function Assistant({ assistant }: { assistant: ConnectedAssistant }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const name = assistant.name ?? "Unnamed assistant";
  const disconnect = useMutation({
    mutationFn: () => api.disconnectAssistant(assistant.clientId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["assistants"] }),
  });
  return (
    <li className="assistant" aria-label={name}>
      <div>
        <strong>{name}</strong>
        {assistant.host && <span className="hint"> · {assistant.host}</span>}
        <div>{accessText(assistant.access)}</div>
        <div className="hint small">
          Connected {dateTime(assistant.connectedAt)}
          {assistant.lastActiveAt && assistant.lastActiveAt !== assistant.connectedAt ? ` · last active ${dateTime(assistant.lastActiveAt)}` : ""}
        </div>
      </div>
      <div className="row">
        {confirming ? (
          <>
            <button className="danger" onClick={() => disconnect.mutate()} disabled={disconnect.isPending}>
              Disconnect {name}
            </button>
            <button className="link" onClick={() => setConfirming(false)}>
              Keep connected
            </button>
          </>
        ) : (
          <button className="secondary" onClick={() => setConfirming(true)}>
            Disconnect
          </button>
        )}
      </div>
      {confirming && <p className="hint small">It loses access at once and has to sign in again to come back. Your data and the changes it made stay.</p>}
      {disconnect.isError && <p role="alert">Could not disconnect. Try again.</p>}
    </li>
  );
}

/** The assistants that currently have access, each with a way to end it. Shows nothing until one is connected. */
export function ConnectedAssistants() {
  const assistants = useQuery({ queryKey: ["assistants"], queryFn: api.assistants });
  const consents = useQuery({ queryKey: ["consents"], queryFn: api.consents });
  if (assistants.isError) {
    return (
      <section className="card">
        <h2>Connected assistants</h2>
        <p role="alert">Could not load your connected assistants. Reload the page to try again.</p>
      </section>
    );
  }
  const list = assistants.data?.assistants ?? [];
  if (list.length === 0) return null;
  const paused = consents.data && !consents.data.consents.some((consent) => consent.category === "assistant_access" && consent.granted);
  return (
    <section className="card" aria-label="Connected assistants">
      <h2>Connected assistants</h2>
      <p className="hint">These assistants can reach your data. Disconnect one you no longer use.</p>
      {paused && <p className="notice">“AI assistant access” is switched off under Settings → Privacy and data, so none of them can read or change anything right now.</p>}
      <ul className="assistants">
        {list.map((assistant) => (
          <Assistant key={assistant.clientId} assistant={assistant} />
        ))}
      </ul>
    </section>
  );
}
