/**
 * Helpers shared by every tool module.
 *
 * Kept separate from tools/index.js so that the tool modules can import from
 * here without a circular dependency back into the registry.
 */

/* --------------------------------------------------------- schema shortcuts */

/**
 * Property-schema builders.
 *
 * IMPORTANT: these never emit `required` inside a property. JSON Schema puts
 * `required: ["name"]` on the PARENT object. A boolean `required: true` on a
 * property is invalid and makes strict validators (OpenAI-compatible relays,
 * Gemini, some Azure endpoints) reject the whole request with a bare 400.
 *
 * `extra.required` is therefore stripped here; declare required fields on the
 * tool's `inputSchema.required` array instead.
 */
function clean(extra) {
  if (!extra || !Object.prototype.hasOwnProperty.call(extra, "required")) return extra || {};
  const { required, ...rest } = extra;
  void required;
  return rest;
}

export const S = {
  str: (description, extra = {}) => ({ type: "string", description, ...clean(extra) }),
  num: (description, extra = {}) => ({ type: "number", description, ...clean(extra) }),
  int: (description, extra = {}) => ({ type: "integer", description, ...clean(extra) }),
  bool: (description, extra = {}) => ({ type: "boolean", description, ...clean(extra) }),
  enum: (description, values, extra = {}) => ({ type: "string", description, enum: values, ...clean(extra) }),
  arr: (description, items, extra = {}) => ({ type: "array", description, items, ...clean(extra) }),
  obj: (description, extra = {}) => ({ type: "object", description, ...clean(extra) }),
};

/** A free-form string map, e.g. custom HTTP headers. */
export const stringMap = (description) => ({
  type: "object",
  description,
  additionalProperties: { type: "string" },
});

export const TAB_ARG = {
  tab: S.str(
    'Tab ID from the extension popup, e.g. "K7-A1B2". A bare ref like "A1B2" also works. ' +
      'Only tabs switched on as "This tab is active" in the popup have a Tab ID; other tabs are blocked. ' +
      "Omit to use the currently focused tab (only if it is active for AI).",
  ),
};

/* ------------------------------------------------------------------ routing */

function noBrowserError() {
  return new Error(
    "No browser is connected. Open the Browser MCP extension popup in your browser (that connects it to the " +
      "bridge), then retry.",
  );
}

/** Resolve which connected browser should handle a window-level command. */
export function pickBrowser(bridge, args = {}) {
  const all = bridge.registry.all();
  if (!all.length) throw noBrowserError();

  if (args.browser) {
    const want = String(args.browser).toUpperCase();
    const found = all.find((c) => c.tag.toUpperCase() === want);
    if (!found) {
      throw new Error(
        `Browser "${args.browser}" is not connected. Connected browsers: ${all.map((c) => c.tag).join(", ")}`,
      );
    }
    return found;
  }
  if (all.length === 1) return all[0];
  const focused = all.find((c) => c.activeTabId != null);
  return focused || all[0];
}

/** Strip the routing-only keys so the extension never sees them. */
function payloadOf(args, extraArgs) {
  const { tab, browser, ...rest } = args || {};
  void tab;
  void browser;
  return { ...rest, ...extraArgs };
}

/** Resolve a tab and forward a call to it. */
export async function forward(bridge, args, extTool, extraArgs = {}, opts = {}) {
  const { conn, tab } = bridge.registry.resolveTab(args?.tab);
  return bridge.sendToTab({ conn, tab }, extTool, payloadOf(args, extraArgs), opts);
}

/** Resolve the browser and forward a window-level call. */
export async function forwardBrowser(bridge, args, extTool, extraArgs = {}, opts = {}) {
  const conn = pickBrowser(bridge, args);
  return bridge.sendToBrowser(conn, extTool, payloadOf(args, extraArgs), opts);
}
