/**
 * Tab ID registry.
 *
 * A Tab ID has two parts:
 *
 *   TAG   - two characters, permanent for this browser install
 *           (stored in chrome.storage.local, survives restarts).
 *           This is what tells "Browser 1" apart from "Browser 2".
 *
 *   REF   - four characters, one per open tab
 *           (stored in chrome.storage.session, so a browser restart issues
 *           fresh refs while the tag stays the same).
 *
 * Full ID:  K7-A1B2
 *
 * Both halves use Crockford-ish base32 with 0/O/1/I removed, so the ID can be
 * read off the screen and typed back without ambiguity.
 */

const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // 32 chars, no 0 O 1 I
const REF_LEN = 4;
const TAG_LEN = 2;

const KEY_TAG = "browserTag";
const KEY_REFS = "tabRefs"; // { [tabId]: ref } - only for AI-active tabs
const KEY_OWNERS = "refOwners"; // { [ref]: tabId }
const KEY_ACTIVE = "aiActiveTabs"; // { [tabId]: true } - tabs the user has made readable by AI

export const TAB_NOT_ACTIVE_ERROR =
  "This tab is not active for AI. Open the extension popup and switch on \"This tab is active\" for it, then retry.";

function randomChars(n) {
  const out = [];
  const buf = new Uint8Array(n);
  crypto.getRandomValues(buf);
  for (let i = 0; i < n; i++) out.push(ALPHABET[buf[i] % ALPHABET.length]);
  return out.join("");
}

/* ------------------------------------------------------------------ the tag */

let tagPromise = null;

export function getTag() {
  if (!tagPromise) {
    tagPromise = (async () => {
      const stored = await chrome.storage.local.get(KEY_TAG);
      if (stored[KEY_TAG] && String(stored[KEY_TAG]).length === TAG_LEN) {
        return String(stored[KEY_TAG]).toUpperCase();
      }
      const tag = randomChars(TAG_LEN);
      await chrome.storage.local.set({ [KEY_TAG]: tag });
      return tag;
    })();
  }
  return tagPromise;
}

export async function regenerateTag() {
  const tag = randomChars(TAG_LEN);
  await chrome.storage.local.set({ [KEY_TAG]: tag });
  tagPromise = Promise.resolve(tag);
  return tag;
}

/* ------------------------------------------------------------- the tab refs */

let state = null;
let statePromise = null;

async function load() {
  if (state) return state;
  if (!statePromise) {
    statePromise = (async () => {
      // Deliberately storage.local, not storage.session: an extension reload
      // (or the browser suspending the worker) must not change the Tab IDs the
      // user has already quoted in a chat. reconcile() drops refs for tabs that
      // no longer exist, so nothing goes stale.
      const stored = await chrome.storage.local.get([KEY_REFS, KEY_OWNERS, KEY_ACTIVE]);
      state = {
        refs: stored[KEY_REFS] || {},
        owners: stored[KEY_OWNERS] || {},
        active: stored[KEY_ACTIVE] || {},
      };
      return state;
    })();
  }
  return statePromise;
}

let persistTimer = null;

function persist() {
  // Coalesce bursts of tab events into one write.
  if (persistTimer) return;
  persistTimer = setTimeout(async () => {
    persistTimer = null;
    const s = await load();
    try {
      await chrome.storage.local.set({
        [KEY_REFS]: s.refs,
        [KEY_OWNERS]: s.owners,
        [KEY_ACTIVE]: s.active,
      });
    } catch {
      /* storage can be unavailable in rare cases; IDs still work in-memory */
    }
  }, 60);
}

/* ------------------------------------------------------- AI-active tabs */

/** True when the user has switched this tab on ("This tab is active"). */
export async function isTabActive(tabId) {
  const s = await load();
  return !!s.active[String(tabId)];
}

function mintRef(s, tabId) {
  let ref;
  let guard = 0;
  do {
    ref = randomChars(REF_LEN);
    guard++;
  } while (s.owners[ref] && guard < 100);
  s.refs[String(tabId)] = ref;
  s.owners[ref] = Number(tabId);
  return ref;
}

/**
 * Switch a tab on/off for AI access.
 *
 * Switching on mints the tab's code (ref). Switching off removes the code and
 * drops every mapping, so the tab disappears from the bridge and any MCP call
 * aimed at it is blocked.
 */
export async function setTabActive(tabId, active) {
  const s = await load();
  const key = String(tabId);
  if (active) {
    s.active[key] = true;
    if (!s.refs[key]) mintRef(s, tabId);
    persist();
    return s.refs[key];
  }
  delete s.active[key];
  const ref = s.refs[key];
  if (ref) delete s.owners[ref];
  delete s.refs[key];
  persist();
  return null;
}

/** Forget a tab completely (used when it closes). */
export async function forgetTab(tabId) {
  const s = await load();
  const key = String(tabId);
  delete s.active[key];
  const ref = s.refs[key];
  if (ref) delete s.owners[ref];
  delete s.refs[key];
  persist();
}

/**
 * Drop refs pointing at tabs that are gone or no longer AI-active, and mint
 * refs for AI-active tabs that lack one. Called once when the worker starts,
 * before the first tab list is sent.
 */
export async function reconcile() {
  const s = await load();
  let live;
  try {
    live = new Set((await chrome.tabs.query({})).map((t) => t.id));
  } catch {
    return;
  }

  let changed = false;

  // Forget AI-active flags for tabs that no longer exist.
  for (const key of Object.keys(s.active)) {
    if (!live.has(Number(key))) {
      delete s.active[key];
      changed = true;
    }
  }

  // Drop refs for closed tabs and for tabs the user switched off.
  for (const key of Object.keys(s.refs)) {
    if (!live.has(Number(key)) || !s.active[key]) {
      const ref = s.refs[key];
      delete s.refs[key];
      if (ref) delete s.owners[ref];
      changed = true;
    }
  }

  // Mint refs only for AI-active live tabs.
  for (const key of Object.keys(s.active)) {
    if (live.has(Number(key)) && !s.refs[key]) {
      mintRef(s, Number(key));
      changed = true;
    }
  }

  if (changed) persist();
}

/** Return the ref for an AI-active tab, minting one if needed. Null otherwise. */
export async function ensureRef(tabId) {
  const s = await load();
  const key = String(tabId);
  if (!s.active[key]) return null;
  if (s.refs[key]) return s.refs[key];
  const ref = mintRef(s, tabId);
  persist();
  return ref;
}

/** Look up an existing ref without minting. */
export async function peekRef(tabId) {
  const s = await load();
  return s.refs[String(tabId)] || null;
}

/** Resolve a ref (e.g. "A1B2") back to a live tabId, or null. */
export async function refToTabId(ref) {
  const s = await load();
  const tabId = s.owners[String(ref).toUpperCase()];
  if (tabId == null) return null;
  try {
    await chrome.tabs.get(tabId);
    return tabId;
  } catch {
    // Tab is gone; clean up the stale mapping.
    delete s.owners[String(ref).toUpperCase()];
    delete s.refs[String(tabId)];
    persist();
    return null;
  }
}

export async function dropRef(tabId) {
  const s = await load();
  const key = String(tabId);
  const ref = s.refs[key];
  if (!ref) return;
  delete s.refs[key];
  delete s.owners[ref];
  persist();
}

/** Wipe every ref (used when the extension is reloaded). */
export async function clearRefs() {
  const s = await load();
  s.refs = {};
  s.owners = {};
  s.active = {};
  persist();
}

/* ------------------------------------------------------------ tab records */

/**
 * Build the record the bridge keeps. Only AI-active tabs have a non-null ref;
 * everything else carries ref: null and shared: false.
 */
export async function buildTabRecord(tab) {
  const shared = await isTabActive(tab.id);
  const ref = shared ? await ensureRef(tab.id) : null;
  return {
    tabId: tab.id,
    ref,
    shared,
    windowId: tab.windowId,
    index: tab.index,
    active: !!tab.active,
    pinned: !!tab.pinned,
    audible: !!tab.audible,
    muted: !!tab.mutedInfo?.muted,
    discarded: !!tab.discarded,
    status: tab.status || "unknown",
    title: tab.title || "",
    url: tab.url || "",
    favIconUrl: tab.favIconUrl || "",
  };
}

/** Every tab in every window, including non-active ones (for the popup). */
export async function listAllTabs() {
  const tabs = await chrome.tabs.query({});
  const records = [];
  for (const t of tabs) records.push(await buildTabRecord(t));
  return records;
}

/** Only AI-active tabs - this is what the bridge/MCP is allowed to see. */
export async function listTabs() {
  return (await listAllTabs()).filter((t) => t.shared && t.ref);
}

/** Human-readable full ID, e.g. K7-A1B2. Null when the tab is not AI-active. */
export async function fullId(tabId) {
  const ref = await ensureRef(tabId);
  if (!ref) return null;
  const tag = await getTag();
  return `${tag}-${ref}`;
}
