/**
 * Seeds the pairing token into a running browser's Browser MCP extension.
 *
 *   node tools/seed-token.mjs [debugPort]
 *
 * Useful when the extension is installed but has never been paired. Reads the
 * token from .run/token.txt and writes it into chrome.storage.local, then
 * reloads the extension so it connects immediately.
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEBUG_PORT = Number(process.argv[2] || process.env.DEBUG_PORT || 9333);
const BRIDGE_PORT = Number(process.env.BROWSER_MCP_PORT || 8765);
const TOKEN_FILE = join(ROOT, ".run", "token.txt");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function httpJson(url, opts = {}) {
  try {
    const res = await fetch(url, opts);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

class Cdp {
  constructor(url) {
    this.url = url;
    this.id = 0;
    this.pending = new Map();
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
      }, 15000);
    });
  }

  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) return { error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
    return { value: r.result?.value };
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}

if (!existsSync(TOKEN_FILE)) {
  console.error(`No token file at ${TOKEN_FILE}`);
  console.error("Start the bridge once so it can create one: start-bridge.cmd");
  process.exit(1);
}

const token = readFileSync(TOKEN_FILE, "utf8").trim();

const version = await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
if (!version) {
  console.error(`No browser is exposing the DevTools protocol on port ${DEBUG_PORT}.`);
  console.error("This only works for a browser launched with --remote-debugging-port.");
  console.error("For your normal browser, paste the token into the extension options instead.");
  process.exit(1);
}

console.log(`browser : ${version.Browser}`);
console.log(`token   : ${token.slice(0, 6)}... (${token.length} chars)`);

// The service worker may be dormant; opening an extension page wakes it.
let list = await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
let sw = list?.find((t) => t.type === "service_worker" && t.url.startsWith("chrome-extension://"));

if (!sw) {
  const page = list?.find((t) => t.url.startsWith("chrome-extension://"));
  const extId = page ? new URL(page.url).host : null;
  if (extId) {
    await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/new?chrome-extension://${extId}/options.html`, {
      method: "PUT",
    });
    await sleep(2500);
    list = await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
    sw = list?.find((t) => t.type === "service_worker" && t.url.startsWith("chrome-extension://"));
  }
}

if (!sw) {
  console.error("Could not find the extension's service worker.");
  console.error("Open the Browser MCP popup in that browser once, then retry.");
  process.exit(1);
}

console.log(`worker  : ${sw.url.split("/").slice(-1)[0]}`);

const cdp = await new Cdp(sw.webSocketDebuggerUrl).connect();
await cdp.send("Runtime.enable");

const payload = JSON.stringify({ token, port: BRIDGE_PORT, engine: "auto" });
const seeded = await cdp.eval(`chrome.storage.local.set(${payload}).then(() => "seeded")`);
console.log(`seed    : ${seeded.value || seeded.error}`);

// chrome.runtime.reload() returns undefined, so wrap it rather than chaining.
const reloaded = await cdp.eval(
  `(() => { try { chrome.runtime.reload(); return "reloaded"; } catch (e) { return "reload: " + e.message; } })()`,
);
console.log(`reload  : ${reloaded.value || reloaded.error}`);
cdp.close();

// Wait for the bridge to report the browser.
for (let i = 0; i < 40; i++) {
  await sleep(500);
  const health = await httpJson(`http://127.0.0.1:${BRIDGE_PORT}/health`);
  if (health?.browsers?.length) {
    const b = health.browsers[0];
    console.log(`\nCONNECTED: ${b.browser} (${b.label}) with ${b.tabs} tab(s)\n`);
    process.exit(0);
  }
}

console.error("\nSeeded, but the bridge still reports no browser.");
console.error(`Check http://127.0.0.1:${BRIDGE_PORT}/health and the extension's error badge.`);
process.exit(1);
