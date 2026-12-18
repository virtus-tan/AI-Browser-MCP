#!/usr/bin/env node
/**
 * Local fixture server.
 *
 * Serves small, deterministic pages so the live tests never depend on the
 * internet (this machine cannot reach duckduckgo, for instance).
 *
 *   node test/fixture-server.mjs [port]
 */

import { createServer } from "node:http";

const PORT = Number(process.argv[2] || process.env.FIXTURE_PORT || 8801);

const FORM_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Fixture - Form</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 40px; background: #101418; color: #e8ebf0; }
    h1 { color: #5b9dff; }
    label { display: block; margin: 14px 0 4px; color: #9aa4b2; }
    input, select, textarea { padding: 8px; border-radius: 6px; border: 1px solid #333; background: #1b1e24; color: #fff; width: 320px; }
    button { margin-top: 16px; padding: 10px 18px; border-radius: 6px; border: 0; background: #5b9dff; color: #04101f; font-weight: 700; cursor: pointer; }
    #result { margin-top: 20px; padding: 12px; background: #18202b; border-left: 3px solid #3ddc84; font-family: ui-monospace, monospace; }
    .row { margin: 10px 0; }
  </style>
</head>
<body>
  <h1>Automation Fixture</h1>
  <p>This page exists so the end-to-end test can click, type and read deterministically.</p>

  <form id="form" onsubmit="event.preventDefault(); document.getElementById('result').textContent = 'submitted:' + document.getElementById('email').value;">
    <label for="email">Email address</label>
    <input id="email" type="email" placeholder="you@example.com" autocomplete="off">

    <label for="password">Password</label>
    <input id="password" type="password" value="hunter2">

    <label for="country">Country</label>
    <select id="country">
      <option value="id">Indonesia</option>
      <option value="jp">Japan</option>
      <option value="de">Germany</option>
    </select>

    <div class="row">
      <input id="agree" type="checkbox">
      <label for="agree" style="display:inline">I agree to the terms</label>
    </div>

    <div class="row">
      <input id="plan-a" type="radio" name="plan" value="a" checked>
      <label for="plan-a" style="display:inline">Plan A</label>
      <input id="plan-b" type="radio" name="plan" value="b">
      <label for="plan-b" style="display:inline">Plan B</label>
    </div>

    <label for="notes">Notes</label>
    <textarea id="notes" rows="3"></textarea>

    <button id="submit" type="submit">Submit form</button>
    <button id="counter" type="button" onclick="const el=document.getElementById('count'); el.textContent=String(Number(el.textContent)+1);">Increment</button>
    <span id="count">0</span>
  </form>

  <div id="result">nothing submitted yet</div>

  <h2>Links</h2>
  <ul>
    <li><a id="next" href="/second">Go to the second page</a></li>
    <li><a id="external" href="https://example.com/" target="_blank">External (new tab)</a></li>
  </ul>

  <script>
    console.log("fixture form page loaded", { ready: true });
    setTimeout(() => console.warn("fixture delayed warning"), 300);
    localStorage.setItem("fixture_seed", "seeded-value");
  </script>
</body>
</html>`;

const SECOND_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Fixture - Second</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 40px; background: #101418; color: #e8ebf0; }
    h1 { color: #ff48b0; }
    #late { margin-top: 20px; padding: 10px; background: #1b1e24; }
  </style>
</head>
<body>
  <h1>Second Page</h1>
  <p id="intro">You navigated here successfully.</p>
  <div id="late">waiting for the delayed element...</div>
  <div id="hidden" style="display:none">you should not see this</div>
  <button id="alert-btn" onclick="alert('fixture alert')">Trigger alert</button>
  <input id="late-input" type="text" placeholder="type here">
  <script>
    console.log("fixture second page loaded");
    setTimeout(() => {
      const div = document.getElementById("late");
      div.textContent = "the delayed element arrived";
      div.id = "arrived";
    }, 1200);
  </script>
</body>
</html>`;

const server = createServer((req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);

  if (url.pathname === "/" || url.pathname === "/form") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return res.end(FORM_PAGE);
  }

  if (url.pathname === "/second") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return res.end(SECOND_PAGE);
  }

  if (url.pathname === "/slow") {
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Slow</title><h1>Slow page</h1>");
    }, 1500);
    return;
  }

  if (url.pathname === "/file-upload") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(`<!doctype html><title>Upload</title><h1>Upload a file</h1>
      <input id="file" type="file">
      <div id="status">no file chosen</div>
      <script>
        document.getElementById('file').addEventListener('change', (e) => {
          const names = Array.from(e.target.files).map(f => f.name).join(', ');
          document.getElementById('status').textContent = 'chosen: ' + names;
        });
      </script>`);
  }

  if (url.pathname === "/json") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true, hello: "world" }));
  }

  res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
  res.end("<!doctype html><title>404</title><h1>Not found</h1>");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`fixture server on http://127.0.0.1:${PORT}`);
  console.log(`  /form, /second, /slow, /file-upload, /json`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500);
  });
}
