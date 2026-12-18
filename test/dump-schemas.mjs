/**
 * Dumps the exact tools/list payload the MCP server returns, and measures it.
 *
 * A relay that returns "400 Request rejected ... check the tools in your
 * request" is rejecting this JSON, so this prints it verbatim and flags the
 * things that most often upset providers: payload size, tool count, and any
 * schema keyword that is not plain JSON Schema.
 */

import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.BROWSER_MCP_PORT || 8765);

const proc = spawn(process.execPath, [join(ROOT, "server", "index.js")], {
  env: { ...process.env, BROWSER_MCP_PORT: String(PORT) },
  stdio: ["pipe", "pipe", "pipe"],
});

let buf = "";
const responses = new Map();

proc.stdout.setEncoding("utf8");
proc.stdout.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try {
      const m = JSON.parse(line);
      if (m.id) responses.set(m.id, m);
    } catch {
      /* ignore */
    }
  }
});
proc.stderr.on("data", () => {});

const send = (id, method, params) =>
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");

const waitFor = async (id, ms = 15000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (responses.has(id)) return responses.get(id);
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
};

send(1, "initialize", {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "schema-dump", version: "1" },
});
await waitFor(1);
proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

send(2, "tools/list", {});
const res = await waitFor(2);

if (!res) {
  console.log("no tools/list response");
  proc.kill();
  process.exit(1);
}

const tools = res.result.tools;
const fullJson = JSON.stringify(tools);
const fullPayload = JSON.stringify({ tools });

console.log("\n=== tools/list payload ===\n");
console.log(`tools        : ${tools.length}`);
console.log(`JSON bytes   : ${fullJson.length}`);
console.log(`~tokens      : ${Math.round(fullJson.length / 4)} (rough)`);
console.log(`largest tool : ${tools.map((t) => [t.name, JSON.stringify(t).length]).sort((a, b) => b[1] - a[1])[0].join(" = ")}`);

console.log("\n--- per-tool sizes ---");
for (const t of tools.map((t) => [t.name, JSON.stringify(t).length]).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(t[1]).padStart(6)}  ${t[0]}`);
}

// What the model actually receives, if the client strips annotations.
const withoutAnnotations = tools.map(({ annotations, title, ...rest }) => rest);
console.log(`\nwithout title/annotations: ${JSON.stringify(withoutAnnotations).length} bytes`);

console.log("\n--- one complete tool, verbatim ---");
console.log(JSON.stringify(tools.find((t) => t.name === "browser_click"), null, 2));

console.log("\n--- tools with an empty properties object ---");
for (const t of tools) {
  const props = t.inputSchema?.properties;
  if (props && Object.keys(props).length === 0) {
    console.log(`  ${t.name}: ${JSON.stringify(t.inputSchema)}`);
  }
}

console.log("\n--- any non-standard keywords anywhere? ---");
const ALLOWED = new Set([
  "type", "description", "properties", "required", "items", "enum", "default",
  "minimum", "maximum", "minLength", "maxLength", "pattern", "additionalProperties",
  "anyOf", "oneOf", "format", "title", "nullable",
]);
const odd = new Set();
const scan = (s) => {
  if (!s || typeof s !== "object") return;
  for (const [k, v] of Object.entries(s)) {
    if (!ALLOWED.has(k)) odd.add(k);
    if (k === "properties" && v) for (const sub of Object.values(v)) scan(sub);
    if (k === "items") scan(v);
  }
};
for (const t of tools) scan(t.inputSchema);
console.log(odd.size ? `  ${[...odd].join(", ")}` : "  none");

proc.kill();
console.log("");
