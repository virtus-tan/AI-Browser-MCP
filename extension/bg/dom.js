/**
 * DOM access layer.
 *
 * Runs functions from content/agent.js inside a tab and returns their result.
 *
 * Two modes:
 *   mainWorld: true   - injected via chrome.scripting into the page's own world.
 *                       Needed for sites whose JS state we must see, and it
 *                       cannot be blocked by the page's CSP for our own code.
 *   mainWorld: false  - sent to the content script already present in the frame
 *                       (isolated world), which keeps the page's own globals
 *                       untouched.
 *
 * We default to the isolated-world content script because it is the least
 * invasive, and fall back to injection when the content script is missing
 * (pages loaded before the extension was installed) or restricted.
 */

/** Serialise a function + args into an injectable expression. */
function asExpression(fnName, args) {
  return `(() => {
    const agent = globalThis.__bmcp;
    if (!agent) return { ok: false, error: "__bmcp agent not loaded", __missing: true };
    return agent[${JSON.stringify(fnName)}](${JSON.stringify(args ?? {})});
  })()`;
}

const AGENT_FILE = "content/agent.js";

async function ensureAgentInjected(tabId, frameIds) {
  await chrome.scripting.executeScript({
    target: { tabId, frameIds },
    files: [AGENT_FILE],
    world: "MAIN",
  });
}

/**
 * Call a DOM agent function in a tab.
 *
 * @param {number} tabId
 * @param {string} fnName  e.g. "snapshot", "clickDom"
 * @param {object} args
 * @param {{mainWorld?: boolean, frame?: number, timeoutMs?: number}} opts
 */
export async function domCall(tabId, fnName, args = {}, opts = {}) {
  const { mainWorld = false, frame = 0, timeoutMs = 25000 } = opts;

  if (mainWorld) {
    return domCallMainWorld(tabId, fnName, args, { frame, timeoutMs });
  }

  // Isolated world: ask the content script first.
  try {
    const response = await withTimeout(
      chrome.tabs.sendMessage(
        tabId,
        { __bmcpContent: true, op: fnName, args },
        frame ? { frameId: frame } : {},
      ),
      timeoutMs,
      `DOM ${fnName}`,
    );

    if (response === undefined) {
      throw new Error("no content script");
    }
    return response;
  } catch (err) {
    const msg = String(err?.message || err);
    const recoverable =
      msg.includes("Receiving end does not exist") ||
      msg.includes("Could not establish connection") ||
      msg.includes("no content script") ||
      msg.includes("The message port closed");

    if (!recoverable) throw err;

    // Content script absent (page predates install, or it was blocked).
    // Inject the agent into the isolated world and retry via MAIN world, which
    // always works for our own code.
    return domCallMainWorld(tabId, fnName, args, { frame, timeoutMs });
  }
}

async function domCallMainWorld(tabId, fnName, args, { frame = 0, timeoutMs = 25000 } = {}) {
  const target = frame ? { tabId, frameIds: [frame] } : { tabId, allFrames: false };

  const run = async () => {
    const [result] = await chrome.scripting.executeScript({
      target,
      func: (name, callArgs) => {
        const agent = globalThis.__bmcp;
        if (!agent) return { ok: false, error: "__bmcp agent not loaded", __missing: true };
        const fn = agent[name];
        if (typeof fn !== "function") return { ok: false, error: `unknown DOM op ${name}` };
        return fn(callArgs);
      },
      args: [fnName, args ?? {}],
      world: "MAIN",
    });

    return result?.result;
  };

  let value = await withTimeout(run(), timeoutMs, `DOM ${fnName}`);

  if (value && value.__missing) {
    await ensureAgentInjected(tabId, frame ? [frame] : undefined);
    value = await withTimeout(run(), timeoutMs, `DOM ${fnName} (after injection)`);
  }

  if (value === undefined) {
    throw new Error(
      `Could not run "${fnName}" in the tab. The page may be a chrome:// or extension page, or the tab is gone.`,
    );
  }

  return value;
}

/** Evaluate an arbitrary expression in the page's main world. */
export async function evalMainWorld(tabId, expression, opts = {}) {
  const { frame = 0, timeoutMs = 20000 } = opts;
  const target = frame ? { tabId, frameIds: [frame] } : { tabId, allFrames: false };

  const run = async () => {
    const [result] = await chrome.scripting.executeScript({
      target,
      func: (expr) => {
        try {
          // Indirect eval runs in global scope, like the DevTools console.
          const value = (0, eval)(expr);
          if (value && typeof value.then === "function") {
            return value.then(
              (v) => ({ ok: true, value: v }),
              (e) => ({ ok: false, error: String(e?.message || e) }),
            );
          }
          return { ok: true, value };
        } catch (err) {
          return { ok: false, error: String(err?.message || err) };
        }
      },
      args: [expression],
      world: "MAIN",
    });
    return result?.result;
  };

  const value = await withTimeout(run(), timeoutMs, "eval");
  if (!value) throw new Error("evaluation returned nothing (restricted page?)");
  if (!value.ok) throw new Error(value.error || "evaluation failed");

  // Result must be structured-cloneable; stringify anything exotic.
  try {
    JSON.stringify(value.value);
    return value.value;
  } catch {
    return String(value.value);
  }
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
    }),
  ]);
}

/** True when the page can be scripted at all. */
export async function canScript(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => true,
      world: "MAIN",
    });
    return true;
  } catch {
    return false;
  }
}
