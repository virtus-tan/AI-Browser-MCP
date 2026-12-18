/**
 * Bridge: the only long-lived process.
 *
 *  - WebSocket server on 127.0.0.1:<port>  <- browser extension dials in
 *  - HTTP control API on the same port      <- opencode plugin uses this
 *  - stdio MCP server                       <- used when opencode spawns us
 *
 * Run modes:
 *   node server/index.js            full: MCP over stdio + bridge on a port
 *   node server/bridge-standalone.js  bridge only (for manual testing)
 */

import { createServer } from "node:http";
import { Registry } from "./lib/registry.js";
import { attachWebSocketServer } from "./lib/ws.js";
import { appendLog, getToken } from "./lib/config.js";

export const DEFAULT_PORT = 8765;

let reqSeq = 0;

export class Bridge {
  constructor({ port = DEFAULT_PORT, host = "127.0.0.1", verbose = false } = {}) {
    this.port = port;
    this.host = host;
    this.verbose = verbose;
    this.registry = new Registry();
    this._token = null;
    this.startedAt = Date.now();
    this.server = null;
    this.clientsServed = 0;
    this.toolsExecuted = 0;
    /** @type {(() => void) | null} */
    this.onIdle = null;
  }

  /**
   * The pairing token.
   *
   * Read from disk on every access rather than cached at construction: if the
   * token file is regenerated (or another process rotates it), a long-running
   * bridge must follow it, otherwise it silently rejects every client while the
   * file advertises the "correct" token.
   */
  get token() {
    if (process.env.BROWSER_MCP_TOKEN) return process.env.BROWSER_MCP_TOKEN;
    try {
      const fromFile = getToken();
      if (fromFile) {
        this._token = fromFile;
        return fromFile;
      }
    } catch {
      /* fall back to the cached value */
    }
    return this._token;
  }

  set token(value) {
    this._token = value;
  }

  log(...args) {
    if (this.verbose) appendLog(args.join(" "));
  }

  async listen() {
    this.server = createServer((req, res) => this._handleHttp(req, res));

    attachWebSocketServer(this.server, (conn, url) => this._handleWs(conn, url));

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        this.server?.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.server?.removeListener("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.port, this.host);
    });

    const addr = this.server.address();
    if (addr && typeof addr === "object") this.port = addr.port;
    return this.port;
  }

  async close() {
    for (const c of this.registry.all()) {
      try {
        c.ws.close(1001, "bridge shutting down");
      } catch {
        /* ignore */
      }
    }
    await new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      setTimeout(resolve, 500).unref?.();
    });
  }

  get connected() {
    return this.registry.all().length > 0;
  }

  get info() {
    return {
      ok: true,
      service: "browser-mcp-bridge",
      version: 1,
      pid: process.pid,
      port: this.port,
      uptimeMs: Date.now() - this.startedAt,
      browsers: this.registry.all().map((c) => c.describe()),
      cdpAttached: this.registry.all().reduce((n, c) => n + c.cdpTabs.size, 0),
    };
  }

  // ---------------------------------------------------------------- HTTP API

  _handleHttp(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers.host || `${this.host}:${this.port}`}`);

    const send = (code, body, headers = {}) => {
      const payload = JSON.stringify(body ?? null);
      res.writeHead(code, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "content-type, x-browser-mcp-token",
        ...headers,
      });
      res.end(payload);
    };

    if (req.method === "OPTIONS") {
      return send(204, null);
    }

    // Unauthenticated liveness probe, used by the opencode plugin.
    if (url.pathname === "/health") {
      return send(200, this.info);
    }

    // Everything else requires the token.
    const provided =
      req.headers["x-browser-mcp-token"] ||
      url.searchParams.get("token") ||
      (req.headers.authorization || "").replace(/^Bearer\s+/i, "");

    if (!provided || provided !== this.token) {
      return send(401, { ok: false, error: "invalid or missing token" });
    }

    if (url.pathname === "/info") {
      return send(200, this.info);
    }

    if (url.pathname === "/tabs") {
      return send(200, { ok: true, tabs: this.registry.listAll() });
    }

    if (url.pathname === "/token") {
      return send(200, { ok: true, token: this.token });
    }

    // POST /call {"tool":"browser_click","args":{...}}
    if (url.pathname === "/call" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => {
        body += c;
        if (body.length > 4 * 1024 * 1024) req.destroy();
      });
      req.on("end", async () => {
        let parsed;
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          return send(400, { ok: false, error: "invalid JSON" });
        }
        try {
          const { getTool } = await import("./tools/index.js");
          const tool = getTool(parsed.tool);
          if (!tool) return send(404, { ok: false, error: `unknown tool ${parsed.tool}` });
          const result = await tool.run(this, parsed.args || {});
          this.toolsExecuted++;
          return send(200, { ok: true, result });
        } catch (err) {
          return send(200, { ok: false, error: String(err?.message || err) });
        }
      });
      return;
    }

    return send(404, { ok: false, error: "not found" });
  }

  // ------------------------------------------------------------------ WS API

  _handleWs(conn, url) {
    // The extension passes the token as a query param; we accept it here and
    // immediately reject anything that does not match.
    const token = url.searchParams.get("token");
    if (token !== this.token) {
      conn.send({ type: "reject", error: "invalid token" });
      conn.close(1008, "invalid token");
      return;
    }

    this.clientsServed++;

    conn.on("message", (msg) => {
      try {
        this._onWsMessage(conn, msg);
      } catch (err) {
        this.log("ws message error", err?.message);
      }
    });

    conn.on("close", () => {
      const info = conn.__browser;
      if (info) {
        this.registry.remove(info);
        this.log("browser disconnected", info.tag);
      }
      if (this.onIdle && !this.connected) this.onIdle();
    });

    conn.on("error", () => {});
    conn.on("badjson", (raw) => this.log("bad json from browser", raw));
  }

  _onWsMessage(conn, msg) {
    if (!msg || typeof msg !== "object") return;

    switch (msg.type) {
      // First frame from the extension.
      case "hello": {
        const info = this.registry.add(conn, {
          tag: msg.tag,
          label: msg.label,
          version: msg.version,
        });
        conn.__browser = info;
        if (Array.isArray(msg.tabs)) info.setTabs(msg.tabs);
        info.activeTabId = msg.activeTabId ?? null;
        info.windows = msg.windows || [];
        if (Array.isArray(msg.cdpTabs)) info.cdpTabs = new Set(msg.cdpTabs);

        conn.send({
          type: "welcome",
          port: this.port,
          browser: info.tag,
          serverTime: Date.now(),
        });
        this.log("browser connected", info.tag, `${info.tabs.size} tabs`);
        break;
      }

      // Full tab list refresh (mirrors the extension's registry).
      case "tabs": {
        const b = conn.__browser;
        if (!b) return;
        b.setTabs(Array.isArray(msg.tabs) ? msg.tabs : []);
        b.activeTabId = msg.activeTabId ?? null;
        b.focusedWindowId = msg.focusedWindowId ?? null;
        b.windows = msg.windows || [];
        break;
      }

      case "tab-updated": {
        const b = conn.__browser;
        if (!b || !msg.tab) return;
        b.upsertTab(msg.tab);
        break;
      }

      case "tab-created": {
        const b = conn.__browser;
        if (!b || !msg.tab) return;
        b.upsertTab(msg.tab);
        break;
      }

      case "tab-removed": {
        const b = conn.__browser;
        if (!b) return;
        b.removeTab(msg.tabId);
        break;
      }

      case "active-tab": {
        const b = conn.__browser;
        if (!b) return;
        b.activeTabId = msg.tabId ?? null;
        b.focusedWindowId = msg.windowId ?? null;
        // Keep each record's own flag in sync, otherwise browser_tabs keeps
        // reporting whichever tab was active when the list was last pushed.
        for (const t of b.tabs.values()) t.active = t.tabId === msg.tabId;
        break;
      }

      case "cdp": {
        const b = conn.__browser;
        if (!b) return;
        if (msg.attached && msg.tabId != null) b.cdpTabs.add(msg.tabId);
        else if (msg.tabId != null) b.cdpTabs.delete(msg.tabId);
        break;
      }

      // Reply to a request we sent with sendToTab().
      case "result":
      case "error": {
        const b = conn.__browser;
        if (!b) return;
        const pending = b.pending.get(msg.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        b.pending.delete(msg.requestId);
        if (msg.type === "error") {
          const err = new Error(msg.error || "browser error");
          err.code = msg.code;
          pending.reject(err);
        } else {
          pending.resolve(msg.result);
        }
        break;
      }

      case "event": {
        // Fire-and-forget notifications from the extension (downloads, dialogs).
        this.registry.emit("browser-event", { conn: conn.__browser, ...msg });
        break;
      }

      case "pong":
      default:
        break;
    }
  }

  /**
   * Issue a command to a specific tab and await the reply.
   *
   * @param {{conn: import("./registry.js").BrowserConn, tab: any}} target
   * @param {string} tool
   * @param {object} args
   * @param {{timeoutMs?: number}} [opts]
   */
  sendToTab(target, tool, args = {}, opts = {}) {
    const { conn, tab } = target;
    const requestId = `r${++reqSeq}`;
    const timeoutMs = opts.timeoutMs ?? 30000;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(requestId);
        reject(
          new Error(
            `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for tab ${conn.tag}-${tab.ref} to run "${tool}". ` +
              `The tab may be loading, frozen, or the extension was reloaded.`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      conn.pending.set(requestId, { resolve, reject, timer });

      const ok = conn.ws.send({
        type: "call",
        requestId,
        tool,
        tabId: tab.tabId,
        args,
      });

      if (!ok) {
        clearTimeout(timer);
        conn.pending.delete(requestId);
        reject(new Error("browser connection closed"));
      }
    });
  }

  /** Fire a command at the browser as a whole (tab management, windows). */
  sendToBrowser(conn, tool, args = {}, opts = {}) {
    return this.sendToTab({ conn, tab: { tabId: -1, ref: "--" } }, tool, args, opts);
  }
}
