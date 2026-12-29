"""Step 10: the move buttons under the board stay on screen (long names, captured pieces, a variation, a larger text
size), the settings open from the backup button, and a folder has a button back to one level up."""
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from mockgh import MockRepo, attach, serve
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / "tools" / "shots"; SHOTS.mkdir(exist_ok=True)
MIG = ROOT / "tools" / "sample-migration.json"
httpd = serve(str(ROOT), 8776)
repo = MockRepo()
results = []; errors = []
def check(name, ok, info=""):
    results.append((name, bool(ok))); print(("PASS " if ok else "FAIL ") + name, info)
URL = "http://127.0.0.1:8776/"
# invented header values; the long names are what matters
PGN = '[White "Petrosian, Tigran Vartanovich"]\n[Black "Spassky, Boris Vasilievich"]\n[Event "World Championship Match"]\n[Date "1966.04.11"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Bxc6 dxc6 1-0\n'

def connect(pg):
    pg.goto(URL); pg.wait_for_timeout(600)
    if pg.locator("#su-owner").is_visible():
        pg.fill("#su-owner", "takahirosakaberu-gif"); pg.fill("#su-token", "github_pat_TEST"); pg.click("text=接続する"); pg.wait_for_timeout(1200)
        if pg.locator("#mig-file").count():
            pg.set_input_files("#mig-file", str(MIG)); pg.wait_for_timeout(2500); pg.click("#mig-done"); pg.wait_for_timeout(800)
def nav_fits(pg):
    pg.evaluate("window.scrollTo(0, 0)"); pg.wait_for_timeout(300)
    r = pg.evaluate("() => [document.querySelector('#detail .navbar').getBoundingClientRect().bottom, innerHeight, document.querySelector('#detail .board').getBoundingClientRect().width]")
    return r[0] <= r[1], r

with sync_playwright() as p:
    b = p.chromium.launch()
    first = True
    for name in ["iPad Mini", "iPad Mini landscape", "iPad (gen 7) landscape", "iPad Pro 11 landscape"]:
        tag = name
        dev = dict(p.devices[name]); dev.pop("default_browser_type", None)
        c = b.new_context(**dev); attach(c, repo)
        pg = c.new_page(); pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.on("dialog", lambda d: d.accept())
        connect(pg)
        if first:
            pg.goto(URL + "#import"); pg.wait_for_timeout(300)
            pg.fill("#pgn-text", PGN); pg.click("#parse"); pg.wait_for_timeout(400); pg.click("#do-import"); pg.wait_for_timeout(1200)
            pg.evaluate("Sync.flushNow()")   # so the next device finds it
            pg.wait_for_function("Sync.pendingCount() === 0 && SYNC.state !== 'syncing'", timeout=20000); pg.wait_for_timeout(500)
            first = False
        pg.goto(URL + "#library"); pg.wait_for_timeout(800)
        pg.wait_for_function("() => { for (const [id, g] of S.games) if ((g.white || '').startsWith('Petrosian')) return MEM.has('pgns/' + id); return false; }", timeout=20000)
        pg.evaluate("() => { for (const [id, g] of S.games) if ((g.white || '').startsWith('Petrosian')) selectGame(id); }"); pg.wait_for_timeout(1500)
        ok, r = nav_fits(pg)
        check(f"{tag}: the move buttons are on screen with long names", ok and r[2] >= 440, r)
        nm = pg.evaluate("() => [...document.querySelectorAll('.match-head .mside .nm')].map(n => [n.scrollWidth <= n.clientWidth + 1, getComputedStyle(n).fontSize])")
        check(f"{tag}: long names are shown whole, both at the same size", all(x[0] for x in nm) and nm[0][1] == nm[1][1], nm)
        sym = pg.evaluate("""() => { const hd = document.querySelector('.match-head').getBoundingClientRect();
          const c = [...document.querySelectorAll('.match-head .mside .nm')].map(n => { const r = n.getBoundingClientRect(); return (r.left + r.right) / 2; });
          return [document.querySelectorAll('.match-head .side-dot').length, c[0] - hd.left, hd.right - c[1], hd.width]; }""")
        check(f"{tag}: no white / black marks by the names, and the names mirror each other", sym[0] == 0 and abs(sym[1] - sym[2]) < 3 and abs(sym[1] - sym[3] / 4) < sym[3] * 0.06, sym)
        check(f"{tag}: a long name stays on one line", pg.evaluate("() => [...document.querySelectorAll('.match-head .mside .nm')].every(n => n.getBoundingClientRect().height < 40)"))
        go_first = "button.wood[aria-label='最初へ']"
        pg.locator(go_first).click(); pg.wait_for_timeout(300)
        top0 = pg.evaluate("document.querySelector('#detail .board').getBoundingClientRect().top + scrollY")
        check(f"{tag}: over the board only the players (no date, event or Favorite)", pg.locator(".match-head .sub").count() == 0 and pg.locator(".match-head .fav-btn").count() == 0 and "1966" not in pg.locator(".match-head").inner_text())
        check(f"{tag}: the date and the event are in the facts, with the Favorite button", "1966" in pg.locator("#detail .facts").inner_text() and "World Championship" in pg.locator("#detail .facts").inner_text() and pg.locator(".info .favrow .fav-btn").count() == 1)
        pg.locator(".moves [data-ply='7']").click(); pg.wait_for_timeout(400)   # captured pieces show up
        top1 = pg.evaluate("document.querySelector('#detail .board').getBoundingClientRect().top + scrollY")
        check(f"{tag}: the board does not move when pieces are taken", abs(top1 - top0) < 0.5 and "+" in pg.locator(".match-head").inner_text(), (top0, top1))
        ok, r = nav_fits(pg)
        check(f"{tag}: still on screen with captured pieces", ok, r)
        pg.locator(".movenote .add-var").click(); pg.wait_for_timeout(500)
        ok, r = nav_fits(pg)
        check(f"{tag}: still on screen while writing a variation", ok, r)
        pg.locator(".varbar .btn", has_text="やめる").click(); pg.wait_for_timeout(300)
        if "Mini" in name and "landscape" not in name:
            pg.screenshot(path=str(SHOTS / "25-fit-portrait.png"))
            fb = pg.locator(".info .favrow .fav-btn"); fb.scroll_into_view_if_needed(); fb.click(); pg.wait_for_timeout(500)
            gid = pg.evaluate("S.selId")
            check("Favorite from the facts", pg.evaluate("id => !!MEM.get('games/' + id).v.fav", gid) and fb.get_attribute("aria-pressed") == "true")
            fb.click(); pg.wait_for_timeout(500)
            pg.evaluate("window.scrollTo(0, 0)")
            # larger text in the settings: opened from the backup button
            check("the masthead has a single button on the right", pg.locator(".masthead button", has_text="設定").count() == 0 and "⚙" in pg.locator("#sync-chip").inner_text())
            pg.click("#sync-chip"); pg.wait_for_timeout(300)
            check("the backup sheet leads to the settings", pg.locator("#settings-btn").is_visible() and "設定" in pg.locator("#settings-btn").inner_text())
            pg.click("#settings-btn"); pg.wait_for_timeout(400)
            check("the settings open", pg.locator("#settings-overlay").is_visible())
            check("no autoplay speed in the settings", "自動再生" not in pg.locator("#settings-overlay").inner_text() and pg.locator("#set-speed").count() == 0)
            sw = pg.locator(".accents .swatch")
            check("five theme colours to choose from", sw.count() == 5, sw.all_inner_texts())
            sw.filter(has_text="紺").click(); pg.wait_for_timeout(300)
            th = pg.evaluate("() => [document.documentElement.dataset.accent, getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(), document.querySelector('meta[name=theme-color]').content, getComputedStyle(document.querySelector('.masthead')).backgroundColor]")
            check("a theme colour changes the accent and the status bar colour", th[0] == "navy" and th[1] == "#1f3d6b" and th[2] == "#f8f9fb" and th[3] == "rgb(248, 249, 251)", th)
            check("the theme is kept in the shared settings", pg.evaluate("SET.accent") == "navy")
            sw.filter(has_text="深緑").click(); pg.wait_for_timeout(300)
            check("back to the dark green", pg.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()") == "#1e5a43")
            check("no setting for the long names any more", pg.locator("#set-fitnames").count() == 0)
            pg.evaluate("() => { LOCAL.text = 'xlarge'; applyLocal(); window.dispatchEvent(new Event('resize')); }"); pg.keyboard.press("Escape"); pg.wait_for_timeout(600)
            ok, r = nav_fits(pg)
            check("still on screen with a larger text size", ok, r)
            pg.evaluate("() => { LOCAL.text = 'standard'; applyLocal(); window.dispatchEvent(new Event('resize')); }"); pg.wait_for_timeout(400)
            # folders: back to one level up
            pg.locator(".back").click(); pg.wait_for_timeout(400)
            pg.evaluate("() => selectFolder('all')"); pg.wait_for_timeout(400)
            check("no back button on the folder list itself", pg.locator(".back-folder").count() == 0)
            pg.locator(".card-f", has_text="見本").locator(".open").click(); pg.wait_for_timeout(500)
            bb = pg.locator(".back-folder")
            check("inside a folder: a button back to the folder list", bb.is_visible() and "フォルダ一覧へ戻る" in bb.inner_text(), bb.inner_text() if bb.count() else "")
            pg.screenshot(path=str(SHOTS / "26-folder-back.png"))
            bb.click(); pg.wait_for_timeout(500)
            check("it goes back to the folder list", pg.locator(".card-f", has_text="見本").is_visible() and pg.locator(".back-folder").count() == 0)
            # a folder inside a folder goes back to its parent
            sample = pg.evaluate("() => { for (const [k, f] of S.folders) if (f.name === '見本') return k; }")
            kid = pg.evaluate("p => createFolder('章1', p)", sample); pg.wait_for_timeout(500)
            pg.evaluate("k => selectFolder(k)", kid); pg.wait_for_timeout(400)
            bb = pg.locator(".back-folder")
            check("from a folder inside a folder: back to its parent", "「見本」へ戻る" in bb.inner_text(), bb.inner_text())
            bb.click(); pg.wait_for_timeout(400)
            check("and it opens the parent", pg.evaluate("S.folder") == sample)
        c.close()
    print("errors:", errors)
    b.close()
httpd.shutdown()
print("SUMMARY", sum(1 for r in results if r[1]), "/", len(results))
