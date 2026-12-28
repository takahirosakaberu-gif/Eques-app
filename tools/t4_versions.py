"""Step 4: the previous version is kept — go back from the settings screen, come back,
work with no signal, and see the history; then publish two more versions. iPad mini screen."""
import sys, json, pathlib, shutil, subprocess
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from mockgh import MockRepo, attach, serve
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / "tools" / "shots"; SHOTS.mkdir(exist_ok=True)
SERVE = pathlib.Path("/tmp/eques-site4")
if SERVE.exists(): shutil.rmtree(SERVE)
shutil.copytree(ROOT, SERVE, ignore=shutil.ignore_patterns("tools", ".git"))
MIG = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "tools" / "sample-migration.json"
EXP = json.load(open(MIG))["counts"]["games"]
httpd = serve(str(SERVE), 8768)
repo = MockRepo()
results = []; errors = []
def check(name, ok, info=""):
    results.append((name, bool(ok))); print(("PASS " if ok else "FAIL ") + name, info)
URL = "http://127.0.0.1:8768/"
info = json.loads(__import__("re").search(r'id="eques-versions">(.*?)</script>', (ROOT / "index.html").read_text(encoding="utf-8"), __import__("re").S).group(1))
CUR, PREV = info["current"], info["previous"]

def bump(note, to):
    subprocess.run([sys.executable, str(ROOT / "tools" / "bump_version.py"), note, "--to", str(to), "--root", str(SERVE)], check=True, capture_output=True)
def reopen(pg):
    pg.reload(); pg.wait_for_timeout(1500)   # browser notices the new sw.js
    pg.reload(); pg.wait_for_timeout(1500)   # the "next time the app is opened"
def settings_text(pg):
    pg.click("#sync-chip"); pg.wait_for_timeout(300); pg.click("#settings-btn"); pg.wait_for_timeout(300)
    pg.locator("#version-sec details summary").click(); pg.wait_for_timeout(200)
    t = pg.locator("#version-sec").inner_text()
    return t

with sync_playwright() as p:
    b = p.chromium.launch()
    dev = dict(p.devices["iPad Mini"]); dev.pop("default_browser_type", None)
    flag = {"off": False}
    c = b.new_context(**dev, service_workers="allow"); attach(c, repo, flag)
    pg = c.new_page(); pg.on("pageerror", lambda e: errors.append(str(e)))
    pg.goto(URL); pg.wait_for_timeout(600)
    pg.fill("#su-owner", "takahirosakaberu-gif"); pg.fill("#su-token", "github_pat_TEST"); pg.click("text=接続する"); pg.wait_for_timeout(1200)
    pg.set_input_files("#mig-file", str(MIG)); pg.wait_for_timeout(2500); pg.click("#mig-done")
    pg.evaluate("navigator.serviceWorker.ready.then(() => true)")
    pg.reload(); pg.wait_for_timeout(1000)
    check("service worker controls the page", pg.evaluate("!!navigator.serviceWorker.controller"))

    # ---- settings: version and history ----
    t = settings_text(pg)
    check("settings shows the version in use", f"第{CUR}版" in t, t.splitlines()[:3])
    check("history lists every version", all(f"第{e['v']}版" in t for e in info["history"]), len(info["history"]))
    pg.screenshot(path=str(SHOTS / "9-versions.png"))

    # ---- go back to the previous version ----
    pg.click("#ver-back"); pg.click("#ver-back-go"); pg.wait_for_timeout(1500)
    check("previous version opens", pg.evaluate("APP_VERSION") == PREV, pg.evaluate("APP_VERSION"))
    check("button back is shown", pg.locator("#eques-prev-bar").is_visible())
    check("data kept in the previous version", pg.locator("#count").inner_text().startswith(str(EXP)), pg.locator("#count").inner_text())
    pg.screenshot(path=str(SHOTS / "10-previous.png"))
    pg.goto(URL); pg.wait_for_timeout(1500)
    check("stays on the previous version when reopened", pg.evaluate("APP_VERSION") == PREV)

    c.set_offline(True); flag["off"] = True
    pg.goto(URL); pg.wait_for_timeout(1500)
    check("previous version opens with no signal", pg.evaluate("APP_VERSION") == PREV and pg.locator("#count").inner_text().startswith(str(EXP)))
    pg.click("#eques-prev-bar button"); pg.wait_for_timeout(1500)
    check("back to the newest version with no signal", pg.evaluate("APP_VERSION") == CUR)
    c.set_offline(False); flag["off"] = False
    pg.reload(); pg.wait_for_timeout(1200)
    check("newest version after reopening", pg.evaluate("APP_VERSION") == CUR and not pg.locator("#eques-prev-bar").count())

    # ---- the next update keeps this version as the previous one ----
    bump("試験用の更新 A", CUR + 1)
    reopen(pg)
    check("new version after an update", pg.evaluate("APP_VERSION") == CUR + 1, pg.evaluate("APP_VERSION"))
    t = settings_text(pg)
    check("history grows", "試験用の更新 A" in t and f"第{CUR}版（戻せる版）" in t)
    check("only one previous version is kept", not (SERVE / f"app-v{PREV}.js").exists() and (SERVE / f"app-v{CUR}.js").exists())
    pg.click("#ver-back"); pg.click("#ver-back-go"); pg.wait_for_timeout(1500)
    check("goes back one version", pg.evaluate("APP_VERSION") == CUR)

    # ---- an update while a device is on the previous version: it moves to the newest ----
    bump("試験用の更新 B", CUR + 2)
    reopen(pg); pg.wait_for_timeout(500)
    check("a newer update replaces the old choice", pg.evaluate("APP_VERSION") == CUR + 2 and not pg.locator("#eques-prev-bar").count(), pg.evaluate("APP_VERSION"))
    check("data kept across all of it", pg.locator("#count").inner_text().startswith(str(EXP)))
    print("errors:", errors)
    b.close()
httpd.shutdown()
print("SUMMARY", sum(1 for r in results if r[1]), "/", len(results))
