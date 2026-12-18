#!/usr/bin/env node
/**
 * Extension diagnostics.
 *
 * Attaches to the extension's service worker, forces it awake, reads back its
 * storage, and reports why it is not reaching the bridge.
 *
 *   node test/diagnose.mjs
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const DEBUG_PORT = Number(process.env.DEBUG_PORT || 9333);
const BRIDGE_PORT = Number(process.env.BROWSER_MCP_PORT || 8765);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function httpJson(url, timeoutMs = 4000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

class Cdp {
  constructor(url) {
    this.url = url;
    this.id = 0;
    this.pending = new Map();
    this.events = [];
  }

  async connect() {
    await new Promise((res, rej) => {
      this.ws = new WebSocket(this.url);
      this.ws.onopen = res;
      this.ws.onerror = () => rej(new Error("cdp connect failed"));
      this.ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id && this.pending.has(m.id)) {
          const { resolve: r, reject } = this.pending.get(m.id);
          this.pending.delete(m.id);
          if (m.error) reject(new Error(m.error.message));
          else r(m.result);
        } else if (m.method) {
          this.events.push(m);
        }
      };
    });
    return this;
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rej(new Error(`${method} timeout`));
        }
      }, 12000);
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}

async function findServiceWorker() {
  for (let i = 0; i < 60; i++) {
    const list = await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
    if (list) {
      const sw = list.find((t) => t.type === "service_worker" && t.url.startsWith("chrome-extension://"));
      if (sw) return sw;
    }
    await sleep(400);
  }
  return null;
}

async function main() {
  console.log("\n=== Browser MCP extension diagnostics ===\n");

  const ver = await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
  if (!ver) {
    console.log("No browser with --remote-debugging-port=" + DEBUG_PORT);
    process.exit(1);
  }
  console.log("browser:", ver.Browser);

  const sw = await findServiceWorker();
  if (!sw) {
    console.log("\nThe extension service worker is not running.");
    console.log("Open chrome://extensions in that browser and check for an error badge.");
    process.exit(1);
  }
  console.log("extension id:", new URL(sw.url).host);
  console.log("worker:", sw.url.split("/").slice(-1)[0]);

  const cdp = await new Cdp(sw.webSocketDebuggerUrl).connect();
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await cdp.send("Console.enable").catch(() => {});

  // Wake it and read state.
  const evalIn = async (expr) => {
    const r = await cdp.send("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
      includeCommandLineAPI: true,
    });
    if (r.exceptionDetails) {
      return { __error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
    }
    return r.result?.value;
  };

  console.log("\n--- storage ---");
  const storage = await evalIn(
    "chrome.storage.local.get(null).then(v => JSON.stringify(v))",
  );
  console.log(storage);

  console.log("\n--- socket state ---");
  console.log(
    await evalIn(
      `(() => {
         try {
           return JSON.stringify({
             manifest: chrome.runtime.getManifest().name,
             id: chrome.runtime.id,
             tabsApi: typeof chrome.tabs,
             debuggerApi: typeof chrome.debugger,
             scriptingApi: typeof chrome.scripting,
             storageSession: typeof chrome.storage.session,
           });
         } catch (e) { return "ERR " + e.message; }
       })()`,
    ),
  );

  console.log("\n--- open tabs seen by the extension ---");
  console.log(
    await evalIn("chrome.tabs.query({}).then(t => t.length).catch(e => 'ERR ' + e.message)"),
  );

  console.log("\n--- try a direct websocket from inside the worker ---");
  const token = existsSync(join(ROOT, ".run", "token.txt"))
    ? readFileSync(join(ROOT, ".run", "token.txt"), "utf8").trim()
    : null;
  console.log("token in file:", token ? `${token.slice(0, 6)}... (${token.length} chars)` : "MISSING");

  if (token) {
    const probe = await evalIn(`
      new Promise((resolve) => {
        const out = { steps: [] };
        try {
          const url = "ws://127.0.0.1:${BRIDGE_PORT}/ws?token=" + encodeURIComponent(${JSON.stringify(token)});
          out.steps.push("opening " + url.replace(/token=[^&]+/, "token=***"));
          const ws = new WebSocket(url);
          const timer = setTimeout(() => { out.steps.push("timeout"); try { ws.close(); } catch {} resolve(JSON.stringify(out)); }, 6000);
          ws.onopen = () => { out.steps.push("open"); };
          ws.onmessage = (ev) => { out.steps.push("msg: " + String(ev.data).slice(0, 120)); };
          ws.onerror = () => { out.steps.push("error"); };
          ws.onclose = (e) => {
            out.steps.push("close code=" + e.code + " reason=" + e.reason);
            clearTimeout(timer);
            resolve(JSON.stringify(out));
          };
          setTimeout(() => { clearTimeout(timer); try { ws.close(); } catch {} }, 4000);
        } catch (e) {
          out.steps.push("throw: " + e.message);
          resolve(JSON.stringify(out));
        }
      })
    `);
    console.log(probe);
  }

  console.log("\n--- worker console output captured ---");
  const logs = cdp.events
    .filter((e) => e.method === "Runtime.consoleAPICalled" || e.method === "Log.entryAdded")
    .map((e) =>
      e.method === "Runtime.consoleAPICalled"
        ? `[console.${e.params.type}] ${(e.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(" ")}`
        : `[log.${e.params.entry.level}] ${e.params.entry.text}`,
    );
  console.log(logs.length ? logs.join("\n") : "(none)");

  console.log("\n--- runtime exceptions ---");
  const errs = cdp.events
    .filter((e) => e.method === "Runtime.exceptionThrown")
    .map((e) => e.params.exceptionDetails?.exception?.description || e.params.exceptionDetails?.text);
  console.log(errs.length ? errs.join("\n") : "(none)");

  cdp.close();
  console.log("\n=== done ===\n");
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(1);
});
