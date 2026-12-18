#!/usr/bin/env bash
# Installs the native messaging host for Firefox (nixpkgs) and, if present,
# the Zen Browser Flatpak. Both read ~/.mozilla/native-messaging-hosts.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dest="$HOME/.mozilla/native-messaging-hosts"

command -v python3 >/dev/null || echo "warning: python3 is not on PATH; Firefox will not be able to start the host" >&2

mkdir -p "$dest"
install -m 755 "$here/noctalia_host.py" "$dest/noctalia_host.py"
install -m 644 "$here/noctalia_colors.json" "$dest/noctalia_colors.json"
echo "installed host and manifest in $dest"

zen="app.zen_browser.zen"
if command -v flatpak >/dev/null && flatpak info "$zen" >/dev/null 2>&1; then
  # The host runs inside the Flatpak sandbox, so the sandbox needs to see the
  # manifest directory and the palette files.
  flatpak override --user \
    --filesystem="$dest" \
    --filesystem=xdg-config/gtk-4.0:ro \
    --filesystem=xdg-config/gtk-3.0:ro \
    --filesystem=xdg-config/noctalia:ro \
    "$zen"
  echo "applied Flatpak overrides to $zen"
fi
