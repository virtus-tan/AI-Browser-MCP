/**
 * Options page: connection settings + live status.
 */

const $ = (id) => document.getElementById(id);

async function ask(op, extra = {}) {
  return chrome.runtime.sendMessage({ __bmcpPopup: true, op, ...extra });
}

function showMsg(text, kind = "") {
  const el = $("msg");
  el.textContent = text;
  el.className = `msg ${kind}`;
  if (text) setTimeout(() => (el.textContent = ""), 4000);
}

async function load() {
  const status = await ask("status");
  const settings = status.settings || {};

  $("port").value = settings.port || 8765;
  $("token").value = settings.token || "";
  $("label").value = settings.label || "";
  $("engine").value = settings.engine || "auto";
  $("tag").textContent = status.tag || "--";

  $("status").textContent = JSON.stringify(
    {
      connected: status.connected,
      state: status.state,
      port: status.port,
      tag: status.tag,
      tabs: (status.tabs || []).length,
      activeForAi: (status.tabs || []).filter((t) => t.shared).length,
      lastError: status.lastError || null,
    },
    null,
    2,
  );
}

$("save").addEventListener("click", async () => {
  const patch = {
    port: Number($("port").value) || 8765,
    token: $("token").value.trim(),
    label: $("label").value.trim(),
    engine: $("engine").value,
  };
  await ask("save", { patch });
  showMsg("Saved. Reconnecting...", "ok");
  setTimeout(load, 1200);
});

$("connect").addEventListener("click", async () => {
  await ask("disconnect");
  await new Promise((r) => setTimeout(r, 200));
  await ask("connect");
  showMsg("Reconnecting...", "ok");
  setTimeout(load, 1500);
});

$("reveal").addEventListener("click", () => {
  const input = $("token");
  const hidden = input.type === "password";
  input.type = hidden ? "text" : "password";
  $("reveal").textContent = hidden ? "hide" : "show";
});

$("regen").addEventListener("click", async () => {
  if (!confirm("Regenerate the browser tag? Every Tab ID on this browser changes.")) return;
  const res = await ask("regenerateTag");
  $("tag").textContent = res.tag || "--";
  showMsg(`New tag: ${res.tag}. Tab IDs now start with ${res.tag}-`, "ok");
  setTimeout(load, 1500);
});

load();
setInterval(load, 3000);
