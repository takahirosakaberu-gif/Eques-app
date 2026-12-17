"""Raise the version number of Eques by one (or to a given number).

    python3 tools/bump_version.py            # in the repository root
    python3 tools/bump_version.py 5 path/    # set version 5 in another folder

Renames app-vN.js / style-vN.css and updates index.html, sw.js and APP_VERSION,
so that the app picks up the new version the next time it is opened.
"""
import re, sys, pathlib

root = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else pathlib.Path(__file__).resolve().parent.parent
app = sorted(root.glob("app-v*.js"))
assert len(app) == 1, "app-vN.js がちょうど 1 つあるはずです: %s" % app
old = int(re.search(r"app-v(\d+)\.js", app[0].name).group(1))
new = int(sys.argv[1]) if len(sys.argv) > 1 else old + 1

js = app[0].read_text(encoding="utf-8")
js, n = re.subn(r"const APP_VERSION = \d+;", f"const APP_VERSION = {new};", js)
assert n == 1
(root / f"app-v{new}.js").write_text(js, encoding="utf-8")
if new != old: app[0].unlink()
css = root / f"style-v{old}.css"
css.rename(root / f"style-v{new}.css")

idx = root / "index.html"
t = idx.read_text(encoding="utf-8")
t = t.replace(f"app-v{old}.js", f"app-v{new}.js").replace(f"style-v{old}.css", f"style-v{new}.css")
idx.write_text(t, encoding="utf-8")

sw = root / "sw.js"
t, n = re.subn(r"const VERSION = \d+;", f"const VERSION = {new};", sw.read_text(encoding="utf-8"))
assert n == 1
sw.write_text(t, encoding="utf-8")
print(f"第{old}版 → 第{new}版")
