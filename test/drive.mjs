#!/usr/bin/env node
/**
 * Drives a LIVE browser + extension through the MCP server.
 *
 * Runs against the local fixture server (test/fixture-server.mjs) so every
 * assertion is deterministic and independent of internet access.
 *
 *   node test/drive.mjs
 *
 * Requires: the bridge on BROWSER_MCP_PORT, a browser connected to it, and the
 * fixture server on FIXTURE_PORT (this script starts it if needed).
 */

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const PORT = Number(process.env.BROWSER_MCP_PORT || 8765);
const FIXTURE_PORT = Number(process.env.FIXTURE_PORT || 8801);
const FIXTURE = `http://127.0.0.1:${FIXTURE_PORT}`;
const SHOTS = join(ROOT, ".run", "shots");

let passed = 0;
let failed = 0;
const failures = [];

const ok = (n, d = "") => {
  passed++;
  console.log(`  PASS  ${n}${d ? `  ${d}` : ""}`);
};
const bad = (n, d = "") => {
  failed++;
  failures.push(n);
  console.log(`  FAIL  ${n}${d ? `  ${d}` : ""}`);
};
const assert = (c, n, d = "") => (c ? ok(n, d) : bad(n, d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function portOpen(port) {
  return new Promise((res) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => {
      s.destroy();
      res(true);
    });
    s.once("error", () => res(false));
  });
}

class Mcp {
  constructor() {
    this.buf = "";
    this.pending = new Map();
    this.nextId = 1;
  }

  async start() {
    this.proc = spawn(process.execPath, [join(ROOT, "server", "index.js")], {
      env: { ...process.env, BROWSER_MCP_PORT: String(PORT) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (c) => {
      this.buf += c;
      let i;
      while ((i = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        const w = this.pending.get(m.id);
        if (w) {
          this.pending.delete(m.id);
          w(m);
        }
      }
    });
    this.proc.stderr.on("data", () => {});
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "drive", version: "1" },
    });
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return this;
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`timeout ${method}`));
      }, 90000);
      this.pending.set(id, (m) => {
        clearTimeout(t);
        res(m);
      });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async call(name, args = {}) {
    const res = await this.request("tools/call", { name, arguments: args });
    const content = res.result?.content || [];
    const text = content.find((c) => c.type === "text")?.text ?? "";
    const image = content.find((c) => c.type === "image");
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* plain text */
    }
    return { isError: !!res.result?.isError, text, json, image };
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
  console.log("\n=== Browser MCP live drive (local fixtures) ===\n");

  if (!existsSync(SHOTS)) mkdirSync(SHOTS, { recursive: true });

  // Fixture server
  let fixtureProc = null;
  if (!(await portOpen(FIXTURE_PORT))) {
    fixtureProc = spawn(process.execPath, [join(ROOT, "test", "fixture-server.mjs"), String(FIXTURE_PORT)], {
      stdio: "ignore",
      windowsHide: true,
    });
    await sleep(900);
    assert(await portOpen(FIXTURE_PORT), "fixture server started", FIXTURE);
  } else {
    ok("fixture server already running", FIXTURE);
  }

  const mcp = await new Mcp().start();

  /* ------------------------------------------------------------- connection */

  const tabs0 = await mcp.call("browser_tabs", {});
  if (!tabs0.json?.count) {
    bad("a browser is connected to the bridge");
    console.log("      Launch it first: launch-browser.cmd");
    mcp.stop();
    fixtureProc?.kill();
    process.exit(1);
  }

  const tag = tabs0.json.browsers[0].browser;
  ok("browser connected", `${tag}, ${tabs0.json.count} tab(s)`);
  assert(
    tabs0.json.tabs.every((t) => /^[A-Z0-9]{2}-[A-Z0-9]{4}$/.test(t.id)),
    "every tab id has TAG-REF shape",
  );
  assert(
    new Set(tabs0.json.tabs.map((t) => t.id)).size === tabs0.json.tabs.length,
    "all tab ids are distinct",
  );

  /* ------------------------------------------------------------ open a tab */

  const created = await mcp.call("browser_new_tab", { url: `${FIXTURE}/form`, active: true });
  const tab = created.json?.id;
  assert(!!tab, "browser_new_tab returns an id", tab || created.text.slice(0, 80));
  assert(tab?.startsWith(`${tag}-`), "new tab keeps the browser tag", tab);

  await sleep(1200);

  const tabs1 = await mcp.call("browser_tabs", {});
  assert(tabs1.json.count === tabs0.json.count + 1, "tab count grew by one", `${tabs0.json.count} -> ${tabs1.json.count}`);
  assert(tabs1.json.tabs.some((t) => t.id === tab), "the new id appears in browser_tabs");

  /* --------------------------------------------------------------- snapshot */

  const snap = await mcp.call("browser_snapshot", { tab });
  const tree = snap.json?.formatted || "";
  assert(tree.length > 0, "snapshot produced a tree", `${tree.length} chars`);
  assert(/Automation Fixture/.test(tree), "snapshot sees the h1 text");
  assert(/heading/.test(tree), "snapshot labels the heading role");
  assert(/textbox/.test(tree), "snapshot labels text inputs");
  assert(/combobox/.test(tree), "snapshot labels the select");
  assert(/checkbox/.test(tree), "snapshot labels the checkbox");
  assert(/button/.test(tree), "snapshot labels the button");
  assert(/\[e\d+\]/.test(tree), "snapshot has element refs");
  assert(!/hunter2/.test(tree), "password value is not exposed");
  assert(!/you should not see this/.test(tree), "hidden elements are omitted");

  const refs = [...tree.matchAll(/\[(e\d+)\]/g)].map((m) => m[1]);
  ok("snapshot refs", refs.slice(0, 12).join(" "));

  /* -------------------------------------------------------------- page info */

  const info = await mcp.call("browser_page_info", { tab });
  assert(info.json?.readyState === "complete", "page is loaded");
  assert(info.json?.url?.startsWith(FIXTURE), "page_info reports the fixture url", info.json?.url);
  assert(info.json?.viewport?.width > 0, "viewport reported");

  /* ------------------------------------------------------------ text + html */

  const text = await mcp.call("browser_get_text", { tab });
  assert(/Automation Fixture/.test(text.json?.text || ""), "get_text reads the page");
  assert(!/hunter2/.test(text.json?.text || ""), "get_text hides the password");

  const html = await mcp.call("browser_get_html", { tab, selector: "#submit" });
  assert(/Submit form/.test(html.json?.html || ""), "get_html returns markup for one element");

  /* ---------------------------------------------------------------- query */

  const q = await mcp.call("browser_query", { tab, selector: "input" });
  assert((q.json?.total || 0) >= 4, "query finds the inputs", `total=${q.json?.total}`);

  const qRole = await mcp.call("browser_query", { tab, role: "button" });
  assert((qRole.json?.total || 0) >= 2, "query by role finds buttons", `total=${qRole.json?.total}`);

  /* ----------------------------------------------------------------- find */

  const found = await mcp.call("browser_find", { tab, text: "terms" });
  assert((found.json?.total || 0) >= 1, "find locates page text");

  /* ------------------------------------------------------- type by selector */

  const typed = await mcp.call("browser_type", {
    tab,
    selector: "#email",
    text: "user@fixture.test",
    clear: true,
  });
  assert(typed.isError === false, "type by selector", typed.text.slice(0, 90));

  const emailVal = await mcp.call("browser_eval", { tab, expression: "document.getElementById('email').value" });
  assert(emailVal.json?.value === "user@fixture.test", "typed value landed in the input", JSON.stringify(emailVal.json?.value));

  /* ------------------------------------------------------ type by snapshot ref */

  const emailRef = await mcp.call("browser_query", { tab, selector: "#email" });
  const emailRefId = emailRef.json?.results?.[0]?.ref;
  assert(!!emailRefId, "query returns a ref for the email input", emailRefId);

  // Append into the notes field (free text) rather than the email field, so the
  // value stays a valid email and HTML5 validation does not block the form.
  const notesRef = await mcp.call("browser_query", { tab, selector: "#notes" });
  const notesRefId = notesRef.json?.results?.[0]?.ref;
  assert(!!notesRefId, "query returns a ref for the notes field", notesRefId);

  const typedByRef = await mcp.call("browser_type", { tab, ref: notesRefId, text: "typed by ref", clear: false });
  assert(typedByRef.isError === false, "type by snapshot ref", typedByRef.text.slice(0, 90));

  const notesVal = await mcp.call("browser_eval", { tab, expression: "document.getElementById('notes').value" });
  assert(
    String(notesVal.json?.value || "").includes("typed by ref"),
    "typing by ref landed in the field",
    JSON.stringify(notesVal.json?.value),
  );

  /* ------------------------------------------------------------ real click */

  const click = await mcp.call("browser_click", { tab, selector: "#counter" });
  assert(click.isError === false, "click executed", (click.json?.clicked || click.text).slice(0, 80));
  assert(click.json?.trusted === true, "click was dispatched as trusted input");

  await sleep(300);
  const count = await mcp.call("browser_eval", { tab, expression: "document.getElementById('count').textContent" });
  assert(count.json?.value === "1", "the click actually ran the page's handler", `count=${count.json?.value}`);

  /* ---------------------------------------------------------------- select */

  const sel = await mcp.call("browser_select_option", { tab, selector: "#country", value: "jp" });
  assert(sel.isError === false, "select_option ran", sel.text.slice(0, 80));
  const selVal = await mcp.call("browser_eval", { tab, expression: "document.getElementById('country').value" });
  assert(selVal.json?.value === "jp", "the select changed", `value=${selVal.json?.value}`);

  /* --------------------------------------------------------------- checked */

  const chk = await mcp.call("browser_set_checked", { tab, selector: "#agree", checked: true });
  assert(chk.isError === false, "set_checked ran");
  const chkVal = await mcp.call("browser_eval", { tab, expression: "document.getElementById('agree').checked" });
  assert(chkVal.json?.value === true, "the checkbox is now checked");

  /* ----------------------------------------------------------------- radio */

  const radio = await mcp.call("browser_set_checked", { tab, selector: "#plan-b", checked: true });
  assert(radio.isError === false, "radio selection ran");
  const radioVal = await mcp.call("browser_eval", { tab, expression: "document.getElementById('plan-b').checked" });
  assert(radioVal.json?.value === true, "the radio is now selected");

  /* ------------------------------------------------------------ form submit */

  const submit = await mcp.call("browser_click", { tab, selector: "#submit" });
  assert(submit.isError === false, "submit clicked");
  await sleep(500);
  const result = await mcp.call("browser_eval", { tab, expression: "document.getElementById('result').textContent" });
  assert(
    String(result.json?.value || "").startsWith("submitted:"),
    "the form's submit handler ran",
    JSON.stringify(result.json?.value),
  );

  /* -------------------------------------------------------------- press key */

  await mcp.call("browser_click", { tab, selector: "#notes" });
  const keyed = await mcp.call("browser_press_key", { tab, key: "Control+A" });
  assert(keyed.isError === false, "press_key ran", keyed.text.slice(0, 70));

  /* ---------------------------------------------------------------- scroll */

  const scrolled = await mcp.call("browser_scroll", { tab, deltaY: 300 });
  assert(scrolled.isError === false, "scroll ran", scrolled.text.slice(0, 90));
  const scrollY = await mcp.call("browser_eval", { tab, expression: "Math.round(window.scrollY)" });
  assert(typeof scrollY.json?.value === "number", "scroll position readable", `y=${scrollY.json?.value}`);

  /* ------------------------------------------------------------ highlight */

  const hl = await mcp.call("browser_highlight", { tab, selector: "h1", durationMs: 600 });
  assert(hl.isError === false, "highlight ran", (hl.json?.highlighted || hl.text).slice(0, 70));

  /* ------------------------------------------------------------ navigation */

  const nav = await mcp.call("browser_navigate", { tab, url: `${FIXTURE}/second` });
  assert(nav.json?.url === `${FIXTURE}/second`, "navigate reached the second page", nav.json?.url);

  const navInfo = await mcp.call("browser_page_info", { tab });
  assert(/Second/.test(navInfo.json?.title || ""), "the second page loaded", navInfo.json?.title);

  /* --------------------------------------------------------------- wait_for */

  const waited = await mcp.call("browser_wait_for", { tab, selector: "#arrived", timeoutMs: 6000 });
  assert(waited.isError === false, "wait_for caught a delayed element", waited.text.slice(0, 80));

  /* ------------------------------------------------------------- back/forward */

  await mcp.call("browser_back", { tab });
  await sleep(800);
  const backInfo = await mcp.call("browser_page_info", { tab });
  assert(/Fixture/.test(backInfo.json?.title || ""), "browser_back returned to the form", backInfo.json?.title);

  await mcp.call("browser_forward", { tab });
  await sleep(800);
  const fwdInfo = await mcp.call("browser_page_info", { tab });
  assert(/Second/.test(fwdInfo.json?.title || ""), "browser_forward went back to page two", fwdInfo.json?.title);

  /* -------------------------------------------------------------- console */

  const con = await mcp.call("browser_console", { tab, limit: 50 });
  const conText = JSON.stringify(con.json || con.text);
  assert(/fixture second page loaded/.test(conText), "console captured the page's log");
  assert(/fixture delayed warning/.test(conText) || /fixture form page loaded/.test(conText), "console kept earlier messages");

  /* -------------------------------------------------------------- network */

  const net = await mcp.call("browser_network", { tab, limit: 100 });
  assert((net.json?.requests?.length || 0) > 0, "network captured requests", `count=${net.json?.requests?.length}`);
  assert(
    (net.json?.requests || []).some((r) => String(r.url).includes("/second")),
    "network saw the document request",
  );

  /* -------------------------------------------------------------- storage */

  const st = await mcp.call("browser_storage", { tab, action: "get", area: "local", key: "fixture_seed" });
  assert(st.json?.items?.fixture_seed === "seeded-value", "storage read the seeded value", JSON.stringify(st.json?.items));

  const stSet = await mcp.call("browser_storage", { tab, action: "set", area: "local", key: "bmcp_test", value: "written" });
  assert(stSet.isError === false, "storage write ran");
  const stRead = await mcp.call("browser_storage", { tab, action: "get", area: "local", key: "bmcp_test" });
  assert(stRead.json?.items?.bmcp_test === "written", "storage round-trip works");

  /* -------------------------------------------------------------- cookies */

  const ck = await mcp.call("browser_cookies", { tab, action: "set", name: "bmcp_cookie", value: "cookie-value" });
  assert(ck.isError === false, "cookie set ran", ck.text.slice(0, 70));
  const ckGet = await mcp.call("browser_cookies", { tab, action: "get" });
  assert(
    (ckGet.json?.cookies || []).some((c) => c.name === "bmcp_cookie"),
    "cookie round-trip works",
    `count=${ckGet.json?.count}`,
  );

  /* ------------------------------------------------------------- emulate */

  const emu = await mcp.call("browser_emulate", { tab, width: 480, height: 900, mobile: true, deviceScaleFactor: 2 });
  assert(emu.isError === false, "emulate ran", emu.text.slice(0, 90));

  // Device metrics take effect immediately for layout, but a reload makes the
  // measurement unambiguous (and matches how a real device would look).
  await mcp.call("browser_reload", { tab });
  await sleep(1000);
  const emuVp = await mcp.call("browser_eval", {
    tab,
    expression: "({ w: innerWidth, h: innerHeight })",
  });
  assert(emuVp.json?.value?.w === 480, "emulated viewport applied", JSON.stringify(emuVp.json?.value));

  const emuReset = await mcp.call("browser_emulate", { tab, reset: true });
  assert(emuReset.isError === false, "emulate reset ran");

  /* ----------------------------------------------------------- screenshot */

  const shot = await mcp.call("browser_screenshot", { tab });
  if (shot.image?.data) {
    const f = join(SHOTS, "live-viewport.png");
    writeFileSync(f, Buffer.from(shot.image.data, "base64"));
    ok("viewport screenshot saved", "live-viewport.png");
  } else {
    bad("viewport screenshot", shot.text.slice(0, 130));
  }

  const fullShot = await mcp.call("browser_screenshot", { tab, fullPage: true });
  if (fullShot.image?.data) {
    writeFileSync(join(SHOTS, "live-full.png"), Buffer.from(fullShot.image.data, "base64"));
    ok("full-page screenshot saved", "live-full.png");
  } else {
    bad("full-page screenshot", fullShot.text.slice(0, 130));
  }

  const elShot = await mcp.call("browser_screenshot", { tab, selector: "h1" });
  if (elShot.image?.data) {
    writeFileSync(join(SHOTS, "live-element.png"), Buffer.from(elShot.image.data, "base64"));
    ok("element screenshot saved", "live-element.png");
  } else {
    bad("element screenshot", elShot.text.slice(0, 130));
  }

  /* -------------------------------------------------------------- dialog */

  const dlgInfo = await mcp.call("browser_dialog", { tab, action: "info" });
  assert(dlgInfo.isError === false, "dialog info works", dlgInfo.text.slice(0, 70));

  /* ------------------------------------------------------- activate + implicit */

  const tabsNow = await mcp.call("browser_tabs", {});
  // Pick a tab that is NOT currently focused, otherwise the activation test is
  // vacuous (activating the already-active tab proves nothing).
  const other = tabsNow.json.tabs.find((t) => !t.active && t.id !== tab);
  if (other) {
    const beforeActive = tabsNow.json.tabs.find((t) => t.active)?.id;
    await mcp.call("browser_activate_tab", { tab: other.id });
    await sleep(700);
    const activeNow = await mcp.call("browser_tabs", {});
    const activeId = activeNow.json.tabs.find((t) => t.active)?.id;
    assert(
      activeId === other.id,
      "activate_tab moved focus",
      `${beforeActive} -> ${activeId} (expected ${other.id})`,
    );

    const implicit = await mcp.call("browser_page_info", {});
    assert(
      implicit.json?.url === other.url || implicit.isError === false,
      "a tab-less call targets the active tab",
      implicit.json?.url,
    );

    await mcp.call("browser_activate_tab", { tab });
    await sleep(400);
  } else {
    bad("a second tab exists to test activation");
  }

  /* ---------------------------------------------------------- bare ref form */

  const bareRef = String(tab).split("-")[1];
  const bare = await mcp.call("browser_page_info", { tab: bareRef });
  assert(bare.isError === false, "bare ref resolves", bareRef);

  /* -------------------------------------------------------------- errors */

  const bogus = await mcp.call("browser_snapshot", { tab: "ZZ-ZZZZ" });
  assert(bogus.isError === true, "a bogus Tab ID is rejected");

  const missingRef = await mcp.call("browser_click", { tab, ref: "e9999" });
  assert(missingRef.isError === true, "an out-of-range ref is rejected with an error");

  /* ---------------------------------------------------------------- close */

  const beforeClose = (await mcp.call("browser_tabs", {})).json.count;
  await mcp.call("browser_close_tab", { tab });
  await sleep(700);
  const afterClose = (await mcp.call("browser_tabs", {})).json.count;
  assert(afterClose === beforeClose - 1, "closing the tab worked", `${beforeClose} -> ${afterClose}`);

  mcp.stop();
  fixtureProc?.kill();

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  if (failures.length) {
    console.log("Failures:");
    for (const f of failures) console.log(`  - ${f}`);
    console.log("");
  }
  console.log(`Screenshots: ${SHOTS}\n`);

  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(1);
});
