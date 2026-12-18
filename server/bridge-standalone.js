#!/usr/bin/env node
/**
 * Standalone bridge, for development and for the "run it yourself" workflow.
 *
 *   node server/bridge-standalone.js [--port 8765] [--verbose]
 *
 * Prints the pairing token and the exact URL the extension should use.
 */

import { Bridge, DEFAULT_PORT } from "./bridge.js";
import { rotateToken } from "./lib/config.js";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const port = portArg !== -1 ? Number(argv[portArg + 1]) : Number(process.env.BROWSER_MCP_PORT || DEFAULT_PORT);
const verbose = argv.includes("--verbose") || process.env.BROWSER_MCP_DEBUG === "1";

if (argv.includes("--rotate-token")) {
  const t = rotateToken();
  console.log(`New token: ${t}`);
}

const bridge = new Bridge({ port, verbose: true });

bridge.registry.on("browser-connected", (c) => {
  console.log(`\n[+] browser connected  tag=${c.tag}  tabs=${c.tabCount}  (${c.label})`);
});

bridge.registry.on("browser-disconnected", (c) => {
  console.log(`\n[-] browser disconnected  tag=${c.tag}`);
});

bridge.registry.on("browser-event", (e) => {
  if (verbose) console.log(`[event] ${JSON.stringify(e).slice(0, 300)}`);
});

try {
  await bridge.listen();
} catch (err) {
  if (err?.code === "EADDRINUSE") {
    // The port is taken. That is usually GOOD news: opencode's own browsermcp
    // MCP server is already running the bridge. Report who owns it instead of
    // pretending something is broken.
    let existing = null;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) existing = await res.json();
    } catch {
      /* nothing answering */
    }

    if (existing?.service === "browser-mcp-bridge") {
      console.log("");
      console.log("  A bridge is ALREADY RUNNING on this port - nothing to do.");
      console.log("  ---------------------------------------------------------------");
      console.log(`  pid      : ${existing.pid}`);
      console.log(`  port     : ${existing.port}`);
      console.log(`  browsers : ${existing.browsers.length}`);
      console.log(`  up       : ${Math.round(existing.uptimeMs / 1000)}s`);
      for (const b of existing.browsers) {
        console.log(`    ${b.browser}  ${b.label}  ${b.tabs} tab(s)`);
      }
      console.log("  ---------------------------------------------------------------");
      console.log("  This is normally opencode's own browsermcp server.");
      console.log("  Just open your browser's Browser MCP popup to connect it.");
      console.log("");
      if (existing.browsers.length === 0) {
        console.log("  No browser is connected yet: click the extension icon once.");
      } else {
        console.log("  A browser is connected - you can talk to opencode now.");
      }
      console.log("");
      process.exit(0);
    }

    console.error(`\nPort ${port} is in use by something that is NOT a Browser MCP bridge.`);
    console.error(`Find it with:  netstat -ano | findstr :${port}`);
    console.error(`Or start on another port:  start-bridge.cmd --port 8766`);
    process.exit(1);
  }
  throw err;
}

const line = "=".repeat(64);
console.log(line);
console.log(`  Browser MCP bridge listening on  http://127.0.0.1:${bridge.port}`);
console.log(line);
console.log(`  Token         : ${bridge.token}`);
console.log(`  Control API   : http://127.0.0.1:${bridge.port}/tabs`);
console.log(`  Health        : http://127.0.0.1:${bridge.port}/health`);
console.log(line);
console.log("  Paste the token into the extension popup (or Options page).");
console.log("  Press Ctrl+C to stop.\n");

let lastCount = -1;
setInterval(() => {
  const conns = bridge.registry.all();
  if (conns.length !== lastCount) {
    lastCount = conns.length;
    if (conns.length) {
      const total = conns.reduce((n, c) => n + c.tabCount, 0);
      console.log(`[*] ${conns.length} browser(s), ${total} tab(s)`);
    }
  }
}, 2000).unref?.();

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    console.log("\nShutting down...");
    await bridge.close();
    process.exit(0);
  });
}
