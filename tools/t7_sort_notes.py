"""Step 7: the order of the games (by date of play first) and the annotations chess.com and others put
in a PGN (!, ?, ??, !?, ?! and comments). Also: nothing fixed sits at the top edge of the screen
(that brings back the blur under the iPad status bar) and the folder box is not cut short.
iPad mini, portrait and landscape. Pass a PGN file as the first argument to look at it as well (not kept)."""
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from mockgh import MockRepo, attach, serve
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / "tools" / "shots"; SHOTS.mkdir(exist_ok=True)
MIG = ROOT / "tools" / "sample-migration.json"
EXTRA = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else None
httpd = serve(str(ROOT), 8770)
repo = MockRepo()
results = []; errors = []
def check(name, ok, info=""):
    results.append((name, bool(ok))); print(("PASS " if ok else "FAIL ") + name, info)
URL = "http://127.0.0.1:8770/"
NEXT = "button.wood[aria-label='1手進む']"

# three made-up games: chess.com style (NAG + %c_effect + %clk), a text comment, and plain
PGN = """[Event "Live Chess"]
[Site "Chess.com"]
[Date "2025.01.05"]
[White "Alpha"]
[Black "Beta"]
[Result "1-0"]
[UTCTime "09:10:00"]

1. e4 {[%clk 0:14:58]} e5 2. Nf3 Nc6 3. Bc4 Qe7 $6 {[%c_effect e7;square;e7;type;Inaccuracy;persistent;true]}
4. O-O Nf6 5. Nc3 d6 6. d4 Be6 $4 {[%c_effect e6;square;e6;type;Blunder;persistent;true]} 7. d5 $1
{[%c_effect d5;square;d5;type;GreatFind;persistent;true]} Qd7 $2 {Mistake. Bd7 was best.} 8. dxe6 fxe6 9. Bg5!? (9. Ng5 d5) h6?! 1-0

[Event "Club"]
[Date "2026.03.01"]
[White "Gamma"]
[Black "Delta"]
[Result "0-1"]

1. d4 d5 2. c4 e6 0-1

[Event "Open"]
[Date "2024.07.20"]
[White "Epsilon"]
[Black "Zeta"]
[Result "1/2-1/2"]

1. c4 c5 2. Nc3 Nc6 1/2-1/2
"""

def ply(pg): return pg.locator(".ply").inner_text().strip()
def go_to(pg, n):
    if n == 0: pg.locator("button.wood[aria-label='最初へ']").click()
    else: pg.locator(f".moves [data-ply='{n}']").click()
    pg.wait_for_timeout(250)
def top_fixed(pg):
    # visible fixed elements whose box reaches the top edge of the screen
    return pg.evaluate("""() => Array.from(document.querySelectorAll('body *')).filter(el => {
        const cs = getComputedStyle(el); if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.top < 1 && r.bottom > 0;
      }).map(el => el.id || el.className)""")

with sync_playwright() as p:
    b = p.chromium.launch()
    for name in ["iPad Mini", "iPad Mini landscape"]:
        wide = "landscape" in name; tag = "横" if wide else "縦"
        dev = dict(p.devices[name]); dev.pop("default_browser_type", None)
        c = b.new_context(**dev); attach(c, repo)
        pg = c.new_page(); pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.goto(URL); pg.wait_for_timeout(600)
        if pg.locator("#su-owner").count() and pg.locator("#su-owner").is_visible():
            pg.fill("#su-owner", "takahirosakaberu-gif"); pg.fill("#su-token", "github_pat_TEST"); pg.click("text=接続する"); pg.wait_for_timeout(1200)
            if pg.locator("#mig-file").count():
                pg.set_input_files("#mig-file", str(MIG)); pg.wait_for_timeout(2500); pg.click("#mig-done"); pg.wait_for_timeout(800)
        if not wide:
            pg.goto(URL + "#import"); pg.wait_for_timeout(300)
            pg.fill("#pgn-text", PGN); pg.click("#parse"); pg.wait_for_timeout(800)
            pg.click("#do-import"); pg.wait_for_timeout(1500)
            check("imported the three games", "3 局" in pg.locator("#import-summary").inner_text(), pg.locator("#import-summary").inner_text())
            if EXTRA:
                pg.goto(URL + "#import"); pg.wait_for_timeout(300)
                pg.set_input_files("#pgn-file", str(EXTRA)); pg.wait_for_timeout(1200); pg.click("#do-import"); pg.wait_for_timeout(1500)
        pg.goto(URL + "#library"); pg.wait_for_timeout(800)

        # ---- order ----
        if wide:
            names = lambda: pg.locator("#list .item").all_inner_texts()
        else:
            if not pg.locator(".card-g").count():
                pg.locator(".card-f", has_text="すべての棋譜").locator(".open").click(); pg.wait_for_timeout(500)
            names = lambda: pg.locator(".card-g").all_inner_texts()
        order = lambda: [k for k in ("Gamma", "Alpha", "Epsilon") if True and any(k in t for t in names())] and \
            sorted(("Gamma", "Alpha", "Epsilon"), key=lambda k: next(i for i, t in enumerate(names()) if k in t))
        check(f"{tag}: the sort control is shown", pg.locator("#sort").is_visible())
        check(f"{tag}: default is date of play, newest first", pg.locator("#sort").input_value() == "date-desc", pg.locator("#sort").input_value())
        check(f"{tag}: newest game first", order() == ["Gamma", "Alpha", "Epsilon"], order())
        pg.select_option("#sort", "date-asc"); pg.wait_for_timeout(400)
        check(f"{tag}: oldest first", order() == ["Epsilon", "Alpha", "Gamma"], order())
        pg.reload(); pg.wait_for_timeout(1200)
        if not wide and not pg.locator(".card-g").count():
            pg.locator(".card-f", has_text="すべての棋譜").locator(".open").click(); pg.wait_for_timeout(500)
        check(f"{tag}: the order is kept after reopening", pg.locator("#sort").input_value() == "date-asc" and order() == ["Epsilon", "Alpha", "Gamma"], order())
        pg.select_option("#sort", "date-desc"); pg.wait_for_timeout(400)
        pg.screenshot(path=str(SHOTS / f"16-sort-{'landscape' if wide else 'portrait'}.png"))

        # ---- annotations ----
        if wide:
            pg.locator("#list .item", has_text="Alpha").click()
        else:
            pg.locator(".card-g", has_text="Alpha").locator(".open").click()
        pg.wait_for_timeout(800)
        go_to(pg, 0)
        syms = pg.locator(".moves .nag").all_inner_texts()
        check(f"{tag}: symbols in the move list", syms == ["?!", "??", "!", "?", "!?", "?!"], syms)
        check(f"{tag}: no note at the start", pg.locator(".movenote .head, .movenote .txt").count() == 0)
        go_to(pg, 12)   # 6... Be6 ??
        check(f"{tag}: badge on the board", pg.locator(".board .badge").inner_text() == "??", pg.locator(".board .badge").all_inner_texts())
        note = pg.locator(".movenote").inner_text()
        check(f"{tag}: note names the move and the verdict", "Be6" in note and "大悪手" in note, note.replace("\n", " / "))
        go_to(pg, 14)   # 7... Qd7 ? with a text comment
        note = pg.locator(".movenote").inner_text()
        check(f"{tag}: the comment text is shown", "Bd7 was best." in note and "悪手" in note, note.replace("\n", " / "))
        check(f"{tag}: clock and effect commands are not shown", "%" not in pg.locator(".moves").inner_text() + note)
        pg.screenshot(path=str(SHOTS / f"17-notes-{'landscape' if wide else 'portrait'}.png"))
        go_to(pg, 16)   # 8... fxe6, nothing
        check(f"{tag}: a plain move has no badge or note", pg.locator(".board .badge").count() == 0 and pg.locator(".movenote .head, .movenote .txt").count() == 0)
        pg.locator("button.wood[aria-label='最後へ']").click(); pg.wait_for_timeout(300)
        check(f"{tag}: variations are left out", ply(pg).startswith("18 /"), ply(pg))

        # ---- top edge and folder box ----
        pg.mouse.wheel(0, 400); pg.wait_for_timeout(200)
        check(f"{tag}: nothing fixed touches the top edge", top_fixed(pg) == [], top_fixed(pg))
        pg.click("#menu-btn"); pg.wait_for_timeout(400)
        mast = pg.evaluate("document.querySelector('.masthead').getBoundingClientRect().bottom")
        if not wide:
            dr = pg.evaluate("document.getElementById('drawer').getBoundingClientRect().top")
            check(f"{tag}: the open drawer starts below the masthead", dr >= mast - 1, (dr, mast))
            check(f"{tag}: nothing fixed touches the top edge with the drawer open", top_fixed(pg) == [], top_fixed(pg))
            pg.screenshot(path=str(SHOTS / "18-drawer-below-masthead.png"))
        check(f"{tag}: the folder tree is not cut short", pg.evaluate("getComputedStyle(document.getElementById('ftree')).maxHeight") == "none")
        if EXTRA:
            pg.click("#menu-btn") if not wide else None
            pg.wait_for_timeout(300)
            pg.goto(URL + "#library"); pg.wait_for_timeout(800)
            pg.screenshot(path=str(SHOTS / f"19-extra-{tag}.png"))
        c.close()
    print("errors:", errors)
    b.close()
httpd.shutdown()
print("SUMMARY", sum(1 for r in results if r[1]), "/", len(results))
