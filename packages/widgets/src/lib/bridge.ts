import { WIDGET_PROTOCOL_VERSION } from "@dynadash/shared/widgets";

/**
 * The widget's connection to whatever shows it. One implementation for every host:
 *
 * - MCP Apps hosts (Claude and others): JSON-RPC over postMessage with the parent
 *   window. The widget says hello (`ui/initialize`), the host answers with its theme
 *   and what it can do, and then sends the tool's result.
 * - ChatGPT: speaks the same protocol, and also puts the result on `window.openai`.
 *   Where that object exists it is read too, so the widget draws from whichever
 *   arrives first.
 *
 * What a host can do is detected, never assumed: tool calls from the widget are offered
 * only when the host says it relays them.
 *
 * The widget never talks to the network. Reading again goes through the host, which
 * decides whether to allow it.
 */

export interface ToolResult {
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface HostState {
  /** connecting: waiting for the host. waiting: connected, no result yet. */
  phase: "connecting" | "waiting" | "result" | "cancelled" | "unreachable";
  result: ToolResult | null;
  /** True when the host relays tool calls from the widget to the server. */
  canCallTools: boolean;
  /** The tool that produced the result, when the host says. */
  toolName: string | null;
  /** The arguments the tool was called with, when the host passes them on. */
  toolInput: Record<string, unknown> | null;
  /** True when the host takes a note for the model from the widget (`ui/update-model-context`). */
  canTellModel: boolean;
}

/** The tool answered, and its answer is a refusal or an error. The message is the tool's own text. */
export class ToolRefusedError extends Error {}

export interface Host {
  getState(): HostState;
  subscribe(listener: () => void): () => void;
  /**
   * Asks the host to call a tool of this server. Rejects with ToolRefusedError when the tool
   * itself said no, and with a plain Error when the host cannot or will not relay the call
   * or gave no answer in time.
   */
  callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<ToolResult>;
  /**
   * Leaves a note for the model, which the host adds to the conversation's context for the
   * next turn. Each note replaces the one before. Rejects when the host does not offer it.
   */
  tellModel(text: string): Promise<void>;
}

interface OpenAiGlobals {
  theme?: string;
  toolOutput?: unknown;
  toolInput?: unknown;
  toolResponseMetadata?: unknown;
  callTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function applyTheme(theme: unknown): void {
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
}

/** Host style variables (colours, fonts) are taken as they come; the stylesheet has a fallback for each one it uses. */
function applyStyles(styles: unknown): void {
  const variables = isRecord(styles) ? styles.variables : null;
  if (!isRecord(variables)) return;
  for (const [name, value] of Object.entries(variables)) {
    if (name.startsWith("--") && typeof value === "string" && value.length < 200) document.documentElement.style.setProperty(name, value);
  }
}

function applyContext(context: unknown): void {
  if (!isRecord(context)) return;
  applyTheme(context.theme);
  applyStyles(context.styles);
}

/** A result as ChatGPT's globals give it: the structured content and, apart from it, the metadata. */
function fromGlobals(globals: OpenAiGlobals): ToolResult | null {
  if (!isRecord(globals.toolOutput)) return null;
  return { structuredContent: globals.toolOutput, ...(isRecord(globals.toolResponseMetadata) ? { _meta: globals.toolResponseMetadata } : {}) };
}

export function connectHost(appName: string): Host {
  let state: HostState = { phase: "connecting", result: null, canCallTools: false, toolName: null, toolInput: null, canTellModel: false };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<HostState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  const parent = window.parent !== window ? window.parent : null;
  const openai = (window as unknown as { openai?: OpenAiGlobals }).openai;
  let relaysToolCalls = false;
  let takesNotes = false;

  // Requests carry ids of our own making, so a host request that happens to use the same number is never taken for an answer.
  let lastId = 0;
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: number }>();
  const post = (message: Record<string, unknown>) => parent?.postMessage({ jsonrpc: "2.0", ...message }, "*");
  const request = (method: string, params: Record<string, unknown>, timeoutMs: number) =>
    new Promise<unknown>((resolve, reject) => {
      if (!parent) return reject(new Error("No host"));
      const id = `dynadash-${++lastId}`;
      const timer = window.setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method}: no answer from the host`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      post({ id, method, params });
    });

  const receiveResult = (value: unknown) => {
    if (!isRecord(value)) return;
    set({ phase: "result", result: value as ToolResult });
  };

  window.addEventListener("message", (event) => {
    // Only the host may drive the widget; other frames on the page can reach this window too.
    if (!parent || event.source !== parent) return;
    const message: unknown = event.data;
    if (!isRecord(message) || message.jsonrpc !== "2.0") return;

    // An answer to one of our requests.
    if (message.method === undefined && (typeof message.id === "string" || typeof message.id === "number") && ("result" in message || "error" in message)) {
      const waiting = pending.get(String(message.id));
      if (!waiting) return;
      pending.delete(String(message.id));
      window.clearTimeout(waiting.timer);
      if (message.error !== undefined) waiting.reject(new Error(isRecord(message.error) && typeof message.error.message === "string" ? message.error.message : "The host refused"));
      else waiting.resolve(message.result);
      return;
    }
    if (typeof message.method !== "string") return;

    switch (message.method) {
      case "ui/notifications/tool-input":
        if (isRecord(message.params) && isRecord(message.params.arguments)) set({ toolInput: message.params.arguments });
        break;
      case "ui/notifications/tool-result":
        receiveResult(message.params);
        break;
      case "ui/notifications/tool-cancelled":
        if (state.phase !== "result") set({ phase: "cancelled" });
        break;
      case "ui/notifications/host-context-changed":
        applyContext(message.params);
        break;
      default:
        break;
    }
    // A request from the host (it has an id) is always answered, so the host is never left waiting, for example before it removes the widget.
    if (message.id !== undefined) post({ id: message.id, result: {} });
  });

  // The host sizes the frame to what the widget reports.
  const reportSize = () => {
    const height = Math.ceil(document.documentElement.getBoundingClientRect().height);
    post({ method: "ui/notifications/size-changed", params: { width: Math.ceil(window.innerWidth), height } });
  };
  if (parent && typeof ResizeObserver !== "undefined") {
    let scheduled = false;
    new ResizeObserver(() => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        reportSize();
      });
    }).observe(document.documentElement);
  }

  if (parent) {
    request("ui/initialize", { protocolVersion: WIDGET_PROTOCOL_VERSION, appInfo: { name: appName, version: "1.0.0" }, appCapabilities: {} }, 15_000)
      .then((answer) => {
        // First of all: a host holds the result back until it hears this.
        post({ method: "ui/notifications/initialized" });
        const result = isRecord(answer) ? answer : {};
        applyContext(result.hostContext);
        const capabilities = isRecord(result.hostCapabilities) ? result.hostCapabilities : {};
        relaysToolCalls = isRecord(capabilities.serverTools);
        const toolInfo = isRecord(result.hostContext) && isRecord(result.hostContext.toolInfo) ? result.hostContext.toolInfo : null;
        const tool = toolInfo && isRecord(toolInfo.tool) && typeof toolInfo.tool.name === "string" ? toolInfo.tool.name : null;
        // Named in the protocol's types; a host that takes notes for the model says which kinds.
        takesNotes = isRecord(capabilities.updateModelContext);
        set({ canCallTools: relaysToolCalls || typeof openai?.callTool === "function", canTellModel: takesNotes, toolName: tool, ...(state.phase === "connecting" ? { phase: "waiting" as const } : {}) });
        reportSize();
      })
      .catch(() => {
        if (state.phase === "connecting") set({ phase: openai ? "waiting" : "unreachable" });
      });
  }

  // ChatGPT's own channel, where present.
  if (openai) {
    applyTheme(openai.theme);
    const first = fromGlobals(openai);
    if (first) set({ phase: "result", result: first, canCallTools: typeof openai.callTool === "function", ...(isRecord(openai.toolInput) ? { toolInput: openai.toolInput } : {}) });
    window.addEventListener("openai:set_globals", (event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      const globals = (isRecord(detail) && isRecord(detail.globals) ? detail.globals : {}) as OpenAiGlobals;
      applyTheme(globals.theme ?? openai.theme);
      const next = fromGlobals({ toolOutput: globals.toolOutput ?? openai.toolOutput, toolResponseMetadata: globals.toolResponseMetadata ?? openai.toolResponseMetadata });
      if (next && state.result === null) set({ phase: "result", result: next });
    });
  }

  if (!parent && !openai) set({ phase: "unreachable" });

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    callTool: async (name, args, timeoutMs = 30_000) => {
      const answer = relaysToolCalls
        ? await request("tools/call", { name, arguments: args }, timeoutMs)
        : typeof openai?.callTool === "function"
          ? await openai.callTool(name, args)
          : await Promise.reject(new Error("This host does not relay tool calls"));
      if (!isRecord(answer)) throw new Error("The host returned nothing");
      const result = answer as ToolResult;
      if (result.isError) throw new ToolRefusedError(result.content?.find((part) => part.type === "text")?.text ?? "The tool reported an error");
      return result;
    },
    tellModel: async (text) => {
      if (!takesNotes) throw new Error("This host takes no notes for the model");
      await request("ui/update-model-context", { content: [{ type: "text", text }] }, 15_000);
    },
  };
}
