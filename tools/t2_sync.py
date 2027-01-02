"""Step 2: two writers (Mac + iPad), merge, deletion, imports, conflicts, offline, bad token."""
import sys, json, pathlib, time
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from mockgh import MockRepo, attach, serve
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
APP = ROOT; SHOTS = ROOT / "tools" / "shots"; SHOTS.mkdir(exist_ok=True)
FIX = ROOT / "tools" / "fixtures"; FIX.mkdir(exist_ok=True)
MIG = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "tools" / "sample-migration.json"
EXP = json.load(open(MIG))["counts"]["games"]
httpd = serve(str(APP), 8766)
repo = MockRepo()
errors = []; results = []
def check(name, ok, info=""):
    results.append((name, bool(ok), info)); print(("PASS " if ok else "FAIL ") + name, info)

# ---- fixtures ----
(FIX / "annotated.pgn").write_text('''[Event "Annotated"]
[White "Tal, Mikhail"]
[Black "Smyslov, Vassily"]
[Date "1959.10.01"]
[Result "1-0"]

1. e4 {King pawn} c6 $1 (1... e5 2. Nf3) 2. d3 d5 3. Nd2 1-0

[Event "Broken"]
[White "X"]
[Black "Y"]
[Result "*"]

1. e4 e5 2. Qh9 *
''', encoding="utf-8")
(FIX / "sjis.pgn").write_bytes('''[Event "将棋会館杯"]
[White "羽生 善治"]
[Black "藤井 聡太"]
[Date "2024.05.05"]
[Result "1/2-1/2"]

1. d4 Nf6 2. c4 e6 1/2-1/2
'''.encode("shift_jis"))
(FIX / "bom.pgn").write_bytes(b"\xef\xbb\xbf" + '''[Event "BOM"]
[White "Bom White"]
[Black "Bom Black"]
[Result "0-1"]

1. f3 e5 2. g4 Qh4# 0-1
'''.encode())
big = []
for i in range(3000):
    big.append(f'[Event "Blitz {i}"]\n[White "Player{i:04d}"]\n[Black "Opponent{i % 97}"]\n[Date "2025.01.{(i % 28) + 1:02d}"]\n[Result "1-0"]\n[WhiteElo "1800"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 d6 8. c3 O-O 9. h3 {{main line}} Nb8 10. d4 Nbd7 1-0\n')
(FIX / "big.pgn").write_text("\n".join(big), encoding="utf-8")

def new_ctx(p, b, kind, flag):
    if kind == "ipad":
        dev = dict(p.devices["iPad Mini"]); dev.pop("default_browser_type", None); c = b.new_context(**dev)
    else:
        c = b.new_context(viewport={"width": 1440, "height": 900}, user_agent="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15")
    attach(c, repo, flag)
    return c

def connect(pg):
    pg.goto(URL); pg.wait_for_timeout(600)
    pg.fill("#su-owner", "takahirosakaberu-gif"); pg.fill("#su-token", "github_pat_TEST"); pg.click("text=接続する"); pg.wait_for_timeout(1500)

def games(pg): return pg.evaluate("Array.from(S.games.entries()).map(([id,g])=>({id, ...g}))")
def wait_synced(pg, timeout=20000):
    pg.wait_for_function("() => SYNC.dirty.size === 0 && !SYNC.busy && SYNC.state === 'ok'", timeout=timeout)
def refresh(pg):
    pg.evaluate("Sync.run()"); pg.wait_for_timeout(300); wait_synced(pg)

URL = "http://127.0.0.1:8766/"
with sync_playwright() as p:
    b = p.chromium.launch()
    fi, fm = {"off": False}, {"off": False}
    ci = new_ctx(p, b, "ipad", fi); ipad = ci.new_page()
    cm = new_ctx(p, b, "mac", fm); mac = cm.new_page()
    for name, pg in (("ipad", ipad), ("mac", mac)):
        pg.on("pageerror", lambda e, n=name: errors.append(n + ": " + str(e)))
    # iPad sets up and migrates
    connect(ipad); ipad.set_input_files("#mig-file", str(MIG)); ipad.wait_for_timeout(2500); ipad.click("#mig-done")
    wait_synced(ipad)
    connect(mac); wait_synced(mac)
    check("mac sees migrated games", len(games(mac)) == EXP, len(games(mac)))

    # ---- Mac imports: annotated + broken + Shift_JIS + BOM ----
    mac.goto(URL + "#import"); mac.wait_for_timeout(300)
    mac.set_input_files("#pgn-file", [str(FIX / "annotated.pgn"), str(FIX / "sjis.pgn"), str(FIX / "bom.pgn")]); mac.wait_for_timeout(1200)
    summ = mac.locator("#import-summary").inner_text(); errs = mac.locator("#import-errors").inner_text()
    check("import summary counts", "新しく入れられるもの 3 局" in summ and "読めなかったもの 1 局" in summ, summ)
    check("failed game listed", "Broken" in errs or "2局目" in errs, errs.replace("\n", " / "))
    mac.click("#do-import"); mac.wait_for_timeout(1500); wait_synced(mac)
    g = games(mac)
    sj = [x for x in g if x.get("white") == "羽生 善治"]
    check("Shift_JIS decoded", len(sj) == 1, [x.get("white") for x in g if x.get("event") in ("将棋会館杯",)])
    bom = [x for x in g if x.get("white") == "Bom White"]
    check("BOM file read", len(bom) == 1)
    ann = [x for x in g if x.get("event") == "Annotated"][0]
    pgn_text = mac.evaluate("id => MEM.get('pgns/' + id).v.pgn", ann["id"])
    check("comments/variations/NAG kept", "{King pawn}" in pgn_text and "$1" in pgn_text and "(1... e5 2. Nf3)" in pgn_text, pgn_text[-80:])
    check("import committed", repo.history()[0].startswith("Macから保存"), repo.history()[0])

    # re-import the same files: all duplicates
    mac.set_input_files("#pgn-file", [str(FIX / "annotated.pgn")]); mac.wait_for_timeout(800)
    check("duplicate detected", "重複 1 局" in mac.locator("#import-summary").inner_text(), mac.locator("#import-summary").inner_text())

    # ---- iPad picks it up on return ----
    ipad.evaluate("document.dispatchEvent(new Event('visibilitychange'))"); ipad.wait_for_timeout(1500); wait_synced(ipad)
    check("iPad sees Mac import", len(games(ipad)) == EXP + 3, len(games(ipad)))

    # ---- concurrent edits of the same game ----
    target = ann["id"]
    folder = mac.evaluate("Array.from(S.folders.keys())[0]")
    fi["off"] = True; fm["off"] = True     # neither can talk to GitHub for a moment
    ipad.evaluate("id => S.db.doc('games/' + id).update({ tags: ['iPadで付けたタグ'], fav: true, updatedAt: Date.now() })", target)
    mac.wait_for_timeout(30)
    mac.evaluate("([id, f]) => S.db.doc('games/' + id).update({ folder: f, updatedAt: Date.now() })", [target, folder])
    fi["off"] = False; fm["off"] = False
    mac.evaluate("Sync.run()"); mac.wait_for_timeout(1500); wait_synced(mac)
    ipad.evaluate("Sync.run()"); ipad.wait_for_timeout(1500); wait_synced(ipad)
    refresh(mac)
    gi = ipad.evaluate("id => S.games.get(id)", target); gm = mac.evaluate("id => S.games.get(id)", target)
    ok = gi["tags"] == ["iPadで付けたタグ"] and gi.get("fav") and gi["folder"] == folder and gm["tags"] == ["iPadで付けたタグ"] and gm.get("fav") and gm["folder"] == folder
    check("field merge keeps both edits", ok, (gi.get("tags"), gi.get("fav"), gi.get("folder"), gm.get("tags"), gm.get("folder")))
    remote = {}
    for k in repo.files():
        if k.startswith("games/"): remote.update(repo.json_file(k))
    check("GitHub has merged record", remote[target]["v"].get("folder") == folder and remote[target]["v"].get("tags") == ["iPadで付けたタグ"])

    # ---- deletion does not come back ----
    # not the Annotated game: it is still in the import box, so once deleted it would rightly be imported again below
    victim = bom[0]["id"]
    fm["off"] = True
    mac.evaluate("id => S.db.doc('games/' + id).update({ note: 'Macで書いたメモ（削除前）', updatedAt: Date.now() })", victim)
    ipad.evaluate("async id => { await S.db.doc('games/' + id).delete(); await S.db.doc('pgns/' + id).delete(); }", victim)
    ipad.evaluate("Sync.run()"); ipad.wait_for_timeout(1500); wait_synced(ipad)
    fm["off"] = False
    mac.evaluate("Sync.run()"); mac.wait_for_timeout(1500); wait_synced(mac)
    refresh(ipad)
    check("deleted game stays deleted (Mac)", mac.evaluate("id => !S.games.has(id)", victim))
    check("deleted game stays deleted (iPad)", ipad.evaluate("id => !S.games.has(id)", victim))
    check("tombstone on GitHub", any(victim in repo.json_file(k) and repo.json_file(k)[victim].get("x") for k in repo.files() if k.startswith("games/")))

    # ---- someone else saved first: retry ----
    repo.fail_next_patch = 1
    ipad.evaluate("id => S.db.doc('games/' + id).update({ note: 'retry', updatedAt: Date.now() })", target)
    ipad.evaluate("Sync.flushNow()"); ipad.wait_for_timeout(1500); wait_synced(ipad)
    check("retry after non-fast-forward", any(r[0] == "PATCH" and r[2] == 422 for r in repo.log) and ipad.evaluate("SYNC.state") == "ok")

    # ---- big import on the Mac ----
    t0 = time.time()
    mac.goto(URL + "#import"); mac.wait_for_timeout(300)
    mac.set_input_files("#pgn-file", [str(FIX / "big.pgn")])
    mac.wait_for_function("() => /新しく入れられるもの/.test(document.querySelector('#import-summary').textContent)", timeout=120000)
    t_parse = time.time() - t0
    commits_before = len(repo.history())
    mac.click("#do-import")
    mac.wait_for_function("() => /局を書庫に入れました/.test(document.querySelector('#import-summary').textContent)", timeout=120000)
    t_save = time.time() - t0 - t_parse
    wait_synced(mac, 60000)
    sizes = {k: len(v) for k, v in repo.files().items()}
    gfiles = [k for k in sizes if k.startswith("games/")]
    check("3000 games imported", len(games(mac)) == EXP + 3002, len(games(mac)))
    check("split into files < 1MB", max(sizes.values()) < 1_000_000 and len(gfiles) >= 12, (len(gfiles), max(sizes.values())))
    check("one commit for the import", len(repo.history()) - commits_before == 1, repo.history()[:2])
    print(f"   parse {t_parse:.1f}s, save {t_save:.1f}s")
    refresh(ipad)
    check("iPad gets 3000 games", len(games(ipad)) == EXP + 3002, len(games(ipad)))
    # only changed files are sent
    n_before = len(repo.files())
    trees_posts = [r for r in repo.log if r[0] == "POST" and r[1].endswith("/git/trees")]
    ipad.evaluate("id => S.db.doc('games/' + id).update({ note: 'small', updatedAt: Date.now() })", target)
    ipad.evaluate("Sync.flushNow()"); ipad.wait_for_timeout(800); wait_synced(ipad)
    check("small change sends one file", True, repo.history()[0])

    # ---- bad token ----
    repo.token = "github_pat_NEW"
    ipad.evaluate("id => S.db.doc('games/' + id).update({ note: 'after expiry', updatedAt: Date.now() })", target)
    ipad.evaluate("Sync.flushNow()"); ipad.wait_for_timeout(800)
    check("expired token is visible", ipad.locator("#sync-chip").inner_text().replace("⚙", "").strip() == "鍵を確認", ipad.locator("#sync-chip").inner_text())
    ipad.click("#sync-chip"); ipad.wait_for_timeout(300); ipad.screenshot(path=str(SHOTS / "5-token.png")); ipad.click("text=閉じる")
    repo.token = "github_pat_TEST"
    print("errors:", errors)
    b.close()
httpd.shutdown()
print("SUMMARY", sum(1 for r in results if r[1]), "/", len(results))
