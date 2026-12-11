#!/usr/bin/env python3
"""Per-show song history for setlist pages: site/data/rarity/<year>.json.

For every show with a setlist: {show id: {song slug: [play number, previous play date or "" for a debut]}}.
Reads site/data/years/*.json, so run it after tools/build_setlists.py.
Usage: python3 tools/build_rarity.py
"""
import json, re, unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
D = ROOT / "site" / "data"


def slug(s):  # identical to slug() in build_setlists.py and D.slug in d.js
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower()
    s = re.sub(r"['’`]", "", s)
    return re.sub(r"[^a-z0-9]+", "-", s).strip("-") or "song"


shows = []
for f in sorted((D / "years").glob("*.json")):
    shows += json.load(open(f))
shows.sort(key=lambda s: s["d"])  # stable: same-day shows keep file order

count, last, out = {}, {}, {}
for s in shows:
    songs = [x["n"] for st in s.get("sets", []) for x in st.get("s", []) if x.get("n")]
    if not songs:
        continue
    rec, seen = {}, set()
    for name in songs:
        k = slug(name)
        if not k or k in seen:
            continue
        seen.add(k)
        count[k] = count.get(k, 0) + 1
        rec[k] = [count[k], last.get(k, "")]
        last[k] = s["d"]
    out.setdefault(s["d"][:4], {})[s["id"]] = rec

(D / "rarity").mkdir(exist_ok=True)
for y, m in out.items():
    (D / "rarity" / f"{y}.json").write_text(json.dumps(m, separators=(",", ":")))
print(len(out), "years,", sum(len(m) for m in out.values()), "shows")
