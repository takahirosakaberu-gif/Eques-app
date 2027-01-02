"""Step 5: a game reopens where it was left — after closing the app (a reload stands in for
quitting it), each game keeps its own move, and the last open game comes back. iPad mini screen."""
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from mockgh import MockRepo, attach, serve
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / "tools" / "shots"; SHOTS.mkdir(exist_ok=True)
MIG = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "tools" / "sample-migration.json"
httpd = serve(str(ROOT), 8769)
repo = MockRepo()
results = []; errors = []
def check(name, ok, info=""):
    results.append((name, bool(ok))); print(("PASS " if ok else "FAIL ") + name, info)
URL = "http://127.0.0.1:8769/"
NEXT = "button.wood[aria-label='1手進む']"

def ply(pg): return pg.locator(".ply").inner_text().strip()
def step(pg, n):
    for _ in range(n): pg.locator(NEXT).click(); pg.wait_for_timeout(120)
def reopen(pg): pg.goto(URL); pg.wait_for_timeout(1500)
def open_card(pg, text):
    if not pg.locator(".card-g", has_text=text).count():   # still on the folder cards
        pg.locator(".card-f", has_text="すべての棋譜").locator(".open").click(); pg.wait_for_timeout(400)
    pg.locator(".card-g", has_text=text).locator(".open").click(); pg.wait_for_timeout(800)

with sync_playwright() as p:
    b = p.chromium.launch()
    for name in ["iPad Mini", "iPad Mini landscape"]:
        dev = dict(p.devices[name]); dev.pop("default_browser_type", None)
        c = b.new_context(**dev); attach(c, repo)
        pg = c.new_page(); pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.goto(URL); pg.wait_for_timeout(600)
        pg.fill("#su-owner", "takahirosakaberu-gif"); pg.fill("#su-token", "github_pat_TEST"); pg.click("text=接続する"); pg.wait_for_timeout(1200)
        if pg.locator("#mig-file").count():
            pg.set_input_files("#mig-file", str(MIG)); pg.wait_for_timeout(2500); pg.click("#mig-done"); pg.wait_for_timeout(800)
        tag = "縦" if "landscape" not in name else "横"
        wide = "landscape" in name
        if wide:
            pg.locator(".card-g", has_text="エバーグリーン").locator(".open").click(); pg.wait_for_timeout(800)   # the list comes first
        else:
            open_card(pg, "エバーグリーン")
        step(pg, 5)
        check(f"{tag}: moved to move 5", ply(pg).startswith("5 /"), ply(pg))
        reopen(pg)
        check(f"{tag}: the same game is open after reopening", "Anderssen" in pg.locator(".match-head").inner_text(), pg.locator(".match-head").inner_text().replace("\n", " "))
        check(f"{tag}: it starts from move 5", ply(pg).startswith("5 /"), ply(pg))
        pg.screenshot(path=str(SHOTS / f"11-resume-{'landscape' if wide else 'portrait'}.png"))

        # another game keeps its own place
        if wide:
            pg.locator("#list .item", has_text="サーベドラ").click(); pg.wait_for_timeout(800)
        else:
            pg.locator("button.back").click(); pg.wait_for_timeout(400); open_card(pg, "サーベドラ")
        check(f"{tag}: a game never opened starts at 0", ply(pg).startswith("0 /"), ply(pg))
        step(pg, 2)
        if wide:
            pg.locator("#list .item", has_text="エバーグリーン").click(); pg.wait_for_timeout(800)
        else:
            pg.locator("button.back").click(); pg.wait_for_timeout(400); open_card(pg, "エバーグリーン")
        check(f"{tag}: each game keeps its own move (5)", ply(pg).startswith("5 /"), ply(pg))
        reopen(pg)
        if wide:
            pg.locator("#list .item", has_text="サーベドラ").click(); pg.wait_for_timeout(800)
        else:
            pg.locator("button.back").click(); pg.wait_for_timeout(400); open_card(pg, "サーベドラ")
        check(f"{tag}: each game keeps its own move (2)", ply(pg).startswith("2 /"), ply(pg))

        if True:
            pg.locator("#mast-back" if wide else "button.back").click(); pg.wait_for_timeout(400)
            reopen(pg)
            check(f"{tag}: back to the list stays on the list after reopening", not pg.evaluate("document.getElementById('lib').classList.contains('has-sel')"))
        c.close()
    print("errors:", errors)
    b.close()
httpd.shutdown()
print("SUMMARY", sum(1 for r in results if r[1]), "/", len(results))
