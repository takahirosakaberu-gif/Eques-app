"""Step 1: first setup on iPad mini, migration, then Mac setup sees the same library."""
import sys, json, pathlib, time
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from mockgh import MockRepo, attach, serve
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
APP = ROOT; SHOTS = ROOT / "tools" / "shots"; SHOTS.mkdir(exist_ok=True)
MIG = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "tools" / "sample-migration.json"
EXP = json.load(open(MIG))["counts"]["games"]
httpd = serve(str(APP), 8765)
repo = MockRepo()
errors = []

def ctx_for(p, b, kind):
    if kind == "ipad":
        dev = dict(p.devices["iPad Mini"]); dev.pop("default_browser_type", None)
        c = b.new_context(**dev)
    else:
        c = b.new_context(viewport={"width": 1440, "height": 900}, user_agent="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15")
    attach(c, repo)
    return c

with sync_playwright() as p:
    b = p.chromium.launch()
    ipad = ctx_for(p, b, "ipad"); pg = ipad.new_page()
    pg.on("pageerror", lambda e: errors.append("ipad: " + str(e)))
    pg.on("console", lambda m: m.type == "error" and errors.append("ipad console: " + m.text))
    pg.goto("http://127.0.0.1:8765/"); pg.wait_for_timeout(800)
    pg.screenshot(path=str(SHOTS / "1-setup.png"))
    assert pg.locator("#setup").is_visible(), "setup not shown"
    pg.fill("#su-owner", "takahirosakaberu-gif"); pg.fill("#su-token", "wrong")
    pg.click("text=接続する"); pg.wait_for_timeout(500)
    print("wrong token msg:", pg.locator(".setup-card .hint[aria-live]").inner_text())
    pg.fill("#su-token", "github_pat_TEST"); pg.click("text=接続する"); pg.wait_for_timeout(1000)
    print("after connect:", pg.locator(".setup-card h2").inner_text())
    pg.set_input_files("#mig-file", str(MIG)); pg.wait_for_timeout(2500)
    print("migrate msg:", pg.locator(".setup-card .hint[aria-live]").inner_text())
    print("table:", pg.locator("table.mig").inner_text().replace("\n", " | "))
    pg.screenshot(path=str(SHOTS / "2-migrated.png"))
    pg.click("#mig-done"); pg.wait_for_timeout(800)
    pg.screenshot(path=str(SHOTS / "3-home.png"))
    print("chip:", pg.locator("#sync-chip").inner_text())
    print("repo files:", sorted(repo.files().keys()))
    print("history:", repo.history())
    gfile = [k for k in repo.files() if k.startswith("games/")]
    n = sum(len(repo.json_file(k)) for k in gfile)
    print("games in repo:", n, "folders:", len(repo.json_file("meta.json")["folders"]))

    mac = ctx_for(p, b, "mac"); pm = mac.new_page()
    pm.on("pageerror", lambda e: errors.append("mac: " + str(e)))
    pm.goto("http://127.0.0.1:8765/"); pm.wait_for_timeout(600)
    pm.fill("#su-owner", "takahirosakaberu-gif"); pm.fill("#su-token", "github_pat_TEST"); pm.click("text=接続する"); pm.wait_for_timeout(1500)
    print("mac setup visible after connect:", pm.locator("#setup").is_visible())
    print("mac count:", pm.locator("#count").inner_text())
    pm.screenshot(path=str(SHOTS / "4-mac.png"))
    # persist state for next steps
    
    print("errors:", errors)
    b.close()
httpd.shutdown()
