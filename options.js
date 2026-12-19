"use strict";

const $ = (id) => document.getElementById(id);
const send = (message) => browser.runtime.sendMessage(message);

const VARIABLES = [
  ["--noct-bg", "Page background"],
  ["--noct-surface", "Inputs, panels, cards"],
  ["--noct-surface-alt", "Raised or hovered surfaces"],
  ["--noct-fg", "Main text"],
  ["--noct-fg-muted", "Secondary text"],
  ["--noct-primary", "Accent color"],
  ["--noct-on-primary", "Text on the primary color"],
  ["--noct-secondary", "Second accent"],
  ["--noct-on-secondary", "Text on the secondary color"],
  ["--noct-tertiary", "Third accent"],
  ["--noct-error", "Errors and warnings"],
  ["--noct-border", "Subtle borders"],
  ["--noct-border-strong", "Strong borders, scrollbar thumb"],
  ["--noct-link", "Links"],
  ["--noct-link-visited", "Visited links"],
  ["--noct-selection-bg", "Selected text background"],
  ["--noct-selection-fg", "Selected text color"],
];
const SWATCHES = ["--noct-bg", "--noct-surface", "--noct-fg", "--noct-fg-muted", "--noct-primary", "--noct-on-primary", "--noct-secondary", "--noct-border"];

const RULE_TEMPLATE = `/* Example: recolor the main content area */
main, article {
  background: var(--noct-surface) !important;
  color: var(--noct-fg) !important;
}
`;

function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...kids);
  return node;
}

function setMessage(node, text, isError = false) {
  node.textContent = text;
  node.classList.toggle("error", isError);
}

/* ------------------------------------------------------------- palette */

let activeVars = {};

function renderVariables() {
  const body = document.querySelector("#vars tbody");
  body.replaceChildren(
    ...VARIABLES.map(([name, use]) =>
      el(
        "tr",
        {},
        el("td", { textContent: name }),
        el("td", {}, el("span", { class: "chip", style: `background:var(${name})`, title: activeVars[name] || "" })),
        el("td", { textContent: use })
      )
    )
  );
}

async function renderPalette() {
  const { activePalette, nativeStatus } = await browser.storage.local.get(["activePalette", "nativeStatus"]);
  if (activePalette) {
    activeVars = activePalette.vars;
    for (const [name, value] of Object.entries(activeVars)) {
      document.documentElement.style.setProperty(name, value);
    }
    $("swatches").replaceChildren(
      ...SWATCHES.map((name) => {
        const chip = el("div", { class: "swatch", title: `${name}  ${activeVars[name]}` });
        chip.style.background = activeVars[name];
        return chip;
      })
    );
    const when = activePalette.updatedAt ? new Date(activePalette.updatedAt).toLocaleString() : "";
    $("source").textContent =
      activePalette.origin === "native"
        ? `Using the Noctalia palette from ${activePalette.sourceText}${when ? ", loaded " + when : ""}`
        : `Using ${activePalette.sourceText}`;
  }
  const n = nativeStatus || { state: "connecting", error: null };
  let text = "Connecting to the native host";
  if (n.state === "connected") text = n.error ? "Native host error: " + n.error : "Native host connected";
  if (n.state === "down") text = "Native host not running" + (n.error ? ": " + n.error : "");
  $("native").textContent = text;
  renderVariables();
}

async function initPaletteControls() {
  const samples = await send({ type: "get-samples" });
  $("sample-select").replaceChildren(...samples.map((s) => el("option", { value: s.id, textContent: s.label })));

  const { manualPalette } = await browser.storage.local.get("manualPalette");
  if (manualPalette && manualPalette.rawText) $("palette-json").value = manualPalette.rawText;

  $("apply-json").addEventListener("click", async () => {
    const res = await send({ type: "set-manual-palette", text: $("palette-json").value });
    setMessage($("palette-msg"), res.ok ? "Applied. Click Use Noctalia palette to go back." : res.error, !res.ok);
  });
  $("apply-sample").addEventListener("click", async () => {
    const res = await send({ type: "use-sample", id: $("sample-select").value });
    if (res.ok) {
      const { manualPalette: m } = await browser.storage.local.get("manualPalette");
      if (m && m.rawText) $("palette-json").value = m.rawText;
    }
    setMessage($("palette-msg"), res.ok ? "Sample applied." : res.error, !res.ok);
  });
  $("use-auto").addEventListener("click", async () => {
    await send({ type: "use-auto" });
    setMessage($("palette-msg"), "Using the Noctalia palette.");
  });
  $("reconnect").addEventListener("click", async () => {
    await send({ type: "native-refresh" });
    setMessage($("palette-msg"), "Asked the native host for the current palette.");
  });
}

/* --------------------------------------------------------------- rules */

function updateEmptyState() {
  $("rules-empty").hidden = $("rules").children.length > 0;
}

function ruleCard(rule, isNew) {
  let saved = !isNew;
  const enabled = el("input", { type: "checkbox", checked: rule.enabled !== false });
  const pattern = el("input", { type: "text", value: rule.pattern || "", placeholder: "example.com, *.example.org", spellcheck: false, "aria-label": "Domain pattern" });
  const origin = el(
    "select",
    { "aria-label": "Injection origin" },
    el("option", { value: "author", textContent: "Author (like Stylus)" }),
    el("option", { value: "user", textContent: "User (beats page !important)" })
  );
  origin.value = rule.origin === "user" ? "user" : "author";
  const css = el("textarea", { class: "css", rows: 8, spellcheck: false, value: rule.css || "", "aria-label": "CSS" });
  const msg = el("p", { class: "msg", role: "status" });

  const card = el("div", { class: "rule" });

  async function save() {
    const value = pattern.value.trim();
    if (!value) return setMessage(msg, "Enter a domain pattern.", true);
    if (!/^[\w.*,\s-]+$/.test(value)) return setMessage(msg, "Patterns use letters, digits, dots, dashes, * and commas.", true);
    const next = { id: rule.id, pattern: value, css: css.value, enabled: enabled.checked, origin: origin.value, updatedAt: Date.now() };
    const { rules = [] } = await browser.storage.local.get("rules");
    const i = rules.findIndex((r) => r.id === next.id);
    if (i >= 0) rules[i] = next;
    else rules.unshift(next);
    await browser.storage.local.set({ rules });
    saved = true;
    setMessage(msg, "Saved.");
  }

  async function remove() {
    if (saved) {
      const { rules = [] } = await browser.storage.local.get("rules");
      await browser.storage.local.set({ rules: rules.filter((r) => r.id !== rule.id) });
    }
    card.remove();
    updateEmptyState();
  }

  enabled.addEventListener("change", () => {
    if (saved) save();
  });
  for (const field of [pattern, css, origin]) {
    field.addEventListener("input", () => setMessage(msg, "Unsaved changes."));
  }

  card.append(
    el("div", { class: "rule-head" }, el("label", {}, enabled, "On"), pattern, origin),
    css,
    el(
      "div",
      { class: "rule-foot" },
      el("button", { type: "button", class: "primary", textContent: "Save rule", onclick: save }),
      el("button", { type: "button", class: "danger", textContent: "Delete", onclick: remove }),
      msg
    )
  );
  if (isNew) setMessage(msg, "Not saved yet.");
  return card;
}

function addRule(prefill = {}) {
  const rule = { id: crypto.randomUUID(), pattern: "", css: RULE_TEMPLATE, enabled: true, origin: "author", ...prefill };
  $("rules").prepend(ruleCard(rule, true));
  updateEmptyState();
}

async function renderRules() {
  const { rules = [] } = await browser.storage.local.get("rules");
  $("rules").replaceChildren(...rules.map((r) => ruleCard(r, false)));
  updateEmptyState();
}

/* ------------------------------------------------------------- general */

const SETTING_DEFAULTS = { enabled: true, mode: "full", themeBrowserUI: false, paletteMode: "auto", disabledHosts: [], siteModes: {} };

async function getSettings() {
  const { settings } = await browser.storage.local.get("settings");
  return { ...SETTING_DEFAULTS, ...(settings || {}) };
}

async function patchSettings(patch) {
  await browser.storage.local.set({ settings: { ...(await getSettings()), ...patch } });
}

async function renderGeneral() {
  const s = await getSettings();
  $("opt-enabled").checked = s.enabled;
  $("opt-ui").checked = s.themeBrowserUI;
  $("opt-mode").value = s.mode;
  const list = $("disabled-hosts");
  const entries = { ...s.siteModes };
  for (const h of s.disabledHosts) entries[h] = "off";
  const hosts = Object.keys(entries).sort();
  if (!hosts.length) {
    list.replaceChildren(el("p", { class: "meta", textContent: "None. Every site follows the mode above." }));
  } else {
    list.replaceChildren(
      ...hosts.map((host) =>
        el(
          "div",
          { class: "host-row" },
          el("span", { textContent: `${host}: ${entries[host]}` }),
          el("button", {
            type: "button",
            textContent: "Remove",
            onclick: async () => {
              const cur = await getSettings();
              const siteModes = { ...cur.siteModes };
              delete siteModes[host];
              await patchSettings({ siteModes, disabledHosts: cur.disabledHosts.filter((h) => h !== host) });
              renderGeneral();
            },
          })
        )
      )
    );
  }
  try {
    const d = await send({ type: "diagnostics" });
    $("diag").textContent =
      `Version ${d.version}.` + (d.cssOk ? "" : " Theme files are missing: themes/base.css, light.css and full.css must be in the add-on folder.");
    $("diag").classList.toggle("error", !d.cssOk);
  } catch {
    $("diag").textContent = "The background script did not answer.";
    $("diag").classList.add("error");
  }
}

function initGeneralControls() {
  $("opt-enabled").addEventListener("change", (e) => patchSettings({ enabled: e.target.checked }));
  $("opt-ui").addEventListener("change", (e) => patchSettings({ themeBrowserUI: e.target.checked }));
  $("opt-mode").addEventListener("change", (e) => patchSettings({ mode: e.target.value }));
  $("host-add").addEventListener("click", async () => {
    const host = $("host-input").value.trim().toLowerCase();
    if (!/^(\*\.)?[a-z0-9.-]+$/.test(host)) return;
    const s = await getSettings();
    if (host.startsWith("*.")) {
      // a whole-site entry can only switch theming off
      if ($("host-mode").value === "off" && !s.disabledHosts.includes(host)) await patchSettings({ disabledHosts: [...s.disabledHosts, host] });
    } else {
      await patchSettings({
        siteModes: { ...s.siteModes, [host]: $("host-mode").value },
        disabledHosts: s.disabledHosts.filter((h) => h !== host),
      });
    }
    $("host-input").value = "";
    renderGeneral();
  });
}

/* ---------------------------------------------------------------- init */

(async () => {
  initGeneralControls();
  await renderGeneral();
  await renderPalette();
  await initPaletteControls();
  await renderRules();
  $("add-rule").addEventListener("click", () => addRule());

  const m = /^#add=(.*)$/.exec(location.hash);
  if (m) {
    addRule({ pattern: decodeURIComponent(m[1]) });
    history.replaceState(null, "", location.pathname);
  }

  // Only the palette area follows storage changes; rule cards are left alone so edits are not lost.
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if ("activePalette" in changes || "nativeStatus" in changes) renderPalette();
    if ("settings" in changes) renderGeneral();
  });
})();
