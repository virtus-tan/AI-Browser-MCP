#!/usr/bin/env node
/**
 * Tiny CLI for the running bridge. Handy for manual checks.
 *
 *   node test/req.mjs browser_tabs
 *   node test/req.mjs browser_page_info '{"tab":"K7-A1B2"}'
 *   node test/req.mjs browser_navigate '{"tab":"K7-A1B2","url":"https://example.com"}'
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.BROWSER_MCP_PORT || 8765);
const token = readFileSync(join(ROOT, ".run", "token.txt"), "utf8").trim();

const tool = process.argv[2];
const args = process.argv[3] ? JSON.parse(process.argv[3]) : {};

if (!tool) {
  console.error("usage: node test/req.mjs <tool> [json-args]");
  process.exit(1);
}

const started = Date.now();
const res = await fetch(`http://127.0.0.1:${PORT}/call`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-browser-mcp-token": token },
  body: JSON.stringify({ tool, args }),
});

const json = await res.json();
console.log(`// ${tool} in ${Date.now() - started}ms`);

if (json.ok) {
  const r = json.result;
  if (r && r.__screenshot) {
    console.log(`<screenshot ${r.mimeType}, ${r.data.length} b64 chars>`);
  } else {
    console.log(JSON.stringify(r, null, 2));
  }
} else {
  console.log(`ERROR: ${json.error}`);
  process.exitCode = 1;
}
