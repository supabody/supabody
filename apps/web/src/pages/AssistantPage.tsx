import { type ReactNode, useState } from "react";
import { ConnectedAssistants } from "./ConnectedAssistants.js";

/** A value to paste somewhere else, with a button that copies it. */
function Copyable({ value, testId }: { value: string; testId?: string }) {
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
      <button className="secondary" onClick={() => void copy()}>
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function Way({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="way">
      <h3>{title}</h3>
      {children}
    </div>
  );
}

const PROMPTS = [
  "Summarise my training over the last four weeks. What stands out?",
  "How did I sleep this week compared with last week?",
  "I weighed 72.4 kg this morning. Please log it.",
  "My FTP test yesterday came out at 255 W. Update my thresholds.",
  "Yesterday's hike was recorded as a walk. Fix the sport and call it “Nuuksio loop”.",
  "Remember that I am training for the Helsinki marathon in May and my left knee needs care.",
];

export function AssistantPage() {
  const origin = window.location.origin;
  const address = `${origin}/mcp`;
  // Opens Claude's "add connector" form with the name and address already filled in.
  const claudeLink = `https://claude.ai/customize/connectors?${new URLSearchParams({ modal: "add-custom-connector", connectorName: "Supabody", connectorUrl: address })}`;
  const signInStep = (name: string) => `${name} opens Supabody in your browser. Sign in and choose what ${name} may do.`;
  return (
    <>
      <h1>Connect your AI assistant</h1>
      <p>
        Supabody has no coach of its own. Your assistant reads your data here, answers questions about it, and makes the changes you ask for. Every change it makes is recorded and can be undone.
      </p>
      <ConnectedAssistants />
      <section className="card">
        <h2>Your Supabody address</h2>
        <p className="hint">This is what an assistant connects to. It is the same for everyone on this server; signing in decides whose data is shown.</p>
        <Copyable value={address} testId="mcp-url" />
        {window.location.protocol !== "https:" && (
          <p className="hint small">This server is not on a public HTTPS address, so only assistants running on this computer (Claude Code's and Codex's connection commands, Gemini CLI) can reach it. The apps and the plugin install need HTTPS.</p>
        )}
      </section>

      <section className="card">
        <h2>Claude</h2>
        <Way title="Claude app (web, desktop, phone)">
          <ol>
            <li>
              <a className="button" href={claudeLink} target="_blank" rel="noreferrer" data-testid="claude-link">
                Add Supabody to Claude
              </a>
            </li>
            <li>Claude shows the connector with the name and address filled in. Choose Add, then Connect.</li>
            <li>{signInStep("Claude")}</li>
          </ol>
          <p className="hint small">
            For the coaching skills as well (weekly review, daily check-in, logging), <a href="/plugins/supabody-claude.zip">download the Supabody plugin</a> and upload it in Claude under Customize, Plugins, Add, Upload plugin. On team plans an owner
            may need to add the connector first.
          </p>
        </Way>
        <Way title="Claude Code">
          <p className="hint">Run this in a terminal. It installs the connection and the coaching skills.</p>
          <Copyable value={`claude plugin install supabody --marketplace ${origin}/plugins/marketplace.json`} />
          <p className="hint small">Then type /mcp in Claude Code, pick supabody and sign in. Connection only, without the skills:</p>
          <Copyable value={`claude mcp add --transport http supabody ${address}`} />
        </Way>
      </section>

      <section className="card">
        <h2>ChatGPT</h2>
        <Way title="ChatGPT on the web">
          <ol>
            <li>
              Open{" "}
              <a href="https://chatgpt.com/plugins" target="_blank" rel="noreferrer">
                chatgpt.com/plugins
              </a>
              , choose the plus button and then “Add custom MCP server”.
            </li>
            <li>Paste your Supabody address from above and keep sign-in on OAuth.</li>
            <li>{signInStep("ChatGPT")}</li>
            <li>Choose “Create as a plugin”. Supabody then also works in the ChatGPT phone and desktop apps.</li>
          </ol>
          <p className="hint small">Adding your own server needs a paid ChatGPT plan, and on some plans it can read but not change data.</p>
        </Way>
        <Way title="Codex and the ChatGPT desktop app">
          <p className="hint">Run this in a terminal. It adds Supabody and opens the sign-in page.</p>
          <Copyable value={`codex mcp add supabody --url ${address}`} />
        </Way>
      </section>

      <section className="card">
        <h2>Gemini</h2>
        <Way title="Gemini CLI">
          <p className="hint">Run this in a terminal, then type /mcp auth supabody inside Gemini CLI to sign in.</p>
          <Copyable value={`gemini mcp add --transport http supabody ${address}`} />
          <p className="hint small">
            For the coaching skills and the /supabody commands as well, <a href="/plugins/supabody-gemini.zip">download the Supabody extension</a>, unzip it and run <code>gemini extensions install</code> followed by the folder.
          </p>
        </Way>
        <Way title="Gemini app">
          <ol>
            <li>Open Settings, Connected Apps, Custom apps and choose to add a custom app.</li>
            <li>Paste your Supabody address from above.</li>
            <li>{signInStep("Gemini")}</li>
          </ol>
          <p className="hint small">Google currently offers custom apps only to personal accounts in the United States. Elsewhere, use the Gemini CLI.</p>
        </Way>
      </section>

      <section className="card">
        <h2>Other assistants</h2>
        <p>
          Any assistant that supports remote MCP servers with OAuth sign-in works, Le Chat for example: add a custom connector, paste your Supabody address from above and sign in when Supabody opens.
        </p>
      </section>
      <p className="hint">Menu names change now and then. If yours look different, search your assistant's help for “custom connector” or “MCP”.</p>

      <section className="card">
        <h2>Things to ask</h2>
        <ul>
          {PROMPTS.map((prompt) => (
            <li key={prompt}>{prompt}</li>
          ))}
        </ul>
      </section>

      <section className="card">
        <h2>What your assistant can see</h2>
        <p>
          When you connect, you choose whether the assistant may only read or also change data, and whether it may read clinical readings such as blood pressure. The data it reads is sent to the company that runs your assistant and handled under their terms.
          You can disconnect a single assistant on this page, or switch off all assistant access at any time under Settings → Privacy and data.
        </p>
        <p className="hint">Assistants give training and wellbeing information, not medical advice.</p>
      </section>
    </>
  );
}
