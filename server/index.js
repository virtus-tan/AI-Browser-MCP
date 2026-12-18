#!/usr/bin/env node
/**
 * Browser MCP server.
 *
 * Speaks MCP over stdio to opencode, and simultaneously runs the WebSocket
 * bridge that browser extensions connect to. One process, started by opencode.
 *
 * Env:
 *   BROWSER_MCP_PORT   bridge port (default 8765)
 *   BROWSER_MCP_TOKEN  override the pairing token
 *   BROWSER_MCP_DEBUG  set to 1 for stderr logging
 */

import { Bridge, DEFAULT_PORT } from "./bridge.js";
import { getTool, toolListForMcp } from "./tools/index.js";

const PORT = Number(process.env.BROWSER_MCP_PORT || DEFAULT_PORT);
const DEBUG = process.env.BROWSER_MCP_DEBUG === "1";
const VERSION = "1.0.0";

function debug(...args) {
  if (DEBUG) process.stderr.write(`[browser-mcp] ${args.join(" ")}\n`);
}

/* ------------------------------------------------------------------- stdio */

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) handleLine(line);
  }
});
process.stdin.on("end", () => process.exit(0));

function write(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function reply(id, result) {
  write({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message, data) {
  write({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
}

/* ------------------------------------------------------------------ bridge */

let bridge = null;
let bridgeReady = null;

async function startBridge() {
  if (bridgeReady) return bridgeReady;
  bridgeReady = (async () => {
    bridge = new Bridge({ port: PORT, verbose: DEBUG });
    if (process.env.BROWSER_MCP_TOKEN) bridge.token = process.env.BROWSER_MCP_TOKEN;
    try {
      await bridge.listen();
      debug(`bridge listening on ${bridge.host}:${bridge.port}`);
    } catch (err) {
      if (err?.code === "EADDRINUSE") {
        // Another bridge already owns the port (a second opencode window, or
        // the standalone bridge). Proxy tool calls to it over HTTP instead of
        // fighting over the socket.
        debug(`port ${PORT} in use, switching to proxy mode`);
        bridge.server = null;
        const alive = await probeBridge();
        if (!alive) {
          throw new Error(
            `Port ${PORT} is in use by another process that is not a Browser MCP bridge. ` +
              `Set BROWSER_MCP_PORT to a free port.`,
          );
        }
        return;
      }
      throw err;
    }
    return undefined;
  })();
  return bridgeReady;
}

/** Confirm the process holding the port is really a bridge we can talk to. */
async function probeBridge() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/health`);
    if (!res.ok) return false;
    const json = await res.json();
    return json?.service === "browser-mcp-bridge";
  } catch {
    return false;
  }
}

/* --------------------------------------------------------------- tool calls */

/**
 * Build the tools/list response.
 *
 * BROWSER_MCP_COMPACT=1 trims the payload for relays and models that choke on
 * large tool lists or reject `title`/`annotations`: it drops those two fields
 * and truncates long descriptions. The tool set itself is identical, so every
 * tool remains callable.
 */
function toolsForMcp() {
  const list = toolListForMcp();
  if (process.env.BROWSER_MCP_COMPACT !== "1") return list;

  return list.map((t) => ({
    name: t.name,
    description: t.description.length > 160 ? `${t.description.slice(0, 157)}...` : t.description,
    inputSchema: t.inputSchema,
  }));
}

async function callTool(name, args) {
  const tool = getTool(name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);

  await startBridge();

  // Proxy mode: another bridge owns the port, so send the call over HTTP.
  if (!bridge.server) {
    const res = await fetch(`http://127.0.0.1:${bridge.port}/call`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-browser-mcp-token": bridge.token },
      body: JSON.stringify({ tool: name, args }),
    });
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || "bridge error");
    return json.result;
  }

  return tool.run(bridge, args || {});
}

function toMcpContent(result) {
  if (result && typeof result === "object" && result.__screenshot) {
    return {
      content: [
        { type: "text", text: result.summary || "screenshot captured" },
        { type: "image", data: result.data, mimeType: result.mimeType || "image/png" },
      ],
      isError: false,
    };
  }
  const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
  return { content: [{ type: "text", text }], isError: false };
}

/* ------------------------------------------------------------- JSON-RPC loop */

async function handleLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return replyError(null, -32700, "Parse error");
  }

  const { id, method, params } = msg;

  // Notifications carry no id and expect no response.
  const isNotification = id === undefined || id === null;

  try {
    switch (method) {
      case "initialize": {
        await startBridge();
        return reply(id, {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "browser-mcp", version: VERSION },
          instructions:
            "Drives a real Chromium browser. Call browser_tabs first to learn the Tab IDs " +
            "(format TAG-REF, e.g. K7-A1B2), then pass `tab` to other tools. " +
            "Use browser_snapshot rather than browser_get_html; it is far smaller and gives you element " +
            "refs for clicking. Omit `tab` to act on the focused tab.",
        });
      }

      case "notifications/initialized":
      case "initialized":
        return;

      case "ping":
        return reply(id, {});

      case "tools/list":
        return reply(id, { tools: toolsForMcp() });

      case "tools/call": {
        const name = params?.name;
        const args = params?.arguments || {};
        try {
          const result = await callTool(name, args);
          return reply(id, toMcpContent(result));
        } catch (err) {
          return reply(id, {
            content: [{ type: "text", text: `Error: ${err?.message || err}` }],
            isError: true,
          });
        }
      }

      case "resources/list":
        return reply(id, { resources: [] });

      case "prompts/list":
        return reply(id, { prompts: [] });

      default:
        if (isNotification) return;
        return replyError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (isNotification) return;
    return replyError(id, -32603, String(err?.message || err));
  }
}

/* ------------------------------------------------------------------ startup */

process.on("uncaughtException", (err) => {
  process.stderr.write(`[browser-mcp] uncaught: ${err?.stack || err}\n`);
});
process.on("unhandledRejection", (err) => {
  process.stderr.write(`[browser-mcp] unhandled: ${err?.stack || err}\n`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    try {
      if (bridge?.server) await bridge.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  });
}

startBridge().catch((err) => {
  process.stderr.write(`[browser-mcp] failed to start bridge: ${err?.message || err}\n`);
});

debug(`ready (pid ${process.pid})`);
