"use strict";

/*
 * Runs in every frame at document_start.
 *
 * 1. Announces the document to the background script, which injects the
 *    variable sheet and answers with an engine config (or null).
 * 2. When there is a config, runs the recolor engine: it reads each element's
 *    computed colors, maps them onto the palette, and tags the element with a
 *    data-noct-* attribute. The rules for those attributes are sent to the
 *    background script, which injects them as a user-origin stylesheet. User
 *    origin means they beat page rules, including page !important, and page CSP
 *    cannot block them.
 */
(() => {
  const docId =
    (self.crypto && crypto.randomUUID && crypto.randomUUID()) ||
    String(Date.now()) + Math.random().toString(16).slice(2);
  const root = document.documentElement;
  let engine = null;

  const markReady = () => root.setAttribute("data-noct-ready", "");

  async function announce() {
    let res = null;
    try {
      res = await browser.runtime.sendMessage({ type: "frame-ready", docId });
    } catch {
      return;
    }
    let cfg = res && res.engine;
    // Ad slots and tracking frames are not worth the work.
    if (cfg && window !== window.top && (window.innerWidth < 120 || window.innerHeight < 40)) cfg = null;
    if (!cfg) {
      if (engine) {
        engine.stop();
        engine = null;
      }
      markReady();
      return;
    }
    if (engine && engine.version === cfg.version) return;
    if (engine) engine.stop();
    engine = createEngine(cfg);
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg) return undefined;
    if (msg.type === "noctalia-refresh") announce();
    if (msg.type === "engine-status") {
      return Promise.resolve({
        running: !!engine,
        ready: root.hasAttribute("data-noct-ready"),
        tagged: document.querySelectorAll("[data-noct-bg],[data-noct-fg],[data-noct-bd]").length,
        stats: engine ? engine.stats() : null,
      });
    }
    return undefined;
  });
  announce();

  /* ================================================================ engine */

  function createEngine(cfg) {
    const SAT = 0.22; // chroma at or above this counts as a "colored" color
    const MAX_ELEMENTS = 60000;
    const ATTRS = ["data-noct-bg", "data-noct-fg", "data-noct-bd", "data-noct-fl", "data-noct-st", "data-noct-gi"];
    const ATTR_SELECTOR = ATTRS.map((a) => `[${a}]`).join(",");
    const SKIP = new Set([
      "HEAD", "SCRIPT", "STYLE", "LINK", "META", "TITLE", "NOSCRIPT", "TEMPLATE", "BASE",
      "IMG", "VIDEO", "AUDIO", "CANVAS", "PICTURE", "SOURCE", "TRACK", "IFRAME", "OBJECT",
      "EMBED", "BR", "WBR", "AREA", "MAP", "DATALIST",
    ]);
    const NO_BG_INPUT = /^(checkbox|radio|range|color|file|image|hidden)$/;

    /* ---- color math ---- */
    const R = Math.round;
    const lin = (v) => {
      v /= 255;
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
    const lstar = (y) => (y <= 216 / 24389 ? (y * 24389) / 27 : 116 * Math.cbrt(y) - 16);
    const contrast = (a, b) => {
      const y1 = lum(a);
      const y2 = lum(b);
      return (Math.max(y1, y2) + 0.05) / (Math.min(y1, y2) + 0.05);
    };
    // Hue in degrees, 0-360.
    function hue(c) {
      const r = c.r / 255, g = c.g / 255, b = c.b / 255;
      const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
      if (!d) return 0;
      let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h *= 60;
      return h < 0 ? h + 360 : h;
    }
    // Cyan through blue to violet: the range sites use for brand and link colors.
    const isAccentHue = (c) => {
      const h = hue(c);
      return h >= 185 && h <= 295;
    };
    const chroma = (c) => (Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b)) / 255;
    const mix = (a, b, t) => ({ r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t, a: 1 });
    const opaque = (c) => ({ r: c.r, g: c.g, b: c.b, a: 1 });
    const over = (src, dst) => (src.a >= 1 ? opaque(src) : mix(dst, src, src.a));
    const css = (c) =>
      c.a !== undefined && c.a < 1
        ? `rgba(${R(c.r)}, ${R(c.g)}, ${R(c.b)}, ${+c.a.toFixed(3)})`
        : `rgb(${R(c.r)}, ${R(c.g)}, ${R(c.b)})`;
    const key = (c) => `${R(c.r)},${R(c.g)},${R(c.b)}${c.a !== undefined && c.a < 1 ? "," + +c.a.toFixed(2) : ""}`;

    function parseColor(s) {
      if (!s) return null;
      let m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i.exec(s);
      if (m) {
        let a = 1;
        if (m[4] !== undefined) a = m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
        return { r: +m[1], g: +m[2], b: +m[3], a };
      }
      m = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i.exec(s);
      if (m) {
        let a = 1;
        if (m[4] !== undefined) a = m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
        return { r: +m[1] * 255, g: +m[2] * 255, b: +m[3] * 255, a };
      }
      return null;
    }
    const hex = (h) => ({
      r: parseInt(h.slice(1, 3), 16),
      g: parseInt(h.slice(3, 5), 16),
      b: parseInt(h.slice(5, 7), 16),
      a: 1,
    });

    /* ---- palette ---- */
    const P = {
      bg: hex(cfg.bg),
      surface: hex(cfg.surface),
      surfaceAlt: hex(cfg.surfaceAlt),
      border: hex(cfg.border),
      borderStrong: hex(cfg.borderStrong),
      fg: hex(cfg.fg),
      fgMuted: hex(cfg.fgMuted),
      primary: hex(cfg.primary),
    };
    P.ramp = [P.bg, P.surface, P.surfaceAlt, P.border]; // page, panel, raised panel, distinct panel
    P.lightest = lum(P.bg) >= lum(P.fg) ? P.bg : P.fg;
    P.darkest = lum(P.bg) >= lum(P.fg) ? P.fg : P.bg;

    /* ---- per-page state ---- */
    let page = { rgb: { r: 255, g: 255, b: 255, a: 1 }, L: 100 };
    let defaultInfo = null;
    let infos = new WeakMap();
    let alive = true;
    let firstDone = false;
    const buckets = { bg: new Map(), fg: new Map(), bd: new Map(), fl: new Map(), st: new Map(), gi: new Map() };
    // Ids carry a per-engine prefix so rules left over from an earlier palette can never match.
    const gen = Math.random().toString(36).slice(2, 6);
    const stats = { elements: 0, ms: 0, passes: 0, rules: 0 };
    let lastFlush = 0;
    let sheetCount = -1;
    let pending = [];
    let jobs = [];
    let cur = null;
    let pumping = false;
    let fullTimer = null;
    let incTimer = null;
    const addedRoots = new Set();
    const dirtyEls = new Set();
    let dirtyBurst = 0;
    let dirtyBurstReset = 0;

    /* ---- mapping ---- */
    function mapBg(c) {
      if (chroma(c) >= SAT) {
        // blue-ish brand colors follow the palette accent, other saturated colors keep their meaning
        return c.a >= 0.95 && isAccentHue(c) ? opaque(P.primary) : c;
      }
      if (c.a < 0.95) {
        // translucent overlay: keep it translucent, pick the palette end by lightness
        const base = lum(c) > 0.35 ? P.lightest : P.darkest;
        return { r: base.r, g: base.g, b: base.b, a: c.a };
      }
      const delta = Math.abs(lstar(lum(c)) - page.L);
      const level = delta < 2.5 ? 0 : delta < 8 ? 1 : delta < 16 ? 2 : 3;
      return opaque(P.ramp[level]);
    }

    function ensureContrast(c, bg, min) {
      if (contrast(c, bg) >= min) return c;
      for (let t = 0.15; t <= 1.0001; t += 0.15) {
        const n = mix(c, P.fg, t);
        if (contrast(n, bg) >= min) return n;
      }
      return contrast(P.fg, bg) >= contrast(P.bg, bg) ? P.fg : P.bg;
    }

    function mapText(c, bo, bm) {
      const eff = over(c, bo);
      const sat = chroma(eff) >= SAT;
      let out;
      const unchanged = Math.abs(bo.r - bm.r) + Math.abs(bo.g - bm.g) + Math.abs(bo.b - bm.b) < 6;
      if (unchanged && contrast(eff, bm) >= 4.5) return eff; // e.g. white text on a kept red button
      if (sat) out = isAccentHue(eff) ? P.primary : eff;
      else {
        const cr = contrast(eff, bo);
        if (cr >= 7) out = P.fg;
        else if (cr >= 3.2) out = mix(P.fgMuted, P.fg, (cr - 3.2) / 3.8);
        else out = mix(bm, P.fgMuted, 0.55);
      }
      return ensureContrast(out, bm, sat ? 4.5 : 3.5);
    }

    function mapBorder(c, bo) {
      const eff = over(c, bo);
      if (chroma(eff) >= SAT) return eff;
      return contrast(eff, bo) >= 4 ? P.borderStrong : P.border;
    }

    // Recolors every color stop of a gradient and keeps its alpha, so fades to transparent stay fades.
    function rewriteGradient(img) {
      let changed = false;
      const out = img.replace(/rgba?\([^)]*\)/g, (tok) => {
        const c = parseColor(tok);
        if (!c) return tok;
        const m = mapBg(c);
        if (m !== c) changed = true;
        return m === c ? tok : css({ r: m.r, g: m.g, b: m.b, a: c.a });
      });
      return changed ? out : null;
    }

    /* ---- rule buckets ---- */
    function bucket(kind, k, decl) {
      const map = buckets[kind];
      let id = map.get(k);
      if (id === undefined) {
        id = gen + map.size;
        map.set(k, id);
        stats.rules++;
        const sel = `[data-noct-${kind}="${id}"]`;
        pending.push(`${sel}${sel}{${decl}}`);
      }
      return id;
    }

    function flush() {
      if (!pending.length) return;
      const text = pending.join("\n");
      pending = [];
      browser.runtime.sendMessage({ type: "engine-css", docId, css: text }).catch(() => {});
    }

    /* ---- page detection ---- */
    function detectPage() {
      let base = null;
      for (const el of [document.body, root]) {
        if (!el) continue;
        const c = parseColor(getComputedStyle(el).backgroundColor);
        // the canvas fallback rule in base.css paints html with the palette background; ignore it
        if (c && c.a >= 0.95 && !(R(c.r) === R(P.bg.r) && R(c.g) === R(P.bg.g) && R(c.b) === R(P.bg.b))) {
          base = opaque(c);
          break;
        }
      }
      if (!base) {
        const dark = getComputedStyle(root).colorScheme === "dark";
        base = dark ? { r: 28, g: 27, b: 34, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
      }
      page = { rgb: base, L: lstar(lum(base)) };
      defaultInfo = { bo: base, bm: P.bg, orig: null, mapped: null };
    }

    /* ---- one element ---- */
    function parentInfo(el) {
      let p = el.parentElement;
      while (p) {
        const i = infos.get(p);
        if (i) return i;
        p = p.parentElement;
      }
      return defaultInfo;
    }

    // Returns true when the element's subtree should be skipped.
    function processElement(el) {
      const upper = el.tagName.toUpperCase();
      if (SKIP.has(upper)) return true;
      if (el.hasAttributes()) for (const a of ATTRS) if (el.hasAttribute(a)) el.removeAttribute(a);

      const cs = getComputedStyle(el);
      if (cs.display === "none") return true;

      const pInfo = parentInfo(el);
      const isSvgInner = el instanceof SVGElement && upper !== "SVG";
      let bo = pInfo.bo;
      let bm = pInfo.bm;

      /* background */
      const inputType = upper === "INPUT" ? el.type || "" : "";
      const paintsBg = !isSvgInner && !NO_BG_INPUT.test(inputType) && upper !== "PROGRESS" && upper !== "METER";
      let ownBgSaturatedKept = false;
      if (paintsBg) {
        const bg = parseColor(cs.backgroundColor);
        const img = cs.backgroundImage;
        if (img !== "none" && img.includes("gradient(") && !img.includes("url(")) {
          const g = rewriteGradient(img);
          if (g) el.setAttribute("data-noct-gi", bucket("gi", img, `background-image:${g} !important;`));
        }
        const isCanvasFallback =
          el === root && bg && R(bg.r) === R(P.bg.r) && R(bg.g) === R(P.bg.g) && R(bg.b) === R(P.bg.b);
        if (bg && bg.a > 0 && !isCanvasFallback) {
          const mapped = mapBg(bg);
          if (mapped !== bg) {
            el.setAttribute("data-noct-bg", bucket("bg", key(bg), `background-color:${css(mapped)} !important;`));
          } else if (bg.a >= 0.95) {
            ownBgSaturatedKept = true;
          }
          bo = over(bg, pInfo.bo);
          bm = over(mapped, pInfo.bm);
        }
      }

      /* text color */
      const colorStr = cs.color;
      let origStr = pInfo.orig;
      let mappedStr = pInfo.mapped;
      // Only a color equal to the parent's mapped color is treated as inherited. A color equal to the
      // parent's original color may be a declaration of the child's own (header a { color: #fff }).
      let inherits = colorStr === pInfo.mapped;
      if (inherits && pInfo.mapped && (ownBgSaturatedKept || bm !== pInfo.bm)) {
        // inherited text now sits on a different background; make sure it is readable
        const curText = parseColor(pInfo.mapped);
        if (curText && contrast(curText, bm) < 3.5) inherits = false;
      }
      const txt = parseColor(inherits && pInfo.orig ? pInfo.orig : colorStr);
      if (!inherits && txt && txt.a > 0) {
        let out;
        const eff = over(txt, bo);
        const isLink = upper === "A" && el.hasAttribute("href") && chroma(eff) >= SAT && !ownBgSaturatedKept;
        if (isLink) out = ensureContrast(P.primary, bm, 4.5);
        else out = mapText(txt, bo, bm);
        const id = bucket("fg", `${key(txt)}|${key(bo)}|${key(bm)}|${isLink ? "L" : ""}`, `color:${css(out)} !important;`);
        el.setAttribute("data-noct-fg", id);
        origStr = colorStr;
        mappedStr = css(out);
      } else if (!inherits) {
        origStr = colorStr;
        mappedStr = colorStr;
      }

      /* borders */
      if (!isSvgInner) {
        let decl = "";
        let k = "";
        for (const side of ["Top", "Right", "Bottom", "Left"]) {
          const w = parseFloat(cs["border" + side + "Width"]);
          const st = cs["border" + side + "Style"];
          if (!(w > 0) || st === "none" || st === "hidden") continue;
          const c = parseColor(cs["border" + side + "Color"]);
          if (!c || c.a === 0) continue;
          const m = mapBorder(c, bo);
          decl += `border-${side.toLowerCase()}-color:${css(m)} !important;`;
          k += `${side[0]}${key(c)}|`;
        }
        if (decl) el.setAttribute("data-noct-bd", bucket("bd", k + key(bo), decl));
      }

      /* svg fill and stroke */
      if (isSvgInner) {
        for (const [prop, kind] of [["fill", "fl"], ["stroke", "st"]]) {
          const v = cs[prop];
          if (v === pInfo.mapped) continue; // currentColor that already carries the mapped text color
          const c = parseColor(v);
          if (!c || c.a === 0) continue;
          const out = mapText(c, bo, bm);
          el.setAttribute(`data-noct-${kind}`, bucket(kind, `${key(c)}|${key(bo)}|${key(bm)}`, `${prop}:${css(out)} !important;`));
        }
      }

      infos.set(el, { bo, bm, orig: origStr, mapped: mappedStr });
      return false;
    }

    function safeProcess(el) {
      try {
        return processElement(el);
      } catch {
        return false;
      }
    }

    function nextEl(el, top, skipKids) {
      if (!skipKids && el.firstElementChild) return el.firstElementChild;
      while (el && el !== top) {
        if (el.nextElementSibling) return el.nextElementSibling;
        el = el.parentElement;
      }
      return null;
    }

    /* ---- scheduler ---- */
    let processed = 0;
    function pump() {
      if (pumping) return;
      pumping = true;
      const run = () => {
        if (!alive) return;
        const t0 = performance.now();
        let n = 0;
        while ((++n & 15) !== 0 || performance.now() - t0 < 10) {
          if (!cur) {
            cur = jobs.shift();
            if (!cur) break;
            cur.el = cur.root;
          }
          const el = cur.el;
          let skip = false;
          if (processed < MAX_ELEMENTS && (cur.force || !infos.has(el))) {
            skip = safeProcess(el);
            processed++;
            stats.elements++;
          }
          cur.el = nextEl(el, cur.root, skip);
          if (!cur.el) {
            const done = cur.done;
            cur = null;
            if (done) done();
          }
        }
        stats.ms += performance.now() - t0;
        const idle = !cur && !jobs.length;
        // One message per ~120 ms instead of one per slice: each one costs an injected sheet.
        if (idle || performance.now() - lastFlush > 120) {
          flush();
          lastFlush = performance.now();
        }
        if (!idle) setTimeout(run, 0);
        else pumping = false;
      };
      run();
    }

    function startFull() {
      if (!alive) return;
      jobs = [];
      cur = null;
      processed = 0;
      stats.passes++;
      sheetCount = document.styleSheets.length;
      for (const el of document.querySelectorAll(ATTR_SELECTOR)) for (const a of ATTRS) el.removeAttribute(a);
      infos = new WeakMap();
      detectPage();
      jobs.push({ root, force: true, done: afterFull });
      pump();
    }

    function afterFull() {
      firstDone = true;
      markReady();
      try {
        collectStateRules();
      } catch {
        // stylesheets that cannot be read are skipped
      }
      flush();
      queueIncremental();
    }

    function scheduleFull(delay) {
      clearTimeout(fullTimer);
      fullTimer = setTimeout(startFull, delay);
    }

    function queueIncremental() {
      if (!firstDone) return;
      clearTimeout(incTimer);
      incTimer = setTimeout(() => {
        for (const el of dirtyEls) if (el.isConnected) jobs.push({ root: el, force: true });
        dirtyEls.clear();
        for (const el of addedRoots) if (el.isConnected) jobs.push({ root: el, force: false });
        addedRoots.clear();
        if (jobs.length || cur) pump();
      }, 60);
    }

    /* ---- hover, focus and other state rules from readable stylesheets ---- */
    const probe = document.createElement("span");
    function normColor(v) {
      if (!v || /currentcolor|inherit|initial|unset|var\(|transparent/i.test(v)) return null;
      probe.style.color = "";
      probe.style.color = v;
      if (!probe.style.color) return null;
      if (!probe.isConnected) {
        probe.style.display = "none";
        root.appendChild(probe);
      }
      return parseColor(getComputedStyle(probe).color);
    }

    function splitSelectors(sel) {
      const out = [];
      let depth = 0;
      let curSel = "";
      for (const ch of sel) {
        if (ch === "(" || ch === "[") depth++;
        else if (ch === ")" || ch === "]") depth--;
        if (ch === "," && depth === 0) {
          out.push(curSel);
          curSel = "";
        } else curSel += ch;
      }
      if (curSel.trim()) out.push(curSel);
      return out;
    }

    function collectStateRules() {
      const STATE = /:(hover|active|focus|focus-visible|focus-within)\b|\[aria-(selected|current|checked|pressed|expanded)/;
      const out = [];
      let scanned = 0;
      const walk = (rules) => {
        for (const r of rules) {
          if (++scanned > 30000 || out.length > 4000) return;
          if (r.type === 1) {
            const sel = r.selectorText;
            if (!sel || sel.includes("::") || !STATE.test(sel)) continue;
            let decl = "";
            const bg = normColor(r.style.backgroundColor);
            let mappedBg = null;
            if (bg && bg.a > 0) {
              mappedBg = mapBg(bg);
              if (mappedBg !== bg) decl += `background-color:${css(mappedBg)} !important;`;
            }
            const fg = normColor(r.style.color);
            if (fg && fg.a > 0) {
              const behindOrig = bg && bg.a >= 0.95 ? opaque(bg) : page.rgb;
              const behindMapped = mappedBg && mappedBg.a >= 0.95 ? mappedBg : P.bg;
              decl += `color:${css(mapText(fg, behindOrig, behindMapped))} !important;`;
            }
            if (decl) {
              const scoped = splitSelectors(sel).map((s) => s.trim() + ":not(#noct-x)").join(",");
              out.push(`${scoped}{${decl}}`);
            }
          } else if (r.cssRules) walk(r.cssRules);
        }
      };
      for (const sheet of document.styleSheets) {
        let rules = null;
        try {
          rules = sheet.cssRules;
        } catch {
          continue; // cross-origin sheet
        }
        if (rules) walk(rules);
      }
      if (out.length) pending.push(out.join("\n"));
    }

    /* ---- observers ---- */
    function watchLinks(node) {
      const links =
        node.tagName === "LINK" ? [node] : node.querySelectorAll ? [...node.querySelectorAll("link[rel~=stylesheet]")] : [];
      for (const l of links) {
        if (l.tagName === "LINK" && /stylesheet/i.test(l.rel) && !l.sheet) l.addEventListener("load", () => scheduleFull(350), { once: true });
      }
    }

    const mo = new MutationObserver((muts) => {
      const now = Date.now();
      for (const m of muts) {
        if (m.type === "childList") {
          for (const n of m.addedNodes) {
            if (n.nodeType !== 1) continue;
            watchLinks(n);
            if (firstDone) addedRoots.add(n);
          }
        } else if (m.type === "attributes" && firstDone) {
          if (now > dirtyBurstReset) {
            dirtyBurstReset = now + 1000;
            dirtyBurst = 0;
          }
          if (++dirtyBurst < 400) dirtyEls.add(m.target); // pages that toggle classes every frame are left alone
        }
      }
      queueIncremental();
    });
    mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    watchLinks(root);

    /* ---- start ---- */
    browser.runtime.sendMessage({ type: "engine-reset", docId }).catch(() => {}).then(() => {
      if (!alive) return;
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => scheduleFull(0), { once: true });
      } else scheduleFull(0);
      window.addEventListener(
        "load",
        () => {
          if (document.styleSheets.length !== sheetCount) scheduleFull(200); // a late stylesheet arrived
        },
        { once: true }
      );
    });
    setTimeout(markReady, 1800); // never keep the page hidden if something fails

    return {
      version: cfg.version,
      stats: () => ({ ...stats }),
      stop() {
        alive = false;
        mo.disconnect();
        clearTimeout(fullTimer);
        clearTimeout(incTimer);
        jobs = [];
        cur = null;
        for (const el of document.querySelectorAll(ATTR_SELECTOR)) for (const a of ATTRS) el.removeAttribute(a);
        if (probe.isConnected) probe.remove();
      },
    };
  }
})();
