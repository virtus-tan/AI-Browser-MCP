#!/usr/bin/env node
/**
 * Reloads the unpacked extension in a running browser, via chrome://extensions.
 *
 *   node test/reload-ext.mjs [debugPort]
 */

const DEBUG_PORT = Number(process.argv[2] || process.env.DEBUG_PORT || 9334);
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
      this.ws.onerror = () => rej(new Error("connect failed"));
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
      }, 25000);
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

const EXT_SCRIPT = `
(async () => {
  const mgr = document.querySelector('extensions-manager');
  if (!mgr) return 'no manager';
  const items = mgr.shadowRoot.querySelector('extensions-item-list');
  let it = items.shadowRoot.querySelector('extensions-item');
  if (!it) return 'no item';

  // Developer mode must be on, or the reload button does nothing.
  const toolbar = mgr.shadowRoot.querySelector('extensions-toolbar');
  const dev = toolbar?.shadowRoot?.querySelector('#devMode');
  if (dev && !dev.checked) { dev.click(); await new Promise(r => setTimeout(r, 1200)); }

  it = items.shadowRoot.querySelector('extensions-item');
  const reload = it.shadowRoot.querySelector('#dev-reload-button');
  if (!reload) return 'no reload button (developer mode off?)';
  reload.click();
  await new Promise(r => setTimeout(r, 2500));

  const after = items.shadowRoot.querySelector('extensions-item');
  return JSON.stringify({
    id: after.id,
    enabled: after.shadowRoot.querySelector('#enableToggle')?.checked,
    reloaded: true
  });
})()
`;

async function main() {
  let list = await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
  if (!list) {
    console.log("no browser on port", DEBUG_PORT);
    process.exit(1);
  }

  let extPage = list.find((t) => t.url.startsWith("chrome://extensions"));

  if (!extPage) {
    await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/new?chrome://extensions`, { method: "PUT" });
    await sleep(2500);
    list = await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
    extPage = list?.find((t) => t.url.startsWith("chrome://extensions"));
  }

  if (!extPage) {
    console.log("could not open chrome://extensions");
    process.exit(1);
  }

  const cdp = await new Cdp(extPage.webSocketDebuggerUrl).connect();
  const res = await cdp.eval(EXT_SCRIPT);
  cdp.close();

  console.log(res.value || res.error);
  await sleep(3000);

  // Confirm the worker came back.
  const after = await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
  const sw = after?.find((t) => t.type === "service_worker");
  console.log(sw ? `worker running: ${sw.url.split("/").slice(-1)[0]}` : "worker not visible (may be dormant)");
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(1);
});
