# Noctalia Colors

Firefox/Zen extension plus a Python native messaging host. The host watches
`~/.config/gtk-4.0/noctalia.css`, and the extension injects the palette as `--noct-*` CSS variables.

## Install the host

    cd host
    ./install.sh

This copies `noctalia_host.py` and `noctalia_colors.json` to `~/.mozilla/native-messaging-hosts/`.
If the Zen Flatpak (`app.zen_browser.zen`) is installed it also grants the sandbox access to that
directory and to the Noctalia config files. Python 3 has to be on PATH for the browser.

Check the host without a browser:

    python3 ~/.mozilla/native-messaging-hosts/noctalia_host.py --print

## Load the extension

Open `about:debugging#/runtime/this-firefox` (or the same page in Zen), choose "Load Temporary Add-on...",
and select `manifest.json`. Reload tabs that were open before loading, or let the extension add its
content script to them.

## Modes

Full (default) reads the computed colors of every element and maps them onto the palette:
backgrounds by how far they sit from the page background, text by contrast, borders, gradients,
SVG icons and hover states. Blue-ish brand colors become the palette primary. Light recolors only
`html`, `body`, links and text inputs. Switch in the popup.

The popup has a switch for the current hostname and one for the whole site (`example.com` and every
subdomain). Each site can also have its own mode (Full, Light or Off) from the popup or the options page. Use Light or Off
for sites where Full is slow or looks wrong. The popup shows how many elements were checked and how long it took.

Load the add-on from `noctalia-colors.zip` (select the zip itself, not an unzipped folder). Flatpak browsers
can read a single chosen file but may not see the other files in a folder.

Firefox does not allow extensions on `about:` pages, addons.mozilla.org or the built-in PDF viewer,
so those stay unthemed.

## Install permanently

Release Firefox and Zen only keep an add-on across restarts if it is signed, or if signature checks are
off. Two ways:

1. Zen: open `about:config`, create the boolean `xpinstall.signatures.required` and set it to `false`
   (this turns off signature checks for every add-on). Then `about:addons`, the gear menu, Install Add-on
   From File, and pick `noctalia-colors-1.4.0.xpi`.
2. Any Firefox: submit `noctalia-colors-1.4.0.xpi` at addons.mozilla.org/developers as "On your own"
   (unlisted). Mozilla signs it automatically. Install the signed file from `about:addons`, Install
   Add-on From File. Bump `version` in `manifest.json` for every new upload.

## Change the source

Edit `SOURCE_MODE` at the top of `noctalia_host.py` (`gtk4`, `gtk3`, `json_file`, `json_latest`), then
reload the extension or click "Reconnect to native host" on the options page.
