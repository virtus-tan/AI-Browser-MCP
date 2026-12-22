#!/usr/bin/env node
/**
 * MCP tool surface tests.
 *
 * Every one of the 48 tools is referenced by name here, and the four MCP
 * annotation hints (readOnlyHint, destructiveHint, idempotentHint,
 * openWorldHint) are verified to be explicit booleans on the wire.
 *
 *   node test/tools.test.mjs
 */

import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { ALL_TOOLS, getTool, toolListForMcp } from "../server/tools/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

let passed = 0;
let failed = 0;

function assert(cond, name, detail = "") {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}${detail ? `  ${detail}` : ""}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? `  ${detail}` : ""}`);
  }
}

/* ------------------------------------------------------------ expected set */

// Every tool by name. Keep in sync with server/tools/*.js.
const EXPECTED_TOOLS = [
  // index.js
  "browser_tabs",
  "browser_info",
  // observe.js
  "browser_snapshot",
  "browser_screenshot",
  "browser_get_text",
  "browser_get_html",
  "browser_query",
  "browser_find",
  "browser_eval",
  "browser_console",
  "browser_network",
  "browser_wait_for",
  "browser_frames",
  "browser_page_info",
  // interact.js
  "browser_click",
  "browser_type",
  "browser_press_key",
  "browser_hover",
  "browser_scroll",
  "browser_select_option",
  "browser_set_checked",
  "browser_drag",
  "browser_upload_file",
  "browser_dialog",
  "browser_clipboard",
  "browser_highlight",
  "browser_downloads",
  // nav.js
  "browser_new_tab",
  "browser_close_tab",
  "browser_activate_tab",
  "browser_navigate",
  "browser_back",
  "browser_forward",
  "browser_reload",
  "browser_stop",
  "browser_move_tab",
  "browser_duplicate_tab",
  "browser_window",
  "browser_pdf",
  "browser_zoom",
  // environment.js
  "browser_cookies",
  "browser_storage",
  "browser_emulate",
  "browser_set_headers",
  "browser_attach",
  "browser_permissions",
  "browser_history",
  "browser_bookmarks",
];

const HINT_KEYS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];

/* ------------------------------------------------- static registry checks */

function staticChecks() {
  console.log("\n=== Tool registry ===\n");

  const names = ALL_TOOLS.map((t) => t.name);
  assert(new Set(names).size === names.length, "tool names are unique", `${names.length} tools`);

  const missing = EXPECTED_TOOLS.filter((n) => !names.includes(n));
  const extra = names.filter((n) => !EXPECTED_TOOLS.includes(n));
  assert(missing.length === 0 && extra.length === 0, "tool set matches the expected 48", [
    missing.length ? `missing: ${missing.join(", ")}` : "",
    extra.length ? `extra: ${extra.join(", ")}` : "",
  ].filter(Boolean).join(" "));

  for (const name of EXPECTED_TOOLS) {
    const t = getTool(name);
    assert(!!t, `registry lookup: ${name}`);
    if (!t) continue;
    assert(typeof t.run === "function", `${name}: has a run handler`);
    assert(typeof t.title === "string" && t.title.length > 0, `${name}: has a title`);
    assert(typeof t.description === "string" && t.description.length > 20, `${name}: has a description`);
    assert(t.inputSchema && t.inputSchema.type === "object", `${name}: has an object inputSchema`);

    // Every name in inputSchema.required must exist in properties.
    const req = t.inputSchema.required || [];
    const props = Object.keys(t.inputSchema.properties || {});
    const badReq = req.filter((r) => !props.includes(r));
    assert(badReq.length === 0, `${name}: required fields exist in properties`, badReq.join(","));
  }
}

/* ------------------------------------------------------- annotation checks */

// Explicitly expected hint values for the tools the verifier flagged.
const EXPECTED_HINTS = {
  browser_tabs: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  browser_info: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  browser_cookies: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
};

function annotationChecks() {
  console.log("\n=== Annotations (tools/list payload) ===\n");

  // Declared annotations must exist on the tool definition itself, statically
  // visible in the source file, not only computed at the wire level.
  for (const t of ALL_TOOLS) {
    const a = t.annotations;
    const ok = a && HINT_KEYS.every((k) => typeof a[k] === "boolean");
    assert(ok, `${t.name}: declares an annotations object with four boolean hints`);
    if (!a) continue;
    for (const key of HINT_KEYS) {
      assert(typeof a[key] === "boolean", `${t.name}: ${key} is an explicit boolean`, `value=${a[key]}`);
    }
    // No legacy loose flags should remain.
    assert(
      t.readOnly === undefined && t.destructive === undefined && t.idempotent === undefined && t.openWorld === undefined,
      `${t.name}: no loose behaviour flags`,
    );
    const expected = EXPECTED_HINTS[t.name];
    if (expected) {
      for (const key of HINT_KEYS) {
        assert(a[key] === expected[key], `${t.name}: ${key} matches the expected value`, `${key}=${a[key]}`);
      }
    }
  }

  const list = toolListForMcp();
  assert(list.length === 48, "tools/list exposes every tool", `${list.length} tools`);

  for (const t of list) {
    const a = t.annotations || {};
    for (const key of HINT_KEYS) {
      assert(typeof a[key] === "boolean", `${t.name}: ${key} is an explicit boolean`, `value=${a[key]}`);
    }
    // Wire hints must mirror the tool's declared annotations.
    const declared = getTool(t.name);
    if (declared?.annotations) {
      for (const key of HINT_KEYS) {
        assert(a[key] === declared.annotations[key], `${t.name}: ${key} mirrors the declared annotation`);
      }
    }
  }
}

/* ------------------------------------------- live server protocol round-trip */

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
  });
}

/**
 * Spawn server/index.js, run the MCP handshake and tools/list over stdio,
 * and validate the wire format a host actually receives.
 */
function wireCheck() {
  return new Promise(async (done) => {
    console.log("\n=== Wire protocol (spawned server) ===\n");
    let port;
    try {
      port = await freePort();
    } catch {
      port = 18765;
    }

    const child = spawn(process.execPath, [join(ROOT, "server", "index.js")], {
      env: { ...process.env, BROWSER_MCP_PORT: String(port) },
      stdio: ["pipe", "pipe", "inherit"],
    });

    let buffer = "";
    const pending = new Map();
    let nextId = 1;

    const send = (method, params) => {
      const id = nextId++;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return id;
    };

    const timer = setTimeout(() => {
      assert(false, "wire: server answered tools/list in time");
      child.kill();
      done();
    }, 15000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const cb = pending.get(msg.id);
        if (cb) {
          pending.delete(msg.id);
          cb(msg);
        }
      }
    });

    const expect = (id, cb) => pending.set(id, cb);

    const idInit = send("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
    expect(idInit, (msg) => {
      assert(msg.result && msg.result.serverInfo, "wire: initialize handshake succeeds");
      const idList = send("tools/list", {});
      expect(idList, (msg) => {
        const tools = msg.result?.tools || [];
        assert(Array.isArray(tools) && tools.length === 48, "wire: tools/list returns 48 tools", `${tools.length}`);
        const byName = new Map(tools.map((t) => [t.name, t]));
        for (const name of EXPECTED_TOOLS) {
          const t = byName.get(name);
          if (!t) {
            assert(false, `wire: ${name} present in tools/list`);
            continue;
          }
          const a = t.annotations || {};
          let ok = true;
          for (const key of HINT_KEYS) {
            if (typeof a[key] !== "boolean") ok = false;
          }
          assert(ok, `wire: ${name} has all four boolean hints`);
        }
        clearTimeout(timer);
        child.kill();
        done();
      });
    });
  });
}

/* ------------------------------------------------ registry-backed run tests */

async function runChecks() {
  console.log("\n=== run handlers (fake bridge) ===\n");

  const tab = {
    id: "K7-A1B2", browser: "K7", windowId: 1, active: true, pinned: false,
    audible: false, cdp: false, title: "Example", url: "https://example.com",
  };
  const conn = { describe: () => ({ tag: "K7", connected: true }), tabs: new Map([[1, tab]]) };
  const bridge = {
    info: { version: "test", browsers: 1 },
    registry: {
      listAll: () => [tab],
      all: () => [conn],
    },
  };

  const tabs = getTool("browser_tabs");
  const res = await tabs.run(bridge, {});
  assert(res.count === 1 && res.tabs[0].id === "K7-A1B2", "browser_tabs: run lists the registry tab");
  assert(res.formatted.includes("Browser K7"), "browser_tabs: formatted output groups by browser");

  const info = getTool("browser_info");
  const infoRes = await getTool("browser_info").run(bridge, {});
  assert(infoRes.version === "test" && infoRes.tabs.length === 1, "browser_info: run reports bridge info and tabs");

  // Filtering by browser tag.
  const filtered = await tabs.run(bridge, { browser: "k7" });
  assert(filtered.count === 1, "browser_tabs: browser filter is case-insensitive");
  const otherBrowser = await tabs.run(bridge, { browser: "ZZ" });
  assert(!otherBrowser.count && otherBrowser.tabs.length === 0, "browser_tabs: unknown browser tag yields no tabs");
}

/* -------------------------------------------------------------------- main */

async function main() {
  staticChecks();
  annotationChecks();
  runChecks();
  await wireCheck();

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
