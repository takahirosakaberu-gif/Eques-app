"""Step 9: variations (written from the board, nested, shown under the move they replace, with own comments, removed
from a move on, kept after reopening, put into the copied PGN, and read from an imported PGN) and the captured pieces
with the material lead under the names. iPad mini, portrait and landscape."""
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from mockgh import MockRepo, attach, serve
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / "tools" / "shots"; SHOTS.mkdir(exist_ok=True)
MIG = ROOT / "tools" / "sample-migration.json"
httpd = serve(str(ROOT), 8775)
repo = MockRepo()
results = []; errors = []
def check(name, ok, info=""):
    results.append((name, bool(ok))); print(("PASS " if ok else "FAIL ") + name, info)
URL = "http://127.0.0.1:8775/"
PREV = "button.wood[aria-label='1手戻る']"
# an invented short game with a variation, a nested variation, a comment and a NAG inside
PGN_VARS = """[Event "変化の試し"]
[White "試し白"]
[Black "試し黒"]
[Result "*"]

1. e4 e5 2. Nf3 (2. f4 exf4 {キングズ・ギャンビット} (2... d5 3. exd5) 3. Nf3) 2... Nc6 3. Bb5 a6 (3... Nf6 $1 4. O-O) 4. Ba4 *
"""

def sq(pg, s): pg.locator(f"#detail .board [data-sq='{s}']").click(); pg.wait_for_timeout(80)
def mv(pg, a, b): sq(pg, a); sq(pg, b); pg.wait_for_timeout(250)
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
def caps(pg):
    return pg.evaluate("() => [...D.head.querySelectorAll('.caps')].map(c => c.textContent.replace(/\\uFE0E/g, ''))")

with sync_playwright() as p:
    b = p.chromium.launch()
    for name in ["iPad Mini", "iPad Mini landscape"]:
        wide = "landscape" in name; tag = "横" if wide else "縦"; o = "landscape" if wide else "portrait"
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
        open_game(pg, wide, "エバーグリーン")
        gid = game_id(pg, "Adolf Anderssen")
        pg.evaluate("id => { const g = S.games.get(id); }", gid)

        # ---- captured pieces ----
        go_to(pg, 0)
        cp = caps(pg)
        check(f"{tag}: nothing captured at the start", cp == ["", ""], cp)
        go_to(pg, 8)   # 4... Bxb4
        cp = caps(pg)
        check(f"{tag}: a pawn taken by black, +1 under black", cp[0] == "" and cp[1] == "♙+1", cp)
        go_to(pg, 34)  # 17... gxf6
        cp = caps(pg); want = pg.evaluate("() => { const c = capturedOf(replay.currentFen()); return [c.byWhite.length, c.byBlack.length, c.lead]; }")
        check(f"{tag}: later in the game the rows follow the board", cp[0].count("♟") + cp[0].count("♞") + cp[0].count("♝") + cp[0].count("♜") + cp[0].count("♛") == want[0]
              and sum(cp[1].count(x) for x in "♙♘♗♖♕") == want[1] and (("+%d" % abs(want[2])) in "".join(cp) if want[2] else "+" not in "".join(cp)), (cp, want))
        check(f"{tag}: the rows sit under the names", pg.locator(".match-head .mside-wrap.w .caps").count() == 1 and pg.locator(".match-head .mside-wrap.b .caps").count() == 1)
        pg.screenshot(path=str(SHOTS / f"22-caps-{o}.png"))

        # ---- write a variation: 13... Bxc3 14. Nxc3 instead of 13... Bb6 ----
        go_to(pg, 25)  # after 13. Qa4
        pg.locator(".movenote .add-var").click(); pg.wait_for_timeout(200)
        check(f"{tag}: the bar says a variation is being written", pg.locator(".varbar.entering").is_visible() and "変化を入力中" in pg.locator(".varbar").inner_text())
        mv(pg, "a5", "c3"); mv(pg, "b1", "c3")
        check(f"{tag}: the moves show in the bar", "13… Bxc3 14. Nxc3" in pg.locator(".varbar").inner_text(), pg.locator(".varbar").inner_text().replace("\n", " "))
        pg.screenshot(path=str(SHOTS / f"23-var-entry-{o}.png"))
        pg.locator(".varbar .btn.primary", has_text="完了").click(); pg.wait_for_timeout(600)
        vs = pg.evaluate("id => MEM.get('games/' + id).v.vs", gid)
        check(f"{tag}: saved as a variation of move 26", vs and len(vs) == 1 and vs[0]["at"] == 26 and vs[0]["m"] == ["Bxc3", "Nxc3"] and vs[0]["par"] is None, vs)
        v1 = vs[0]["id"]
        var = pg.locator(".moves .var").first
        check(f"{tag}: shown under 13... Bb6 in the move list", var.is_visible() and "13… Bxc3 14. Nxc3" in var.inner_text().replace("\n", " ")
              and pg.evaluate("() => { const v = document.querySelector('.moves .var'); const p = v.previousElementSibling; return p && p.dataset.ply === '26'; }"), var.inner_text())
        check(f"{tag}: the board stays on the variation", "変化を表示中" in pg.locator(".varbar").inner_text() and pg.locator(".ply").first.inner_text().startswith("変化"), pg.locator(".ply").first.inner_text())
        # following moves already there while starting to write
        go_to(pg, 25)
        pg.locator(".movenote .add-var").click(); pg.wait_for_timeout(200)
        mv(pg, "a5", "b6")   # the game's own move: just follows it
        check(f"{tag}: a move already in the game is followed, not written", pg.evaluate("replay.entry.moves.length") == 0 and pg.evaluate("replay.entry.base.i") == 26)
        pg.locator(".varbar .btn", has_text="やめる").click(); pg.wait_for_timeout(300)
        # nested variation: 14. Kh1 instead of 14. Nxc3
        pg.locator(f".moves .var button[data-v='{v1}'][data-i='1']").click(); pg.wait_for_timeout(250)
        pg.locator(".movenote .add-var").click(); pg.wait_for_timeout(200)
        mv(pg, "g1", "h1")
        pg.locator(".varbar .btn.primary", has_text="完了").click(); pg.wait_for_timeout(600)
        vs = pg.evaluate("id => MEM.get('games/' + id).v.vs", gid)
        v2 = [v for v in vs if v["id"] != v1]
        check(f"{tag}: a variation inside the variation", len(vs) == 2 and v2 and v2[0]["par"] == v1 and v2[0]["at"] == 2 and v2[0]["m"] == ["Kh1"], vs)
        check(f"{tag}: shown one step further in", pg.locator(".moves .var.d2").count() == 1 and "14. Kh1" in pg.locator(".moves .var.d2").inner_text())
        # going back walks out to the line it came from
        pg.locator(PREV).click(); pg.wait_for_timeout(200)
        check(f"{tag}: back from the first move goes to the parent line", pg.evaluate("[replay.vp && replay.vp.v, replay.vp && replay.vp.i]") == [v1, 1])
        pg.locator(PREV).click(); pg.wait_for_timeout(200)
        check(f"{tag}: and on to the main line", pg.evaluate("replay.vp") is None and pg.evaluate("replay.ply") == 25 and pg.locator(".varbar").is_hidden())
        # comment on a variation move
        pg.locator(f".moves .var button[data-v='{v1}'][data-i='2']").click(); pg.wait_for_timeout(250)
        pg.locator(".movenote .mine-tools .linkish").first.click(); pg.wait_for_timeout(150)
        pg.locator(".movenote .my-edit").fill("白が良い"); pg.locator(".movenote .btn.primary").click(); pg.wait_for_timeout(600)
        mc = pg.evaluate("id => MEM.get('games/' + id).v.mc", gid)
        check(f"{tag}: a comment on a variation move", mc.get(f"{v1}:2") == "白が良い" and "✎ 白が良い" in pg.locator(".moves .var").first.inner_text(), mc)
        check(f"{tag}: listed with the others", "変化 14. Nxc3" in pg.locator(".mclist").inner_text())
        pg.screenshot(path=str(SHOTS / f"24-var-view-{o}.png"))
        # PGN with variations
        out = pg.evaluate("""() => { const t = replay.exportPgn(D.pgn); const p = parseGame(t); return [t, p.ok, p.verbose.length, replay.moves.length, (p.vars || []).map(v => [v.par ? 'n' : 'm', v.at, v.m.join(' ')])]; }""")
        check(f"{tag}: the copied PGN carries the variations", out[1] and out[2] == out[3] and ["m", 26, "Bxc3 Nxc3"] in out[4] and ["n", 2, "Kh1"] in out[4] and "{白が良い}" in out[0], (out[4], out[0][-260:]))
        # reopen
        pg.reload(); pg.wait_for_timeout(1500)
        if not pg.locator(".moves").count() or not pg.locator(".moves").is_visible(): open_game(pg, wide, "エバーグリーン")
        check(f"{tag}: variations shown again after reopening", pg.locator(".moves .var").count() == 2)
        # remove the nested one from its first move
        pg.locator(".moves .var.d2 button").first.click(); pg.wait_for_timeout(250)
        pg.locator(".varbar .btn", has_text="この手から消す").click(); pg.wait_for_timeout(600)
        vs = pg.evaluate("id => MEM.get('games/' + id).v.vs", gid)
        check(f"{tag}: 'この手から消す' removes it", len(vs) == 1 and vs[0]["id"] == v1 and pg.locator(".moves .var").count() == 1, vs)
        # cut the first one after its first move, then remove it too
        pg.locator(f".moves .var button[data-v='{v1}'][data-i='2']").click(); pg.wait_for_timeout(250)
        pg.locator(".varbar .btn", has_text="この手から消す").click(); pg.wait_for_timeout(600)
        vs = pg.evaluate("id => MEM.get('games/' + id).v.vs", gid); mc = pg.evaluate("id => MEM.get('games/' + id).v.mc", gid)
        check(f"{tag}: cut from the second move, its comment goes too", vs[0]["m"] == ["Bxc3"] and f"{v1}:2" not in mc, (vs, mc))
        pg.locator(f".moves .var button[data-v='{v1}'][data-i='1']").click(); pg.wait_for_timeout(250)
        pg.locator(".varbar .btn", has_text="この手から消す").click(); pg.wait_for_timeout(600)
        check(f"{tag}: all removed", pg.evaluate("id => MEM.get('games/' + id).v.vs", gid) == [] and pg.locator(".moves .var").count() == 0)

        # ---- a PGN that already has variations ----
        if not wide:
            pg.goto(URL + "#import"); pg.wait_for_timeout(400)
            pg.fill("#pgn-text", PGN_VARS); pg.click("#parse"); pg.wait_for_timeout(400); pg.click("#do-import"); pg.wait_for_timeout(1200)
        pg.goto(URL + "#library"); pg.wait_for_timeout(600)
        pg.evaluate("() => { for (const [id, g] of S.games) if (g.white === '試し白') selectGame(id); }"); pg.wait_for_timeout(1000)
        txt = [t.replace("\n", " ") for t in pg.locator(".moves .var").all_inner_texts()]
        check(f"{tag}: variations from the PGN are shown", len(txt) == 3 and "2. f4 exf4" in txt[0] and "キングズ・ギャンビット" in txt[0] and "2… d5 3. exd5" in txt[1] and "3… Nf6" in txt[2], txt)
        check(f"{tag}: nested one indented, NAG shown", pg.locator(".moves .var.d2").count() == 1 and pg.locator(".moves .var .nag").count() == 1)
        pg.locator(".moves .var button", has_text="exf4").click(); pg.wait_for_timeout(250)
        check(f"{tag}: the board shows the variation", pg.evaluate("replay.currentFen()").startswith("rnbqkbnr/pppp1ppp/8/8/4Pp2/8/PPPP2PP/RNBQKBNR w"), pg.evaluate("replay.currentFen()"))
        check(f"{tag}: a PGN variation cannot be removed", pg.locator(".varbar .btn", has_text="この手から消す").count() == 0)
        pg.locator(".varbar .btn", has_text="本線に戻る").click(); pg.wait_for_timeout(250)
        check(f"{tag}: '本線に戻る' goes to where it branched", pg.evaluate("replay.vp") is None and pg.evaluate("replay.ply") == 2)
        c.close()
    print("errors:", errors)
    b.close()
httpd.shutdown()
print("SUMMARY", sum(1 for r in results if r[1]), "/", len(results))
