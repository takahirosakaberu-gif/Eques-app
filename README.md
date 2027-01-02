# Eques

チェスの棋譜を保存・分類・再生する書庫（Web アプリ）。iPad では Safari で開いて「ホーム画面に追加」すると、アプリとして全画面で使えます。

- このリポジトリ（公開）には、アプリの仕組みだけが入っています。棋譜や個人のデータは入っていません。
- 棋譜は各端末の中（IndexedDB）と、持ち主の **非公開** リポジトリ（`eques-data`）に保存されます。
- 接続に使う鍵（fine-grained personal access token）は、端末の中にだけ保存されます。

## ファイル

| ファイル | 役割 |
| --- | --- |
| `index.html` | 画面の骨組み（更新の履歴もここにあります） |
| `index-prev.html`, `app-vN.js` / `style-vN.css`（一つ前の N） | 一つ前の版（設定画面から戻せるように残しています） |
| `app-vN.js` / `style-vN.css` | アプリ本体と見た目（N は版番号） |
| `sw.js` | 電波がなくても起動できるようにする仕組み（Service Worker） |
| `manifest.webmanifest`, `icons/` | ホーム画面用の名前とアイコン |
| `vendor/chess-0.10.3.js` | 指し手の判定（chess.js 0.10.3, BSD-2-Clause, © Jeff Hlywa） |

## 新しい版を出すとき

**何かを変える前に**、変更の説明を付けて次のように実行します。

```
python3 tools/bump_version.py "この版で変えたこと"
```

1. 今の版（第N版）を「一つ前の版」として残します。`index.html` は `index-prev.html` に写し、`app-vN.js` と `style-vN.css` はそのまま残します。
2. それより前の版（第N-1版）のファイルを消します。残すのは一つ前の版だけです。
3. `app-vN.js` と `style-vN.css` を写して、`app-v(N+1).js` と `style-v(N+1).css` を作ります。`index.html`・`sw.js`・`APP_VERSION` の数も新しい版に合わせます。
4. 説明を「更新の履歴」に加えます（`index.html` の `eques-versions`）。
5. そのあとで `app-v(N+1).js`・`style-v(N+1).css`・`index.html` を書き換えてコミットします。数分で GitHub Pages に反映され、アプリを閉じて開き直すと新しい版になります。

### 一つ前の版に戻す（使う人の操作）

- 設定 →「アプリの版」→「一つ前の版に戻す」を押すと、**その端末だけ**一つ前の版で開き直します。棋譜と設定はそのままです。
- 一つ前の版で開いている間は、画面の左下に「最新の第N版に戻す」ボタンが出ます。
- 電波がなくても、戻すことも最新版に戻ることもできます。
- 一つ前の版に戻している間に次の版が出たときは、開き直すと最新版になります。
- 同じ欄の「更新の履歴」で、各版の日付と変更点を見られます。
- 棋譜の保存の形を変える更新では、前の版に戻すと新しい形の記録を読めないことがあります。そうした更新では、説明にその旨を書いてください。

## データ（eques-data）の形

| ファイル | 中身 |
| --- | --- |
| `meta.json` | フォルダと、iPad・Mac で共有する設定 |
| `games/<年>-<月>-<番号>.json` | 棋譜の一覧用の情報（1 ファイル 250 局まで） |
| `pgn/<年>-<月>-<番号>.json` | 同じ棋譜の PGN 本文 |

各記録は `{ v: 値, t: 項目ごとの更新時刻, b: 作成時刻, x: 削除時刻, k: ファイルの区分 }` の形です。2 台の端末の変更は項目ごとに新しいほうを採り、削除の印（`x`）が付いた記録は復活しません。保存のたびに 1 回のコミットが作られます。

## 試験（tools/）

GitHub API を真似た試験環境（`tools/mockgh.py`）で、iPad mini の画面の大きさを使って確かめます。Python と Playwright が要ります。

```
python3 tools/t1_setup.py     # 初回設定・移行・2 台目の接続
python3 tools/t2_sync.py      # Mac と iPad の同時編集・削除・取り込み・鍵の期限切れ
python3 tools/t3_offline.py   # 電波なしでの起動と再生・復帰・版の更新
python3 tools/t4_versions.py  # 一つ前の版に戻す・最新版に戻る・電波なし・更新の履歴
python3 tools/t5_resume.py    # 開き直すと、最後に開いていた棋譜を最後の手から再開
python3 tools/t6_folders.py   # フォルダの引き出し（iPad は左端スワイプ）・☰ で出し入れ・＋ で作る場所を選ぶ
python3 tools/t7_sort_notes.py # 並び順（対局日）・chess.com などの注記（!・?・コメント）・上端に貼り付く物がないこと
python3 tools/t8_comments_compose.py # 1手ごとの自分のコメント・手入力で作った局面へ戻る・手番を選ぶ
python3 tools/t9_variations_caps.py  # 変化手順（入れる・枝の中の枝・消す・PGN の変化）と取った駒の表示
python3 tools/t10_layout.py       # 長い名前でも進むボタンが画面内・設定はバックアップから・フォルダの「戻る」
python3 tools/t11_folder_list.py  # PC・横向き：フォルダを選ぶとまず中身の一覧、棋譜を選ぶと盤
python3 tools/t12_square_control.py  # 「マスの支配」：駒の利き・全部・手塗り・色と濃さ・盤が動かないこと
```

`tools/sample-migration.json` は試験用の見本データで、持ち主の棋譜ではありません。
