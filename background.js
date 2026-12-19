"use strict";

/*
 * Noctalia Colors: background script (MV3 event page).
 *
 *  - keeps a native messaging connection to noctalia_host.py and reconnects with backoff
 *  - turns the palette into --noct-* variables
 *  - injects CSS into every frame that announces itself (content.js)
 *  - optionally themes the Firefox UI with browser.theme.update
 *
 * Storage keys (browser.storage.local):
 *   settings        { enabled, mode: "full"|"light", themeBrowserUI, paletteMode: "auto"|"manual", disabledHosts: [] }
 *   rules           [{ id, pattern, css, enabled, origin: "author"|"user", updatedAt }]
 *   nativePalette   { roles, source, missing, receivedAt }   written from host messages
 *   manualPalette   { roles, label, rawText, updatedAt }     pasted JSON or a sample
 *   activePalette   { origin, label, sourceText, updatedAt, roles, vars, scheme }   derived, read by the UI
 *   nativeStatus    { state: "connecting"|"connected"|"down", error, changedAt }
 */

const HOST_NAME = "noctalia_colors";
const RETRY_ALARM = "noctalia-native-retry";
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 60000;
const PREFERRED_VARIANT = "dark"; // used when pasted JSON has dark and light variants

const DEFAULT_SETTINGS = {
  enabled: true,
  mode: "full", // "full": recolor every element. "light": html, body, links and inputs only.
  themeBrowserUI: false,
  paletteMode: "auto",
  disabledHosts: [], // older versions; same as siteModes[host] = "off"
  siteModes: {}, // hostname -> "full" | "light" | "off"
};

/* ------------------------------------------------------------------ colors */

const DEFAULT_ROLES = {
  background: "#191724",
  on_background: "#e0def4",
  surface: "#1f1d2e",
  on_surface: "#e0def4",
  surface_variant: "#26233a",
  on_surface_variant: "#908caa",
  primary: "#c4a7e7",
  on_primary: "#191724",
  primary_container: "#403d52",
  on_primary_container: "#e0def4",
  secondary: "#9ccfd8",
  on_secondary: "#191724",
  tertiary: "#ebbcba",
  on_tertiary: "#191724",
  error: "#eb6f92",
  on_error: "#191724",
  outline: "#6e6a86",
  outline_variant: "#403d52",
};
const ROLE_NAMES = Object.keys(DEFAULT_ROLES);

const SAMPLES = [
  { id: "rosepine", label: "Rose Pine (dark)", roles: DEFAULT_ROLES },
  {
    id: "catppuccin",
    label: "Catppuccin Mocha (dark)",
    roles: {
      background: "#1e1e2e", on_background: "#cdd6f4",
      surface: "#181825", on_surface: "#cdd6f4",
      surface_variant: "#313244", on_surface_variant: "#a6adc8",
      primary: "#cba6f7", on_primary: "#1e1e2e",
      secondary: "#89b4fa", on_secondary: "#1e1e2e",
      tertiary: "#f5c2e7", on_tertiary: "#1e1e2e",
      error: "#f38ba8", on_error: "#1e1e2e",
      outline: "#6c7086", outline_variant: "#45475a",
    },
  },
  {
    id: "dawn",
    label: "Rose Pine Dawn (light)",
    roles: {
      background: "#faf4ed", on_background: "#575279",
      surface: "#fffaf3", on_surface: "#575279",
      surface_variant: "#f2e9e1", on_surface_variant: "#797593",
      primary: "#907aa9", on_primary: "#faf4ed",
      secondary: "#56949f", on_secondary: "#faf4ed",
      tertiary: "#d7827e", on_tertiary: "#faf4ed",
      error: "#b4637a", on_error: "#faf4ed",
      outline: "#9893a5", outline_variant: "#dfdad9",
    },
  },
];

// Names accepted in pasted JSON, besides the role names themselves.
const ROLE_ALIASES = {
  background: ["background", "window_bg_color", "bg"],
  on_background: ["on_background", "window_fg_color"],
  surface: ["surface", "view_bg_color", "base"],
  on_surface: ["on_surface", "view_fg_color", "foreground", "fg", "text"],
  surface_variant: ["surface_variant", "surface_container", "card_bg_color"],
  on_surface_variant: ["on_surface_variant", "card_fg_color", "subtext"],
  primary: ["primary", "accent_bg_color", "accent"],
  on_primary: ["on_primary", "accent_fg_color"],
  outline: ["outline", "borders", "border"],
  outline_variant: ["outline_variant"],
  error: ["error", "destructive_bg_color"],
  on_error: ["on_error", "destructive_fg_color"],
};

function toHex(value) {
  if (typeof value !== "string") return null;
  const s = value.trim();
  let m = /^#([0-9a-f]{3,8})$/i.exec(s);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
    return h.length === 6 || h.length === 8 ? "#" + h.slice(0, 6).toLowerCase() : null;
  }
  m = /^rgba?\(\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)/i.exec(s);
  if (m) return rgbToHex([m[1], m[2], m[3]].map(Number));
  return null;
}

const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const rgbToHex = (rgb) =>
  "#" + rgb.map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0")).join("");

// t is the weight of b: mix(a, b, 0) is a, mix(a, b, 1) is b.
function mix(a, b, t) {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  return rgbToHex(x.map((v, i) => v + (y[i] - v) * t));
}

function luminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const readableOn = (hex) => (luminance(hex) > 0.45 ? "#1a1a1f" : "#f5f5f7");

// Fills every role, so no CSS variable is ever undefined.
function completeRoles(input) {
  const r = {};
  for (const k of ROLE_NAMES) {
    const h = toHex(input && input[k]);
    if (h) r[k] = h;
  }
  const d = DEFAULT_ROLES;
  r.surface ??= r.background ?? d.surface;
  r.background ??= r.surface;
  r.on_surface ??= r.on_background ?? readableOn(r.surface);
  r.on_background ??= r.on_surface;
  r.primary ??= d.primary;
  r.on_primary ??= readableOn(r.primary);
  r.secondary ??= mix(r.primary, r.on_surface, 0.3);
  r.on_secondary ??= readableOn(r.secondary);
  r.tertiary ??= mix(r.primary, r.secondary, 0.5);
  r.on_tertiary ??= readableOn(r.tertiary);
  r.surface_variant ??= mix(r.surface, r.on_surface, 0.08);
  r.on_surface_variant ??= mix(r.on_surface, r.surface, 0.25);
  r.outline ??= mix(r.surface, r.on_surface, 0.5);
  r.outline_variant ??= mix(r.surface, r.on_surface, 0.2);
  r.primary_container ??= mix(r.surface, r.primary, 0.3);
  r.on_primary_container ??= readableOn(r.primary_container);
  r.error ??= d.error;
  r.on_error ??= readableOn(r.error);
  return r;
}

function buildVars(r) {
  const scheme = luminance(r.background) < 0.4 ? "dark" : "light";
  const vars = {
    "--noct-bg": r.background,
    "--noct-surface": r.surface,
    "--noct-surface-alt": r.surface_variant,
    "--noct-fg": r.on_surface,
    "--noct-fg-muted": r.on_surface_variant,
    "--noct-primary": r.primary,
    "--noct-on-primary": r.on_primary,
    "--noct-secondary": r.secondary,
    "--noct-on-secondary": r.on_secondary,
    "--noct-tertiary": r.tertiary,
    "--noct-error": r.error,
    "--noct-border": r.outline_variant,
    "--noct-border-strong": r.outline,
    "--noct-link": r.primary,
    "--noct-link-visited": r.secondary,
    "--noct-selection-bg": r.primary,
    "--noct-selection-fg": r.on_primary,
  };
  for (const [k, v] of Object.entries(r)) vars["--noct-m3-" + k.replace(/_/g, "-")] = v;
  return { vars, scheme };
}

/* ------------------------------------------------------------ pasted JSON */

function normKey(k) {
  let s = String(k);
  if (/^m[A-Z]/.test(s)) s = s.slice(1); // mPrimary -> Primary
  return s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[\s-]+/g, "_").toLowerCase();
}

function flattenColors(node, key, out) {
  if (typeof node === "string") {
    const h = toHex(node);
    if (h && key) out[normKey(key)] ??= h;
    return;
  }
  if (!node || typeof node !== "object" || Array.isArray(node)) return;

  const variants = Object.keys(node).filter((k) => ["dark", "light", "default"].includes(k.toLowerCase()));
  if (variants.length) {
    const order = [PREFERRED_VARIANT, "default", "dark", "light"];
    const pick = order.map((o) => variants.find((k) => k.toLowerCase() === o)).find(Boolean);
    flattenColors(node[pick], key, out);
    return;
  }
  for (const field of ["hex", "color", "value"]) {
    if (key && typeof node[field] === "string") {
      flattenColors(node[field], key, out);
      return;
    }
  }
  for (const [k, v] of Object.entries(node)) flattenColors(v, k, out);
}

function rolesFromFlat(flat) {
  const roles = {};
  for (const role of ROLE_NAMES) {
    for (const alias of ROLE_ALIASES[role] || [role]) {
      if (flat[alias]) {
        roles[role] = flat[alias];
        break;
      }
    }
  }
  return roles;
}

/* ------------------------------------------------------------------- state */

const state = {
  settings: { ...DEFAULT_SETTINGS },
  rules: [],
  nativePalette: null,
  manualPalette: null,
  active: null,
};

function computeActive() {
  let roles;
  let origin;
  let label;
  let sourceText;
  let updatedAt;
  if (state.settings.paletteMode === "manual" && state.manualPalette) {
    roles = state.manualPalette.roles;
    origin = "manual";
    label = state.manualPalette.label || "Manual palette";
    sourceText = label;
    updatedAt = state.manualPalette.updatedAt;
  } else if (state.nativePalette) {
    roles = state.nativePalette.roles;
    origin = "native";
    label = "Noctalia";
    sourceText = (state.nativePalette.source && state.nativePalette.source.path) || "Noctalia host";
    updatedAt = state.nativePalette.receivedAt;
  } else {
    roles = DEFAULT_ROLES;
    origin = "default";
    label = "Built-in default";
    sourceText = "Built-in Rose Pine default (no palette received yet)";
    updatedAt = 0;
  }
  const complete = completeRoles(roles);
  const { vars, scheme } = buildVars(complete);
  return { origin, label, sourceText, updatedAt, roles: complete, vars, scheme };
}

async function patchSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  await browser.storage.local.set({ settings: state.settings });
}

/* ---------------------------------------------------------- rule matching */

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

// "example.com" matches the domain and its subdomains, "*.example.com" matches
// subdomains only, "*" matches everything. Separate patterns with commas or spaces.
function matchesPattern(patternList, host) {
  const patterns = String(patternList || "")
    .split(/[\s,]+/)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  return patterns.some((p) => {
    if (p === "*") return true;
    if (p.startsWith("*.")) return host.endsWith(p.slice(1));
    return host === p || host.endsWith("." + p);
  });
}

/* --------------------------------------------------------- CSS injection */

const css = { base: "", light: "", full: "" };
async function loadCss() {
  if (css.base) return css;
  try {
    const get = async (name) => (await fetch(browser.runtime.getURL("themes/" + name))).text();
    [css.base, css.light, css.full] = await Promise.all([get("base.css"), get("light.css"), get("full.css")]);
  } catch {
    css.base = "";
  }
  return css;
}

// color-scheme is only forced in light mode: in full mode the engine reads the page's
// own colors, and a changed color-scheme would change the defaults it reads.
function variableSheet(active, mode) {
  const decls = Object.entries(active.vars).map(([k, v]) => `${k}:${v};`).join("");
  const scheme = mode === "light" ? `color-scheme:${active.scheme} !important;` : "";
  return `:root{${decls}${scheme}}\n`;
}

// An entry is a hostname, or "*.example.com" for example.com and every subdomain of it.
function hostInList(list, host) {
  return list.some((e) => (e.startsWith("*.") ? host === e.slice(2) || host.endsWith(e.slice(1)) : host === e));
}

// "off", "light" or "full" for the tab that holds this frame.
function modeFor(tabUrl) {
  const s = state.settings;
  if (!s.enabled || !state.active) return "off";
  const host = hostOf(tabUrl);
  if (host) {
    if (hostInList(s.disabledHosts, host)) return "off";
    const own = s.siteModes && s.siteModes[host];
    if (own === "off" || own === "light" || own === "full") return own;
  }
  return s.mode === "light" ? "light" : "full";
}

// Variables carry no !important so that per-site rules can override them.
function desiredSheets(frameUrl, tabUrl) {
  const mode = modeFor(tabUrl);
  if (mode === "off") return [];
  const frameHost = hostOf(frameUrl);
  const sheets = [
    { origin: "USER", css: variableSheet(state.active, mode) + css.base + (mode === "light" ? css.light : css.full) },
  ];
  for (const rule of state.rules) {
    if (!rule || !rule.enabled || !rule.css || !rule.css.trim()) continue;
    if (!matchesPattern(rule.pattern, frameHost)) continue;
    sheets.push({ origin: rule.origin === "user" ? "USER" : "AUTHOR", css: rule.css });
  }
  return sheets;
}

// "tabId:frameId" -> { docId, sheets: [{ origin, css }] }. Mirrored to
// storage.session so an event page restart does not lose track of what is injected.
const injected = new Map();
let persistTimer = null;
function persistSoon() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    // Engine sheets can be large, so only the small part is kept. After an event page restart a
    // stale engine sheet cannot match anything, because its ids carry a per-engine prefix.
    const light = {};
    for (const [k, v] of injected) light[k] = { docId: v.docId, sheets: v.sheets };
    browser.storage.session.set({ injected: light }).catch(() => {});
  }, 300);
}

const chains = new Map();
function enqueue(key, fn) {
  const next = (chains.get(key) || Promise.resolve()).then(fn).catch(() => {});
  chains.set(key, next);
  next.finally(() => {
    if (chains.get(key) === next) chains.delete(key);
  });
  return next;
}

// What the content script needs to run the recolor engine, or null when the engine should be off.
function engineConfigFor(sheets, tabUrl) {
  if (!sheets.length || modeFor(tabUrl) !== "full" || !state.active) return null;
  const r = state.active.roles;
  const cfg = {
    bg: r.background,
    surface: r.surface,
    surfaceAlt: r.surface_variant,
    border: r.outline_variant,
    borderStrong: r.outline,
    fg: r.on_surface,
    fgMuted: r.on_surface_variant,
    primary: r.primary,
  };
  return { ...cfg, version: Object.values(cfg).join("") };
}

const sheetSig = (s) => s.origin + "\u0000" + s.css;

async function applyFrame(tabId, frameId, docId, frameUrl, tabUrl) {
  await loadCss();
  const key = `${tabId}:${frameId}`;
  const prevRecord = injected.get(key);
  // A different docId means a new document: nothing from the old one is still there.
  const sameDoc = !!prevRecord && prevRecord.docId === docId;
  const prev = sameDoc ? prevRecord.sheets : [];
  const engine = sameDoc && Array.isArray(prevRecord.engine) ? prevRecord.engine : [];
  const next = desiredSheets(frameUrl, tabUrl);
  const nextSigs = new Set(next.map(sheetSig));
  const prevSigs = new Set(prev.map(sheetSig));
  const target = { tabId, frameIds: [frameId] };
  const kept = [];

  // Insert new sheets first and remove old ones afterwards, so there is no unstyled flash.
  for (const sheet of next) {
    if (prevSigs.has(sheetSig(sheet))) {
      kept.push(sheet);
      continue;
    }
    try {
      await browser.scripting.insertCSS({ target, css: sheet.css, origin: sheet.origin });
      kept.push(sheet);
    } catch {
      // The tab closed or the frame is not reachable.
    }
  }
  for (const sheet of prev) {
    if (nextSigs.has(sheetSig(sheet))) continue;
    try {
      await browser.scripting.removeCSS({ target, css: sheet.css, origin: sheet.origin });
    } catch {
      // Already gone.
    }
  }
  if (!engineConfigFor(next, tabUrl)) await removeEngineSheets(target, engine);
  injected.set(key, { docId, sheets: kept, engine });
  persistSoon();
}

async function removeEngineSheets(target, list) {
  while (list.length) {
    const sheetCss = list.pop();
    try {
      await browser.scripting.removeCSS({ target, css: sheetCss, origin: "USER" });
    } catch {
      // Already gone.
    }
  }
}

async function handleFrameReady(msg, sender) {
  await ready;
  if (!sender.tab || sender.tab.id == null) return { engine: null };
  const frameId = sender.frameId || 0;
  const frameUrl = sender.url || "";
  if (!/^(https?|file):/.test(frameUrl)) return { engine: null };
  const tabId = sender.tab.id;
  const tabUrl = sender.tab.url || frameUrl;
  const docId = String(msg.docId || "");
  await loadCss();
  const engine = engineConfigFor(desiredSheets(frameUrl, tabUrl), tabUrl);
  enqueue(`${tabId}:${frameId}`, () => applyFrame(tabId, frameId, docId, frameUrl, tabUrl));
  return { engine };
}

// The content script sends the rules for the elements it tagged. They are injected as
// user-origin sheets and remembered so they can be removed again.
async function handleEngineCss(msg, sender) {
  await ready;
  if (!sender.tab || sender.tab.id == null || typeof msg.css !== "string") return;
  const tabId = sender.tab.id;
  const frameId = sender.frameId || 0;
  const key = `${tabId}:${frameId}`;
  await enqueue(key, async () => {
    const rec = injected.get(key);
    if (!rec || rec.docId !== String(msg.docId) || modeFor(sender.tab.url || "") !== "full") return;
    try {
      await browser.scripting.insertCSS({ target: { tabId, frameIds: [frameId] }, css: msg.css, origin: "USER" });
      rec.engine.push(msg.css);
      persistSoon();
    } catch {
      // The frame is gone.
    }
  });
}

async function handleEngineReset(msg, sender) {
  await ready;
  if (!sender.tab || sender.tab.id == null) return;
  const tabId = sender.tab.id;
  const frameId = sender.frameId || 0;
  const key = `${tabId}:${frameId}`;
  await enqueue(key, async () => {
    const rec = injected.get(key);
    if (rec && rec.docId === String(msg.docId) && rec.engine) {
      await removeEngineSheets({ tabId, frameIds: [frameId] }, rec.engine);
      persistSoon();
    }
  });
}

let refreshTimer = null;
function refreshAllSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refreshAll, 80);
}

async function refreshAll() {
  let tabs = [];
  try {
    tabs = await browser.tabs.query({});
  } catch {
    return;
  }
  for (const tab of tabs) {
    if (tab.id == null || !/^(https?|file):/.test(tab.url || "")) continue;
    browser.tabs.sendMessage(tab.id, { type: "noctalia-refresh" }).catch(() => {});
  }
}

browser.tabs.onRemoved.addListener((tabId) => {
  for (const key of [...injected.keys()]) {
    if (key.startsWith(tabId + ":")) injected.delete(key);
  }
  persistSoon();
});

// Content scripts from the manifest are not added to tabs that were open before
// the add-on was installed, so add them once on install.
async function injectIntoExistingTabs() {
  let tabs = [];
  try {
    tabs = await browser.tabs.query({});
  } catch {
    return;
  }
  for (const tab of tabs) {
    if (tab.id == null || !/^(https?|file):/.test(tab.url || "")) continue;
    browser.scripting
      .executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["content.js"] })
      .catch(() => {});
  }
}
browser.runtime.onInstalled.addListener(() => {
  ready.then(injectIntoExistingTabs);
});

/* --------------------------------------------------------- browser theme */

async function applyBrowserTheme() {
  if (!browser.theme) return;
  try {
    const wanted = state.settings.themeBrowserUI && state.settings.enabled && state.active;
    const { themeApplied } = await browser.storage.session.get("themeApplied");
    if (!wanted) {
      // Only undo a theme this extension set. Calling reset otherwise can disturb a browser
      // that manages its own theme, such as Zen.
      if (themeApplied) {
        await browser.theme.reset();
        await browser.storage.session.set({ themeApplied: false });
      }
      return;
    }
    await browser.storage.session.set({ themeApplied: true });
    const r = state.active.roles;
    const hover = mix(r.surface, r.on_surface, 0.1);
    const active = mix(r.surface, r.on_surface, 0.18);
    await browser.theme.update({
      colors: {
        frame: r.background,
        frame_inactive: r.background,
        tab_background_text: r.on_surface_variant,
        tab_text: r.on_surface,
        tab_selected: r.surface_variant,
        tab_line: r.primary,
        tab_loading: r.primary,
        toolbar: r.surface,
        toolbar_text: r.on_surface,
        toolbar_field: r.surface_variant,
        toolbar_field_text: r.on_surface,
        toolbar_field_border: r.outline_variant,
        toolbar_field_focus: r.surface_variant,
        toolbar_field_text_focus: r.on_surface,
        toolbar_field_border_focus: r.primary,
        toolbar_top_separator: r.outline_variant,
        toolbar_bottom_separator: r.outline_variant,
        toolbar_vertical_separator: r.outline_variant,
        icons: r.on_surface_variant,
        icons_attention: r.primary,
        popup: r.surface,
        popup_text: r.on_surface,
        popup_border: r.outline_variant,
        popup_highlight: r.primary,
        popup_highlight_text: r.on_primary,
        sidebar: r.surface,
        sidebar_text: r.on_surface,
        sidebar_border: r.outline_variant,
        sidebar_highlight: r.primary,
        sidebar_highlight_text: r.on_primary,
        button_background_hover: hover,
        button_background_active: active,
        ntp_background: r.background,
        ntp_text: r.on_surface,
        bookmark_text: r.on_surface,
      },
      properties: { color_scheme: state.active.scheme },
    });
  } catch {
    // theme.update can fail in forks that manage their own UI theme.
  }
}

/* ------------------------------------------------------------- reconcile */

async function reconcile(broadcast = true) {
  const active = computeActive();
  const changed = JSON.stringify(active) !== JSON.stringify(state.active);
  state.active = active;
  if (changed) await browser.storage.local.set({ activePalette: active });
  await applyBrowserTheme();
  if (broadcast) refreshAllSoon();
}

let reconcileTimer = null;
function reconcileSoon() {
  clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(() => ready.then(() => reconcile(true)), 50);
}

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  let dirty = false;
  if ("settings" in changes) {
    state.settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
    dirty = true;
  }
  if ("rules" in changes) {
    state.rules = Array.isArray(changes.rules.newValue) ? changes.rules.newValue : [];
    dirty = true;
  }
  if ("nativePalette" in changes) {
    state.nativePalette = changes.nativePalette.newValue || null;
    dirty = true;
  }
  if ("manualPalette" in changes) {
    state.manualPalette = changes.manualPalette.newValue || null;
    dirty = true;
  }
  if (dirty) reconcileSoon();
});

/* --------------------------------------------------------- native host */

let port = null;
let retryDelay = RETRY_MIN_MS;
let retryTimer = null;
let lastStatusKey = "";
let lastLoggedError = "";

function setNativeStatus(status, error = null) {
  const key = status + "|" + (error || "");
  if (key === lastStatusKey) return;
  lastStatusKey = key;
  browser.storage.local
    .set({ nativeStatus: { state: status, error, changedAt: Date.now() } })
    .catch(() => {});
}

function onNativeDown(error) {
  const message = error || "Native host exited";
  setNativeStatus("down", message);
  if (message !== lastLoggedError) {
    lastLoggedError = message;
    console.info("[noctalia] native host unavailable:", message);
  }
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connectNative, retryDelay);
  retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
}

function onNativeMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  retryDelay = RETRY_MIN_MS;
  lastLoggedError = "";
  if (msg.type === "palette" && msg.roles) {
    setNativeStatus("connected");
    browser.storage.local
      .set({
        nativePalette: {
          roles: completeRoles(msg.roles),
          source: msg.source || null,
          missing: Array.isArray(msg.missing) ? msg.missing : [],
          receivedAt: Date.now(),
        },
      })
      .catch(() => {});
  } else if (msg.type === "error") {
    // The host is running but could not read or parse its source file.
    setNativeStatus("connected", String(msg.message || "Host reported an error"));
  }
}

function connectNative() {
  clearTimeout(retryTimer);
  retryTimer = null;
  if (port) return;
  let p;
  try {
    p = browser.runtime.connectNative(HOST_NAME);
  } catch (e) {
    onNativeDown(e && e.message);
    return;
  }
  port = p;
  setNativeStatus("connecting");
  p.onMessage.addListener(onNativeMessage);
  p.onDisconnect.addListener(() => {
    const error =
      (p.error && p.error.message) ||
      (browser.runtime.lastError && browser.runtime.lastError.message) ||
      null;
    if (port === p) port = null;
    onNativeDown(error);
  });
  try {
    p.postMessage({ type: "hello", version: browser.runtime.getManifest().version });
  } catch {
    // The disconnect handler deals with it.
  }
}

// An event page can be suspended while the host is down, and timers do not
// survive that, so an alarm brings it back once a minute.
browser.alarms.create(RETRY_ALARM, { periodInMinutes: 1 });
browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RETRY_ALARM && !port) ready.then(connectNative);
});

/* -------------------------------------------------------- UI messages */

async function setManualPalette(text, label) {
  await ready;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: "Invalid JSON: " + e.message };
  }
  const flat = {};
  flattenColors(parsed, "", flat);
  const found = rolesFromFlat(flat);
  if (!Object.keys(found).length) {
    return {
      ok: false,
      error: "No usable colors found. Use keys such as primary, on_primary, surface, on_surface, outline_variant with hex values.",
    };
  }
  await saveManual({ roles: completeRoles(found), label: label || "Pasted JSON", rawText: text });
  return { ok: true };
}

async function saveManual(manual) {
  state.manualPalette = { ...manual, updatedAt: Date.now() };
  state.settings = { ...state.settings, paletteMode: "manual" };
  await browser.storage.local.set({ manualPalette: state.manualPalette, settings: state.settings });
}

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg.type !== "string") return undefined;
  switch (msg.type) {
    case "frame-ready":
      return handleFrameReady(msg, sender);
    case "engine-css":
      return handleEngineCss(msg, sender);
    case "engine-reset":
      return handleEngineReset(msg, sender);
    case "set-manual-palette":
      return setManualPalette(String(msg.text || ""), "Pasted JSON");
    case "diagnostics":
      return loadCss().then(() => ({
        version: browser.runtime.getManifest().version,
        mode: state.settings.mode,
        enabled: state.settings.enabled,
        cssOk: !!(css.base && css.light && css.full),
      }));
    case "get-samples":
      return Promise.resolve(SAMPLES.map(({ id, label, roles }) => ({ id, label, roles })));
    case "use-sample": {
      const sample = SAMPLES.find((s) => s.id === msg.id);
      if (!sample) return Promise.resolve({ ok: false, error: "Unknown sample" });
      return ready
        .then(() => saveManual({ roles: completeRoles(sample.roles), label: "Sample: " + sample.label, rawText: JSON.stringify(sample.roles, null, 2) }))
        .then(() => ({ ok: true }));
    }
    case "use-auto":
      return ready.then(() => patchSettings({ paletteMode: "auto" })).then(() => ({ ok: true }));
    case "native-refresh":
      retryDelay = RETRY_MIN_MS;
      if (port) {
        try {
          port.postMessage({ type: "refresh" });
        } catch {
          // The disconnect handler deals with it.
        }
      } else {
        connectNative();
      }
      return Promise.resolve({ ok: true });
    default:
      return undefined;
  }
});

/* ------------------------------------------------------------------ init */

async function init() {
  const stored = await browser.storage.local.get(["settings", "rules", "nativePalette", "manualPalette"]);
  state.settings = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  if (!Array.isArray(state.settings.disabledHosts)) state.settings.disabledHosts = [];
  state.rules = Array.isArray(stored.rules) ? stored.rules : [];
  state.nativePalette = stored.nativePalette || null;
  state.manualPalette = stored.manualPalette || null;

  try {
    const { injected: saved } = await browser.storage.session.get("injected");
    for (const [k, v] of Object.entries(saved || {})) injected.set(k, v);
  } catch {
    // storage.session is missing in old builds; injected sheets are then tracked per wake only.
  }

  await reconcile(false);
  connectNative();
}

const ready = init();
browser.runtime.onStartup.addListener(() => {
  ready.then(() => reconcile(false));
});
