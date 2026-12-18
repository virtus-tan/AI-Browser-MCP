#!/usr/bin/env node
/**
 * Bridge token tests.
 *
 * These exist because of a real bug: the bridge used to cache the pairing token
 * at construction, so after the token file was regenerated the running bridge
 * kept rejecting the very token it advertised. The extension then spun in a
 * reconnect loop.
 *
 *   node test/token.test.mjs
 */

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8794;
const TOKEN_FILE = join(ROOT, ".run", "token.txt");

let passed = 0;
let failed = 0;
const assert = (c, n, d = "") => {
  if (c) {
    passed++;
    console.log(`  PASS  ${n}${d ? `  ${d}` : ""}`);
  } else {
    failed++;
    console.log(`  FAIL  ${n}${d ? `  ${d}` : ""}`);
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function portOpen(port) {
  return new Promise((res) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => {
      s.destroy();
      res(true);
    });
    s.once("error", () => res(false));
  });
}

async function getTabs(token) {
  const res = await fetch(`http://127.0.0.1:${PORT}/tabs`, {
    headers: { "x-browser-mcp-token": token },
  });
  return res.status;
}

console.log("\n=== bridge token tests ===\n");

const original = existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, "utf8").trim() : null;
if (!original) {
  console.log("  SKIP  no token file yet (run the bridge once)");
  process.exit(0);
}

const proc = spawn(process.execPath, [join(ROOT, "server", "bridge-standalone.js"), "--port", String(PORT)], {
  stdio: "ignore",
  windowsHide: true,
});

let ready = false;
for (let i = 0; i < 40; i++) {
  if (await portOpen(PORT)) {
    ready = true;
    break;
  }
  await sleep(200);
}

assert(ready, "bridge started", `port ${PORT}`);
if (!ready) {
  proc.kill();
  process.exit(1);
}

const tokenAtStart = readFileSync(TOKEN_FILE, "utf8").trim();
assert((await getTabs(tokenAtStart)) === 200, "the token on disk is accepted");

// A wrong token must be refused.
assert((await getTabs("definitely-not-the-token")) === 401, "a wrong token is rejected");

// Rotate the file underneath the running bridge. It must follow immediately,
// because the extension reads the file and the bridge must agree with it.
const rotated = `rotated-${Date.now().toString(36)}-token`;
writeFileSync(TOKEN_FILE, rotated + "\n", "utf8");

await sleep(150);

assert(
  (await getTabs(rotated)) === 200,
  "the bridge picks up a rotated token without restarting",
  rotated.slice(0, 12) + "...",
);

assert(
  (await getTabs(tokenAtStart)) === 401,
  "the previous token stops working after rotation",
);

// Restore the original so the user's setup is untouched.
writeFileSync(TOKEN_FILE, original + "\n", "utf8");
await sleep(150);
assert((await getTabs(original)) === 200, "restoring the original token works");

proc.kill();
await sleep(400);

console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
process.exit(failed === 0 ? 0 : 1);
