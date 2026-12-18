#!/usr/bin/env node
/**
 * Full live run from scratch: fresh profile, extension auto-enabled, then drive.
 *
 *   node test/full.mjs
 *
 * Unlike test/live.mjs this does NOT need a pre-existing profile: it creates
 * one, launches, enables the extension through the extensions page (the same
 * click a user would make), then runs the drive suite.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, existsSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const PORT = Number(process.env.BROWSER_MCP_PORT || 8765);
const DEBUG_PORT = 9334;
const PROFILE = join(ROOT, ".run", "full-profile");
const EXT = join(ROOT, "extension");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function chromePath() {
  const cands = [
    join(process.env.LOCALAPPDATA || "", "Chromium/Application/chrome.exe"),
    "C:/Program Files/Chromium/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    join(process.env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
  ];
  return cands.find((c) => c && existsSync(c)) || null;
}

/** Unpacked extension id = sha256(path) first 32 hex chars, each 0-f mapped to a-p. */
function extensionIdFor(path) {
  return createHash("sha256")
    .update(path)
    .digest("hex")
    .slice(0, 32)
    .split("")
    .map((c) => String.fromCharCode(97 + parseInt(c, 16)))
    .join("");
}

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
      }, 20000);
    });
  }

  async eval(expression) {
    const r = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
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

async function main() {
  console.log("\n=== Browser MCP FULL live run ===\n");

  const chrome = chromePath();
  if (!chrome) {
    console.log("No Chromium found.");
    process.exit(2);
  }
  console.log("  browser:", chrome);

  // Fresh profile.
  if (existsSync(PROFILE)) rmSync(PROFILE, { recursive: true, force: true });
  mkdirSync(PROFILE, { recursive: true });
  mkdirSync(join(PROFILE, "Default"), { recursive: true });

  // Pre-set developer mode, so the unpacked extension is not auto-disabled.
  writeFileSync(
    join(PROFILE, "Default", "Preferences"),
    JSON.stringify({ extensions: { ui: { developer_mode: true } } }),
    "utf8",
  );

  const token = readFileSync(join(ROOT, ".run", "token.txt"), "utf8").trim();
  const extId = extensionIdFor(EXT);
  console.log("  extension id:", extId);

  const child = spawn(
    chrome,
    [
      `--user-data-dir=${PROFILE}`,
      `--load-extension=${EXT}`,
      `--disable-extensions-except=${EXT}`,
      `--remote-debugging-port=${DEBUG_PORT}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=Translate,MediaRouter",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "https://example.com/",
    ],
    { detached: true, stdio: "ignore", windowsHide: false },
  );
  child.unref();

  const version = await (async () => {
    for (let i = 0; i < 60; i++) {
      const v = await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (v) return v;
      await sleep(400);
    }
    return null;
  })();

  if (!version) {
    console.log("  browser did not start");
    process.exit(1);
  }
  console.log("  connected:", version.Browser);

  // Enable the extension through its own UI, exactly like a user would.
  await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/new?chrome://extensions`, { method: "PUT" });
  await sleep(2500);

  const list = await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
  const extPage = list?.find((t) => t.url.startsWith("chrome://extensions"));
  if (!extPage) {
    console.log("  could not open chrome://extensions");
    process.exit(1);
  }

  const cdp = await new Cdp(extPage.webSocketDebuggerUrl).connect();

  const enableResult = await cdp.eval(`
    (async () => {
      const mgr = document.querySelector('extensions-manager');
      if (!mgr) return 'no manager';
      const items = mgr.shadowRoot.querySelector('extensions-item-list');
      let it = items.shadowRoot.querySelector('extensions-item');
      if (!it) return 'no item';

      let out = { id: it.id, wasEnabled: it.shadowRoot.querySelector('#enableToggle')?.checked };

      if (!out.wasEnabled) {
        // Developer mode must be on for an unpacked extension to be usable.
        const toolbar = mgr.shadowRoot.querySelector('extensions-toolbar');
        const dev = toolbar?.shadowRoot?.querySelector('#devMode');
        if (dev && !dev.checked) { dev.click(); await new Promise(r => setTimeout(r, 1200)); }

        it = items.shadowRoot.querySelector('extensions-item');
        const toggle = it.shadowRoot.querySelector('#enableToggle');
        if (toggle && !toggle.checked) { toggle.click(); await new Promise(r => setTimeout(r, 1500)); }

        it = items.shadowRoot.querySelector('extensions-item');
        out.nowEnabled = it.shadowRoot.querySelector('#enableToggle')?.checked;
      } else {
        out.nowEnabled = true;
      }
      return JSON.stringify(out);
    })()
  `);

  console.log("  enable result:", enableResult.value || enableResult.error);

  // Read the real id out of the extensions page rather than guessing it:
  // Chrome derives the id from a profile-relative path, so a locally computed
  // hash does not match.
  const realId = await cdp.eval(`
    (() => {
      const mgr = document.querySelector('extensions-manager');
      const items = mgr?.shadowRoot?.querySelector('extensions-item-list');
      const it = items?.shadowRoot?.querySelector('extensions-item');
      return it ? it.id : null;
    })()
  `);
  cdp.close();

  const id = realId.value;
  if (!id) {
    console.log("  could not read the extension id");
    process.exit(1);
  }
  console.log("  real extension id:", id);
  writeFileSync(join(ROOT, ".run", "extension-id.txt"), id + "\n", "utf8");

  // Seed the pairing token, then reload the extension so it connects.
  const sw = await (async () => {
    for (let i = 0; i < 40; i++) {
      const l = await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
      const s = l?.find((t) => t.type === "service_worker" && t.url.includes(id));
      if (s) return s;
      await sleep(400);
    }
    return null;
  })();

  if (!sw) {
    // The worker may still be dormant; opening a page in the extension wakes it.
    await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/new?chrome-extension://${id}/popup.html`, {
      method: "PUT",
    });
    await sleep(2000);
    const l = await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
    const s = l?.find((t) => t.type === "service_worker" && t.url.includes(id));
    if (!s) {
      console.log("  extension service worker never started");
      process.exit(1);
    }
    var swTarget = s;
  } else {
    var swTarget = sw;
  }

  const swCdp = await new Cdp(swTarget.webSocketDebuggerUrl).connect();
  const seeded = await swCdp.eval(`
    chrome.storage.local.set({
      token: ${JSON.stringify(token)},
      port: ${PORT},
      engine: "auto"
    }).then(() => "seeded")
  `);
  console.log("  token seed:", seeded.value || seeded.error);
  await swCdp.eval("chrome.runtime.reload().then(() => 'reloaded')").catch(() => {});
  swCdp.close();

  // Wait for the bridge to report the browser.
  let connected = null;
  for (let i = 0; i < 60; i++) {
    const h = await httpJson(`http://127.0.0.1:${PORT}/health`);
    if (h?.browsers?.length) {
      connected = h;
      break;
    }
    await sleep(500);
  }

  if (!connected) {
    console.log("\n  FAILED: the extension never connected to the bridge.");
    console.log("  Open chrome://extensions in the launched window and check for errors.\n");
    process.exit(1);
  }

  console.log("  connected to bridge:", connected.browsers[0].browser, `(${connected.browsers[0].tabs} tabs)`);
  console.log("\n  --- handing over to the drive suite ---\n");

  // Run the existing drive suite as a child so its assertions run verbatim.
  const run = spawnSync(process.execPath, [join(ROOT, "test", "drive.mjs")], {
    stdio: "inherit",
    env: { ...process.env, BROWSER_MCP_PORT: String(PORT) },
    timeout: 240000,
  });

  process.exit(run.status ?? 1);
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(1);
});
