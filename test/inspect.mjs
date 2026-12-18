#!/usr/bin/env node
/**
 * Attaches to a target page and prints its console + evaluates expressions.
 *
 *   node test/inspect.mjs <substring-of-url> ["expr1" "expr2"]
 */

import { readFileSync, existsSync } from "node:fs";

const DEBUG_PORT = Number(process.env.DEBUG_PORT || 9333);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function httpJson(url) {
  try {
    const res = await fetch(url);
    return res.ok ? await res.json() : null;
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

  async evaluate(expression) {
    const r = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) {
      return `EXCEPTION: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`;
    }
    return r.result?.value;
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
  const needle = process.argv[2] || "popup.html";
  let exprs = process.argv.slice(3);

  // A single argument naming a file is treated as a script to evaluate.
  if (exprs.length === 1 && existsSync(exprs[0])) {
    exprs = [readFileSync(exprs[0], "utf8")];
  }

  const list = await httpJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
  if (!list) {
    console.log("no targets");
    process.exit(1);
  }

  console.log("targets:");
  for (const t of list) console.log(`  ${t.type}  ${t.url}`);

  const target = list.find((t) => t.url.includes(needle));
  if (!target) {
    console.log(`\nno target matching "${needle}"`);
    process.exit(1);
  }

  console.log(`\nattaching to: ${target.url}`);
  const cdp = await new Cdp(target.webSocketDebuggerUrl).connect();
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await sleep(1500);

  for (const expr of exprs) {
    console.log(`\n> ${expr}`);
    console.log(await cdp.evaluate(expr));
  }

  await sleep(800);

  console.log("\n--- console ---");
  const logs = cdp.events
    .filter((e) => e.method === "Runtime.consoleAPICalled" || e.method === "Log.entryAdded")
    .map((e) =>
      e.method === "Runtime.consoleAPICalled"
        ? `[${e.params.type}] ${(e.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(" ")}`
        : `[log:${e.params.entry.level}] ${e.params.entry.text}`,
    );
  console.log(logs.length ? logs.join("\n") : "(none)");

  console.log("\n--- exceptions ---");
  const errs = cdp.events
    .filter((e) => e.method === "Runtime.exceptionThrown")
    .map((e) => e.params.exceptionDetails?.exception?.description || e.params.exceptionDetails?.text);
  console.log(errs.length ? errs.join("\n") : "(none)");

  cdp.close();
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(1);
});
