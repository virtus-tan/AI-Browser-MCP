/**
 * Content-script bridge.
 *
 * Runs after content/agent.js in the same isolated world (see manifest.json
 * content_scripts order). Content scripts are not ES modules, so this file
 * cannot use import - it just consumes the global the agent installs.
 *
 * It answers DOM requests from the service worker.
 */

(() => {
  if (globalThis.__bmcpBridgeInstalled) return;
  globalThis.__bmcpBridgeInstalled = true;

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.__bmcpContent !== true) return false;

    const agent = globalThis.__bmcp;
    if (!agent) {
      sendResponse({ ok: false, error: "DOM agent failed to load in this frame" });
      return false;
    }

    (async () => {
      try {
        const { op, args = {} } = msg;
        const fn = agent[op];
        if (typeof fn !== "function") {
          sendResponse({ ok: false, error: `Unknown DOM op "${op}"` });
          return;
        }
        const result = await fn(args);
        sendResponse(result ?? { ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();

    return true; // async reply
  });

  // Report readiness so the service worker can skip the inject-and-retry path.
  chrome.runtime
    .sendMessage({ __bmcpReady: true, url: location.href, top: window === window.top })
    .catch(() => {});
})();
