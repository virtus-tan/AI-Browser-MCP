/**
 * Popup logic: show the Tab IDs, copy them, and get you connected.
 */

const $ = (id) => document.getElementById(id);

let state = {
  tag: null,
  tabs: [],
  status: null,
  activeTabId: null,
};

/* ------------------------------------------------------------- messaging */

async function ask(op, extra = {}) {
  return chrome.runtime.sendMessage({ __bmcpPopup: true, op, ...extra });
}

/* ----------------------------------------------------------------- render */

function shortUrl(url) {
  if (!url) return "";
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname === "/" ? "" : u.pathname}`.slice(0, 90);
  } catch {
    return String(url).slice(0, 90);
  }
}

function codeOf(t, tag) {
  return t && t.shared && t.ref ? `${tag}-${t.ref}` : null;
}

function render() {
  const { tabs, tag, status } = state;

  $("tagLabel").textContent = tag || "--";

  const dot = $("statusDot");
  const on = !!status?.connected;
  dot.className = `dot ${on ? "on" : "off"}`;
  dot.title = on
    ? `Connected to bridge on port ${status.port}`
    : status?.lastError || "Not connected - is the bridge running?";

  // Focused tab card
  const active = tabs.find((t) => t.active) || tabs[0];
  const activeCode = codeOf(active, tag);
  const toggle = $("activeToggle");
  toggle.disabled = !active;
  toggle.checked = !!active?.shared;
  if (active) {
    $("activeId").textContent = activeCode || "not active";
    $("activeId").classList.toggle("off", !activeCode);
    $("activeMeta").textContent = `${active.title || "(untitled)"} — ${shortUrl(active.url)}`;
    $("activeMeta").title = active.url;
    state.activeTabId = activeCode;
    state.activeRawTabId = active.tabId;
  } else {
    $("activeId").textContent = "--";
    $("activeId").classList.add("off");
    $("activeMeta").textContent = "No tab";
    state.activeTabId = null;
    state.activeRawTabId = null;
  }
  $("copyActive").disabled = !activeCode;
  $("copyCommand").disabled = !activeCode;

  // Tab list
  const list = $("tablist");
  list.innerHTML = "";
  $("tabCount").textContent = String(tabs.length);

  if (!tabs.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "No tabs";
    list.appendChild(li);
  }

  let currentWindow = null;
  for (const t of tabs) {
    if (t.windowId !== currentWindow) {
      currentWindow = t.windowId;
      const sep = document.createElement("li");
      sep.className = "win-sep";
      const winTabs = tabs.filter((x) => x.windowId === currentWindow);
      sep.textContent = `Window ${currentWindow} · ${winTabs.length} tab${winTabs.length === 1 ? "" : "s"}`;
      list.appendChild(sep);
    }

    const code = codeOf(t, tag);
    const li = document.createElement("li");
    li.className = `tab${t.active ? " active" : ""}${code ? " shared" : ""}`;
    li.dataset.tabId = String(t.tabId);

    // Per-tab AI toggle: on = gets a code and is readable by AI.
    const sw = document.createElement("label");
    sw.className = "switch mini";
    sw.title = code ? "AI can read this tab. Click to turn off." : "Turn on to let AI read this tab.";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !!code;
    cb.setAttribute("role", "switch");
    cb.setAttribute("aria-label", "This tab is active");
    const slider = document.createElement("span");
    slider.className = "slider";
    sw.append(cb, slider);
    sw.addEventListener("click", (e) => e.stopPropagation());
    cb.addEventListener("change", async (e) => {
      e.stopPropagation();
      await toggleActive(t.tabId, cb.checked);
    });

    const tid = document.createElement("span");
    tid.className = `tid${code ? "" : " off"}`;
    tid.textContent = code || "off";
    if (!code) tid.title = "Not active - no code, AI cannot access this tab";

    const info = document.createElement("div");
    info.className = "tinfo";
    const title = document.createElement("div");
    title.className = "ttitle";
    title.textContent = t.title || "(untitled)";
    const url = document.createElement("div");
    url.className = "turl";
    url.textContent = shortUrl(t.url);
    url.title = t.url;
    info.append(title, url);

    const flags = document.createElement("div");
    flags.className = "tflags";
    if (t.pinned) flags.appendChild(flag("pin"));
    if (t.audible) flags.appendChild(flag("audio"));
    if (t.discarded) flags.appendChild(flag("sleep"));
    if (t.status === "loading") flags.appendChild(flag("load"));
    if (t.cdp) flags.appendChild(flag("cdp", "cdp"));

    li.append(sw, tid, info, flags);

    li.addEventListener("click", async () => {
      await chrome.tabs.update(t.tabId, { active: true });
      await chrome.windows.update(t.windowId, { focused: true });
      await refresh();
    });

    li.addEventListener("contextmenu", async (e) => {
      e.preventDefault();
      if (code) await copy(code, e.currentTarget.querySelector(".tid"));
    });

    list.appendChild(li);
  }

  // Footer
  const conn = $("connText");
  if (on) {
    conn.className = "conn ok";
    conn.textContent = `Connected · port ${status.port}`;
  } else {
    conn.className = "conn err";
    conn.textContent = status?.lastError ? status.lastError.slice(0, 60) : "Not connected";
    conn.title = status?.lastError || "";
  }
}

function flag(text, cls = "") {
  const el = document.createElement("span");
  el.className = `flag ${cls}`;
  el.textContent = text;
  return el;
}

/* ------------------------------------------------------------------ copy */

async function copy(text, btn) {
  await navigator.clipboard.writeText(text);
  if (btn) {
    const prev = btn.className;
    const old = btn.textContent;
    btn.textContent = "Copied";
    btn.className = "btn small done";
    setTimeout(() => {
      btn.className = prev;
      btn.textContent = old;
    }, 1100);
  }
}

/* --------------------------------------------------------------- refresh */

async function refresh() {
  const [statusRes, tabsRes] = await Promise.all([ask("status"), ask("tabs")]);
  state.status = statusRes;
  state.tag = statusRes.tag || tabsRes.tag;
  state.tabs = (tabsRes.tabs || []).sort((a, b) =>
    a.windowId === b.windowId ? a.index - b.index : a.windowId - b.windowId,
  );
  render();
}

/* ---------------------------------------------------------------- events */

async function toggleActive(tabId, active) {
  const res = await ask("toggleActive", { tabId, active });
  if (res?.ok) {
    state.tabs = (res.tabs || []).sort((a, b) =>
      a.windowId === b.windowId ? a.index - b.index : a.windowId - b.windowId,
    );
    if (res.tag) state.tag = res.tag;
    render();
  } else {
    await refresh();
  }
}

$("activeToggle").addEventListener("change", async (e) => {
  if (state.activeRawTabId == null) return;
  await toggleActive(state.activeRawTabId, e.target.checked);
});

$("copyActive").addEventListener("click", () => {
  if (state.activeTabId) copy(state.activeTabId, $("copyActive"));
});

$("copyCommand").addEventListener("click", () => {
  if (!state.activeTabId) return;
  copy(`Can you see what I open on ID ${state.activeTabId}?`, $("copyCommand"));
});

$("openOptions").addEventListener("click", () => chrome.runtime.openOptionsPage());

$("refresh").addEventListener("click", refresh);

$("reconnect").addEventListener("click", async () => {
  $("connText").textContent = "reconnecting...";
  await ask("disconnect");
  await new Promise((r) => setTimeout(r, 250));
  await ask("connect");
  await new Promise((r) => setTimeout(r, 700));
  await refresh();
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.__bmcpBroadcast === "status") {
    state.status = msg.status;
    render();
  }
});

// Tab changes while the popup is open.
chrome.tabs.onActivated.addListener(refresh);
chrome.tabs.onCreated.addListener(refresh);
chrome.tabs.onRemoved.addListener(refresh);
chrome.tabs.onUpdated.addListener((_id, info) => {
  if (info.title || info.url || info.status) refresh();
});

refresh();
setInterval(refresh, 2000);
