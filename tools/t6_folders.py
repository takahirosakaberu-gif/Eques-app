"""Step 6: the folder list — a drawer on the iPad (swipe in from the left edge), a column that can be
hidden on wide screens, and adding a folder only from the ＋ in the box header. iPad mini screen."""
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from mockgh import MockRepo, attach, serve
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / "tools" / "shots"; SHOTS.mkdir(exist_ok=True)
MIG = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "tools" / "sample-migration.json"
httpd = serve(str(ROOT), 8770)
repo = MockRepo()
results = []; errors = []
def check(name, ok, info=""):
    results.append((name, bool(ok))); print(("PASS " if ok else "FAIL ") + name, info)
URL = "http://127.0.0.1:8770/"

SWIPE = """([x0, x1, y]) => new Promise(done => {
  const el = document.elementFromPoint(Math.max(x0, 1), y) || document.body;
  const t = x => new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
  el.dispatchEvent(new TouchEvent("touchstart", { touches: [t(x0)], changedTouches: [t(x0)], bubbles: true, cancelable: true }));
  let x = x0; const step = (x1 - x0) / 8;
  const move = () => { x += step; el.dispatchEvent(new TouchEvent("touchmove", { touches: [t(x)], changedTouches: [t(x)], bubbles: true, cancelable: true }));
    if (Math.abs(x - x1) > Math.abs(step) / 2) requestAnimationFrame(move);
    else { el.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: [t(x)], bubbles: true, cancelable: true })); setTimeout(done, 300); } };
  requestAnimationFrame(move);
})"""
def swipe(pg, x0, x1, y=500): pg.evaluate(SWIPE, [x0, x1, y])
def drawer_open(pg): return pg.evaluate("document.body.classList.contains('drawer-open')")
def connect(pg):
    pg.goto(URL); pg.wait_for_timeout(600)
    pg.fill("#su-owner", "takahirosakaberu-gif"); pg.fill("#su-token", "github_pat_TEST"); pg.click("text=接続する"); pg.wait_for_timeout(1200)
    if pg.locator("#mig-file").count():
        pg.set_input_files("#mig-file", str(MIG)); pg.wait_for_timeout(2500); pg.click("#mig-done"); pg.wait_for_timeout(800)

def detail_move(pg, tag, dest, want):
    """the 移す button and the tag box beside an open game (they did nothing before 第13版)"""
    gid = pg.evaluate("() => { for (const [id, g] of S.games) if ((g.title || '').includes('サーベドラ')) return id; }")
    pg.evaluate("id => selectGame(id)", gid); pg.wait_for_timeout(900)
    pg.locator("#d-folder").scroll_into_view_if_needed(); pg.locator("#d-folder").click(); pg.wait_for_timeout(400)
    check(f"{tag}: 移す beside the game opens the folder list", pg.locator(".picker").is_visible())
    pg.locator(".picker .prow", has_text=dest).first.click(); pg.locator(".sheet .btn.primary", has_text="ここへ移す").click(); pg.wait_for_timeout(800)
    got = pg.evaluate("id => MEM.get('games/' + id).v.folder", gid)
    check(f"{tag}: the game moves to the folder chosen", got == want(pg) and dest.split("（")[0] in pg.locator("#detail .where").inner_text(), (got, pg.locator("#detail .where").inner_text()))
    pg.fill("#tag-add", "移動の試し" + tag); pg.press("#tag-add", "Enter"); pg.wait_for_timeout(700)
    check(f"{tag}: a tag added beside the game is saved", "移動の試し" + tag in (pg.evaluate("id => MEM.get('games/' + id).v.tags", gid) or []))

with sync_playwright() as p:
    b = p.chromium.launch()
    # ---------------- iPad, portrait ----------------
    dev = dict(p.devices["iPad Mini"]); dev.pop("default_browser_type", None)
    c = b.new_context(**dev); attach(c, repo)
    pg = c.new_page(); pg.on("pageerror", lambda e: errors.append(str(e)))
    connect(pg)
    check("search box has no hint text", pg.get_attribute("#q", "placeholder") is None)
    check("filter box is hidden", not pg.locator("#filter-box").is_visible())
    check("bulk tagging is gone", pg.locator("#bulk").count() == 0 and "まとめて" not in pg.locator("main").inner_text())
    check("no folder buttons on the library page", not pg.locator("text=新しいフォルダ").count() and not pg.locator("text=この中にフォルダ").count())
    check("drawer starts closed", not drawer_open(pg) and not pg.locator("#ftree").is_visible())

    swipe(pg, 6, 200)
    check("swipe from the left edge opens the folder list", drawer_open(pg) and pg.locator("#ftree").is_visible())
    check("＋ sits in the folder box header", pg.locator("#folders-box > summary #folder-add").is_visible())
    pg.screenshot(path=str(SHOTS / "12-drawer.png"))
    swipe(pg, 300, 60)
    check("swipe to the left closes it", not drawer_open(pg))
    swipe(pg, 200, 400)
    check("a swipe away from the edge does not open it", not drawer_open(pg))

    # ＋ : choose where to make the folder
    pg.click("#menu-btn"); pg.wait_for_timeout(300)
    check("☰ opens the folder list", drawer_open(pg))
    pg.click("#folder-add"); pg.wait_for_timeout(300)
    check("＋ asks for the name and the place", pg.locator("#nf-name").is_visible() and pg.locator("#nf-parent").is_visible())
    check("the box did not fold", pg.evaluate("document.getElementById('folders-box').open"))
    opts = pg.locator("#nf-parent option").all_inner_texts()
    check("every level can be chosen", any("いちばん上" in o for o in opts) and any("見本" in o for o in opts), opts)
    pg.fill("#nf-name", "子フォルダ")
    pg.select_option("#nf-parent", label=[o for o in opts if "見本" in o][0])
    pg.screenshot(path=str(SHOTS / "13-new-folder.png"))
    pg.click(".sheet .btn.primary"); pg.wait_for_timeout(800)
    sample = [k for k, f in pg.evaluate("Array.from(S.folders.entries())") if f["name"] == "見本"][0]
    kid = [f for k, f in pg.evaluate("Array.from(S.folders.entries())") if f["name"] == "子フォルダ"]
    check("folder made in the chosen place", kid and kid[0]["parent"] == sample, kid)
    check("no 'この中に' buttons in the folder box", not pg.locator("#folders-box >> text=この中に").count() and not pg.locator("#folders-box >> text=このフォルダ").count())
    pg.locator("#folders-box .fitem", has_text="見本").locator(".kebab").first.click(); pg.wait_for_timeout(300)
    check("folder menu has no 'make a folder inside'", "この中に新しいフォルダを作る" not in pg.locator(".sheet").inner_text())
    pg.click(".sheet header .btn"); pg.wait_for_timeout(200)

    # choosing a folder while a game is open shows that folder's list
    pg.click("#drawer-scrim", position={"x": pg.viewport_size["width"] - 30, "y": 300}); pg.wait_for_timeout(300)
    check("tapping outside closes it", not drawer_open(pg))
    pg.click("#menu-btn"); pg.wait_for_timeout(300)
    pg.locator("#ftree .frow", has_text="すべての棋譜").click(); pg.wait_for_timeout(500)   # back to the top of the library
    pg.locator(".card-f", has_text="すべての棋譜").locator(".open").click(); pg.wait_for_timeout(400)
    pg.locator(".card-g", has_text="エバーグリーン").locator(".open").click(); pg.wait_for_timeout(800)
    before = pg.locator(".ply").inner_text()
    swipe(pg, 4, 220, 600)
    check("drawer opens over an open game", drawer_open(pg))
    check("the edge swipe does not move the board", pg.locator(".ply").inner_text() == before, (before, pg.locator(".ply").inner_text()))
    pg.screenshot(path=str(SHOTS / "14-drawer-over-game.png"))
    pg.locator("#ftree .frow", has_text="見本").click(); pg.wait_for_timeout(600)
    check("choosing a folder closes the drawer and shows its list", not drawer_open(pg) and not pg.evaluate("document.getElementById('lib').classList.contains('has-sel')") and "見本" in pg.locator("#crumbs").inner_text(), pg.locator("#crumbs").inner_text())
    detail_move(pg, "縦", "子フォルダ", lambda pg: [k for k, f in pg.evaluate("Array.from(S.folders.entries())") if f["name"] == "子フォルダ"][0])
    c.close()

    # ---------------- wide screen (iPad landscape / PC) ----------------
    dev = dict(p.devices["iPad Mini landscape"]); dev.pop("default_browser_type", None)
    c = b.new_context(**dev); attach(c, repo)
    pg = c.new_page(); pg.on("pageerror", lambda e: errors.append(str(e)))
    connect(pg)
    check("wide: the list comes first, beside the folder column", pg.locator("#ftree").is_visible() and pg.locator("#overview .card-g").count() > 0 and pg.locator(".board").count() == 0)
    pg.locator("#overview .card-g .open").first.click(); pg.wait_for_timeout(800)
    check("wide: folder column shown beside the board", pg.locator("#ftree").is_visible() and pg.locator(".board").first.is_visible())
    w0 = pg.evaluate("document.querySelector('.board').getBoundingClientRect().width")
    pg.click("#menu-btn"); pg.wait_for_timeout(400)
    check("wide: ☰ hides the folder column", not pg.locator(".side").is_visible())
    w1 = pg.evaluate("document.querySelector('.board').getBoundingClientRect().width")
    check("wide: the board gets the room", w1 >= w0, (w0, w1))
    pg.screenshot(path=str(SHOTS / "15-wide-hidden.png"))
    pg.reload(); pg.wait_for_timeout(1200)
    check("wide: stays hidden after reopening", not pg.locator(".side").is_visible())
    swipe(pg, 6, 200)
    check("wide: swipe from the edge shows it again", pg.locator(".side").is_visible())
    pg.click("#menu-btn"); pg.wait_for_timeout(300); pg.click("#menu-btn"); pg.wait_for_timeout(300)
    check("wide: ☰ shows it again", pg.locator(".side").is_visible())
    detail_move(pg, "横", "未分類", lambda pg: "")
    c.close()
    print("errors:", errors)
    b.close()
httpd.shutdown()
print("SUMMARY", sum(1 for r in results if r[1]), "/", len(results))
