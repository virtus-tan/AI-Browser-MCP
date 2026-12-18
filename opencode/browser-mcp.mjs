/**
 * opencode plugin: Browser MCP
 *
 * Gives opencode the browser tool surface without starting anything by hand,
 * and puts the live Tab IDs in the system prompt so a prompt like
 * "Can you see what I open on ID K7-A1B2?" resolves immediately.
 *
 * What it does
 *   1. Supervises the bridge process (starts it if nothing answers on the port).
 *   2. Adds four convenience tools: browser_status / browser_tabs /
 *      browser_use / browser_open. The full ~40-tool surface comes from the
 *      MCP server registered as `browsermcp` in opencode.json.
 *   3. Injects the current tab list into the system prompt, and keeps it across
 *      compaction, so the model never invents an ID.
 *
 * Install
 *   copy to  ~/.config/opencode/plugins/browser-mcp.mjs
 *   merge    opencode/opencode.snippet.json  into  ~/.config/opencode/opencode.jsonc
 *
 * Override the project location with BROWSER_MCP_ROOT if you move the folder.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tool } from "@opencode-ai/plugin";

const HERE = dirname(fileURLToPath(import.meta.url));

function resolveRoot() {
  const candidates = [
    process.env.BROWSER_MCP_ROOT,
    // Project layout: <root>/opencode/browser-mcp.mjs -> <root>
    join(HERE, ".."),
    // Layout when the plugin is copied to ~/.config/opencode/plugins/browser-mcp.mjs
    join(HERE, "..", "..", "..", "browser_extension", "Browser MCP"),
    join(HERE, "..", "..", "Browser MCP"),
  ].filter(Boolean);

  for (const candidate of candidates) {
    const p = resolve(candidate);
    if (existsSync(join(p, "server", "index.js"))) return p;
  }
  return null;
}

const ROOT = resolveRoot();
const PORT = Number(process.env.BROWSER_MCP_PORT || 8765);
const BASE = `http://127.0.0.1:${PORT}`;
const BRIDGE_CMD = ROOT ? join(ROOT, "server", "bridge-standalone.js") : null;
const TOKEN_FILE = ROOT ? join(ROOT, ".run", "token.txt") : null;

/* ------------------------------------------------------------------ transport */

function readToken() {
  try {
    if (TOKEN_FILE && existsSync(TOKEN_FILE)) {
      const t = readFileSync(TOKEN_FILE, "utf8").trim();
      return t.length >= 16 ? t : null;
    }
  } catch {
    /* ignore */
  }
  return null;
}

async function fetchJson(path, init = {}, timeoutMs = 2500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${BASE}${path}`, { ...init, signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function bridgeInfo(timeoutMs = 1500) {
  return fetchJson("/health", {}, timeoutMs);
}

async function bridgeCall(name, args = {}, timeoutMs = 60000) {
  const token = readToken();
  if (!token) {
    throw new Error(
      "Browser MCP token not found. Start the bridge once (node \"Browser MCP/server/bridge-standalone.js\") " +
        "so it can create .run/token.txt.",
    );
  }

  const json = await fetchJson(
    "/call",
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-browser-mcp-token": token },
      body: JSON.stringify({ tool: name, args }),
    },
    timeoutMs,
  );

  if (!json) throw new Error(`Browser MCP bridge did not answer on ${BASE}. Is it running?`);
  if (!json.ok) throw new Error(json.error || "bridge call failed");
  return json.result;
}

/* ------------------------------------------------------------------- bridge */

let supervisorTimer = null;

async function ensureBridge(client) {
  const existing = await bridgeInfo();
  if (existing) return { started: false, info: existing };

  if (!BRIDGE_CMD) {
    try {
      await client?.app?.log?.({
        body: {
          service: "browser-mcp",
          level: "error",
          message: "Browser MCP project not found. Set BROWSER_MCP_ROOT to its folder.",
        },
      });
    } catch {
      /* ignore */
    }
    return { started: false, info: null };
  }

  let child;
  try {
    child = spawn(process.execPath, [BRIDGE_CMD, "--port", String(PORT)], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  } catch {
    return { started: false, info: null };
  }

  for (let i = 0; i < 24; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const info = await bridgeInfo();
    if (info) return { started: true, info, pid: child.pid };
  }
  return { started: false, info: null, pid: child.pid };
}

/* ---------------------------------------------------------------- formatting */

function formatTabList(payload) {
  const tabs = payload?.tabs || [];
  if (!tabs.length) return "  (no tabs)";

  const lines = [];
  let windowId = null;
  for (const t of tabs) {
    if (t.windowId !== windowId) {
      windowId = t.windowId;
      lines.push(`  window ${windowId}:`);
    }
    const flags = [t.active ? "ACTIVE" : "", t.cdp ? "cdp" : ""].filter(Boolean).join(",");
    lines.push(`    ${t.id}${flags ? `  [${flags}]` : ""}  ${t.title || "(untitled)"}`);
    lines.push(`        ${t.url}`);
  }
  return lines.join("\n");
}

async function buildBrowserContext() {
  const info = await bridgeInfo(1200);
  if (!info) {
    return [
      "## Browser MCP",
      `The bridge is not running on ${BASE}. If the user asks about a web page, tell them the`,
      "browser bridge is offline and that it starts automatically when opencode runs the",
      "browser-mcp plugin (or manually: node \"Browser MCP/server/bridge-standalone.js\").",
    ].join("\n");
  }

  if (!info.browsers?.length) {
    return [
      "## Browser MCP",
      `The bridge is running on port ${info.port} but no browser is connected.`,
      "Ask the user to open the Browser MCP extension popup, which connects the browser.",
    ].join("\n");
  }

  let payload;
  try {
    payload = await bridgeCall("browser_tabs", {}, 5000);
  } catch {
    payload = null;
  }

  const browsers = info.browsers
    .map((b) => `- ${b.browser} (${b.label}) - ${b.tabs} tabs in ${b.windows} window(s)`)
    .join("\n");

  return [
    "## Browser MCP - live browser tabs",
    "",
    "Connected browsers:",
    browsers,
    "",
    "Open tabs, with the exact Tab ID to pass as the `tab` argument:",
    "  (only tabs the user switched on as \"This tab is active\" are listed; all others are blocked)",
    formatTabList(payload),
    "",
    "Rules:",
    "- When the user says \"ID XXXX-YYYY\", pass that exact string as `tab`.",
    "- Never invent a Tab ID. If unsure, call browser_tabs.",
    "- If a tab is not listed, it is not active for AI: ask the user to switch on \"This tab is active\" in the extension popup instead of trying to reach it.",
    "- Omitting `tab` acts on the focused tab only when it is active for AI; otherwise the call is refused.",
    "- Call browser_snapshot before clicking so you have element refs (e1, e2, ...).",
  ].join("\n");
}

/* -------------------------------------------------------------------- plugin */

export const BrowserMcp = async ({ client }) => {
  ensureBridge(client).catch(() => {});
  if (!supervisorTimer) {
    supervisorTimer = setInterval(() => ensureBridge(client).catch(() => {}), 30_000);
    supervisorTimer.unref?.();
  }

  const log = async (level, message, extra) => {
    try {
      await client.app.log({ body: { service: "browser-mcp", level, message, extra } });
    } catch {
      /* best effort */
    }
  };

  await log("info", "Browser MCP plugin loaded", { root: ROOT, port: PORT });

  return {
    /* ------------------------------------------------------------ tools */

    tool: {
      browser_status: tool({
        description:
          "Report whether the Browser MCP bridge is running and which browsers/tabs are connected. " +
          "Use this to diagnose 'no browser connected' problems.",
        // A no-argument tool still needs one property: an object schema with
        // empty properties is rejected by several OpenAI-compatible relays.
        args: {
          verbose: tool.schema
            .boolean()
            .optional()
            .describe("Include per-browser detail. Default true."),
        },
        async execute(args) {
          const info = await bridgeInfo(3000);
          if (!info) {
            return {
              title: "bridge offline",
              output:
                `No Browser MCP bridge is answering on ${BASE}.\n` +
                (ROOT
                  ? `Start it with: node "${join(ROOT, "server", "bridge-standalone.js")}"`
                  : "Set BROWSER_MCP_ROOT to the Browser MCP folder."),
            };
          }

          const lines = [
            `bridge:  ok (pid ${info.pid}, port ${info.port}, up ${Math.round(info.uptimeMs / 1000)}s)`,
            `browsers: ${info.browsers.length}`,
          ];
          if (args.verbose !== false) {
            for (const b of info.browsers) {
              lines.push(
                `  ${b.browser}  ${b.label}  ${b.tabs} tabs / ${b.windows} windows  (${b.version})`,
              );
            }
          }
          return { title: `${info.browsers.length} browser(s)`, output: lines.join("\n"), metadata: info };
        },
      }),

      browser_tabs: tool({
        description:
          "List every open browser tab with its Tab ID (format TAG-REF, e.g. K7-A1B2). " +
          "Call this first when you need to know which tab to operate on.",
        args: {
          browser: tool.schema
            .string()
            .optional()
            .describe('Restrict to one browser tag, e.g. "K7". Omit for all browsers.'),
        },
        async execute(args) {
          const result = await bridgeCall("browser_tabs", { browser: args.browser });
          return {
            title: `${result.count ?? 0} tabs`,
            output: result.formatted || JSON.stringify(result, null, 2),
            metadata: { tabs: result.tabs, browsers: result.browsers },
          };
        },
      }),

      browser_use: tool({
        description:
          "Focus a tab by Tab ID and report what is on it: title, URL, ready state and a text preview. " +
          'This is how you answer "can you see what I have open on ID X?".',
        args: {
          tab: tool.schema.string().describe('Tab ID, e.g. "K7-A1B2".'),
        },
        async execute(args) {
          await bridgeCall("browser_activate_tab", { tab: args.tab });
          const [info, text] = await Promise.all([
            bridgeCall("browser_page_info", { tab: args.tab }),
            bridgeCall("browser_get_text", { tab: args.tab, maxChars: 2000 }).catch(() => ({ text: "" })),
          ]);

          const output = [
            `Tab ${args.tab}`,
            `title: ${info.title}`,
            `url:   ${info.url}`,
            `state: ${info.readyState}   viewport ${info.viewport?.width}x${info.viewport?.height}`,
            `scroll: y=${info.scroll?.y} of ${info.document?.height}`,
            "",
            "visible text (excerpt):",
            (text.text || "(empty)").slice(0, 1500),
          ].join("\n");

          return { title: info.title || args.tab, output, metadata: info };
        },
      }),

      browser_open: tool({
        description:
          "Open a URL in a new browser tab and return the new Tab ID together with a text summary of the page.",
        args: {
          url: tool.schema.string().describe("Full URL, e.g. https://example.com"),
          active: tool.schema.boolean().optional().describe("Focus the new tab. Default true."),
        },
        async execute(args) {
          const created = await bridgeCall("browser_new_tab", {
            url: args.url,
            active: args.active !== false,
          });
          const text = await bridgeCall("browser_get_text", { tab: created.id, maxChars: 1200 }).catch(
            () => ({ text: "" }),
          );

          return {
            title: created.id,
            output: [
              `Opened ${args.url}`,
              `Tab ID: ${created.id}`,
              "",
              (text.text || "").slice(0, 1000),
            ].join("\n"),
            metadata: created,
          };
        },
      }),
    },

    /* ------------------------------------------------------------ hooks */

    // Put the live tab list into the system prompt.
    "experimental.chat.system.transform": async (_input, output) => {
      try {
        const block = await buildBrowserContext();
        output.system.push(block);
      } catch {
        /* never break a chat turn */
      }
    },

    // Keep the tab list alive across compaction.
    "experimental.session.compacting": async (_input, output) => {
      try {
        const block = await buildBrowserContext();
        output.context.push(block);
      } catch {
        /* ignore */
      }
    },

    // Re-attach if the bridge died between turns.
    event: async ({ event }) => {
      if (event?.type === "session.idle") {
        const info = await bridgeInfo(800);
        if (!info) ensureBridge(client).catch(() => {});
      }
    },
  };
};
