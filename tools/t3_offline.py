"""Step 3: offline start-up, offline edit then recovery, version update — iPad mini screen."""
import sys, json, pathlib, time, shutil, subprocess
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from mockgh import MockRepo, attach, serve
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / "tools" / "shots"
SERVE = pathlib.Path("/tmp/eques-site")
if SERVE.exists(): shutil.rmtree(SERVE)
shutil.copytree(ROOT, SERVE, ignore=shutil.ignore_patterns("tools", ".git"))
MIG = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "tools" / "sample-migration.json"
EXP = json.load(open(MIG))["counts"]["games"]
httpd = serve(str(SERVE), 8767)
repo = MockRepo()
results = []; errors = []
def check(name, ok, info=""):
    results.append((name, bool(ok))); print(("PASS " if ok else "FAIL ") + name, info)
URL = "http://127.0.0.1:8767/"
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

    # ---- no signal ----
    c.set_offline(True); flag["off"] = True
    pg.reload(); pg.wait_for_timeout(1500)
    check("starts with no signal", pg.locator("#count").inner_text().startswith(str(EXP)), pg.locator("#count").inner_text())
    pg.screenshot(path=str(SHOTS / "6-offline-home.png"))
    pg.locator(".card-f", has_text="すべての棋譜").locator(".open").tap(); pg.wait_for_timeout(500)
    pg.locator(".card-g:has(.players) .open").first.tap(); pg.wait_for_timeout(800)
    before = pg.locator(".ply").inner_text()
    pg.locator("button.wood[aria-label='1手進む']").tap(); pg.locator("button.wood[aria-label='1手進む']").tap(); pg.wait_for_timeout(400)
    after = pg.locator(".ply").inner_text()
    check("replay works offline", before != after, (before, after))
    pg.locator(".fav-btn").tap(); pg.wait_for_timeout(3800)
    chip = pg.locator("#sync-chip").inner_text()
    check("offline edit is shown as unsent", "未送信" in chip, chip)
    pg.screenshot(path=str(SHOTS / "7-offline-detail.png"))

    # ---- signal is back ----
    c.set_offline(False); flag["off"] = False
    pg.evaluate("window.dispatchEvent(new Event('online'))")
    pg.wait_for_function("() => SYNC.state === 'ok' && SYNC.dirty.size === 0", timeout=15000)
    chip = pg.locator("#sync-chip").inner_text()
    check("sent after reconnect", chip.startswith("保存"), chip)
    check("GitHub got the offline edit", "iPad" in repo.history()[0], repo.history()[0])

    # ---- new version ----
    cur = pg.evaluate("APP_VERSION"); nxt = cur + 1
    subprocess.run([sys.executable, str(ROOT / "tools" / "bump_version.py"), "試験用の更新", "--to", str(nxt), "--root", str(SERVE)], check=True, capture_output=True)
    pg.reload(); pg.wait_for_timeout(1500)     # browser notices the new sw.js
    pg.reload(); pg.wait_for_timeout(1500)     # the "next time the app is opened"
    v = pg.evaluate("APP_VERSION")
    check("new version after reopening", v == nxt, v)
    check("data kept across versions", pg.locator("#count").inner_text().startswith(str(EXP)))
    pg.click("#sync-chip"); pg.wait_for_timeout(300)
    check("version shown", f"第{nxt}版" in pg.locator(".sheet").inner_text())
    pg.screenshot(path=str(SHOTS / "8-sync-sheet.png"))
    print("errors:", errors)
    b.close()
httpd.shutdown()
print("SUMMARY", sum(1 for r in results if r[1]), "/", len(results))
