#!/usr/bin/env python3
"""Native messaging host for the Noctalia Colors Firefox extension.

Watches one palette source, resolves it into semantic color roles and sends
the result to Firefox as JSON (4-byte little-endian length prefix, UTF-8 body).
Standard library only.

Test from a terminal:  ./noctalia_host.py --print
"""

import json
import os
import re
import struct
import sys
import threading
import time
from pathlib import Path

# ----------------------------------------------------------------------------
# Configuration
# ----------------------------------------------------------------------------

# Which source to read:
#   "gtk4"        ~/.config/gtk-4.0/noctalia.css      (live, default)
#   "gtk3"        ~/.config/gtk-3.0/noctalia.css      (live)
#   "json_file"   JSON_FILE below
#   "json_latest" newest *.json in PALETTES_DIR
# The environment variable NOCTALIA_SOURCE_MODE overrides this for terminal tests.
SOURCE_MODE = os.environ.get("NOCTALIA_SOURCE_MODE", "gtk4")

HOME = Path(os.environ.get("HOME") or "/home/thedreamdev")
GTK4_CSS = HOME / ".config/gtk-4.0/noctalia.css"
GTK3_CSS = HOME / ".config/gtk-3.0/noctalia.css"
JSON_FILE = HOME / ".config/noctalia/colors.json"
PALETTES_DIR = HOME / ".config/noctalia/palettes"

PREFER_VARIANT = "dark"   # picked when a JSON file has both dark and light variants
POLL_SECONDS = 1.0        # how often st_mtime is checked
SETTLE_SECONDS = 0.15     # wait after a change so a half-written file is not read

# ----------------------------------------------------------------------------
# Roles, aliases and defaults
# ----------------------------------------------------------------------------

ROLE_ORDER = [
    "background", "on_background", "surface", "on_surface",
    "surface_variant", "on_surface_variant",
    "primary", "on_primary", "primary_container", "on_primary_container",
    "secondary", "on_secondary", "tertiary", "on_tertiary",
    "error", "on_error", "outline", "outline_variant",
]

# Names looked up for each role, in order. Material names come first, then
# libadwaita/GTK names, so a Material-style file and a libadwaita-style file both work.
ALIASES = {
    "background": ["background", "window_bg_color", "theme_bg_color", "bg"],
    "on_background": ["on_background", "window_fg_color", "theme_fg_color"],
    "surface": ["surface", "view_bg_color", "theme_base_color"],
    "on_surface": ["on_surface", "view_fg_color", "theme_text_color"],
    "surface_variant": ["surface_variant", "surface_container", "card_bg_color",
                        "headerbar_bg_color", "sidebar_bg_color"],
    "on_surface_variant": ["on_surface_variant", "card_fg_color",
                           "headerbar_fg_color", "sidebar_fg_color"],
    "primary": ["primary", "accent_bg_color", "accent_color", "theme_selected_bg_color"],
    "on_primary": ["on_primary", "accent_fg_color", "theme_selected_fg_color"],
    "primary_container": ["primary_container"],
    "on_primary_container": ["on_primary_container"],
    "secondary": ["secondary"],
    "on_secondary": ["on_secondary"],
    "tertiary": ["tertiary"],
    "on_tertiary": ["on_tertiary"],
    "error": ["error", "destructive_bg_color", "destructive_color", "error_color"],
    "on_error": ["on_error", "destructive_fg_color"],
    "outline": ["outline", "borders", "border_color", "border"],
    "outline_variant": ["outline_variant", "unfocused_borders"],
}

# Rose Pine, used only for roles that can be neither found nor derived.
DEFAULTS = {
    "surface": "#1f1d2e",
    "primary": "#c4a7e7",
    "error": "#eb6f92",
}


class PaletteError(Exception):
    pass


# ----------------------------------------------------------------------------
# Color math (colors are (r, g, b) tuples of 0-255 numbers)
# ----------------------------------------------------------------------------

HEX_RE = re.compile(r"^#([0-9a-fA-F]{3,8})$")
FUNC_RE = re.compile(r"^(rgba?|alpha|mix|shade|lighter|darker)\((.*)\)$", re.I | re.S)


def hex_to_rgba(text):
    """Returns ((r, g, b), alpha) or None."""
    m = HEX_RE.match(text.strip())
    if not m:
        return None
    h = m.group(1)
    if len(h) in (3, 4):
        h = "".join(c * 2 for c in h)
    if len(h) not in (6, 8):
        return None
    rgb = tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))
    alpha = int(h[6:8], 16) / 255 if len(h) == 8 else 1.0
    return rgb, alpha


def hex_to_rgb(text):
    parsed = hex_to_rgba(text)
    return parsed[0] if parsed else None


def rgb_to_hex(rgb):
    return "#%02x%02x%02x" % tuple(max(0, min(255, round(c))) for c in rgb)


def mix(a, b, t):
    """t is the weight of b: mix(a, b, 0) is a, mix(a, b, 1) is b."""
    return tuple(x + (y - x) * t for x, y in zip(a, b))


def luminance(rgb):
    def lin(v):
        c = v / 255
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = (lin(v) for v in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def readable_on(rgb):
    return (26, 26, 31) if luminance(rgb) > 0.45 else (245, 245, 247)


def split_args(text):
    args, depth, cur = [], 0, []
    for ch in text:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        if ch == "," and depth == 0:
            args.append("".join(cur).strip())
            cur = []
        else:
            cur.append(ch)
    if cur:
        args.append("".join(cur).strip())
    return args


def over(rgb, alpha, backdrop):
    """Blend a translucent color over the backdrop (opaque result)."""
    if alpha >= 1 or backdrop is None:
        return rgb
    return mix(backdrop, rgb, max(0.0, alpha))


def eval_color(expr, defs, backdrop=None, depth=0):
    """Resolve a GTK color expression to an opaque (r, g, b).

    Translucent colors (alpha(), rgba(), #rrggbbaa) are blended over backdrop,
    which is the window background, so a 15% border stays a dim border.
    Returns None if the expression is not understood.
    """
    if depth > 12 or expr is None:
        return None
    expr = expr.strip()
    nxt = depth + 1
    if expr.startswith("@"):
        return eval_color(defs.get(expr[1:]), defs, backdrop, nxt)
    parsed = hex_to_rgba(expr)
    if parsed:
        return over(parsed[0], parsed[1], backdrop)
    m = FUNC_RE.match(expr)
    if not m:
        return None
    fn, args = m.group(1).lower(), split_args(m.group(2))
    try:
        if fn in ("rgb", "rgba"):
            vals = [float(a[:-1]) * 2.55 if a.endswith("%") else float(a) for a in args[:3]]
            if len(vals) != 3:
                return None
            alpha = float(args[3]) if fn == "rgba" and len(args) > 3 else 1.0
            return over(tuple(vals), alpha, backdrop)
        if fn == "alpha":
            c = eval_color(args[0], defs, backdrop, nxt)
            return over(c, float(args[1]), backdrop) if c else None
        if fn == "mix":
            a = eval_color(args[0], defs, backdrop, nxt)
            b = eval_color(args[1], defs, backdrop, nxt)
            return mix(a, b, float(args[2])) if a and b else None
        if fn in ("shade", "lighter", "darker"):
            c = eval_color(args[0], defs, backdrop, nxt)
            if not c:
                return None
            f = {"lighter": 1.3, "darker": 0.7}.get(fn) or float(args[1])
            return mix(c, (255, 255, 255), min(1.0, f - 1)) if f >= 1 else mix(c, (0, 0, 0), 1 - f)
    except (ValueError, IndexError):
        return None
    return None


def norm_key(key):
    key = str(key)
    if re.match(r"^m[A-Z]", key):       # mPrimary -> Primary
        key = key[1:]
    key = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", key)
    return re.sub(r"[\s\-]+", "_", key).lower()


# ----------------------------------------------------------------------------
# Parsers: each returns {normalized_name: (r, g, b)}
# ----------------------------------------------------------------------------

def parse_gtk(text):
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    defs = {}
    for name, value in re.findall(r"@define-color\s+([\w\-]+)\s+([^;]+);", text):
        defs[name] = value.strip()
    backdrop = None
    for name in ("window_bg_color", "background", "theme_bg_color", "surface", "view_bg_color"):
        backdrop = eval_color(defs.get(name), defs)
        if backdrop:
            break
    out = {}
    for name, value in defs.items():
        rgb = eval_color(value, defs, backdrop)
        if rgb:
            out[norm_key(name)] = rgb
    return out


def parse_json(text):
    try:
        data = json.loads(text)
    except ValueError as e:
        raise PaletteError("Invalid JSON: %s" % e)
    out = {}

    def walk(node, key):
        if isinstance(node, str):
            rgb = eval_color(node, {})
            if rgb and key:
                out.setdefault(norm_key(key), rgb)
            return
        if not isinstance(node, dict):
            return
        variants = [k for k in node if k.lower() in ("dark", "light", "default")]
        if variants:
            for want in (PREFER_VARIANT, "default", "dark", "light"):
                hit = next((k for k in variants if k.lower() == want), None)
                if hit:
                    walk(node[hit], key)
                    return
        if key:
            for field in ("hex", "color", "value"):
                if isinstance(node.get(field), str):
                    walk(node[field], key)
                    return
        for k, v in node.items():
            walk(v, k)

    walk(data, "")
    return out


# ----------------------------------------------------------------------------
# Role resolution with fallbacks, so every role always has a value
# ----------------------------------------------------------------------------

def resolve_roles(raw):
    if not raw:
        raise PaletteError("No color definitions found in the source file")

    found = {}
    for role in ROLE_ORDER:
        for name in ALIASES[role]:
            if name in raw:
                found[role] = raw[name]
                break
    missing = [r for r in ROLE_ORDER if r not in found]

    c = dict(found)
    d = {k: hex_to_rgb(v) for k, v in DEFAULTS.items()}

    def need(role, make):
        if role not in c:
            c[role] = make()

    need("surface", lambda: c.get("background") or d["surface"])
    need("background", lambda: c["surface"])
    need("on_surface", lambda: c.get("on_background") or readable_on(c["surface"]))
    need("on_background", lambda: c["on_surface"])
    need("primary", lambda: d["primary"])
    need("on_primary", lambda: readable_on(c["primary"]))
    need("secondary", lambda: mix(c["primary"], c["on_surface"], 0.3))
    need("on_secondary", lambda: readable_on(c["secondary"]))
    need("tertiary", lambda: mix(c["primary"], c["secondary"], 0.5))
    need("on_tertiary", lambda: readable_on(c["tertiary"]))
    need("surface_variant", lambda: mix(c["surface"], c["on_surface"], 0.08))
    need("on_surface_variant", lambda: mix(c["on_surface"], c["surface"], 0.25))
    need("outline", lambda: mix(c["surface"], c["on_surface"], 0.5))
    need("outline_variant", lambda: mix(c["surface"], c["on_surface"], 0.2))
    need("primary_container", lambda: mix(c["surface"], c["primary"], 0.3))
    need("on_primary_container", lambda: readable_on(c["primary_container"]))
    need("error", lambda: d["error"])
    need("on_error", lambda: readable_on(c["error"]))

    return {r: rgb_to_hex(c[r]) for r in ROLE_ORDER}, missing


# ----------------------------------------------------------------------------
# Source handling
# ----------------------------------------------------------------------------

def source_path():
    if SOURCE_MODE == "gtk4":
        return GTK4_CSS
    if SOURCE_MODE == "gtk3":
        return GTK3_CSS
    if SOURCE_MODE == "json_file":
        return JSON_FILE
    if SOURCE_MODE == "json_latest":
        try:
            files = [p for p in PALETTES_DIR.glob("*.json") if p.is_file()]
        except OSError:
            files = []
        return max(files, key=lambda p: p.stat().st_mtime) if files else None
    raise PaletteError("Unknown SOURCE_MODE %r" % SOURCE_MODE)


def signature():
    """Cheap change detector: path, mtime and size of the current source file."""
    try:
        path = source_path()
        if path is None:
            return ("none", str(PALETTES_DIR))
        st = path.stat()
        return (str(path), st.st_mtime_ns, st.st_size)
    except (OSError, PaletteError) as e:
        return ("error", str(e))


def read_palette():
    path = source_path()
    if path is None:
        raise PaletteError("No JSON files in %s" % PALETTES_DIR)
    try:
        text = path.read_text(encoding="utf-8")
        mtime = path.stat().st_mtime
    except OSError as e:
        raise PaletteError("Cannot read %s: %s" % (path, e.strerror or e))
    raw = parse_gtk(text) if SOURCE_MODE in ("gtk4", "gtk3") else parse_json(text)
    roles, missing = resolve_roles(raw)
    return {
        "type": "palette",
        "version": 1,
        "source": {"mode": SOURCE_MODE, "path": str(path), "mtime": mtime},
        "roles": roles,
        "missing": missing,
        "sent_at": time.time(),
    }


# ----------------------------------------------------------------------------
# Native messaging protocol
# ----------------------------------------------------------------------------

_out_lock = threading.Lock()


def send(message):
    data = json.dumps(message, separators=(",", ":")).encode("utf-8")
    with _out_lock:
        sys.stdout.buffer.write(struct.pack("<I", len(data)))
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


def read_message():
    header = sys.stdin.buffer.read(4)
    if len(header) < 4:
        return None
    (length,) = struct.unpack("<I", header)
    body = sys.stdin.buffer.read(length)
    if len(body) < length:
        return None
    try:
        return json.loads(body.decode("utf-8"))
    except ValueError:
        return {}


def stdin_loop(force):
    while True:
        msg = read_message()
        if msg is None:            # Firefox closed the pipe
            os._exit(0)
        if isinstance(msg, dict) and msg.get("type") == "refresh":
            force.set()


def main():
    if "--print" in sys.argv:
        try:
            print(json.dumps(read_palette(), indent=2))
        except PaletteError as e:
            print("error: %s" % e, file=sys.stderr)
            return 1
        return 0

    force = threading.Event()
    threading.Thread(target=stdin_loop, args=(force,), daemon=True).start()

    last_sig = None
    last_key = None
    last_error = None
    while True:
        sig = signature()
        forced = force.is_set()
        if sig != last_sig or forced:
            force.clear()
            if sig != last_sig:
                time.sleep(SETTLE_SECONDS)
            try:
                payload = read_palette()
            except PaletteError as e:
                if str(e) != last_error:
                    send({"type": "error", "message": str(e)})
                    last_error = str(e)
            else:
                last_error = None
                key = json.dumps(payload["roles"], sort_keys=True)
                if forced or key != last_key:
                    send(payload)
                    last_key = key
            last_sig = sig
        force.wait(POLL_SECONDS)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (BrokenPipeError, KeyboardInterrupt):
        sys.exit(0)
