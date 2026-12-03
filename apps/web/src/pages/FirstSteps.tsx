import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { api } from "../api.js";
import { Loading } from "./parts.js";

/**
 * The guide is put away per browser: once dismissed or finished it stays hidden
 * here without asking the server again. On another device it shows again only
 * while steps are still open.
 */
const storageKey = (userId: string) => `supabody.first-steps.hidden.${userId}`;
function readHidden(userId: string): boolean {
  try {
    return window.localStorage.getItem(storageKey(userId)) !== null;
  } catch {
    return false;
  }
}
function writeHidden(userId: string) {
  try {
    window.localStorage.setItem(storageKey(userId), new Date().toISOString());
  } catch {
    // Storage blocked: the guide is hidden until the page is reloaded.
  }
}

function Step({ number, done, title, children, action }: { number: number; done: boolean; title: string; children: ReactNode; action: ReactNode }) {
  return (
    <li className={done ? "step done" : "step"}>
      <span className="step-mark" aria-hidden="true">
        {done ? "✓" : number}
      </span>
      <div className="step-body">
        <strong>{title}</strong> {done && <span className="badge active">Done</span>}
        <div className="hint">{children}</div>
        {!done && <div className="step-action">{action}</div>}
      </div>
    </li>
  );
}

/**
 * First-run guide: the three things that make Supabody useful, each ticked off
 * when it is done. It disappears when all are done or the user hides it;
 * `fallback` is shown in its place from then on.
 */
export function FirstSteps({ title, hasData = false, fallback = null }: { title: string; hasData?: boolean; fallback?: ReactNode }) {
  const account = useQuery({ queryKey: ["account"], queryFn: api.account });
  const userId = account.data?.id;
  const [dismissed, setDismissed] = useState(false);
  const hidden = dismissed || !userId || readHidden(userId);
  const enabled = !hidden;
  const consents = useQuery({ queryKey: ["consents"], queryFn: api.consents, enabled });
  const connections = useQuery({ queryKey: ["connections"], queryFn: api.connections, enabled });
  const imports = useQuery({ queryKey: ["imports"], queryFn: api.imports, enabled });
  const assistants = useQuery({ queryKey: ["assistants"], queryFn: api.assistants, enabled });

  const ready = consents.isSuccess && connections.isSuccess && imports.isSuccess && assistants.isSuccess;
  const storing = ready && consents.data.consents.some((consent) => consent.granted && consent.category !== "assistant_access");
  const hasSource = ready && (hasData || connections.data.providers.some((provider) => provider.connection) || imports.data.imports.length > 0);
  const hasAssistant = ready && assistants.data.assistants.length > 0;
  const allDone = storing && hasSource && hasAssistant;

  useEffect(() => {
    // Finished: remember it, so the guide and its questions to the server do not come back.
    if (allDone && userId) writeHidden(userId);
  }, [allDone, userId]);

  if (hidden || allDone) return <>{fallback}</>;
  // A part that could not be checked: better no guide than one that shows finished steps as open.
  if (consents.isError || connections.isError || imports.isError || assistants.isError) return <>{fallback}</>;
  if (!ready) return fallback ? <Loading /> : null;

  const doneCount = [storing, hasSource, hasAssistant].filter(Boolean).length;
  return (
    <section className="card first-steps" aria-label="Getting started">
      <h2>{title}</h2>
      <p className="hint">
        Three steps and your AI assistant can work with your data. {doneCount === 0 ? "None done yet." : `${doneCount} of 3 done.`}
      </p>
      <ol className="steps">
        <Step number={1} done={storing} title="Choose what Supabody may store" action={<Link to="/settings/privacy">Choose what to store</Link>}>
          Nothing is stored until you allow it, one kind of data at a time: activities, sleep, body measurements and so on.
        </Step>
        <Step
          number={2}
          done={hasSource}
          title="Bring in your data"
          action={
            <>
              <Link to="/settings/data-sources">Connect a service</Link> or <Link to="/settings/data-sources">Upload activity files</Link>
            </>
          }
        >
          Connect Garmin or Intervals.icu so new data arrives by itself, or upload .fit, .gpx or .tcx files.
        </Step>
        <Step number={3} done={hasAssistant} title="Connect your AI assistant" action={<Link to="/settings/assistant">Connect your AI assistant</Link>}>
          Claude, ChatGPT, Gemini or another assistant reads your data, answers questions about it and logs what you tell it.
        </Step>
      </ol>
      <p className="hint small">
        <button
          className="link"
          onClick={() => {
            if (userId) writeHidden(userId);
            setDismissed(true);
          }}
        >
          Hide this guide
        </button>
      </p>
    </section>
  );
}
