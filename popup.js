"use strict";

const SWATCHES = [
  ["--noct-bg", "background"],
  ["--noct-surface", "surface"],
  ["--noct-fg", "text"],
  ["--noct-fg-muted", "muted text"],
  ["--noct-primary", "primary"],
  ["--noct-on-primary", "on primary"],
  ["--noct-secondary", "secondary"],
  ["--noct-border", "border"],
];
const DEFAULTS = { enabled: true, mode: "full", themeBrowserUI: false, paletteMode: "auto", disabledHosts: [] };
const $ = (id) => document.getElementById(id);

let host = "";

async function getSettings() {
  const { settings } = await browser.storage.local.get("settings");
  return { ...DEFAULTS, ...(settings || {}) };
}

async function patchSettings(patch) {
  const settings = { ...(await getSettings()), ...patch };
  await browser.storage.local.set({ settings });
}

async function currentHost() {
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab && /^https?:/.test(tab.url || "")) return new URL(tab.url).hostname.toLowerCase();
  } catch {
    // no tab information
  }
  return "";
}

function formatTime(ms) {
  return ms ? new Date(ms).toLocaleTimeString() : "";
}

async function render() {
  const settings = await getSettings();
  const { activePalette, nativeStatus } = await browser.storage.local.get(["activePalette", "nativeStatus"]);

  $("global-toggle").checked = settings.enabled;
  $("ui-toggle").checked = settings.themeBrowserUI;
  $("mode-select").value = settings.mode;

  const site = $("site-toggle");
  $("site-label").textContent = host ? "Theme " + host : "This site";
  site.disabled = !host;
  site.checked = !!host && !settings.disabledHosts.includes(host);
  site.closest(".row").classList.toggle("disabled", !host);
  $("add-rule").disabled = !host;

  if (activePalette) {
    for (const [name, value] of Object.entries(activePalette.vars)) {
      document.documentElement.style.setProperty(name, value);
    }
    const box = $("swatches");
    box.replaceChildren(
      ...SWATCHES.map(([name, label]) => {
        const chip = document.createElement("div");
        chip.className = "swatch";
        chip.style.background = activePalette.vars[name];
        chip.title = `${label}  ${activePalette.vars[name]}`;
        return chip;
      })
    );
    const when = formatTime(activePalette.updatedAt);
    $("source").textContent =
      activePalette.origin === "native"
        ? `Loaded from ${activePalette.sourceText}${when ? " at " + when : ""}`
        : activePalette.sourceText;
  }

  const dot = $("status-dot");
  const n = nativeStatus || { state: "connecting", error: null };
  dot.className = "dot " + n.state;
  let text = "Connecting to the native host";
  if (n.state === "connected") text = n.error ? "Native host error: " + n.error : "Native host connected";
  if (n.state === "down") text = "Native host not running" + (n.error ? ": " + n.error : "");
  dot.title = text;
  $("native").textContent = text;
}

async function renderEngine() {
  const out = $("engine");
  out.classList.remove("warn");
  let diag = null;
  try {
    diag = await browser.runtime.sendMessage({ type: "diagnostics" });
  } catch {
    // background not reachable
  }
  if (diag) $("version").textContent = "v" + diag.version;
  if (diag && !diag.cssOk) {
    out.textContent = "Theme files are missing: themes/base.css, light.css and full.css must be in the add-on folder.";
    out.classList.add("warn");
    return;
  }
  if (!host) {
    out.textContent = "This page cannot be themed.";
    return;
  }
  if (diag && (!diag.enabled || diag.mode === "light")) {
    out.textContent = diag.enabled ? "Light mode: only page background, links and inputs." : "Theming is off.";
    return;
  }
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    const s = await browser.tabs.sendMessage(tab.id, { type: "engine-status" }, { frameId: 0 });
    out.textContent = s.running
      ? `Full mode running: ${s.tagged} elements recolored${s.ready ? "" : " (still working)"}.`
      : "Full mode is not running on this tab (theming is off for this site).";
  } catch {
    out.textContent = "The content script is not running on this tab. Reload the tab.";
    out.classList.add("warn");
  }
}

$("global-toggle").addEventListener("change", (e) => patchSettings({ enabled: e.target.checked }));
$("mode-select").addEventListener("change", (e) => patchSettings({ mode: e.target.value }));
$("ui-toggle").addEventListener("change", (e) => patchSettings({ themeBrowserUI: e.target.checked }));

$("site-toggle").addEventListener("change", async (e) => {
  if (!host) return;
  const settings = await getSettings();
  const hosts = new Set(settings.disabledHosts);
  if (e.target.checked) hosts.delete(host);
  else hosts.add(host);
  await patchSettings({ disabledHosts: [...hosts] });
});

$("open-options").addEventListener("click", async () => {
  await browser.runtime.openOptionsPage();
  window.close();
});

$("add-rule").addEventListener("click", async () => {
  await browser.tabs.create({ url: browser.runtime.getURL("options.html") + "#add=" + encodeURIComponent(host) });
  window.close();
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local") render();
});

(async () => {
  host = await currentHost();
  await render();
  renderEngine();
})();
