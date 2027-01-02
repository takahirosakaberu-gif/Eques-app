"""Step 11: on a PC and a sideways iPad, choosing a folder shows what is in it first; the board comes
only when a game is chosen. Uses the sample games and folders made here."""
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from mockgh import MockRepo, attach, serve
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / "tools" / "shots"; SHOTS.mkdir(exist_ok=True)
MIG = ROOT / "tools" / "sample-migration.json"
httpd = serve(str(ROOT), 8777)
results = []; errors = []
def check(name, ok, info=""):
    results.append((name, bool(ok))); print(("PASS " if ok else "FAIL ") + name, info)
URL = "http://127.0.0.1:8777/"
TEXT = lambda pg: pg.locator("#overview").inner_text()
board = lambda pg: pg.locator("#detail .board").count() > 0 and pg.locator("#detail .board").is_visible()
row = lambda pg, name: pg.locator("#ftree .frow", has_text=name)

with sync_playwright() as p:
    b = p.chromium.launch()
    for name in ["PC", "iPad Mini landscape"]:
        repo = MockRepo()
        dev = {"viewport": {"width": 1440, "height": 900}} if name == "PC" else dict(p.devices[name]); dev.pop("default_browser_type", None)
        c = b.new_context(**dev); attach(c, repo)
        pg = c.new_page(); pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.goto(URL); pg.wait_for_timeout(600)
        pg.fill("#su-owner", "takahirosakaberu-gif"); pg.fill("#su-token", "github_pat_TEST"); pg.click("text=接続する"); pg.wait_for_timeout(1200)
        pg.set_input_files("#mig-file", str(MIG)); pg.wait_for_timeout(2500); pg.click("#mig-done"); pg.wait_for_timeout(800)
        # 親 holds one game and the folder 中; 中 holds the other game
        pg.evaluate("""async () => { const a = await createFolder('親', ''); const b = await createFolder('中', a); await createFolder('空', '');
          for (const [id, g] of Array.from(S.games)) await S.db.doc('games/' + id).update({ folder: (g.title || '').includes('サーベドラ') ? b : a }); }""")
        pg.wait_for_timeout(700)

        check(f"{name}: with no game open the list is shown, not a board", pg.locator("#overview").is_visible() and not board(pg))
        row(pg, "親").click(); pg.wait_for_timeout(500)
        check(f"{name}: a folder opens on its list", not board(pg) and "中" in TEXT(pg) and "エバーグリーン" in TEXT(pg) and "棋譜 1 局" in TEXT(pg), TEXT(pg).replace("\n", " "))
        check(f"{name}: the list is not shown twice", not pg.locator("#list").is_visible())
        pg.screenshot(path=str(SHOTS / f"26-folder-list-{'pc' if name == 'PC' else 'ipad'}.png"))

        pg.locator("#overview .card-g .open").first.click(); pg.wait_for_timeout(900)
        check(f"{name}: choosing a game opens the board", board(pg) and not pg.locator("#overview").is_visible())
        check(f"{name}: the forward button fits on the screen", pg.evaluate("document.querySelector('.navbar').getBoundingClientRect().bottom <= innerHeight"))
        check(f"{name}: the folder's games stay in the column", pg.locator("#list").is_visible() and pg.locator("#list .item").count() == 2)
        pg.screenshot(path=str(SHOTS / f"27-folder-game-{'pc' if name == 'PC' else 'ipad'}.png"))

        pg.click("#mast-back"); pg.wait_for_timeout(400)
        check(f"{name}: ← 一覧へ戻る goes back to the same folder", not board(pg) and "棋譜 1 局" in TEXT(pg))
        pg.evaluate("window.__p = JSON.stringify(RESUME)"); pg.keyboard.press("ArrowRight"); pg.wait_for_timeout(200)
        check(f"{name}: the arrow keys leave the hidden board alone", pg.evaluate("JSON.stringify(RESUME) === window.__p"))
        pg.locator("#overview .card-g .open").first.click(); pg.wait_for_timeout(700)
        check(f"{name}: the same game opens again", board(pg) and pg.evaluate("RESUME.open === S.selId"))

        row(pg, "中").click(); pg.wait_for_timeout(500)
        check(f"{name}: another folder, with a game open, also shows its list first", not board(pg) and "サーベドラ" in TEXT(pg))
        pg.locator(".back-folder").click(); pg.wait_for_timeout(400)
        check(f"{name}: back from a folder goes one level up", "エバーグリーン" in TEXT(pg), TEXT(pg).replace("\n", " "))
        row(pg, "空").click(); pg.wait_for_timeout(400)
        check(f"{name}: an empty folder says so", not board(pg) and "棋譜はありません" in TEXT(pg))
        row(pg, "すべての棋譜").click(); pg.wait_for_timeout(400)
        check(f"{name}: すべての棋譜 shows the folders and every game", "親" in TEXT(pg) and "棋譜 2 局" in TEXT(pg))

        # pick and move
        pg.locator("#overview .btn", has_text="選んで移動").click(); pg.wait_for_timeout(300)
        pg.locator("#overview .card-g .open").first.click(); pg.wait_for_timeout(200)
        check(f"{name}: games can be picked in the list", "1 局を選択中" in pg.locator("#selbar").inner_text() and not board(pg))
        pg.locator("#selbar .btn", has_text="完了").click(); pg.wait_for_timeout(300)

        # search from the list, and while a game is open
        pg.fill("#q", "サーベドラ"); pg.wait_for_timeout(400)
        check(f"{name}: a search shows its results as a list", not board(pg) and pg.locator("#overview .card-g").count() == 1)
        pg.fill("#q", ""); pg.wait_for_timeout(300)
        pg.locator("#overview .card-g", has_text="エバーグリーン").locator(".open").click(); pg.wait_for_timeout(700)
        pg.fill("#q", "サーベドラ"); pg.wait_for_timeout(400)
        check(f"{name}: a search while a game is open keeps that game", board(pg) and "Anderssen" in pg.locator(".match-head").inner_text() and pg.locator("#list .item").count() == 1)
        pg.fill("#q", ""); pg.wait_for_timeout(300)

        # folder column hidden: the way back stays, and the board is not made smaller for it
        w0 = pg.evaluate("document.querySelector('.board').getBoundingClientRect().width")
        pg.click("#menu-btn"); pg.wait_for_timeout(400)
        w1 = pg.evaluate("document.querySelector('.board').getBoundingClientRect().width")
        check(f"{name}: a way back also with the column hidden", w1 >= w0 and pg.locator("#mast-back").is_visible() and pg.evaluate("document.querySelector('.navbar').getBoundingClientRect().bottom <= innerHeight"))
        pg.click("#mast-back"); pg.wait_for_timeout(400)
        check(f"{name}: and it shows the list", pg.locator("#overview .card-g").count() == 2 and not board(pg) and not pg.locator("#mast-back").is_visible())
        pg.click("#menu-btn"); pg.wait_for_timeout(300)

        if name == "PC":
            row(pg, "すべての棋譜").click(); pg.wait_for_timeout(300)
            pg.locator("#overview .card-g", has_text="サーベドラ").locator(".open").drag_to(row(pg, "空")); pg.wait_for_timeout(700)
            check("PC: a card can be dragged onto a folder", pg.evaluate("() => { const e = Array.from(S.folders).find(f => f[1].name === '空')[0]; return Array.from(S.games.values()).some(g => g.folder === e && g.title.includes('サーベドラ')); }"))
        else:
            row(pg, "親").click(); pg.wait_for_timeout(300)
            pg.set_viewport_size({"width": 768, "height": 1024}); pg.wait_for_timeout(500)
            check("iPad: turned upright, the same folder's list stays", "エバーグリーン" in pg.locator("#grid").inner_text() and pg.locator("#grid").is_visible())
            pg.set_viewport_size({"width": 1024, "height": 768}); pg.wait_for_timeout(500)
            check("iPad: and turned back", pg.locator("#overview #grid").is_visible() and not board(pg))
        c.close()
    print("errors:", errors)
    b.close()
httpd.shutdown()
print("SUMMARY", sum(1 for r in results if r[1]), "/", len(results))
