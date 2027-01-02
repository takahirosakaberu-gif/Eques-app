"""Step 12: "マスの支配" — the squares the pieces control, as a coloured layer over the board: by piece, by side,
painted by hand; colours and strength; taps belong to the layer while it is on; the board does not move."""
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from mockgh import MockRepo, attach, serve
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / "tools" / "shots"; SHOTS.mkdir(exist_ok=True)
httpd = serve(str(ROOT), 8778)
results = []; errors = []
def check(name, ok, info=""):
    results.append((name, bool(ok))); print(("PASS " if ok else "FAIL ") + name, info)
URL = "http://127.0.0.1:8778/"
LAYER = """sel => { const o = { w: [], b: [], x: [] }; for (const e of document.querySelectorAll(sel + ' .ctl-layer > span')) for (const k of 'wbx') if (e.classList.contains('c' + k)) o[k].push(e.dataset.c);
  for (const k in o) o[k] = o[k].sort().join(' '); return o; }"""
BOX = "(() => { const r = document.querySelector('#detail .board').getBoundingClientRect(); return [r.left, r.top + scrollY, r.width].map(x => Math.round(x * 10) / 10); })()"

with sync_playwright() as p:
    b = p.chromium.launch()
    for name in ["iPad Mini", "iPad Mini landscape", "PC"]:
        repo = MockRepo(); touch = name != "PC"; wide = name != "iPad Mini"
        dev = dict(p.devices[name]) if touch else {"viewport": {"width": 1440, "height": 800}}; dev.pop("default_browser_type", None)
        c = b.new_context(**dev); attach(c, repo)
        pg = c.new_page(); pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.goto(URL); pg.wait_for_timeout(600)
        pg.fill("#su-owner", "takahirosakaberu-gif"); pg.fill("#su-token", "github_pat_TEST"); pg.click("text=接続する"); pg.wait_for_timeout(1200)
        pg.set_input_files("#mig-file", str(ROOT / "tools/sample-migration.json")); pg.wait_for_timeout(2500); pg.click("#mig-done"); pg.wait_for_timeout(800)
        pg.evaluate("() => { for (const [id, g] of S.games) if ((g.title || '').includes('エバーグリーン')) selectGame(id); }"); pg.wait_for_timeout(900)
        sq = lambda s, root="#detail": pg.locator(f"{root} .board [data-sq='{s}']").tap() if touch else pg.locator(f"{root} .board [data-sq='{s}']").click()
        layer = lambda root="#detail": pg.evaluate(LAYER, root)
        key = lambda k, root="#detail": (pg.locator(f"{root} .ctl-panel [data-k='{k}']").click(), pg.wait_for_timeout(150))
        ply = lambda: pg.evaluate("replay.ply")
        toggle = pg.locator("#mast-ctl") if wide else pg.locator("#detail .subbar .ctl-toggle")

        box0 = pg.evaluate(BOX)
        toggle.click(); pg.wait_for_timeout(300)
        check(f"{name}: turning it on does not move the board", pg.evaluate(BOX) == box0, (box0, pg.evaluate(BOX)))
        vis = pg.evaluate("""() => { const a = document.querySelector('#detail .board').getBoundingClientRect(), m = document.querySelector('.masthead').getBoundingClientRect();
          return a.top >= m.bottom - 1 && a.bottom <= innerHeight && [...document.querySelectorAll('#detail .ctl-row')].every(r => r.getBoundingClientRect().bottom <= innerHeight); }""")
        check(f"{name}: the whole board and its buttons are on the screen together", vis)
        check(f"{name}: nothing is coloured at first", layer() == {"w": "", "b": "", "x": ""})
        sq("g1"); pg.wait_for_timeout(200)
        check(f"{name}: a piece colours the squares it controls, its own pieces too", layer() == {"w": "e2 f3 h3", "b": "", "x": ""}, layer())
        check(f"{name}: a tap on the board does not step through the game", ply() == 0)
        sq("g1"); sq("e4"); pg.wait_for_timeout(200)
        check(f"{name}: again takes it off, an empty square does nothing", layer() == {"w": "", "b": "", "x": ""})

        # a picked piece keeps its colour as it moves: 1. e4 — 2. Nf3
        sq("g1"); pg.evaluate("replay.go(3, false)"); pg.wait_for_timeout(200)
        check(f"{name}: the colour follows the piece (Nf3)", layer()["w"] == "d2 d4 e1 e5 g1 g5 h2 h4", layer())
        pg.evaluate("replay.go(0, false)"); pg.wait_for_timeout(200)
        check(f"{name}: and back again", layer()["w"] == "e2 f3 h3", layer())
        key("clear"); key("allw"); key("allb")
        L = layer()
        check(f"{name}: both sides at the start: ranks 1–3 and 6–8, without the rooks' corners", len(L["w"].split()) == 22 and len(L["b"].split()) == 22 and L["x"] == "" and "a1" not in L["w"], L)
        pg.evaluate("replay.go(22, false)"); pg.wait_for_timeout(200)
        L = layer(); check(f"{name}: squares both sides control get the third colour", len(L["x"].split()) > 5 and "d4" in L["x"], L["x"])
        pg.screenshot(path=str(SHOTS / f"28-control-{name.replace(' ', '-')}.png"))

        # by hand
        key("clear"); key("toolw"); sq("f4"); sq("e6"); key("toolb"); sq("e6"); sq("h4"); pg.wait_for_timeout(200)
        check(f"{name}: painted by hand, both colours make the third", layer() == {"w": "f4", "b": "h4", "x": "e6"}, layer())
        sq("h4"); pg.evaluate("replay.go(10, false)"); pg.wait_for_timeout(200)
        check(f"{name}: what was painted stays when the pieces move", layer() == {"w": "f4", "b": "", "x": "e6"}, layer())
        pg.evaluate("replay.go(22, false)"); pg.wait_for_timeout(200)
        check(f"{name}: and is there again on the way back", layer() == {"w": "f4", "b": "", "x": "e6"}, layer())
        # a picked piece survives a jump over many moves, and comes back after it was taken
        key("clear"); key("toolpiece"); pg.evaluate("replay.go(0, false)"); pg.wait_for_timeout(100)
        for s in ["f1", "b8"]: sq(s)
        pg.evaluate("replay.go(22, false)"); pg.wait_for_timeout(200)
        check(f"{name}: pieces keep their colour over a jump (Bf1 → c4, Nb8 → c6)", pg.evaluate("[...replay.ctl.picks.keys()].sort().join()") == "c4,c6", pg.evaluate("[...replay.ctl.picks.keys()].sort().join()"))
        pg.evaluate("replay.go(replay.fens.length - 1, false)"); pg.wait_for_timeout(100); pg.evaluate("replay.go(0, false)"); pg.wait_for_timeout(200)
        check(f"{name}: to the end and back: the same pieces are coloured, taken or not", layer()["w"] == "e2 g2" and layer()["b"] == "a6 c6 d7", layer())
        pg.evaluate("replay.go(22, false)"); pg.wait_for_timeout(100)
        key("clear"); key("allw"); key("toolw"); sq("c4"); n0 = "c4" in layer()["w"].split(); sq("c4"); n1 = "c4" in layer()["w"].split()
        check(f"{name}: a square coloured for the side can be rubbed out and put back", not n0 and n1)
        pg.evaluate("replay.flip()"); pg.wait_for_timeout(200)
        check(f"{name}: a turned board keeps the squares right", pg.evaluate("(() => { const a = document.querySelector(\"#detail .ctl-layer [data-c='a1']\").getBoundingClientRect(), b = document.querySelector(\"#detail .board [data-sq='a1']\").getBoundingClientRect(); return Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1; })()"))
        pg.evaluate("replay.flip()")

        # colours
        col = lambda: pg.evaluate("getComputedStyle(document.querySelector('#detail .ctl-layer .cw')).backgroundColor")
        seen = []
        for k in ["clear", "soft", "deep", "vivid", "amber"]: key("pal" + k); seen.append(col())
        check(f"{name}: five sets of colours", len(set(seen)) == 5, seen)
        key("palsoft"); mid = col(); key("depstrong"); check(f"{name}: and their strength", col() != mid)
        check(f"{name}: kept in the shared settings", pg.evaluate("[SET.ctlPal, SET.ctlDepth].join()") == "soft,strong")
        check(f"{name}: changing colours did not move the board", pg.evaluate(BOX) == box0, pg.evaluate(BOX))

        # adding a variation: taps are moves again
        pg.evaluate("replay.beginEntry()"); pg.wait_for_timeout(200)
        mv = pg.evaluate("new Chess(replay.entry.fens[0]).moves({ verbose: true })[0]")
        sq(mv["from"]); sq(mv["to"]); pg.wait_for_timeout(200)
        check(f"{name}: while adding a variation, a tap makes a move", pg.evaluate("replay.entry.moves.length") == 1)
        pg.evaluate("replay.endEntry(false)")

        toggle.click(); pg.wait_for_timeout(300)
        check(f"{name}: off: no colours, no panel", pg.locator("#detail .ctl-layer > span").count() == 0 and not pg.locator("#detail .ctl-panel").is_visible())
        if name == "iPad Mini":
            n = ply(); sq("g5"); pg.wait_for_timeout(300); check(f"{name}: off: a tap steps through the game again", ply() == n + 1, (n, ply()))
        if name == "PC":
            pg.keyboard.press("c"); pg.wait_for_timeout(200); check("PC: the C key turns it on", pg.evaluate("replay.ctl.on")); pg.keyboard.press("c")

        # the board of 手入力
        pg.evaluate("startComposeFrom(START_FEN, '')"); pg.wait_for_timeout(500)
        pg.locator(".ctl-compose .ctl-toggle").click(); pg.wait_for_timeout(200)
        sq("b1", "#compose-board"); pg.wait_for_timeout(200)
        check(f"{name}: works on the 手入力 board as well, without making a move", layer("#compose-board")["w"] == "a3 c3 d2" and pg.evaluate("C.sel") is None, layer("#compose-board"))
        key("toolw", "#view-compose"); sq("h5", "#compose-board"); pg.wait_for_timeout(100)
        key("toolmove", "#view-compose"); sq("b1", "#compose-board"); sq("c3", "#compose-board"); pg.wait_for_timeout(300)
        L = layer("#compose-board")
        check(f"{name}: 手入力: pieces can be moved with the colours on, and they stay", pg.evaluate("C.game.history().join()") == "Nc3" and L["w"] == "a2 a4 b1 b5 d1 d5 e2 e4 h5", (pg.evaluate("C.game.history().join()"), L))
        pg.evaluate("startComposeFrom(START_FEN, '')"); pg.wait_for_timeout(300)
        pg.locator(".ctl-compose .ctl-toggle").click(); sq("e2", "#compose-board"); sq("e4", "#compose-board"); pg.wait_for_timeout(300)
        check(f"{name}: closed, moves can be played again", pg.evaluate("C.game.history().join()") == "e4", pg.evaluate("C.game.history().join()"))
        check(f"{name}: no sideways scrolling", pg.evaluate("document.documentElement.scrollWidth <= innerWidth"))
        c.close()
    print("errors:", errors)
    b.close()
httpd.shutdown()
print("SUMMARY", sum(1 for r in results if r[1]), "/", len(results))
