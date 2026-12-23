#!/usr/bin/env python3
"""Queen Bee camera page patcher.

Asks the local Wyze bridge which cameras it found, then rewrites the
Cameras grid in the dashboard's index.html with a live player per camera.
Stdlib only. Safe to re-run: the grid is regenerated every time, the
extra CSS is added once, and the unpatched page is backed up first.

Discovery order (first source that lists cameras wins):
  1. IDisposable fork API   http://localhost:5080/api/cameras
  2. mrlt8 upstream API     http://localhost:5000/api/cameras
  3. go2rtc API             http://localhost:1984/api/streams
The player and HLS URL templates follow whichever API answered, because
the forks do not serve their players from the same paths.

Exit codes: 0 patched, 2 no API answered, 3 APIs answered but no
cameras listed yet, 4 dashboard page not found or not patchable,
5 an --only-file filter was given but none of its entries matched
a discovered camera.

Camera filter: --only-file names a text file with one camera name
per line (blank lines and lines starting with # are ignored). An
entry matches a camera when it equals either the camera's stream
(url) name or its caption/nickname, compared with case folded and
all non-alphanumerics stripped, so "Boat 1", "boat_1" and "boat1"
are all the same name. When the
file is missing or has no entries, every discovered camera is
patched, as before. When it has entries but none match, the run
stops with exit code 5 and names the file and what it found, so a
typo never silently leaves the page showing the wrong cameras.
"""
import argparse
import html
import json
import os
import re
import shutil
import socket
import sys
import urllib.request

# kind, camera-list URL, WebRTC player template, HLS template, bridge UI
SOURCES = [
    ("idisposable", "http://localhost:5080/api/cameras",
     "http://{ip}:5080/camera/{name}",
     "http://{ip}:5080/hls/{name}.m3u8",
     "http://{ip}:5080"),
    ("mrlt8", "http://localhost:5000/api/cameras",
     "http://{ip}:8889/{name}",
     "http://{ip}:8888/{name}/stream.m3u8",
     "http://{ip}:5000"),
    ("go2rtc", "http://localhost:1984/api/streams",
     "http://{ip}:1984/stream.html?src={name}",
     "http://{ip}:1984/api/stream.m3u8?src={name}",
     "http://{ip}:1984"),
]
NAME_KEYS = ("name", "uri", "stream_name", "stream", "id",
             "nickname", "display_name", "title")
CAPTION_KEYS = ("nickname", "display_name", "title")

STYLE = """
  /* qb-cameras-style: live camera tiles (added by patch_cameras.py) */
  #page-cameras .cam{flex-direction:column; align-items:stretch;
    justify-content:flex-start; padding:0; overflow:hidden}
  #page-cameras .cam iframe{flex:1 1 auto; width:100%; min-height:0;
    border:0; background:#000}
  #page-cameras .cam-cap{display:flex; justify-content:space-between;
    align-items:center; gap:8px; padding:6px 10px; font-size:11px;
    letter-spacing:1.5px; color:var(--text)}
  #page-cameras .cam-cap a{color:var(--cyan); text-decoration:none;
    font-size:10px; letter-spacing:1px}
"""

OLD_NOTE = ("WYZE OG FEEDS ARRIVE AS RTSP STREAMS FROM "
            "DOCKER-WYZE-BRIDGE RUNNING ON THIS PI")


def normalize(name):
    return re.sub(r"[^a-z0-9]+", "_", str(name).lower()).strip("_")


def prettify(url_name):
    return url_name.replace("_", " ").title()


def extract_cameras(data):
    """Return [(url_name, caption)] from whatever shape the API used."""
    if isinstance(data, dict) and "cameras" in data:
        data = data["cameras"]
    out, seen = [], set()

    def add(raw, caption=None):
        if not raw:
            return
        url_name = normalize(raw)
        if not url_name or url_name in seen:
            return
        seen.add(url_name)
        cap = str(caption).strip() if caption else ""
        out.append((url_name, cap or prettify(url_name)))

    if isinstance(data, list):
        for item in data:
            if isinstance(item, str):
                add(item)
            elif isinstance(item, dict):
                if item.get("ignored") is True:
                    continue
                raw = next((item[k] for k in NAME_KEYS if item.get(k)), None)
                cap = next((item[k] for k in CAPTION_KEYS if item.get(k)),
                           None)
                if cap and raw and normalize(cap) == normalize(raw):
                    cap = None
                add(raw, cap)
    elif isinstance(data, dict):
        for key, val in data.items():
            if not isinstance(val, dict):
                continue  # metadata field, not a camera entry
            if val.get("ignored") is True:
                continue
            cap = next((val[k] for k in CAPTION_KEYS if val.get(k)), None)
            add(key, cap)
    return out


def load_allowlist(path):
    """Return the filter entries from path, or None for show-all.

    One camera name per line; blank lines and lines starting with
    # are ignored. A missing file, or a file with no entries,
    returns None, which means patch every discovered camera.
    """
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return None
    entries = []
    for line in lines:
        line = line.strip()
        if line and not line.startswith("#"):
            entries.append(line)
    return entries or None


def match_key(name):
    """Comparison key for filter matching: case folded, with every
    non-alphanumeric stripped, so spacing and punctuation never
    matter ("Boat 1", "boat_1" and "boat1" are the same key)."""
    return re.sub(r"[^a-z0-9]+", "", str(name).lower())


def filter_cameras(cams, entries):
    """Keep only cameras whose url name or caption matches an entry.

    Matching ignores case, spaces and punctuation entirely, so
    "Boat 1", "boat_1" and "boat1" all match the same camera.
    """
    wanted = {match_key(e) for e in entries}
    return [(url_name, cap) for url_name, cap in cams
            if match_key(url_name) in wanted
            or match_key(cap) in wanted]


def fetch(url, timeout=4):
    req = urllib.request.Request(url, headers={"User-Agent": "qb-patch"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", "replace"))


def discover():
    """Return (source_tuple, cameras, notes). cameras empty if none."""
    notes = []
    answered = False
    for source in SOURCES:
        kind, api = source[0], source[1]
        try:
            data = fetch(api)
        except Exception as exc:  # connection refused, timeout, bad JSON
            notes.append("%s: %s" % (kind, exc))
            continue
        answered = True
        cams = extract_cameras(data)
        if cams:
            return source, cams, notes
        notes.append("%s: answered, no cameras yet" % kind)
    return None, [], notes, answered


def build_grid(cams, ip, webrtc_tpl, hls_tpl):
    cols = 2 if len(cams) <= 6 else 3
    cells = []
    for url_name, caption in cams:
        webrtc = webrtc_tpl.format(ip=ip, name=url_name)
        hls = hls_tpl.format(ip=ip, name=url_name)
        cap = html.escape(caption)
        cells.append(
            '      <div class="cam"><div class="cam-cap"><span>%s</span>'
            '<a href="%s" target="_blank" rel="noopener">HLS</a></div>'
            '<iframe src="%s" title="%s" loading="lazy" '
            'allow="autoplay; fullscreen"></iframe></div>'
            % (cap, html.escape(hls, quote=True),
               html.escape(webrtc, quote=True), cap))
    return ('<div class="grid" style="grid-template-columns:'
            'repeat(%d,1fr)">\n' % cols) + "\n".join(cells) + "\n    </div>"


def detect_ip():
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("192.168.33.1", 80))
        return sock.getsockname()[0]
    except OSError:
        return "192.168.33.15"
    finally:
        sock.close()


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--index",
                    default=os.path.expanduser("~/queenbee/index.html"))
    ap.add_argument("--ip", default=None,
                    help="Pi address used in stream URLs "
                         "(default: auto-detect)")
    ap.add_argument("--only-file",
                    default=os.path.expanduser(
                        "~/queenbee/wyze-bridge/cameras-show.txt"),
                    help="file with one camera name per line; only "
                         "those cameras are patched (default: "
                         "~/queenbee/wyze-bridge/cameras-show.txt; "
                         "missing or empty file means show all)")
    args = ap.parse_args()
    ip = args.ip or detect_ip()

    found = discover()
    if found[0] is None:
        _, _, notes, answered = found
        for note in notes:
            print("  discover: " + note)
        return 3 if answered else 2
    source, cams, _ = found
    kind, _, webrtc_tpl, hls_tpl, ui_tpl = source

    entries = load_allowlist(args.only_file)
    if entries is not None:
        matched = filter_cameras(cams, entries)
        if not matched:
            print("Camera filter %s lists %d name(s) (%s), but none "
                  "of them match the %d camera(s) the bridge found "
                  "(%s). Fix the name in the filter file; it must "
                  "match the camera's name in the Wyze app or its "
                  "stream name. The dashboard page was not changed."
                  % (args.only_file, len(entries),
                     ", ".join(entries), len(cams),
                     ", ".join(cap for _, cap in cams)),
                  file=sys.stderr)
            return 5
        print("Camera filter %s: showing %d of %d camera(s)."
              % (args.only_file, len(matched), len(cams)))
        cams = matched

    if not os.path.exists(args.index):
        print("Dashboard page not found: " + args.index)
        return 4
    with open(args.index, encoding="utf-8") as fh:
        page = fh.read()

    sec = page.find('id="page-cameras"')
    sec_end = page.find('</section>', sec) if sec >= 0 else -1
    grid_start = page.find('<div class="grid"', sec) if sec >= 0 else -1
    if sec < 0 or sec_end < 0 or grid_start < 0 \
            or grid_start > sec_end:
        print("Cameras section not patchable in " + args.index)
        return 4
    # The splice must stay inside the cameras section. An older page
    # design carried a foot-note inside this section; keep it when it
    # is really there, but never reach past the section end for one.
    # The next foot-note in the document belongs to another section,
    # and splicing up to it deletes everything in between (this exact
    # mistake once removed the History and Docs sections, and with
    # them the alert-save button the page script wires at load, which
    # killed the whole dashboard: no data, dead tabs).
    foot = page.find('<div class="foot-note"', grid_start)
    if foot < 0 or foot > sec_end:
        foot = None

    grid = build_grid(cams, ip, webrtc_tpl, hls_tpl)
    if foot is not None:
        new_page = page[:grid_start] + grid + "\n    " + page[foot:]
    else:
        new_page = page[:grid_start] + grid + "\n  " + page[sec_end:]

    if "qb-cameras-style" not in new_page:
        new_page = new_page.replace("</style>", STYLE + "</style>", 1)
    new_page = new_page.replace('data-page="cameras" class="pending"',
                                'data-page="cameras"', 1)
    if OLD_NOTE in new_page and "BRIDGE UI</a>" not in new_page:
        ui = ui_tpl.format(ip=ip)
        new_page = new_page.replace(
            OLD_NOTE,
            OLD_NOTE + ' &middot; <a href="%s" target="_blank" '
            'rel="noopener" style="color:var(--cyan)">BRIDGE UI</a>' % ui,
            1)

    # Safety net: the patch may only change the cameras section.
    # Every element id outside that section must survive the rewrite;
    # if one would be lost, refuse to write the page at all.
    def ids_outside(text, start, end):
        return {m.group(1)
                for m in re.finditer(r'id="([^"]+)"', text)
                if not (start <= m.start() <= end)}
    lost = ids_outside(page, sec, sec_end) - \
        {m.group(1) for m in re.finditer(r'id="([^"]+)"', new_page)}
    if lost:
        print("Refusing to patch %s: the rewrite would remove "
              "element id(s) outside the cameras section: %s. "
              "The dashboard page was not changed."
              % (args.index, ", ".join(sorted(lost))),
              file=sys.stderr)
        return 4

    backup = args.index + ".bak-cameras"
    if not os.path.exists(backup):
        shutil.copy2(args.index, backup)
    tmp = args.index + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(new_page)
    os.replace(tmp, args.index)

    print("Patched %s with %d camera(s) from %s:"
          % (args.index, len(cams), kind))
    for url_name, caption in cams:
        print("  %s  (%s)" % (caption, url_name))
    return 0


if __name__ == "__main__":
    sys.exit(main())
