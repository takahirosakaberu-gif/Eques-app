"""Raise the version number of Eques by one, keeping the previous version as a backup.

    python3 tools/bump_version.py "変更の説明"              # in the repository root
    python3 tools/bump_version.py "説明" --to 5 --root path/  # set version 5 in another folder

Run it BEFORE changing anything for the new version. It
  1. keeps the current version as "the previous version":
       index.html -> index-prev.html (with a button back to the newest version),
       app-vN.js and style-vN.css stay as they are;
  2. deletes the version before that (only one previous version is kept);
  3. copies app-vN.js / style-vN.css to app-v(N+1).js / style-v(N+1).css and
     points index.html, sw.js and APP_VERSION at the new number;
  4. adds the description to the update history shown in the settings screen.
Then edit app-v(N+1).js, style-v(N+1).css and index.html.
"""
import argparse, datetime, json, pathlib, re

ap = argparse.ArgumentParser()
ap.add_argument("note", help="この版で変えたこと（設定画面の「更新の履歴」に出ます）")
ap.add_argument("--to", type=int, help="新しい版の番号（省略すると 1 つ増やす）")
ap.add_argument("--root", help="リポジトリの一番上のフォルダ（省略するとこのファイルの 1 つ上）")
ap.add_argument("--date", help="日付 YYYY-MM-DD（省略すると今日）")
a = ap.parse_args()

root = pathlib.Path(a.root) if a.root else pathlib.Path(__file__).resolve().parent.parent
idx = root / "index.html"
html = idx.read_text(encoding="utf-8")

BLOCK = re.compile(r"<!-- eques:versions -->.*?<!-- /eques:versions -->\n?", re.S)
JSON_RE = re.compile(r'<script type="application/json" id="eques-versions">(.*?)</script>', re.S)

m = JSON_RE.search(html)
if m:
    info = json.loads(m.group(1))
else:  # first run on a page made before this tool kept a previous version
    app = sorted(root.glob("app-v*.js"))
    assert len(app) == 1, "app-vN.js がちょうど 1 つあるはずです: %s" % app
    info = {"current": int(re.search(r"app-v(\d+)\.js", app[0].name).group(1)), "previous": 0, "history": []}

old, older = info["current"], info.get("previous") or 0
new = a.to if a.to else old + 1
assert new > old, f"新しい版（{new}）は今の版（{old}）より大きい数にしてください"
for f in (f"app-v{old}.js", f"style-v{old}.css"):
    assert (root / f).exists(), f + " が見つかりません"

# 1. the current page becomes the previous page
BAR = """<!-- eques:prev -->
<script>
/* 一つ前の版（第{old}版）のページ。この端末で戻していなければ最新版へ。 */
(function () {{ try {{ if ((+localStorage.getItem("eques-use-prev") || 0) !== {old}) location.replace("./"); }} catch (e) {{}} }})();
</script>
<!-- /eques:prev -->
"""
BUTTON = """<div id="eques-prev-bar" role="status" style="position:fixed;z-index:60;left:max(12px,env(safe-area-inset-left,0px));bottom:calc(12px + env(safe-area-inset-bottom,0px));display:flex;gap:10px;align-items:center;max-width:calc(100% - 24px);padding:6px 6px 6px 14px;border-radius:999px;background:#1b2420;color:#f8faf7;font:14px/1.4 -apple-system,'Hiragino Sans','Noto Sans JP',sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.25)">
  <span>一つ前の版（第{old}版）で表示しています</span>
  <button type="button" style="font:inherit;border:0;border-radius:999px;padding:7px 14px;background:#f8faf7;color:#1b2420;cursor:pointer" onclick="try{{localStorage.removeItem('eques-use-prev')}}catch(e){{}};location.replace('./')">最新の第{new}版に戻す</button>
</div>
"""
prev = BLOCK.sub("", html)
prev = re.sub(r"<!-- eques:prev -->.*?<!-- /eques:prev -->\n?", "", prev, flags=re.S)
prev = re.sub(r'<div id="eques-prev-bar".*?\n</div>\n', "", prev, flags=re.S)
prev = prev.replace("</head>", BAR.format(old=old) + "</head>", 1)
prev = prev.replace("</body>", BUTTON.format(old=old, new=new) + "</body>", 1)
(root / "index-prev.html").write_text(prev, encoding="utf-8")

# 2. only one previous version is kept
if older and older != old:
    for f in (f"app-v{older}.js", f"style-v{older}.css"):
        p = root / f
        if p.exists(): p.unlink()

# 3. the new version starts as a copy of the current one
js = (root / f"app-v{old}.js").read_text(encoding="utf-8")
js, n = re.subn(r"const APP_VERSION = \d+;", f"const APP_VERSION = {new};", js)
assert n == 1
(root / f"app-v{new}.js").write_text(js, encoding="utf-8")
(root / f"style-v{new}.css").write_text((root / f"style-v{old}.css").read_text(encoding="utf-8"), encoding="utf-8")

html = html.replace(f"app-v{old}.js", f"app-v{new}.js").replace(f"style-v{old}.css", f"style-v{new}.css")

# 4. history
date = a.date or datetime.date.today().isoformat()
info = {"current": new, "previous": old,
        "history": [{"v": new, "date": date, "note": a.note.strip()}] + [e for e in info.get("history", []) if e.get("v") != new]}
body = ",\n".join("  " + json.dumps(e, ensure_ascii=False) for e in info["history"])
blob = '{"current": %d, "previous": %d, "history": [\n%s\n]}' % (new, old, body)
block = f"""<!-- eques:versions -->
<script type="application/json" id="eques-versions">{blob}</script>
<script>
/* この端末で一つ前の版に戻しているときは、その版のページを開く（設定 → アプリの版）。 */
(function () {{
  try {{
    var want = +localStorage.getItem("eques-use-prev") || 0;
    if (want && want === {old}) location.replace("./index-prev.html");
    else if (want) localStorage.removeItem("eques-use-prev");
  }} catch (e) {{}}
}})();
</script>
<!-- /eques:versions -->
"""
if BLOCK.search(html):
    html = BLOCK.sub(lambda _: block, html, count=1)
else:
    html = html.replace("</head>", block + "</head>", 1)
idx.write_text(html, encoding="utf-8")

sw = root / "sw.js"
t = sw.read_text(encoding="utf-8")
t, n = re.subn(r"const VERSION = \d+;", f"const VERSION = {new};", t); assert n == 1
t, n = re.subn(r"const PREV = \d+;", f"const PREV = {old};", t)
if n == 0:
    t = t.replace(f"const VERSION = {new};", f"const VERSION = {new};\nconst PREV = {old};", 1)
sw.write_text(t, encoding="utf-8")

print(f"第{old}版 → 第{new}版（第{old}版は一つ前の版として残しました" + (f"、第{older}版は消しました" if older and older != old else "") + "）")
print(f"これから app-v{new}.js・style-v{new}.css・index.html を書き換えてください。")
