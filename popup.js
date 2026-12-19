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
const DEFAULTS = { enabled: true, mode: "full", themeBrowserUI: false, paletteMode: "auto", disabledHosts: [], siteModes: {} };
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
  const forced = new URLSearchParams(location.search).get("host");
  if (forced) return forced.toLowerCase();
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab && /^https?:/.test(tab.url || "")) return new URL(tab.url).hostname.toLowerCase();
  } catch {
    // no tab information
  }
  return "";
}

// The site as a person means it: example.com for www.example.com or mail.example.com.
// No public suffix list, so common two-part endings such as co.uk are listed by hand.
function baseDomain(h) {
  if (!h || !h.includes(".") || /^\d+\.\d+\.\d+\.\d+$/.test(h)) return h;
  const p = h.split(".");
  const second = ["co", "com", "org", "net", "gov", "edu", "ac", "or", "ne", "go", "gob"];
  if (p.length >= 3 && p[p.length - 1].length === 2 && second.includes(p[p.length - 2])) return p.slice(-3).join(".");
  return p.slice(-2).join(".");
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

  const base = baseDomain(host);
  const wild = "*." + base;
  const hasDomain = !!host && base.includes(".") && !/^\d+\.\d+\.\d+\.\d+$/.test(base);
  const domainOff = hasDomain && settings.disabledHosts.includes(wild);
  const hostOff = !!host && (settings.disabledHosts.includes(host) || settings.siteModes[host] === "off");
  const siteOff = domainOff || hostOff;

  const domain = $("domain-toggle");
  $("domain-row").hidden = !hasDomain;
  $("domain-label").textContent = hasDomain ? "Theme all of " + base : "Theme whole site";
  domain.checked = !domainOff;
  domain.disabled = !hasDomain;

  const toggle = $("site-toggle");
  $("site-label").textContent = host ? "Theme " + host : "This site";
  toggle.disabled = !host || domainOff;
  toggle.checked = !!host && !siteOff;
  toggle.closest(".row").classList.toggle("disabled", toggle.disabled);
  const mode = $("site-mode");
  mode.value = host && ["full", "light"].includes(settings.siteModes[host]) ? settings.siteModes[host] : "";
  mode.disabled = !host || siteOff || !settings.enabled;
  mode.closest(".row").classList.toggle("disabled", mode.disabled);
  $("add-rule").disabled = !host;

  if (activePalette) {
    for (const [name, value] of Object.entries(activePalette.vars)) {
      document.documentElement.style.setProperty(name, value);
    }
    SWATCHES.forEach(([name, label], i) => {
      const chip = $("swatches").children[i];
      if (!chip) return;
      chip.style.background = activePalette.vars[name];
      chip.title = `${label}  ${activePalette.vars[name]}`;
    });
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
  if (diag && !diag.enabled) {
    out.textContent = "Theming is off.";
    return;
  }
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    const s = await browser.tabs.sendMessage(tab.id, { type: "engine-status" }, { frameId: 0 });
    const st = s.stats;
    out.textContent = s.running
      ? `Full mode: ${s.tagged} elements recolored` +
        (st ? `, ${st.elements} checked in ${Math.round(st.ms)} ms (${st.passes} pass${st.passes === 1 ? "" : "es"})` : "") +
        (s.ready ? "." : ", still working.")
      : "Full mode is not running on this tab.";
  } catch {
    out.textContent = "The content script is not running on this tab. Reload the tab.";
    out.classList.add("warn");
  }
}

$("global-toggle").addEventListener("change", (e) => patchSettings({ enabled: e.target.checked }));
$("mode-select").addEventListener("change", (e) => patchSettings({ mode: e.target.value }));
$("ui-toggle").addEventListener("change", (e) => patchSettings({ themeBrowserUI: e.target.checked }));

// Off for the whole site covers every subdomain, and the hostname switch is then locked off.
$("domain-toggle").addEventListener("change", async (e) => {
  if (!host) return;
  const settings = await getSettings();
  const wild = "*." + baseDomain(host);
  const off = new Set(settings.disabledHosts);
  if (e.target.checked) off.delete(wild);
  else off.add(wild);
  await patchSettings({ disabledHosts: [...off] });
});

// Off is kept apart from the site's mode, so turning a site back on restores its Full or Light choice.
$("site-toggle").addEventListener("change", async (e) => {
  if (!host) return;
  const settings = await getSettings();
  const off = new Set(settings.disabledHosts);
  const siteModes = { ...settings.siteModes };
  if (e.target.checked) {
    off.delete(host);
    if (siteModes[host] === "off") delete siteModes[host];
  } else {
    off.add(host);
  }
  await patchSettings({ disabledHosts: [...off], siteModes });
});

$("site-mode").addEventListener("change", async (e) => {
  if (!host) return;
  const settings = await getSettings();
  const siteModes = { ...settings.siteModes };
  if (e.target.value) siteModes[host] = e.target.value;
  else delete siteModes[host];
  await patchSettings({ siteModes });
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
