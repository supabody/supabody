import { WIDGET_META_KEY, type WidgetResultMeta } from "@supabody/shared/widgets";
import { type ReactNode, StrictMode, useCallback, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { type Host, type ToolResult, connectHost } from "./bridge.js";
import { common } from "./strings.js";

/** What every widget view is given: the tool's result, the display preferences, and a way to read again. */
export interface ViewProps<Data> {
  data: Data;
  prefs: WidgetPrefs;
  /** Reads a tool again through the host and shows its result instead. Absent when the host does not relay tool calls. */
  reload?: ((tool: string, args: Record<string, unknown>) => void) | undefined;
  /** True while a reload is on its way. */
  busy?: boolean;
  /** Set when the last reload failed; the data shown is still the earlier result. */
  reloadFailed?: boolean;
  /** The host itself, for a widget that does more than read again. Absent in a plain drawing (tests). */
  host?: HostAccess | undefined;
}

/** What a widget that acts (the importer) needs of the host. */
export interface HostAccess {
  canCallTools: boolean;
  canTellModel: boolean;
  /** The arguments of the tool call whose result is shown, when the host passed them on. */
  toolInput: Record<string, unknown> | null;
  callTool: Host["callTool"];
  tellModel: Host["tellModel"];
}

export interface WidgetPrefs {
  expanded: boolean;
  weightUnit: "kg" | "lb" | null;
  /** Widget-only data the server sent beside the result; empty when the host dropped it. */
  extra: Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads the widget's part of a result's `_meta`. Everything in it is optional: a host may not pass it on. */
export function readPrefs(meta: unknown): WidgetPrefs {
  const own = isRecord(meta) ? meta[WIDGET_META_KEY] : null;
  if (!isRecord(own) || own.v !== 1) return { expanded: false, weightUnit: null, extra: {} };
  const sent = own as Partial<WidgetResultMeta>;
  return {
    expanded: sent.expanded === true,
    weightUnit: sent.weightUnit === "kg" || sent.weightUnit === "lb" ? sent.weightUnit : null,
    extra: isRecord(sent.data) ? sent.data : {},
  };
}

export function Notice({ children }: { children: ReactNode }) {
  return (
    <p className="notice" role="status">
      {children}
    </p>
  );
}

interface WidgetDefinition<Data> {
  name: string;
  /** Says whether a structured result has the shape this widget draws. */
  accepts: (value: unknown) => value is Data;
  View: (props: ViewProps<Data>) => ReactNode;
}

function Shell<Data>({ host, widget }: { host: Host; widget: WidgetDefinition<Data> }) {
  const state = useSyncExternalStore(host.subscribe, host.getState);
  // A result the widget fetched itself (another range, another period) replaces the first one.
  const [own, setOwn] = useState<{ result: ToolResult; from: ToolResult | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const reload = useCallback(
    (tool: string, args: Record<string, unknown>) => {
      setBusy(true);
      setFailed(false);
      host
        .callTool(tool, args)
        .then((result) => setOwn({ result, from: host.getState().result }))
        .catch(() => setFailed(true))
        .finally(() => setBusy(false));
    },
    [host],
  );

  if (state.phase === "connecting" || state.phase === "waiting") return <Notice>{common.loading}</Notice>;
  if (state.phase === "unreachable") return <Notice>{common.noHost}</Notice>;
  if (state.phase === "cancelled") return <Notice>{common.cancelled}</Notice>;

  // A new result from the host wins over one fetched for the previous result.
  const result = own && own.from === state.result ? own.result : state.result;
  if (!result || result.isError) return <Notice>{common.toolFailed}</Notice>;
  if (!widget.accepts(result.structuredContent)) return <Notice>{common.cannotShow}</Notice>;
  // The preferences travel with the host's result; a result the widget fetched may come without them.
  const prefs = readPrefs(result._meta);
  const first = readPrefs(state.result?._meta);
  const access: HostAccess = { canCallTools: state.canCallTools, canTellModel: state.canTellModel, toolInput: state.toolInput, callTool: host.callTool, tellModel: host.tellModel };
  return (
    <widget.View
      data={result.structuredContent}
      prefs={{ expanded: prefs.expanded || first.expanded, weightUnit: prefs.weightUnit ?? first.weightUnit, extra: prefs.extra }}
      reload={state.canCallTools ? reload : undefined}
      busy={busy}
      reloadFailed={failed}
      host={access}
    />
  );
}

/** Starts a widget: connects to the host and draws into #root. */
export function mountWidget<Data>(widget: WidgetDefinition<Data>): void {
  const host = connectHost(widget.name);
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <Shell host={host} widget={widget} />
    </StrictMode>,
  );
}
