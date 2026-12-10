import { randomUUID } from "node:crypto";

/**
 * Error reports to Sentry, sent without the Sentry SDK so that this file decides every field that
 * leaves the server. A report holds the error's type, its message with anything that looks like
 * an email address, a token or a number in it replaced, the stack (file, function and line), the
 * running commit, and where it happened (an HTTP route pattern or a job name). It never holds the
 * request, its headers or body, the user, cookies, breadcrumbs or data from the database: those are
 * never collected here, so nothing has to be stripped from them. Without SENTRY_DSN nothing is sent.
 */
interface Reporter {
  endpoint: string;
  auth: string;
  dsn: string;
  environment: string | undefined;
  release: string | undefined;
  http: typeof fetch;
}
let reporter: Reporter | undefined;

export function initErrorReporting(options: { dsn: string; environment?: string | undefined; release?: string | undefined; http?: typeof fetch } | undefined): void {
  if (!options) {
    reporter = undefined;
    return;
  }
  const url = new URL(options.dsn);
  const projectId = url.pathname.split("/").filter(Boolean).pop();
  if (!url.username || !projectId) throw new Error("SENTRY_DSN is not a Sentry DSN (https://<key>@<host>/<project>)");
  const base = url.pathname.split("/").filter(Boolean).slice(0, -1).join("/");
  reporter = {
    endpoint: `${url.protocol}//${url.host}/${base ? `${base}/` : ""}api/${projectId}/envelope/`,
    auth: `Sentry sentry_version=7, sentry_key=${url.username}, sentry_client=supabody/1`,
    dsn: options.dsn,
    environment: options.environment,
    release: options.release,
    http: options.http ?? fetch,
  };
}

/** Replaces what could identify a person or hold their data in an error message. */
export function scrubMessage(message: string): string {
  return (
    message
      .replace(/[^\s@"'()<>,;:]+@[^\s@"'()<>,;:]+\.[a-z]{2,}/gi, "[email]")
      // Postgres repeats offending values in details such as "Key (email)=(x) already exists".
      .replace(/=\((.*?)\)/g, "=([value])")
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id]")
      .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "[token]")
      .replace(/\d+(\.\d+)?/g, "[n]")
      .slice(0, 1000)
  );
}

interface Frame {
  filename: string;
  function: string;
  lineno?: number;
  colno?: number;
  in_app: boolean;
}

/** V8 stack lines to Sentry frames, oldest call first. Paths are cut to the part inside the project. */
function frames(stack: string | undefined): Frame[] {
  if (!stack) return [];
  const parsed: Frame[] = [];
  for (const line of stack.split("\n")) {
    const match = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line);
    if (!match) continue;
    const file = match[2]!.replace(/^file:\/\//, "");
    const inProject = file.lastIndexOf("/apps/");
    const nodeModules = file.lastIndexOf("/node_modules/");
    const filename = nodeModules >= 0 ? file.slice(nodeModules + 1) : inProject >= 0 ? file.slice(inProject + 1) : file.startsWith("node:") ? file : (file.split("/").pop() ?? file);
    parsed.push({ filename, function: match[1] ?? "?", lineno: Number(match[3]), colno: Number(match[4]), in_app: nodeModules < 0 && !file.startsWith("node:") });
  }
  return parsed.reverse();
}

/** The event as sent; exported for tests. */
export function buildEvent(error: unknown, where: { route?: string; job?: string }, meta: { environment?: string | undefined; release?: string | undefined }) {
  const chain: Error[] = [];
  for (let current: unknown = error; current instanceof Error && chain.length < 5; current = current.cause) chain.push(current);
  const values = (chain.length ? chain : [new Error(typeof error === "string" ? error : "Non-error thrown")]).reverse().map((item) => ({
    type: item.name || "Error",
    value: scrubMessage(item.message),
    stacktrace: { frames: frames(item.stack) },
  }));
  return {
    event_id: randomUUID().replaceAll("-", ""),
    timestamp: Date.now() / 1000,
    platform: "node",
    level: "error",
    ...(meta.environment ? { environment: meta.environment } : {}),
    ...(meta.release ? { release: meta.release } : {}),
    tags: { ...(where.route ? { route: where.route } : {}), ...(where.job ? { job: where.job } : {}) },
    exception: { values },
  };
}

/** Sends a report if error reporting is on; never throws and never delays the caller. */
export function reportError(error: unknown, where: { route?: string; job?: string } = {}): void {
  const target = reporter;
  if (!target) return;
  const event = buildEvent(error, where, { environment: target.environment, release: target.release });
  const body = [JSON.stringify({ event_id: event.event_id, sent_at: new Date().toISOString(), dsn: target.dsn }), JSON.stringify({ type: "event" }), JSON.stringify(event)].join("\n");
  void target
    .http(target.endpoint, { method: "POST", headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": target.auth }, body, signal: AbortSignal.timeout(5000) })
    .then((response) => {
      if (!response.ok) console.warn(`[errors] Sentry refused a report (${response.status})`);
    })
    .catch(() => console.warn("[errors] could not send a report to Sentry"));
}
