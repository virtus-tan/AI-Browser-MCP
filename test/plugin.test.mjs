/**
 * Verifies the opencode plugin against the real @opencode-ai/plugin SDK.
 *
 *   node test/plugin.test.mjs
 *
 * Override the locations when your setup differs:
 *   BROWSER_MCP_PLUGIN        path to the installed browser-mcp.mjs plugin
 *   OPENCODE_CONFIG_DIR       defaults to ~/.config/opencode
 */

import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OPENCODE_DIR = process.env.OPENCODE_CONFIG_DIR || join(homedir(), ".config", "opencode");

let passed = 0;
let failed = 0;

function ok(n, d = "") {
  passed++;
  console.log(`  PASS  ${n}${d ? `  ${d}` : ""}`);
}
function bad(n, d = "") {
  failed++;
  console.log(`  FAIL  ${n}${d ? `  ${d}` : ""}`);
}
function assert(c, n, d = "") {
  if (c) ok(n, d);
  else bad(n, d);
}

const PLUGIN = process.env.BROWSER_MCP_PLUGIN || join(OPENCODE_DIR, "plugins", "browser-mcp.mjs");

console.log("\n=== opencode plugin tests ===\n");

// A mock client shaped like the opencode SDK surface the plugin uses.
const logs = [];
const client = {
  app: {
    log: async ({ body }) => {
      logs.push(body);
    },
  },
};

let mod;
try {
  mod = await import(pathToFileURL(PLUGIN).href);
  ok("plugin module imports");
} catch (err) {
  bad("plugin module imports", err.message);
  process.exit(1);
}

assert(typeof mod.BrowserMcp === "function", "exports a BrowserMcp plugin function");

let hooks;
try {
  hooks = await mod.BrowserMcp({ client, directory: ROOT, worktree: ROOT });
  ok("plugin initialises with a client");
} catch (err) {
  bad("plugin initialises", err.message);
  process.exit(1);
}

// --- tools ---------------------------------------------------------------

assert(!!hooks.tool, "returns a tool map");
const toolNames = Object.keys(hooks.tool || {});
ok("tools exposed", toolNames.join(", "));

for (const expected of ["browser_status", "browser_tabs", "browser_use", "browser_open"]) {
  assert(toolNames.includes(expected), `tool "${expected}" is registered`);
}

// Every tool must look like a real opencode tool definition.
for (const [name, def] of Object.entries(hooks.tool || {})) {
  assert(typeof def.description === "string" && def.description.length > 20, `"${name}" has a description`);
  assert(typeof def.execute === "function", `"${name}" has execute()`);
  assert(def.args && typeof def.args === "object", `"${name}" has an args schema`);
}

// --- hooks ---------------------------------------------------------------

assert(typeof hooks["experimental.chat.system.transform"] === "function", "system-transform hook exists");
assert(typeof hooks["experimental.session.compacting"] === "function", "compacting hook exists");
assert(typeof hooks.event === "function", "event hook exists");

// The system prompt injection must produce something usable.
try {
  const output = { system: [] };
  await hooks["experimental.chat.system.transform"]({ model: {} }, output);
  assert(output.system.length === 1, "system-transform injects exactly one block");
  const block = output.system[0];
  assert(typeof block === "string" && block.length > 40, "injected block has content");
  assert(/Browser MCP/.test(block), "injected block is labelled");
  console.log("\n  --- injected context (first 12 lines) ---");
  for (const line of block.split("\n").slice(0, 12)) console.log(`  | ${line}`);
  console.log("");
} catch (err) {
  bad("system-transform runs without throwing", err.message);
}

// The compacting hook must not throw and must add context.
try {
  const output = { context: [] };
  await hooks["experimental.session.compacting"]({ sessionID: "s1" }, output);
  assert(output.context.length === 1, "compacting hook adds tab context");
  assert(/Browser MCP/.test(output.context[0] || ""), "compaction context is labelled");
} catch (err) {
  bad("compacting hook runs without throwing", err.message);
}

// --- tool execution against the live bridge ------------------------------

console.log("\n  --- executing tools against the running bridge ---\n");

try {
  const res = await hooks.tool.browser_status.execute({}, {});
  assert(typeof res.output === "string" && res.output.length > 0, "browser_status returns output");
  console.log("  | " + res.output.split("\n").join("\n  | "));
} catch (err) {
  bad("browser_status executes", err.message);
}

try {
  const res = await hooks.tool.browser_tabs.execute({}, {});
  assert(typeof res.output === "string", "browser_tabs returns output");
  assert(/\w{2}-\w{4}/.test(res.output), "browser_tabs output contains Tab IDs");
  console.log("\n  | " + res.output.split("\n").slice(0, 8).join("\n  | "));
} catch (err) {
  bad("browser_tabs executes", err.message);
}

// --- logging -------------------------------------------------------------

assert(logs.length > 0, "plugin logged through client.app.log");
assert(
  logs.some((l) => l.service === "browser-mcp"),
  "logs are tagged with the service name",
);

console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
process.exit(failed === 0 ? 0 : 1);
