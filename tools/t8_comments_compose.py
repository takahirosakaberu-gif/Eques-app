"""Step 8: own comments for each move (write under the board, saved by itself, marked in the move list, listed
beside the game, kept after reopening, put into the copied PGN), and the manual entry page: going back to the
position made, and choosing the side to move right under the pieces. iPad mini, portrait and landscape."""
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from mockgh import MockRepo, attach, serve
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / "tools" / "shots"; SHOTS.mkdir(exist_ok=True)
MIG = ROOT / "tools" / "sample-migration.json"
httpd = serve(str(ROOT), 8774)
repo = MockRepo()
results = []; errors = []
def check(name, ok, info=""):
    results.append((name, bool(ok))); print(("PASS " if ok else "FAIL ") + name, info)
URL = "http://127.0.0.1:8774/"
NEXT = "button.wood[aria-label='1手進む']"

def ply(pg): return pg.locator(".ply").first.inner_text().strip()
def go_to(pg, n):
    if n == 0: pg.locator("button.wood[aria-label='最初へ']").click()
    else: pg.locator(f".moves [data-ply='{n}']").click()
    pg.wait_for_timeout(250)
def open_game(pg, wide, text):
    if wide:
        (pg.locator("#list .item", has_text=text).first if pg.locator("#list").is_visible() else pg.locator(".card-g", has_text=text).first.locator(".open")).click()
    else:
        if not pg.locator(".card-g", has_text=text).count():
            pg.locator(".card-f", has_text="すべての棋譜").locator(".open").click(); pg.wait_for_timeout(400)
        pg.locator(".card-g", has_text=text).locator(".open").click()
    pg.wait_for_timeout(900)
def game_id(pg, white):
    return pg.evaluate("w => { for (const [id, g] of S.games) if (g.white === w) return id; }", white)

with sync_playwright() as p:
    b = p.chromium.launch()
    for name in ["iPad Mini", "iPad Mini landscape"]:
        wide = "landscape" in name; tag = "横" if wide else "縦"
        dev = dict(p.devices[name]); dev.pop("default_browser_type", None)
        c = b.new_context(**dev); attach(c, repo)
        pg = c.new_page(); pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.on("dialog", lambda d: d.accept())
        pg.goto(URL); pg.wait_for_timeout(600)
        if pg.locator("#su-owner").is_visible():
            pg.fill("#su-owner", "takahirosakaberu-gif"); pg.fill("#su-token", "github_pat_TEST"); pg.click("text=接続する"); pg.wait_for_timeout(1200)
            if pg.locator("#mig-file").count():
                pg.set_input_files("#mig-file", str(MIG)); pg.wait_for_timeout(2500); pg.click("#mig-done"); pg.wait_for_timeout(800)
        pg.goto(URL + "#library"); pg.wait_for_timeout(600)

        # ---- own comments ----
        open_game(pg, wide, "エバーグリーン")
        gid = game_id(pg, "Adolf Anderssen")
        go_to(pg, 3)   # 2. Nf3
        btn = pg.locator(".movenote .mine-tools .linkish").first
        check(f"{tag}: a write button under the board", btn.is_visible() and "Nf3" in btn.inner_text(), btn.inner_text() if btn.count() else "")
        btn.click(); pg.wait_for_timeout(200)
        ta = pg.locator(".movenote .my-edit")
        check(f"{tag}: the box opens with the cursor in it", ta.is_visible() and pg.evaluate("document.activeElement.classList.contains('my-edit')"))
        ta.fill(f"中央を取る（{tag}）")
        pg.locator(NEXT).click(); pg.wait_for_timeout(600)   # moving on saves it
        mc = pg.evaluate("id => (MEM.get('games/' + id).v || {}).mc", gid)
        check(f"{tag}: saved by moving on", mc and mc.get("3") == f"中央を取る（{tag}）", mc)
        check(f"{tag}: marked in the move list", pg.locator(".moves [data-ply='3'] .my-note").count() == 1)
        lst = pg.locator(".mclist")
        check(f"{tag}: listed beside the game", lst.is_visible() and "Nf3" in lst.inner_text() and "中央を取る" in lst.inner_text(), lst.inner_text().replace("\n", " / ") if lst.count() else "")
        # starting position
        go_to(pg, 0)
        pg.locator(".movenote .mine-tools .linkish").first.click(); pg.wait_for_timeout(200)
        pg.locator(".movenote .my-edit").fill("エバーグリーンの一局"); pg.locator(".movenote .btn.primary").click(); pg.wait_for_timeout(600)
        mc = pg.evaluate("id => MEM.get('games/' + id).v.mc", gid)
        check(f"{tag}: a comment on the starting position", mc.get("0") == "エバーグリーンの一局", mc)
        pg.screenshot(path=str(SHOTS / f"20-comment-{'landscape' if wide else 'portrait'}.png"))
        # reopen
        pg.reload(); pg.wait_for_timeout(1500)
        if not pg.locator(".moves").count() or not pg.locator(".moves").is_visible(): open_game(pg, wide, "エバーグリーン")
        go_to(pg, 3)
        note = pg.locator(".movenote").inner_text()
        check(f"{tag}: shown again after reopening", f"中央を取る（{tag}）" in note, note.replace("\n", " / "))
        pg.locator(".mclist button", has_text="エバーグリーンの一局").click(); pg.wait_for_timeout(300)
        check(f"{tag}: the list jumps to the move", ply(pg).startswith("0 /"), ply(pg))
        # PGN with comments
        out = pg.evaluate("id => { const t = replay.exportPgn(D.pgn); const p = parseGame(t); return [t, p.ok, p.verbose.length, parseGame(D.pgn).verbose.length]; }", gid)
        check(f"{tag}: the copied PGN carries the comments", "{エバーグリーンの一局}" in out[0] and f"Nf3 {{中央を取る（{tag}）}}" in out[0] and out[1] and out[2] == out[3], out[0][-200:].replace("\n", " "))
        # rewrite to empty removes it
        go_to(pg, 3)
        pg.locator(".movenote .mine-tools .linkish").first.click(); pg.wait_for_timeout(200)
        pg.locator(".movenote .my-edit").fill(""); pg.locator(".movenote .btn.primary").click(); pg.wait_for_timeout(600)
        mc = pg.evaluate("id => MEM.get('games/' + id).v.mc", gid)
        check(f"{tag}: emptying the box removes the comment", "3" not in mc and pg.locator(".moves [data-ply='3'] .my-note").count() == 0, mc)

        # ---- manual entry ----
        pg.goto(URL + "#compose"); pg.wait_for_timeout(500)
        if pg.locator(".step[aria-current='step']").inner_text().strip() != "1 開始局面" or not pg.locator("text=局面を作る").count():
            pg.locator("button.step[data-step='start']").click(); pg.wait_for_timeout(300)
        pg.locator("button", has_text="局面を作る").first.click(); pg.wait_for_timeout(300)
        side = pg.locator(".siderow")
        box = side.bounding_box(); vh = pg.viewport_size["height"]
        check(f"{tag}: the side buttons are on screen without scrolling", side.is_visible() and box and box["y"] + box["height"] <= vh, (box, vh))
        for piece, sq in [("白キング", "e1"), ("白ルーク", "a1"), ("黒キング", "e8"), ("黒ポーン", "d7")]:
            pg.locator(f".palette button[aria-label='{piece}']").click(); pg.locator(f"#compose-board [data-sq='{sq}']").click()
        pg.locator(".sidebtn.b").click(); pg.wait_for_timeout(150)
        check(f"{tag}: black to move can be chosen", pg.locator(".sidebtn.b").get_attribute("aria-pressed") == "true")
        pg.screenshot(path=str(SHOTS / f"21-setup-side-{'landscape' if wide else 'portrait'}.png"))
        pg.locator(".siderow .btn.primary").click(); pg.wait_for_timeout(300)
        check(f"{tag}: the game starts with black to move", "黒の手番" in pg.locator("#compose-under .ply").inner_text(), pg.locator("#compose-under .ply").inner_text())
        pg.locator("#compose-board [data-sq='d7']").click(); pg.locator("#compose-board [data-sq='d5']").click(); pg.wait_for_timeout(200)
        check(f"{tag}: a move is played", "d5" in pg.locator("#compose-under .moves").inner_text())
        # back to the position made, from the step label
        pg.locator("button.step[data-step='start']").click(); pg.wait_for_timeout(300)
        mp = pg.evaluate("C.setupMap")
        check(f"{tag}: '1 開始局面' goes back to the position made", pg.locator(".palette").is_visible() and mp.get("e1") == "K" and mp.get("d7") == "p" and mp.get("a1") == "R", mp)
        check(f"{tag}: the side chosen is kept", pg.locator(".sidebtn.b").get_attribute("aria-pressed") == "true")
        # fix it and go on
        pg.locator(".palette button[aria-label='白クイーン']").click(); pg.locator("#compose-board [data-sq='d1']").click()
        pg.locator(".siderow .btn.primary").click(); pg.wait_for_timeout(300)
        check(f"{tag}: the fixed position is used", pg.evaluate("C.startFen").startswith("4k3/3p4/8/8/8/8/8/R2QK3 b"), pg.evaluate("C.startFen"))
        pg.locator("#compose-board [data-sq='d7']").click(); pg.locator("#compose-board [data-sq='d6']").click(); pg.wait_for_timeout(200)
        pg.locator("button", has_text="今の局面から作る").click(); pg.wait_for_timeout(300)
        mp = pg.evaluate("C.setupMap")
        check(f"{tag}: '今の局面から作る' edits the position on the board", mp.get("d6") == "p" and "d7" not in mp and pg.locator(".sidebtn.w").get_attribute("aria-pressed") == "true", mp)
        pg.locator("button", has_text="戻る").last.click(); pg.wait_for_timeout(200)
        check(f"{tag}: the start screen offers the last position made", pg.locator("button", has_text="前に作った局面から").count() == 1)
        c.close()
    print("errors:", errors)
    b.close()
httpd.shutdown()
print("SUMMARY", sum(1 for r in results if r[1]), "/", len(results))
