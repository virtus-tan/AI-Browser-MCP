/**
 * Connects to the extension service worker and reports its real state.
 *
 *   node test/worker-state.mjs [debugPort]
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
    this.events = [];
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
        } else if (m.method) this.events.push(m);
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

async function findWorker() {
  for (let i = 0; i < 30; i++) {
    const list = await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
    const sw = list?.find((t) => t.type === "service_worker");
    if (sw) return sw;
    await sleep(300);
  }
  return null;
}

const sw = await findWorker();
if (!sw) {
  console.log("no service worker target");
  process.exit(1);
}

console.log("worker:", sw.url);

const cdp = await new Cdp(sw.webSocketDebuggerUrl).connect();
await cdp.send("Runtime.enable");
await cdp.send("Log.enable");

const ask = async (label, expr) => {
  const r = await cdp.eval(expr);
  console.log(`\n${label}:`);
  console.log("  " + JSON.stringify(r.value ?? r.error));
};

await ask("storage.local", "chrome.storage.local.get(null).then(v => JSON.stringify(v))");

await ask(
  "socket exists?",
  `(() => {
     try {
       return JSON.stringify({
         hasWebSocket: typeof WebSocket,
         online: navigator.onLine,
       });
     } catch (e) { return "ERR " + e.message; }
   })()`,
);

await ask(
  "force connect attempt",
  `new Promise((resolve) => {
     const out = { steps: [] };
     chrome.storage.local.get(["token","port"]).then(cfg => {
       out.cfg = { hasToken: !!cfg.token, port: cfg.port };
       if (!cfg.token) { out.steps.push("NO TOKEN"); resolve(JSON.stringify(out)); return; }
       const url = "ws://127.0.0.1:" + cfg.port + "/ws?token=" + encodeURIComponent(cfg.token);
       const ws = new WebSocket(url);
       const done = () => { try { ws.close(); } catch {} resolve(JSON.stringify(out)); };
       ws.onopen = () => { out.steps.push("OPEN"); setTimeout(() => { ws.close(); }, 800); };
       ws.onmessage = (e) => { out.steps.push("MSG " + String(e.data).slice(0, 90)); };
       ws.onerror = () => { out.steps.push("ERROR"); };
       ws.onclose = (e) => { out.steps.push("CLOSE " + e.code + " " + e.reason); done(); };
       setTimeout(() => { out.steps.push("timeout"); done(); }, 6000);
     }).catch(e => { out.steps.push("THROW " + e.message); resolve(JSON.stringify(out)); });
   })`,
);

await sleep(600);

const logs = cdp.events
  .filter((e) => e.method === "Runtime.consoleAPICalled" || e.method === "Log.entryAdded")
  .map((e) =>
    e.method === "Runtime.consoleAPICalled"
      ? `[console.${e.params.type}] ${(e.params.args || []).map((a) => a.value ?? a.description).join(" ")}`
      : `[log:${e.params.entry.level}] ${e.params.entry.text}`,
  );
console.log("\nconsole:", logs.length ? "\n  " + logs.join("\n  ") : "(none)");

const errs = cdp.events
  .filter((e) => e.method === "Runtime.exceptionThrown")
  .map((e) => e.params.exceptionDetails?.exception?.description || e.params.exceptionDetails?.text);
console.log("\nexceptions:", errs.length ? "\n  " + errs.join("\n  ") : "(none)");

cdp.close();
