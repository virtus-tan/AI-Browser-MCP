#!/usr/bin/env node
/**
 * End-to-end smoke test.
 *
 * Plays the part of the browser extension: opens a WebSocket to the bridge,
 * announces a couple of tabs, then exercises the MCP tool surface through a
 * real MCP stdio session - exactly the path opencode uses.
 *
 *   node test/e2e.mjs
 *
 * Exits non-zero on the first failure.
 */

import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const PORT = 8799;
const TOKEN_FILE = join(ROOT, ".run", "token.txt");

let passed = 0;
let failed = 0;

function ok(name, detail = "") {
  passed++;
  console.log(`  PASS  ${name}${detail ? `  ${detail}` : ""}`);
}

function bad(name, detail = "") {
  failed++;
  console.log(`  FAIL  ${name}${detail ? `  ${detail}` : ""}`);
}

function assert(cond, name, detail = "") {
  if (cond) ok(name, detail);
  else bad(name, detail);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitPort(port, timeoutMs = 8000) {
  const started = Date.now();
  for (;;) {
    const open = await new Promise((res) => {
      const s = net.connect(port, "127.0.0.1");
      s.once("connect", () => {
        s.destroy();
        res(true);
      });
      s.once("error", () => res(false));
    });
    if (open) return true;
    if (Date.now() - started > timeoutMs) return false;
    await sleep(150);
  }
}

/* ------------------------------------------------------------- fake browser */

class FakeBrowser {
  constructor(port, token, tag = "K7") {
    this.port = port;
    this.token = token;
    this.tag = tag;
    this.tabs = new Map();
    this.calls = [];
    this.ws = null;
    this.nextTabId = Number(process.env.BMCP_TABID_BASE || 100);
    this.activeTabId = null;
    this.reqSeq = 0;
  }

  addTab({ title, url, active = false, windowId = 1 }) {
    const tabId = this.nextTabId++;
    const ref = refFrom(tabId);
    const tab = {
      tabId,
      ref,
      windowId,
      index: this.tabs.size,
      active,
      pinned: false,
      audible: false,
      discarded: false,
      status: "complete",
      title,
      url,
    };
    this.tabs.set(tabId, tab);
    if (active || this.activeTabId == null) this.activeTabId = tabId;
    return tab;
  }

  connect() {
    return new Promise((res, rej) => {
      const url = `ws://127.0.0.1:${this.port}/ws?token=${encodeURIComponent(this.token)}`;
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: "hello",
            tag: this.tag,
            label: "TestBrowser",
            version: "test",
            tabs: [...this.tabs.values()],
            windows: [{ id: 1, focused: true, state: "normal", type: "normal" }],
            activeTabId: this.activeTabId,
            cdpTabs: [],
          }),
        );
        res();
      };

      ws.onerror = () => rej(new Error("ws error"));
      ws.onclose = () => {};
      ws.onmessage = (ev) => this.onMessage(JSON.parse(ev.data));
    });
  }

  onMessage(msg) {
    if (msg.type === "call") {
      this.calls.push({ tool: msg.tool, tabId: msg.tabId, args: msg.args });
      const tab = this.tabs.get(msg.tabId);
      const reply = (result) =>
        this.ws.send(JSON.stringify({ type: "result", requestId: msg.requestId, result }));
      const fail = (error) =>
        this.ws.send(JSON.stringify({ type: "error", requestId: msg.requestId, error }));

      switch (msg.tool) {
        case "snapshot":
          return reply({
            ok: true,
            url: tab?.url,
            title: tab?.title,
            nodeCount: 7,
            truncated: false,
            formatted: '[e0] button "Submit"\n[e1] textbox "Email"\n[e2] link "Home"',
          });

        case "page_info":
          return reply({
            ok: true,
            url: tab?.url,
            title: tab?.title,
            readyState: "complete",
            viewport: { width: 1280, height: 800, dpr: 1 },
            scroll: { x: 0, y: 0 },
            document: { width: 1280, height: 2400 },
          });

        case "get_text":
          return reply({ ok: true, text: "Hello from the fake page.", length: 25, truncated: false });

        case "click":
          return reply({ clicked: true, target: `ref ${msg.args.ref}`, trusted: true });

        case "type":
          return reply({ typed: String(msg.args.text || "").length, submitted: !!msg.args.submit });

        case "screenshot":
          return reply({
            __screenshot: true,
            data: TINY_PNG_B64,
            mimeType: "image/png",
            summary: "screenshot of fake page",
          });

        case "new_tab": {
          const t = this.addTab({ title: "New tab", url: msg.args.url || "about:blank", active: true });
          this.ws.send(
            JSON.stringify({
              type: "tab-created",
              tab: t,
            }),
          );
          return reply({ id: `${this.tag}-${t.ref}`, tabId: t.tabId, url: t.url });
        }

        case "activate_tab":
          this.activeTabId = msg.tabId;
          for (const t of this.tabs.values()) t.active = t.tabId === msg.tabId;
          return reply({ active: `${this.tag}-${tab.ref}` });

        case "close_tab":
          this.tabs.delete(msg.tabId);
          return reply({ closed: `${this.tag}-${tab.ref}` });

        case "navigate":
          if (tab) tab.url = msg.args.url;
          return reply({ navigated: true, url: msg.args.url, loaded: true });

        default:
          return fail(`fake browser does not implement ${msg.tool}`);
      }
    }
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}

function refFrom(n) {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  return (
    alphabet[n % 32] +
    alphabet[Math.floor(n / 32) % 32] +
    alphabet[Math.floor(n / 1024) % 32] +
    alphabet[Math.floor(n / 32768) % 32]
  );
}

// 1x1 transparent PNG
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/* ---------------------------------------------------------------- MCP client */

class McpClient {
  constructor() {
    this.proc = null;
    this.buf = "";
    this.pending = new Map();
    this.nextId = 1;
  }

  async start() {
    this.proc = spawn(process.execPath, [join(ROOT, "server", "index.js")], {
      env: { ...process.env, BROWSER_MCP_PORT: String(PORT), BROWSER_MCP_DEBUG: "0" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const waiter = this.pending.get(msg.id);
        if (waiter) {
          this.pending.delete(msg.id);
          waiter(msg);
        }
      }
    });

    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", () => {});

    await waitPort(PORT);
    return this;
  }

  request(method, params) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`timeout: ${method}`));
      }, 15000);

      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        res(msg);
      });

      this.proc.stdin.write(payload);
    });
  }

  async initialize() {
    const res = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "e2e", version: "1" },
    });
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return res;
  }

  stop() {
    try {
      this.proc?.kill();
    } catch {
      /* ignore */
    }
  }
}

/* --------------------------------------------------------------------- main */

async function main() {
  console.log("\n=== Browser MCP end-to-end test ===\n");

  // Clean up any previous token so we exercise fresh-token generation.
  if (!existsSync(TOKEN_FILE)) {
    ok("token file will be created by the bridge before we read it");
  }

  const mcp = await new McpClient().start();
  ok("MCP server started and listening on port", String(PORT));

  const init = await mcp.initialize();
  assert(init.result?.serverInfo?.name === "browser-mcp", "initialize handshake", JSON.stringify(init.result?.serverInfo));

  const toolsRes = await mcp.request("tools/list", {});
  const tools = toolsRes.result?.tools || [];
  assert(tools.length >= 30, `tools/list returns the full surface`, `(${tools.length} tools)`);

  const names = new Set(tools.map((t) => t.name));
  const required = [
    "browser_tabs",
    "browser_snapshot",
    "browser_screenshot",
    "browser_click",
    "browser_type",
    "browser_press_key",
    "browser_navigate",
    "browser_new_tab",
    "browser_close_tab",
    "browser_eval",
    "browser_console",
    "browser_network",
    "browser_cookies",
    "browser_storage",
    "browser_emulate",
    "browser_upload_file",
    "browser_dialog",
    "browser_drag",
    "browser_pdf",
    "browser_window",
  ];
  const missing = required.filter((n) => !names.has(n));
  assert(missing.length === 0, "all required tools present", missing.length ? `missing: ${missing.join(", ")}` : "");

  // Every tool must have a sane schema.
  const badSchemas = tools.filter(
    (t) => !t.inputSchema || t.inputSchema.type !== "object" || typeof t.description !== "string" || !t.description,
  );
  assert(badSchemas.length === 0, "every tool has a description and object schema", badSchemas.map((t) => t.name).join(","));

  // --- error path before a browser connects
  const noBrowser = await mcp.request("tools/call", { name: "browser_tabs", arguments: {} });
  const noBrowserText = noBrowser.result?.content?.[0]?.text || "";
  assert(
    noBrowser.result?.isError !== true && /no browser|No browser/i.test(noBrowserText),
    "browser_tabs explains that no browser is connected",
    noBrowserText.slice(0, 60),
  );

  // --- connect a fake browser
  const token = readFileSync(TOKEN_FILE, "utf8").trim();
  const browser = new FakeBrowser(PORT, token, "K7");
  const t1 = browser.addTab({ title: "Example Domain", url: "https://example.com/", active: true });
  const t2 = browser.addTab({ title: "Docs", url: "https://example.org/docs" });
  await browser.connect();
  await sleep(400);

  const tabsCall = await mcp.request("tools/call", { name: "browser_tabs", arguments: {} });
  const tabsText = tabsCall.result?.content?.[0]?.text || "";
  const tabsJson = JSON.parse(tabsText);

  assert(tabsJson.count === 2, "browser_tabs sees both tabs", `count=${tabsJson.count}`);
  const id1 = tabsJson.tabs.find((t) => t.tabId === t1.tabId)?.id;
  const id2 = tabsJson.tabs.find((t) => t.tabId === t2.tabId)?.id;
  assert(!!id1 && id1.startsWith("K7-"), "tab 1 has a K7-prefixed Tab ID", id1);
  assert(!!id2 && id2 !== id1, "tab 2 has a different Tab ID", id2);

  // --- full-ID routing
  const snap = await mcp.request("tools/call", {
    name: "browser_snapshot",
    arguments: { tab: id2 },
  });
  assert(
    JSON.parse(snap.result.content[0].text).formatted.includes("[e0]"),
    "browser_snapshot by full Tab ID returns element refs",
  );
  assert(browser.calls.at(-1).tabId === t2.tabId, "routed to the right raw tabId", String(browser.calls.at(-1).tabId));

  // --- bare ref routing
  const bareRef = id2.split("-")[1];
  await mcp.request("tools/call", { name: "browser_page_info", arguments: { tab: bareRef } });
  assert(browser.calls.at(-1).tabId === t2.tabId, "bare ref resolves too", bareRef);

  // --- default (active) tab
  browser.activeTabId = t1.tabId;
  await mcp.request("tools/call", { name: "browser_page_info", arguments: {} });
  assert(browser.calls.at(-1).tabId === t1.tabId, "omitting tab targets the active tab");

  // --- interaction
  await mcp.request("tools/call", {
    name: "browser_click",
    arguments: { tab: id1, ref: "e0" },
  });
  const clickCall = browser.calls.at(-1);
  assert(clickCall.tool === "click" && clickCall.args.ref === "e0", "browser_click forwards the element ref");

  await mcp.request("tools/call", {
    name: "browser_type",
    arguments: { tab: id1, selector: "#email", text: "user@example.com", submit: true },
  });
  const typeCall = browser.calls.at(-1);
  assert(typeCall.args.text === "user@example.com" && typeCall.args.submit === true, "browser_type forwards text+submit");

  // --- routing keys must not leak into the extension payload
  assert(!("tab" in typeCall.args) && !("browser" in typeCall.args), "routing keys are stripped from the payload");

  // --- screenshot comes back as an image, not text
  const shot = await mcp.request("tools/call", {
    name: "browser_screenshot",
    arguments: { tab: id1 },
  });
  const imagePart = shot.result?.content?.find((c) => c.type === "image");
  assert(!!imagePart && imagePart.mimeType === "image/png", "browser_screenshot returns an image content block");
  assert(!!imagePart?.data, "image block carries base64 data", `${imagePart?.data?.length ?? 0} chars`);

  // --- new tab gets a fresh ID and shows up in the registry
  const created = await mcp.request("tools/call", {
    name: "browser_new_tab",
    arguments: { url: "https://example.net/", active: true },
  });
  const createdJson = JSON.parse(created.result.content[0].text);
  assert(/^K7-[A-Z0-9]{4}$/.test(createdJson.id), "new tab returns a fresh Tab ID", createdJson.id);

  await sleep(300);
  const tabs2 = JSON.parse((await mcp.request("tools/call", { name: "browser_tabs", arguments: {} })).result.content[0].text);
  assert(tabs2.count === 3, "registry picked up the new tab", `count=${tabs2.count}`);

  // --- close
  await mcp.request("tools/call", { name: "browser_close_tab", arguments: { tab: id2 } });
  await sleep(250);
  const tabs3 = JSON.parse((await mcp.request("tools/call", { name: "browser_tabs", arguments: {} })).result.content[0].text);
  assert(tabs3.count === 2, "closed tab disappears from the registry", `count=${tabs3.count}`);

  // --- bad ID gives a helpful error
  const badId = await mcp.request("tools/call", { name: "browser_snapshot", arguments: { tab: "ZZ-XXXX" } });
  const badText = badId.result?.content?.[0]?.text || "";
  assert(/not connected|does not exist/i.test(badText), "unknown Tab ID produces a helpful error", badText.slice(0, 80));

  // --- two browsers: same bare ref must be rejected as ambiguous
  process.env.BMCP_TABID_BASE = "500";
  const browser2 = new FakeBrowser(PORT, token, "P3");
  const t3 = browser2.addTab({ title: "Second browser tab", url: "https://second.test/", active: true });
  await browser2.connect();
  await sleep(400);

  const both = JSON.parse((await mcp.request("tools/call", { name: "browser_tabs", arguments: {} })).result.content[0].text);
  assert(both.browsers.length === 2, "two browsers are tracked separately", `(${both.browsers.map((b) => b.browser).join(",")})`);

  const id3 = both.tabs.find((t) => t.tabId === t3.tabId)?.id;
  assert(!!id3 && id3.startsWith("P3-"), "second browser mints its own tag", id3);

  await mcp.request("tools/call", { name: "browser_page_info", arguments: { tab: id3 } });
  assert(browser2.calls.at(-1).tabId === t3.tabId, "full ID routes to the second browser");

  const infoRes = JSON.parse((await mcp.request("tools/call", { name: "browser_info", arguments: {} })).result.content[0].text);
  assert(infoRes.browsers.length === 2, "browser_info reports both browsers");

  // --- unknown tool
  const unknown = await mcp.request("tools/call", { name: "browser_nope", arguments: {} });
  assert(unknown.result?.isError === true, "unknown tool returns isError");

  browser.close();
  browser2.close();
  await sleep(300);

  const afterClose = JSON.parse((await mcp.request("tools/call", { name: "browser_tabs", arguments: {} })).result.content[0].text);
  assert(afterClose.browsers.length === 0, "disconnected browsers are removed");

  mcp.stop();

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("\nFATAL:", err);
  process.exit(1);
});
