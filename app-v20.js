/* Eques — chess game library */
/* =====================================================================
   Local store (IndexedDB) + GitHub backup (private repository)
   ---------------------------------------------------------------------
   Every record lives in memory (MEM) and in IndexedDB. A record is
     { v: {...fields}, t: {field: time}, b: created time, x: deleted time, k: bucket }
   Two devices (Mac and iPad) write. Merging is field by field: for each
   field the newer time wins. A deleted record (x > 0) stays deleted.
   On GitHub the data is split into small files:
     meta.json              folders and shared settings
     games/<bucket>.json    the list entries of up to 250 games
     pgn/<bucket>.json      the PGN text of the same games
   ===================================================================== */
const APP_VERSION = 20;
const BUCKET_MAX = 250;
const CONN_KEY = "eques-conn";
const IDB_NAME = "eques";

function newId() { const a = new Uint8Array(15); crypto.getRandomValues(a); let s = ""; for (const x of a) s += "abcdefghijklmnopqrstuvwxyz0123456789"[x % 36]; return s.slice(0, 20); }
function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }
function stableStr(o) {
  if (Array.isArray(o)) return "[" + o.map(stableStr).join(",") + "]";
  if (o && typeof o === "object") return "{" + Object.keys(o).sort().map(k => JSON.stringify(k) + ":" + stableStr(o[k])).join(",") + "}";
  return JSON.stringify(o === undefined ? null : o);
}
function deviceName() {
  const ua = navigator.userAgent || "";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "iPad";
  if (/iPhone/.test(ua)) return "iPhone";
  if (/Macintosh/.test(ua)) return "Mac";
  return "ブラウザ";
}

/* ---------- record merge ---------- */
function fieldTime(r, f) { return (r.t && r.t[f]) || r.b || 0; }
function mergeRec(a, b) {
  if (!a) return clone(b);
  if (!b) return clone(a);
  const out = { v: {}, t: {}, b: Math.min(a.b || 0, b.b || 0) || a.b || b.b || 0, x: Math.max(a.x || 0, b.x || 0) };
  out.k = a.k || b.k || "";
  if (out.x) return out;              // deleted wins, for good
  const fields = new Set([...Object.keys(a.v || {}), ...Object.keys(b.v || {}), ...Object.keys(a.t || {}), ...Object.keys(b.t || {})]);
  for (const f of fields) {
    const ta = fieldTime(a, f), tb = fieldTime(b, f);
    let src;
    if (ta !== tb) src = ta > tb ? a : b;
    else src = stableStr((a.v || {})[f]) >= stableStr((b.v || {})[f]) ? a : b; // tie: same answer on every device
    const has = src.v && Object.prototype.hasOwnProperty.call(src.v, f);
    if (has) out.v[f] = clone(src.v[f]);
    const t = Math.max(ta, tb);
    if (t !== out.b) out.t[f] = t;
  }
  return out;
}
function sameRec(a, b) { return stableStr(a || null) === stableStr(b || null); }

/* ---------- IndexedDB ---------- */
const IDB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      let req;
      try { req = indexedDB.open(IDB_NAME, 1); } catch (e) { rej(e); return; }
      req.onupgradeneeded = () => { const d = req.result; if (!d.objectStoreNames.contains("recs")) d.createObjectStore("recs"); if (!d.objectStoreNames.contains("meta")) d.createObjectStore("meta"); };
      req.onsuccess = () => { IDB.db = req.result; res(IDB.db); };
      req.onerror = () => rej(req.error);
    });
  },
  all() {
    return new Promise((res, rej) => {
      const out = new Map();
      const tx = IDB.db.transaction("recs", "readonly"); const st = tx.objectStore("recs");
      const rq = st.openCursor();
      rq.onsuccess = () => { const c = rq.result; if (c) { out.set(c.key, c.value); c.continue(); } else res(out); };
      rq.onerror = () => rej(rq.error);
    });
  },
  getMeta(key) {
    return new Promise((res) => {
      try { const rq = IDB.db.transaction("meta", "readonly").objectStore("meta").get(key); rq.onsuccess = () => res(rq.result); rq.onerror = () => res(undefined); }
      catch (e) { res(undefined); }
    });
  },
  write(recs, metas) {
    return new Promise((res, rej) => {
      const tx = IDB.db.transaction(["recs", "meta"], "readwrite");
      const st = tx.objectStore("recs"), mt = tx.objectStore("meta");
      for (const [k, v] of recs) st.put(v, k);
      for (const [k, v] of metas || []) mt.put(v, k);
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error);
    });
  },
  clearAll() {
    return new Promise((res, rej) => {
      const tx = IDB.db.transaction(["recs", "meta"], "readwrite");
      tx.objectStore("recs").clear(); tx.objectStore("meta").clear();
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
    });
  },
};

/* ---------- memory + listeners ---------- */
const MEM = new Map();                // "games/<id>" -> rec
const BUCKETS = new Map();            // bucket -> number of game records in it
const SYNC = {
  head: null, files: {}, dirty: new Map(), // key -> edit counter
  lastOk: 0, state: "idle", error: "", busy: false, timer: null, retry: 0, pulling: null,
  listeners: new Set(),
};
let persistQ = new Map(), persistTimer = null, editSeq = 0;
function persistRec(key) {
  persistQ.set(key, MEM.get(key));
  if (!persistTimer) persistTimer = setTimeout(flushPersist, 150);
}
function syncMeta() { return { head: SYNC.head, files: SYNC.files, dirty: Array.from(SYNC.dirty.keys()), lastOk: SYNC.lastOk }; }
async function flushPersist() {
  clearTimeout(persistTimer); persistTimer = null;
  const q = persistQ; persistQ = new Map();
  try { await IDB.write(q, [["sync", syncMeta()]]); } catch (e) { console.warn("idb", e); }
}
function countBucket(rec, delta) { if (rec && rec.k) BUCKETS.set(rec.k, (BUCKETS.get(rec.k) || 0) + delta); }
function memSet(key, rec) {
  const old = MEM.get(key);
  if (key.startsWith("games/")) { countBucket(old, -1); countBucket(rec, 1); }
  MEM.set(key, rec);
  persistRec(key);
  notifyLater(key.split("/")[0], key);
}
function markDirty(key) { SYNC.dirty.set(key, ++editSeq); }

const SUBS = { coll: new Map(), doc: new Map() };
let notifyPending = new Set(), notifyTimer = null;
function notifyLater(coll, key) {
  notifyPending.add(coll); notifyPending.add("#" + key);
  if (!notifyTimer) notifyTimer = setTimeout(flushNotify, 0);
}
function collSnap(coll) {
  const docs = [];
  const pre = coll + "/";
  for (const [k, r] of MEM) if (k.startsWith(pre) && !r.x) { const id = k.slice(pre.length); docs.push({ id, exists: true, data: () => ({ ...r.v }) }); }
  return { docs, size: docs.length, metadata: { fromCache: false } };
}
function docSnap(key) {
  const r = MEM.get(key); const id = key.split("/").pop();
  if (!r || r.x) return { id, exists: false, data: () => undefined };
  return { id, exists: true, data: () => ({ ...r.v }) };
}
function flushNotify() {
  clearTimeout(notifyTimer); notifyTimer = null;
  const p = notifyPending; notifyPending = new Set();
  for (const item of p) {
    if (item.startsWith("#")) { const set = SUBS.doc.get(item.slice(1)); if (set) for (const fn of set) try { fn(docSnap(item.slice(1))); } catch (e) { console.error(e); } }
    else { const set = SUBS.coll.get(item); if (set && set.size) { const snap = collSnap(item); for (const fn of set) try { fn(snap); } catch (e) { console.error(e); } } }
  }
}

function pickBucket(id) {
  for (const k of ["games/" + id, "pgns/" + id]) { const r = MEM.get(k); if (r && r.k) return r.k; }
  const d = new Date(); const pre = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
  for (let n = 1; ; n++) { const b = pre + "-" + n; if ((BUCKETS.get(b) || 0) < BUCKET_MAX) return b; }
}
function bucketFromTime(t, used) {
  const d = new Date(t || Date.now()); const pre = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
  for (let n = 1; ; n++) { const b = pre + "-" + n; if ((used.get(b) || 0) < BUCKET_MAX) { used.set(b, (used.get(b) || 0) + 1); return b; } }
}

/* local write: whole document (set) or some fields (update) */
function localWrite(key, fields, replace) {
  const now = Date.now();
  const [coll, id] = key.split("/");
  const old = MEM.get(key);
  let rec;
  if (!old || old.x) {
    rec = { v: clone(fields), t: {}, b: now, x: 0 };
    if (old && old.x) { rec = { ...old }; }       // a deleted record stays deleted
  } else {
    rec = { v: { ...old.v }, t: { ...old.t }, b: old.b, x: 0, k: old.k };
    if (replace) for (const f of Object.keys(rec.v)) if (!(f in fields)) { delete rec.v[f]; rec.t[f] = now; }
    for (const [f, val] of Object.entries(fields)) {
      if (val && typeof val === "object" && val.__delete__) delete rec.v[f]; else rec.v[f] = clone(val);
      rec.t[f] = now;
    }
  }
  if (rec.x) return;
  if ((coll === "games" || coll === "pgns") && !rec.k) rec.k = pickBucket(id);
  memSet(key, rec); markDirty(key); Sync.schedule();
}
function localDelete(key) {
  const old = MEM.get(key);
  const rec = { v: {}, t: {}, b: (old && old.b) || Date.now(), x: Date.now(), k: (old && old.k) || "" };
  if (!rec.k && (key.startsWith("games/") || key.startsWith("pgns/"))) rec.k = pickBucket(key.split("/")[1]);
  memSet(key, rec); markDirty(key); Sync.schedule();
}

/* ---------- the db object the screens use (same calls as before) ---------- */
function docRef(path) {
  const id = path.split("/").pop();
  return {
    id, path,
    get: async () => docSnap(path),
    set: async (d) => localWrite(path, d || {}, true),
    update: async (d) => { const r = MEM.get(path); if (!r || r.x) { const e = new Error("not found"); e.code = "not_found"; throw e; } localWrite(path, d || {}, false); },
    delete: async () => localDelete(path),
    onSnapshot: (fn) => { if (!SUBS.doc.has(path)) SUBS.doc.set(path, new Set()); SUBS.doc.get(path).add(fn); setTimeout(() => fn(docSnap(path)), 0); return () => SUBS.doc.get(path).delete(fn); },
  };
}
const LDB = {
  doc: docRef,
  collection: (c) => ({
    path: c,
    doc: (id) => docRef(c + "/" + (id || newId())),
    onSnapshot: (fn) => { if (!SUBS.coll.has(c)) SUBS.coll.set(c, new Set()); SUBS.coll.get(c).add(fn); setTimeout(() => fn(collSnap(c)), 0); return () => SUBS.coll.get(c).delete(fn); },
  }),
};

/* ---------- GitHub ---------- */
function loadConn() { try { return JSON.parse(localStorage.getItem(CONN_KEY) || "null"); } catch (e) { return null; } }
function saveConn(c) { try { localStorage.setItem(CONN_KEY, JSON.stringify(c)); } catch (e) { /* ignore */ } }
const GH_API = "https://api.github.com";
class GhError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
async function gh(conn, method, path, body) {
  let res;
  try {
    res = await fetch(GH_API + path, {
      method, cache: "no-store",
      headers: { "Authorization": "Bearer " + conn.token, "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) { throw new GhError(0, "offline"); }
  if (res.status === 204) return null;
  let data = null; try { data = await res.json(); } catch (e) { /* none */ }
  if (!res.ok) throw new GhError(res.status, (data && data.message) || ("HTTP " + res.status));
  return data;
}
const repoPath = (c) => `/repos/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}`;
function b64ToText(b64) { const bin = atob(String(b64 || "").replace(/\s/g, "")); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new TextDecoder().decode(u); }
function textToB64(s) { const u = new TextEncoder().encode(s); let bin = ""; for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(bin); }
async function gitBlobSha(text) {
  const body = new TextEncoder().encode(text);
  const head = new TextEncoder().encode("blob " + body.length + "\0");
  const all = new Uint8Array(head.length + body.length); all.set(head); all.set(body, head.length);
  const h = await crypto.subtle.digest("SHA-1", all);
  return Array.from(new Uint8Array(h)).map(x => x.toString(16).padStart(2, "0")).join("");
}
function fileOf(key, rec) {
  const [coll] = key.split("/");
  if (coll === "games") return "games/" + rec.k + ".json";
  if (coll === "pgns") return "pgn/" + rec.k + ".json";
  return "meta.json";
}
function buildFile(path) {
  const lines = [];
  if (path === "meta.json") {
    const part = (coll) => { const arr = []; for (const [k, r] of MEM) if (k.startsWith(coll + "/")) arr.push([k.slice(coll.length + 1), r]); arr.sort((a, b) => a[0] < b[0] ? -1 : 1); return arr; };
    const fmt = (arr) => arr.length ? "{\n" + arr.map(([id, r]) => "    " + JSON.stringify(id) + ": " + JSON.stringify(r)).join(",\n") + "\n  }" : "{}";
    return "{\n  \"format\": \"eques-data\",\n  \"version\": 1,\n  \"folders\": " + fmt(part("folders")) + ",\n  \"settings\": " + fmt(part("settings")) + "\n}\n";
  }
  const m = path.match(/^(games|pgn)\/(.+)\.json$/);
  const coll = m[1] === "pgn" ? "pgns" : "games", bucket = m[2];
  for (const [k, r] of MEM) if (k.startsWith(coll + "/") && r.k === bucket) lines.push([k.slice(coll.length + 1), r]);
  lines.sort((a, b) => a[0] < b[0] ? -1 : 1);
  return lines.length ? "{\n" + lines.map(([id, r]) => JSON.stringify(id) + ": " + JSON.stringify(r)).join(",\n") + "\n}\n" : "{}\n";
}
function mergeRemoteFile(path, json) {
  const changed = [];
  const apply = (coll, obj) => {
    for (const [id, remote] of Object.entries(obj || {})) {
      const key = coll + "/" + id;
      const local = MEM.get(key);
      const merged = mergeRec(local, remote);
      if (!sameRec(local, merged)) { memSet(key, merged); changed.push(key); }
      if (!sameRec(merged, remote) && !SYNC.dirty.has(key)) markDirty(key);   // remote is behind: send ours
    }
  };
  if (path === "meta.json") { apply("folders", json.folders); apply("settings", json.settings); }
  else if (path.startsWith("games/")) apply("games", json);
  else if (path.startsWith("pgn/")) apply("pgns", json);
  return changed;
}

const Sync = {
  conn: null,
  setStatus(state, error) {
    SYNC.state = state; SYNC.error = error || "";
    for (const fn of SYNC.listeners) try { fn(); } catch (e) { /* ignore */ }
  },
  pendingCount() { return SYNC.dirty.size; },
  schedule(ms) {
    if (!Sync.conn) return;
    clearTimeout(SYNC.timer);
    if (SYNC.state !== "auth") Sync.setStatus(SYNC.busy ? "syncing" : "pending");
    SYNC.timer = setTimeout(() => Sync.run(), ms == null ? 3000 : ms);
  },
  async pull() {
    const c = Sync.conn; if (!c) return [];
    if (SYNC.pulling) return SYNC.pulling;
    SYNC.pulling = (async () => {
      let ref;
      try { ref = await gh(c, "GET", repoPath(c) + "/git/ref/heads/" + encodeURIComponent(c.branch)); }
      catch (e) { if (e.status === 409 || e.status === 404) { const rp = await gh(c, "GET", repoPath(c)); if (rp) { SYNC.head = null; return []; } } throw e; }
      const head = ref.object.sha;
      if (head === SYNC.head) return [];
      const commit = await gh(c, "GET", repoPath(c) + "/git/commits/" + head);
      const tree = await gh(c, "GET", repoPath(c) + "/git/trees/" + commit.tree.sha + "?recursive=1");
      const files = {};
      const want = [];
      for (const e of tree.tree || []) {
        if (e.type !== "blob" || !/^(meta\.json|games\/[^/]+\.json|pgn\/[^/]+\.json)$/.test(e.path)) continue;
        files[e.path] = e.sha;
        if (SYNC.files[e.path] !== e.sha) want.push(e);
      }
      const changed = [];
      for (const e of want) {
        const blob = await gh(c, "GET", repoPath(c) + "/git/blobs/" + e.sha);
        let json; try { json = JSON.parse(b64ToText(blob.content)); } catch (err) { continue; }
        changed.push(...mergeRemoteFile(e.path, json));
      }
      SYNC.files = files; SYNC.head = head;
      await flushPersist();
      return changed;
    })();
    try { return await SYNC.pulling; } finally { SYNC.pulling = null; }
  },
  async push() {
    const c = Sync.conn;
    for (let attempt = 0; attempt < 5; attempt++) {
      await Sync.pull();
      if (!SYNC.dirty.size) return 0;
      const sent = new Map(SYNC.dirty);
      const paths = new Set();
      for (const key of sent.keys()) { const r = MEM.get(key); if (r) paths.add(fileOf(key, r)); }
      const entries = [], shas = {};
      for (const p of paths) { const text = buildFile(p); const sha = await gitBlobSha(text); if (SYNC.files[p] === sha) continue; entries.push({ path: p, mode: "100644", type: "blob", content: text }); shas[p] = sha; }
      if (!entries.length) { for (const [k, n] of sent) if (SYNC.dirty.get(k) === n) SYNC.dirty.delete(k); await flushPersist(); return 0; }
      if (!SYNC.head) {
        // empty repository: the Git Data API needs a first commit, so make one with the contents API
        const first = entries.find(e => e.path === "meta.json") || { path: "meta.json", content: buildFile("meta.json") };
        try { await gh(c, "PUT", repoPath(c) + "/contents/meta.json", { message: "Eques のデータを始める", content: textToB64(first.content), branch: c.branch }); }
        catch (e) { if (e.status !== 422) throw e; }
        continue;
      }
      const base = await gh(c, "GET", repoPath(c) + "/git/commits/" + SYNC.head);
      const tree = await gh(c, "POST", repoPath(c) + "/git/trees", { base_tree: base.tree.sha, tree: entries });
      const games = Array.from(sent.keys()).filter(k => k.startsWith("games/")).length;
      const other = sent.size - games - Array.from(sent.keys()).filter(k => k.startsWith("pgns/")).length;
      const msg = `${deviceName()}から保存：棋譜 ${games} 件` + (other ? `・フォルダや設定 ${other} 件` : "");
      const commit = await gh(c, "POST", repoPath(c) + "/git/commits", { message: msg, tree: tree.sha, parents: [SYNC.head] });
      try { await gh(c, "PATCH", repoPath(c) + "/git/refs/heads/" + encodeURIComponent(c.branch), { sha: commit.sha, force: false }); }
      catch (e) { if (e.status === 422 || e.status === 409) continue; throw e; }   // someone else saved first: fetch, merge, try again
      SYNC.head = commit.sha;
      Object.assign(SYNC.files, shas);
      for (const [k, n] of sent) if (SYNC.dirty.get(k) === n) SYNC.dirty.delete(k);
      await flushPersist();
      return entries.length;
    }
    throw new GhError(409, "conflict");
  },
  async run(opts = {}) {
    if (!Sync.conn) return;
    if (SYNC.busy) { SYNC.again = true; return; }
    clearTimeout(SYNC.timer);
    if (!navigator.onLine) { Sync.setStatus("offline"); return; }
    SYNC.busy = true; Sync.setStatus("syncing");
    try {
      if (opts.pullOnly) await Sync.pull(); else await Sync.push();
      SYNC.lastOk = Date.now(); SYNC.retry = 0; await flushPersist();
      Sync.setStatus(SYNC.dirty.size ? "pending" : "ok");
    } catch (e) {
      const st = e && e.status;
      if (st === 401) Sync.setStatus("auth", "GitHub の鍵（トークン）が無効か、期限が切れています。");
      else if (st === 403 || st === 404) Sync.setStatus("auth", st === 404 ? "リポジトリが見つからないか、鍵にその権限がありません。" : "GitHub に断られました（権限か回数の上限）。しばらくしてから試してください。");
      else if (st === 0) Sync.setStatus("offline");
      else Sync.setStatus("error", "バックアップに失敗しました（" + ((e && e.message) || "不明") + "）。");
      if (st !== 401 && st !== 404) { SYNC.retry = Math.min((SYNC.retry || 0) + 1, 6); SYNC.timer = setTimeout(() => Sync.run(), Math.min(30000 * SYNC.retry, 300000)); }
    } finally {
      SYNC.busy = false;
      if (SYNC.again) { SYNC.again = false; Sync.schedule(500); }
    }
  },
  async flushNow() { await flushPersist(); return Sync.run(); },
};
window.addEventListener("online", () => { if (Sync.conn) Sync.run(); });
window.addEventListener("offline", () => { if (Sync.conn && !SYNC.busy) Sync.setStatus("offline"); });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && Sync.conn) Sync.run();
  if (document.visibilityState === "hidden") flushPersist();
});
window.addEventListener("pagehide", () => { flushPersist(); });

async function openLocal() {
  await IDB.open();
  const all = await IDB.all();
  for (const [k, r] of all) { MEM.set(k, r); if (k.startsWith("games/")) countBucket(r, 1); }
  const meta = await IDB.getMeta("sync");
  if (meta) { SYNC.head = meta.head || null; SYNC.files = meta.files || {}; SYNC.lastOk = meta.lastOk || 0; for (const k of meta.dirty || []) SYNC.dirty.set(k, ++editSeq); }
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* ignore */ }
}

/* ---------- move the data of the old Eques (claude.ai) into this one ---------- */
async function importMigration(json) {
  if (!json || json.format !== "eques-migration") throw new Error("移行用のファイルではありません。");
  const used = new Map(BUCKETS);
  let n = 0;
  for (const [id, g] of Object.entries(json.games || {})) {
    if (MEM.has("games/" + id)) continue;
    const b = g.createdAt || Date.now();
    const k = bucketFromTime(b, used);
    memSet("games/" + id, { v: clone(g), t: {}, b, x: 0, k }); markDirty("games/" + id);
    if (json.pgns && json.pgns[id] != null) { memSet("pgns/" + id, { v: { pgn: json.pgns[id] }, t: {}, b, x: 0, k }); markDirty("pgns/" + id); }
    n++;
  }
  for (const [id, f] of Object.entries(json.folders || {})) {
    if (MEM.has("folders/" + id)) continue;
    memSet("folders/" + id, { v: clone(f), t: {}, b: f.createdAt || Date.now(), x: 0 }); markDirty("folders/" + id);
  }
  if (json.prefs && !MEM.has("settings/prefs")) { memSet("settings/prefs", { v: clone(json.prefs), t: {}, b: json.prefs.updatedAt || Date.now(), x: 0 }); markDirty("settings/prefs"); }
  await flushPersist();
  return n;
}
function liveCounts() {
  let games = 0, folders = 0, favorites = 0; const tags = new Set(), players = new Set();
  for (const [k, r] of MEM) {
    if (r.x) continue;
    if (k.startsWith("games/")) { games++; if (r.v.fav) favorites++; for (const t of r.v.tags || []) tags.add(t); if (r.v.white) players.add(r.v.white); if (r.v.black) players.add(r.v.black); }
    else if (k.startsWith("folders/")) folders++;
  }
  return { games, folders, tags: tags.size, players: players.size, favorites };
}

// ---- core (shared verbatim with the page) ----
const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

function normalizeNewlines(t) { return String(t || "").replace(/\r\n?/g, "\n").replace(/﻿/g, ""); }

// Split a text that may hold many PGN games.
function splitPgn(text) {
  const lines = normalizeNewlines(text).split("\n");
  const games = [];
  let cur = [];
  let seenMoves = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("[") && seenMoves) {
      games.push(cur.join("\n"));
      cur = []; seenMoves = false;
    }
    if (line && !line.startsWith("[") && !line.startsWith("%")) seenMoves = true;
    cur.push(raw);
  }
  if (cur.join("").trim()) games.push(cur.join("\n"));
  return games.map(g => g.trim()).filter(Boolean);
}

// Remove clock/eval commands lichess and chess.com put into comments.
function slimPgn(pgn) {
  let s = normalizeNewlines(pgn);
  s = s.replace(/\[%(clk|emt|timestamp)[^\]]*\]/g, "");
  s = s.replace(/\{\s*\}/g, "");
  s = s.replace(/[ \t]+\n/g, "\n").replace(/[ \t]{2,}/g, " ");
  return s.trim();
}

// Movetext for chess.js: drop comments, variations, NAGs.
function movetextOnly(pgn) {
  const s = normalizeNewlines(pgn);
  const headerLines = [];
  const body = [];
  for (const line of s.split("\n")) {
    if (/^\s*\[[A-Za-z0-9_]+\s+".*"\s*\]\s*$/.test(line)) headerLines.push(line.trim());
    else body.push(line);
  }
  let m = body.join(" ");
  m = m.replace(/\{[^}]*\}/g, " ");
  m = m.replace(/;[^\n]*/g, " ");
  let prev;
  do { prev = m; m = m.replace(/\([^()]*\)/g, " "); } while (m !== prev);
  m = m.replace(/\$\d+/g, " ").replace(/[!?]+/g, "");
  m = m.replace(/\s+/g, " ").trim();
  return { headerLines, movetext: m };
}

// Annotations of the main line, one entry per position: notes[0] is before the first move, notes[i] after move i.
// Each has nag (the move-quality NAG: 1 !, 2 ?, 3 !!, 4 ??, 5 !?, 6 ?!, 7 forced, 9 missed) and text (comments).
// chess.com puts its verdict in [%c_effect ...;type;Blunder;...] as well as in the NAG; the NAG wins when both are there.
const NAG_SYM = { 1: "!", 2: "?", 3: "!!", 4: "??", 5: "!?", 6: "?!", 7: "□", 9: "✕" };
const NAG_JA = { 1: "好手", 2: "悪手", 3: "妙手", 4: "大悪手", 5: "面白い手", 6: "疑問手", 7: "唯一の手", 9: "見逃し" };
const SUFFIX_NAG = { "!": 1, "?": 2, "!!": 3, "??": 4, "!?": 5, "?!": 6 };
const EFFECT_NAG = { Brilliant: 3, GreatFind: 1, Great: 1, Inaccuracy: 6, Mistake: 2, Blunder: 4, Miss: 9, MissedWin: 9 };
function pgnNotes(pgn) {
  const body = normalizeNewlines(pgn).split("\n").filter(l => !/^\s*\[[A-Za-z0-9_]+\s+".*"\s*\]\s*$/.test(l)).join("\n");
  const notes = [{ nag: 0, fx: 0, text: [] }];
  let depth = 0, i = 0;
  const cur = () => notes[notes.length - 1];
  const addText = raw => {
    const fx = raw.match(/\[%c_effect\s[^\]]*?type;([A-Za-z]+)/);
    if (fx && EFFECT_NAG[fx[1]]) cur().fx = EFFECT_NAG[fx[1]];
    const t = raw.replace(/\[%[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
    if (t) cur().text.push(t);
  };
  const addNag = n => { if (NAG_SYM[n] && !cur().nag) cur().nag = n; };
  while (i < body.length) {
    const ch = body[i];
    if (ch === "{") { let j = body.indexOf("}", i + 1); if (j < 0) j = body.length; if (!depth) addText(body.slice(i + 1, j)); i = j + 1; continue; }
    if (ch === ";") { let j = body.indexOf("\n", i + 1); if (j < 0) j = body.length; if (!depth) addText(body.slice(i + 1, j)); i = j + 1; continue; }
    if (ch === "(") { depth++; i++; continue; }
    if (ch === ")") { depth = Math.max(0, depth - 1); i++; continue; }
    if (/\s/.test(ch)) { i++; continue; }
    let j = i; while (j < body.length && !/[\s{}();]/.test(body[j])) j++;
    const tok = body.slice(i, j); i = j;
    if (depth || !tok) continue;
    if (/^\$\d+$/.test(tok)) { addNag(+tok.slice(1)); continue; }
    if (/^[!?]+$/.test(tok)) { addNag(SUFFIX_NAG[tok] || 0); continue; }
    if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(tok)) continue;
    const mv = tok.replace(/^\d+\.*/, "");
    if (!mv) continue;
    notes.push({ nag: 0, fx: 0, text: [] });
    const sfx = mv.match(/[!?]+$/); if (sfx) addNag(SUFFIX_NAG[sfx[0]] || 0);
  }
  return notes.map(n => ({ nag: n.nag || n.fx, text: n.text.join("\n") }));
}

function movetextBody(pgn) { return String(pgn).replace(/^\s*\[[A-Za-z0-9_]+\s+".*"\s*\]\s*$/gm, ""); }
// Variations written in the PGN as ( … ), nested as deep as they go: [{ id: "p1", par, at, m: [san…], t: {i: text}, nag: {i: n} }].
// `at` is the move of the parent line that the variation replaces (par null = main line).
function pgnVariations(pgn) {
  const body = normalizeNewlines(pgn).split("\n").filter(l => !/^\s*\[[A-Za-z0-9_]+\s+".*"\s*\]\s*$/.test(l)).join("\n");
  const out = []; const stack = [{ v: null, n: 0 }]; let pid = 0, i = 0;
  const cur = () => stack[stack.length - 1];
  const addText = raw => {
    const c = cur(); if (!c.v) return;
    const t = raw.replace(/\[%[^\]]*\]/g, " ").replace(/\s+/g, " ").trim(); if (!t) return;
    const k = Math.max(1, c.n); c.v.t[k] = c.v.t[k] ? c.v.t[k] + "\n" + t : t;
  };
  const addNag = n => { const c = cur(); if (c.v && c.n && NAG_SYM[n] && !c.v.nag[c.n]) c.v.nag[c.n] = n; };
  while (i < body.length) {
    const ch = body[i];
    if (ch === "{") { let j = body.indexOf("}", i + 1); if (j < 0) j = body.length; addText(body.slice(i + 1, j)); i = j + 1; continue; }
    if (ch === ";") { let j = body.indexOf("\n", i + 1); if (j < 0) j = body.length; addText(body.slice(i + 1, j)); i = j + 1; continue; }
    if (ch === "(") {
      const c = cur(); const v = { id: "p" + (++pid), par: c.v ? c.v.id : null, at: Math.max(1, c.n), m: [], t: {}, nag: {} };
      out.push(v); stack.push({ v, n: 0 }); i++; continue;
    }
    if (ch === ")") { if (stack.length > 1) stack.pop(); i++; continue; }
    if (/\s/.test(ch)) { i++; continue; }
    let j = i; while (j < body.length && !/[\s{}();]/.test(body[j])) j++;
    const tok = body.slice(i, j); i = j;
    if (!tok) continue;
    if (/^\$\d+$/.test(tok)) { addNag(+tok.slice(1)); continue; }
    if (/^[!?]+$/.test(tok)) { addNag(SUFFIX_NAG[tok] || 0); continue; }
    if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(tok)) continue;
    const mv = tok.replace(/^\d+\.*/, ""); if (!mv) continue;
    const c = cur(); c.n++;
    if (c.v) { const sfx = mv.match(/[!?]+$/); c.v.m.push(mv.replace(/[!?]+$/, "")); if (sfx) addNag(SUFFIX_NAG[sfx[0]] || 0); }
  }
  return out.filter(v => v.m.length);
}
function parseGame(pgn) {
  const { headerLines, movetext } = movetextOnly(pgn);
  const headers = {};
  for (const h of headerLines) {
    const mm = h.match(/^\[([A-Za-z0-9_]+)\s+"(.*)"\]$/);
    if (mm) headers[mm[1]] = mm[2].replace(/\\"/g, '"');
  }
  const startFen = headers.FEN && headers.FEN.trim() ? headers.FEN.trim() : START_FEN;
  const g = new Chess();
  if (startFen !== START_FEN) {
    const v = g.validate_fen(startFen);
    if (!v.valid) return { ok: false, error: "FEN が不正です" };
    g.load(startFen);
  }
  const tokens = movetext.replace(/\d+\.(\.\.)?/g, " ").split(/\s+/).filter(Boolean);
  const results = ["1-0", "0-1", "1/2-1/2", "*"];
  let result = headers.Result || "*";
  const verbose = [];
  for (const t of tokens) {
    if (results.includes(t)) { result = headers.Result || t; continue; }
    const tt = /^0-0(-0)?[+#]?$/.test(t) ? t.replace(/0/g, "O") : t;
    const mv = g.move(tt, { sloppy: true });
    if (!mv) return { ok: false, error: "解釈できない手: " + t + "（" + (verbose.length + 1) + "手目付近）" };
    verbose.push(mv);
  }
  let notes = null;
  if (/[{;$!?]/.test(movetextBody(pgn))) { try { notes = pgnNotes(pgn); if (notes.length !== verbose.length + 1) notes = null; } catch (e) { notes = null; } }
  let vars = null;
  if (/\(/.test(movetextBody(pgn).replace(/\{[^}]*\}/g, ""))) { try { vars = pgnVariations(pgn); } catch (e) { vars = null; } }
  return { ok: true, headers, startFen, verbose, result, finalFen: g.fen(), notes, vars };
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function cleanHeader(v) {
  if (!v) return "";
  const s = String(v).trim();
  return (s === "?" || s === "????.??.??" || s === "-") ? "" : s;
}

function gameKey(p) {
  const h = p.headers;
  return fnv1a([cleanHeader(h.White), cleanHeader(h.Black), cleanHeader(h.Date), p.startFen, p.verbose.map(m => m.san).join(" ")].join("|"));
}

function indexFromParsed(p, extra) {
  const h = p.headers;
  const white = cleanHeader(h.White), black = cleanHeader(h.Black);
  const fallback = (white || black) ? (white || "?") + " – " + (black || "?") : "無題の棋譜";
  return {
    title: (extra && extra.title) || fallback,
    white, black,
    result: p.result || "*",
    date: cleanHeader(h.Date).replace(/\?\?/g, "").replace(/\.+$/, ""),
    time: /^\d{1,2}:\d{2}/.test(String(h.StartTime || h.Time || h.UTCTime || "")) ? String(h.StartTime || h.Time || h.UTCTime).trim().padStart(8, "0") : "",
    event: cleanHeader(h.Event),
    eco: cleanHeader(h.ECO),
    opening: cleanHeader(h.Opening),
    plies: p.verbose.length,
    thumbFen: p.finalFen || "",
    fromPosition: p.startFen !== START_FEN,
    key: gameKey(p),
    tags: (extra && extra.tags) || [],
    note: (extra && extra.note) || "",
    source: (extra && extra.source) || "import",
  };
}
// ---- end core ----

/* ---------- utilities ---------- */
const $ = (s, r = document) => r.querySelector(s);
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const SET_DEFAULT = { pieces: "merida", bsize: "large", board: "linen", coords: true, anim: true, speed: 900, wheel: "down", names: "", orient: "me", accent: "green", ctlPal: "clear", ctlDepth: "mid" };
// colours for the squares each side controls: [key, name, White, Black, both, strength]
const CTL_PALS = [
  ["clear", "くっきり", "#e0231f", "#1d5fe0", "#8a25c9", 0.52],
  ["soft", "やわらか", "#f07f86", "#7aa8f2", "#b48be8", 0.72],
  ["deep", "深い色", "#98182c", "#16397d", "#57217c", 0.55],
  ["vivid", "あざやか", "#ff1f5a", "#00a0f0", "#9b30ff", 0.58],
  ["amber", "橙と青", "#ec8a00", "#0069b4", "#6a3fa0", 0.6],
];
const CTL_DEPTH = [["light", "薄め", 0.65], ["mid", "ふつう", 1], ["strong", "濃いめ", 1.3]];
function rgba(hex, a) { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${Math.round(a * 100) / 100})`; }
function applyCtlColours() {
  const p = CTL_PALS.find(x => x[0] === SET.ctlPal) || CTL_PALS[0], d = CTL_DEPTH.find(x => x[0] === SET.ctlDepth) || CTL_DEPTH[1];
  const a = Math.min(0.92, p[5] * d[2]);
  ["w", "b", "x"].forEach((k, i) => { document.body.style.setProperty("--ctl-" + k, rgba(p[2 + i], a)); document.body.style.setProperty("--ctl-" + k + "-solid", p[2 + i]); });
}
// theme colours: [key, name, light accent, light panel, dark accent, dark panel]; the panels go to the status bar (theme-color)
const ACCENTS = [
  ["green", "深緑", "#1e5a43", "#f8faf7", "#79c3a0", "#18211d"],
  ["navy", "紺", "#1f3d6b", "#f8f9fb", "#8fb0e3", "#171d27"],
  ["burgundy", "えんじ", "#7a2433", "#faf8f7", "#e09aa5", "#201819"],
  ["brown", "焦げ茶", "#6b4524", "#faf8f4", "#d3a777", "#1e1a15"],
  ["charcoal", "墨", "#2f3338", "#f9f9f8", "#cfd3d8", "#1a1a1a"],
];
let SET = { ...SET_DEFAULT };
try { const c = JSON.parse(localStorage.getItem("kifu-settings") || "null"); if (c) SET = { ...SET_DEFAULT, ...c }; } catch (e) { /* defaults */ }
const PIECE_SETS = [
  ["merida", "重厚", "Armando Hernandez Marroquin, GPLv2+"],
  ["leipzig", "古典の図版", "Armando Hernandez Marroquin, freeware"],
  ["tatiana", "やわらかな立体", "sadsnake1, CC BY-NC-SA 4.0"],
  ["celtic", "彫刻風の立体", "Maurizio Monge, MIT"],
  ["maestro", "優雅", "sadsnake1, CC BY-NC-SA 4.0"],
  ["cburnett", "標準", "Colin M.L. Burnett, GPLv2+"],
  ["glyph", "文字", ""],
];
function pieceSetId() { return PIECE_SETS.some(x => x[0] === SET.pieces) ? SET.pieces : "merida"; }
const PIECE_SVG = {"cburnett/bB": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"45\" height=\"45\" viewBox=\"0 0 45 45\">\u003cg fill=\"none\" fill-rule=\"evenodd\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.5\">\u003cg fill=\"#000\" stroke-linecap=\"butt\">\u003cpath d=\"M9 36c3.4-1 10.1.4 13.5-2 3.4 2.4 10.1 1 13.5 2 0 0 1.6.5 3 2-.7 1-1.6 1-3 .5-3.4-1-10.1.5-13.5-1-3.4 1.5-10.1 0-13.5 1-1.4.5-2.3.5-3-.5 1.4-2 3-2 3-2z\"/>\u003cpath d=\"M15 32c2.5 2.5 12.5 2.5 15 0 .5-1.5 0-2 0-2 0-2.5-2.5-4-2.5-4 5.5-1.5 6-11.5-5-15.5-11 4-10.5 14-5 15.5 0 0-2.5 1.5-2.5 4 0 0-.5.5 0 2z\"/>\u003cpath d=\"M25 8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0z\"/>\u003c/g>\u003cpath stroke=\"#ececec\" stroke-linejoin=\"miter\" d=\"M17.5 26h10M15 30h15m-7.5-14.5v5M20 18h5\"/>\u003c/g>\u003c/svg>", "cburnett/bK": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" viewBox=\"0 0 45 45\">\u003cg fill=\"none\" fill-rule=\"evenodd\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.5\">\u003cpath stroke-linejoin=\"miter\" d=\"M22.5 11.6V6\"/>\u003cpath fill=\"#000\" stroke-linecap=\"butt\" stroke-linejoin=\"miter\" d=\"M22.5 25s4.5-7.5 3-10.5c0 0-1-2.5-3-2.5s-3 2.5-3 2.5c-1.5 3 3 10.5 3 10.5\"/>\u003cpath fill=\"#000\" d=\"M11.5 37a22.3 22.3 0 0 0 21 0v-7s9-4.5 6-10.5c-4-6.5-13.5-3.5-16 4V27v-3.5c-3.5-7.5-13-10.5-16-4-3 6 5 10 5 10z\"/>\u003cpath stroke-linejoin=\"miter\" d=\"M20 8h5\"/>\u003cpath stroke=\"#ececec\" d=\"M32 29.5s8.5-4 6-9.7C34.1 14 25 18 22.5 24.6v2.1-2.1C20 18 9.9 14 7 19.9c-2.5 5.6 4.8 9 4.8 9\"/>\u003cpath stroke=\"#ececec\" d=\"M11.5 30c5.5-3 15.5-3 21 0m-21 3.5c5.5-3 15.5-3 21 0m-21 3.5c5.5-3 15.5-3 21 0\"/>\u003c/g>\u003c/svg>", "cburnett/bN": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"45\" height=\"45\" viewBox=\"0 0 45 45\">\u003cg fill=\"none\" fill-rule=\"evenodd\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.5\">\u003cpath fill=\"#000\" d=\"M22 10c10.5 1 16.5 8 16 29H15c0-9 10-6.5 8-21\"/>\u003cpath fill=\"#000\" d=\"M24 18c.38 2.91-5.55 7.37-8 9-3 2-2.82 4.34-5 4-1.04-.94 1.41-3.04 0-3-1 0 .19 1.23-1 2-1 0-4 1-4-4 0-2 6-12 6-12s1.89-1.9 2-3.5c-.73-1-.5-2-.5-3 1-1 3 2.5 3 2.5h2s.78-2 2.5-3c1 0 1 3 1 3\"/>\u003cpath fill=\"#ececec\" stroke=\"#ececec\" d=\"M9.5 25.5a.5.5 0 1 1-1 0 .5.5 0 1 1 1 0m5.43-9.75a.5 1.5 30 1 1-.86-.5.5 1.5 30 1 1 .86.5\"/>\u003cpath fill=\"#ececec\" stroke=\"none\" d=\"m24.55 10.4-.45 1.45.5.15c3.15 1 5.65 2.49 7.9 6.75S35.75 29.06 35.25 39l-.05.5h2.25l.05-.5c.5-10.06-.88-16.85-3.25-21.34s-5.79-6.64-9.19-7.16z\"/>\u003c/g>\u003c/svg>", "cburnett/bP": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"45\" height=\"45\" viewBox=\"0 0 45 45\">\u003cpath stroke=\"#000\" stroke-linecap=\"round\" stroke-width=\"1.5\" d=\"M22.5 9a4 4 0 0 0-3.22 6.38 6.48 6.48 0 0 0-.87 10.65c-3 1.06-7.41 5.55-7.41 13.47h23c0-7.92-4.41-12.41-7.41-13.47a6.46 6.46 0 0 0-.87-10.65A4.01 4.01 0 0 0 22.5 9z\"/>\u003c/svg>", "cburnett/bQ": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"45\" height=\"45\" viewBox=\"0 0 45 45\">\u003cg fill-rule=\"evenodd\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.5\">\u003cg stroke=\"none\">\u003ccircle cx=\"6\" cy=\"12\" r=\"2.75\"/>\u003ccircle cx=\"14\" cy=\"9\" r=\"2.75\"/>\u003ccircle cx=\"22.5\" cy=\"8\" r=\"2.75\"/>\u003ccircle cx=\"31\" cy=\"9\" r=\"2.75\"/>\u003ccircle cx=\"39\" cy=\"12\" r=\"2.75\"/>\u003c/g>\u003cpath stroke-linecap=\"butt\" d=\"M9 26c8.5-1.5 21-1.5 27 0l2.5-12.5L31 25l-.3-14.1-5.2 13.6-3-14.5-3 14.5-5.2-13.6L14 25 6.5 13.5z\"/>\u003cpath stroke-linecap=\"butt\" d=\"M9 26c0 2 1.5 2 2.5 4 1 1.5 1 1 .5 3.5-1.5 1-1.5 2.5-1.5 2.5-1.5 1.5.5 2.5.5 2.5 6.5 1 16.5 1 23 0 0 0 1.5-1 0-2.5 0 0 .5-1.5-1-2.5-.5-2.5-.5-2 .5-3.5 1-2 2.5-2 2.5-4-8.5-1.5-18.5-1.5-27 0z\"/>\u003cpath fill=\"none\" stroke-linecap=\"butt\" d=\"M11 38.5a35 35 1 0 0 23 0\"/>\u003cpath fill=\"none\" stroke=\"#ececec\" d=\"M11 29a35 35 1 0 1 23 0m-21.5 2.5h20m-21 3a35 35 1 0 0 22 0m-23 3a35 35 1 0 0 24 0\"/>\u003c/g>\u003c/svg>", "cburnett/bR": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"45\" height=\"45\" viewBox=\"0 0 45 45\">\u003cg fill-rule=\"evenodd\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.5\">\u003cpath stroke-linecap=\"butt\" d=\"M9 39h27v-3H9zm3.5-7 1.5-2.5h17l1.5 2.5zm-.5 4v-4h21v4z\"/>\u003cpath stroke-linecap=\"butt\" stroke-linejoin=\"miter\" d=\"M14 29.5v-13h17v13z\"/>\u003cpath stroke-linecap=\"butt\" d=\"M14 16.5 11 14h23l-3 2.5zM11 14V9h4v2h5V9h5v2h5V9h4v5z\"/>\u003cpath fill=\"none\" stroke=\"#ececec\" stroke-linejoin=\"miter\" stroke-width=\"1\" d=\"M12 35.5h21m-20-4h19m-18-2h17m-17-13h17M11 14h23\"/>\u003c/g>\u003c/svg>", "cburnett/wB": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"45\" height=\"45\" viewBox=\"0 0 45 45\">\u003cg fill=\"none\" fill-rule=\"evenodd\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.5\">\u003cg fill=\"#fff\" stroke-linecap=\"butt\">\u003cpath d=\"M9 36c3.39-.97 10.11.43 13.5-2 3.39 2.43 10.11 1.03 13.5 2 0 0 1.65.54 3 2-.68.97-1.65.99-3 .5-3.39-.97-10.11.46-13.5-1-3.39 1.46-10.11.03-13.5 1-1.35.49-2.32.47-3-.5 1.35-1.94 3-2 3-2z\"/>\u003cpath d=\"M15 32c2.5 2.5 12.5 2.5 15 0 .5-1.5 0-2 0-2 0-2.5-2.5-4-2.5-4 5.5-1.5 6-11.5-5-15.5-11 4-10.5 14-5 15.5 0 0-2.5 1.5-2.5 4 0 0-.5.5 0 2z\"/>\u003cpath d=\"M25 8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0z\"/>\u003c/g>\u003cpath stroke-linejoin=\"miter\" d=\"M17.5 26h10M15 30h15m-7.5-14.5v5M20 18h5\"/>\u003c/g>\u003c/svg>", "cburnett/wK": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" viewBox=\"0 0 45 45\">\u003cg fill=\"none\" fill-rule=\"evenodd\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.5\">\u003cpath stroke-linejoin=\"miter\" d=\"M22.5 11.63V6M20 8h5\"/>\u003cpath fill=\"#fff\" stroke-linecap=\"butt\" stroke-linejoin=\"miter\" d=\"M22.5 25s4.5-7.5 3-10.5c0 0-1-2.5-3-2.5s-3 2.5-3 2.5c-1.5 3 3 10.5 3 10.5\"/>\u003cpath fill=\"#fff\" d=\"M11.5 37c5.5 3.5 15.5 3.5 21 0v-7s9-4.5 6-10.5c-4-6.5-13.5-3.5-16 4V27v-3.5c-3.5-7.5-13-10.5-16-4-3 6 5 10 5 10z\"/>\u003cpath d=\"M11.5 30c5.5-3 15.5-3 21 0m-21 3.5c5.5-3 15.5-3 21 0m-21 3.5c5.5-3 15.5-3 21 0\"/>\u003c/g>\u003c/svg>", "cburnett/wN": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"45\" height=\"45\" viewBox=\"0 0 45 45\">\u003cg fill=\"none\" fill-rule=\"evenodd\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.5\">\u003cpath fill=\"#fff\" d=\"M22 10c10.5 1 16.5 8 16 29H15c0-9 10-6.5 8-21\"/>\u003cpath fill=\"#fff\" d=\"M24 18c.38 2.91-5.55 7.37-8 9-3 2-2.82 4.34-5 4-1.042-.94 1.41-3.04 0-3-1 0 .19 1.23-1 2-1 0-4.003 1-4-4 0-2 6-12 6-12s1.89-1.9 2-3.5c-.73-.994-.5-2-.5-3 1-1 3 2.5 3 2.5h2s.78-1.992 2.5-3c1 0 1 3 1 3\"/>\u003cpath fill=\"#000\" d=\"M9.5 25.5a.5.5 0 1 1-1 0 .5.5 0 1 1 1 0m5.433-9.75a.5 1.5 30 1 1-.866-.5.5 1.5 30 1 1 .866.5\"/>\u003c/g>\u003c/svg>", "cburnett/wP": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"45\" height=\"45\" viewBox=\"0 0 45 45\">\u003cpath fill=\"#fff\" stroke=\"#000\" stroke-linecap=\"round\" stroke-width=\"1.5\" d=\"M22.5 9c-2.21 0-4 1.79-4 4 0 .89.29 1.71.78 2.38C17.33 16.5 16 18.59 16 21c0 2.03.94 3.84 2.41 5.03-3 1.06-7.41 5.55-7.41 13.47h23c0-7.92-4.41-12.41-7.41-13.47 1.47-1.19 2.41-3 2.41-5.03 0-2.41-1.33-4.5-3.28-5.62.49-.67.78-1.49.78-2.38 0-2.21-1.79-4-4-4z\"/>\u003c/svg>", "cburnett/wQ": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"45\" height=\"45\" viewBox=\"0 0 45 45\">\u003cg fill=\"#fff\" fill-rule=\"evenodd\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.5\">\u003cpath d=\"M8 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0m16.5-4.5a2 2 0 1 1-4 0 2 2 0 1 1 4 0M41 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0M16 8.5a2 2 0 1 1-4 0 2 2 0 1 1 4 0M33 9a2 2 0 1 1-4 0 2 2 0 1 1 4 0\"/>\u003cpath stroke-linecap=\"butt\" d=\"M9 26c8.5-1.5 21-1.5 27 0l2-12-7 11V11l-5.5 13.5-3-15-3 15-5.5-14V25L7 14z\"/>\u003cpath stroke-linecap=\"butt\" d=\"M9 26c0 2 1.5 2 2.5 4 1 1.5 1 1 .5 3.5-1.5 1-1.5 2.5-1.5 2.5-1.5 1.5.5 2.5.5 2.5 6.5 1 16.5 1 23 0 0 0 1.5-1 0-2.5 0 0 .5-1.5-1-2.5-.5-2.5-.5-2 .5-3.5 1-2 2.5-2 2.5-4-8.5-1.5-18.5-1.5-27 0z\"/>\u003cpath fill=\"none\" d=\"M11.5 30c3.5-1 18.5-1 22 0M12 33.5c6-1 15-1 21 0\"/>\u003c/g>\u003c/svg>", "cburnett/wR": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"45\" height=\"45\" viewBox=\"0 0 45 45\">\u003cg fill=\"#fff\" fill-rule=\"evenodd\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.5\">\u003cpath stroke-linecap=\"butt\" d=\"M9 39h27v-3H9zm3-3v-4h21v4zm-1-22V9h4v2h5V9h5v2h5V9h4v5\"/>\u003cpath d=\"m34 14-3 3H14l-3-3\"/>\u003cpath stroke-linecap=\"butt\" stroke-linejoin=\"miter\" d=\"M31 17v12.5H14V17\"/>\u003cpath d=\"m31 29.5 1.5 2.5h-20l1.5-2.5\"/>\u003cpath fill=\"none\" stroke-linejoin=\"miter\" d=\"M11 14h23\"/>\u003c/g>\u003c/svg>", "celtic/bB": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" id=\"bishop\" viewBox=\"0 0 933 933\">\u003cstyle id=\"style-base\">.base{fill-opacity:1;fill-rule:evenodd;stroke-miterlimit:4;stroke-dasharray:none;stroke-linecap:round;stroke-linejoin:round;stroke-opacity:1}.stroke-medium{stroke-width:20}.stroke-color{stroke:#000}\u003c/style>\u003cdefs id=\"defs1927\">\u003clinearGradient xlink:href=\"#fillGradient\" id=\"main-gradient\" x1=\"683\" x2=\"739.5\" y1=\"74\" y2=\"69\" gradientTransform=\"matrix(6.26023 0 0 7.12396 -3967 -262)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"fillGradient\">\u003cstop id=\"stop0\" offset=\"0\" stop-color=\"#7f899b\" stop-opacity=\"1\"/>\u003cstop id=\"stop1\" offset=\"1\" stop-color=\"#1c1c2f\" stop-opacity=\"1\"/>\u003c/linearGradient>\u003c/defs>\u003cpath id=\"boundary\" fill=\"none\" stroke-width=\"35\" d=\"M468 50c-34 0-62 23-62 52 0 8 2 16 6 23-71 20-122 79-122 164 3 78 42 150 105 194-63 25-3 53-3 118-46 83-62 91-140 149-6 4-52 9-57 14-32 42-15 110 46 114 42 3 417 4 460-1 67-7 78-78 47-116-5-6-52-12-59-16-61-33-139-82-160-144 0-65 71-93 8-118 65-45 102-110 109-194 4-46-21-92-60-125l-65 146c-6 15-23 21-38 15-15-7-22-24-15-39l67-153a197 197 0 0 0-13-5c5-8 8-17 8-26 0-29-28-52-62-52\" class=\"base stroke-color\"/>\u003cpath id=\"main\" fill=\"url(#main-gradient)\" d=\"M468 50c-34 0-62 23-62 52 0 8 2 16 6 23-71 20-122 79-122 164 3 78 42 150 105 194-63 25-3 53-3 118-46 83-62 91-140 149-6 4-52 9-57 14-32 42-15 110 46 114 42 3 417 4 460-1 67-7 78-78 47-116-5-6-52-12-59-16-61-33-139-82-160-144 0-65 71-93 8-118 65-45 102-110 109-194 4-46-21-92-60-125l-65 146c-6 15-23 21-38 15-15-7-22-24-15-39l67-153a197 197 0 0 0-13-5c5-8 8-17 8-26 0-29-28-52-62-52\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"deco-lines\" fill=\"none\" d=\"M413 510h105zm-20 200h145zm-100 80h355z\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-top\" fill=\"none\" d=\"M350 410c40 48 237 35 287-129\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-side\" fill=\"none\" d=\"M685 867c67-7 77-49 46-88-5-6-52-11-58-15-62-34-139-92-160-153 0-66 70-113 7-137 65-45 102-110 110-195 4-46-5-52-44-85\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003c/svg>", "celtic/bK": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" id=\"king\" viewBox=\"0 0 933 933\">\u003cstyle id=\"style-base\">.base{fill-opacity:1;fill-rule:evenodd;stroke-miterlimit:4;stroke-dasharray:none;stroke-linecap:round;stroke-linejoin:round;stroke-opacity:1}.stroke-medium{stroke-width:20}.stroke-color{stroke:#000}\u003c/style>\u003cdefs id=\"defs787\">\u003clinearGradient xlink:href=\"#fillGradient\" id=\"main-gradient\" x1=\"660.5\" x2=\"757.7\" y1=\"90.4\" y2=\"103.7\" gradientTransform=\"matrix(6.24848 0 0 7.12397 -3963 -235)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"fillGradient\">\u003cstop id=\"stop0\" offset=\"0\" stop-color=\"#7f899b\" stop-opacity=\"1\"/>\u003cstop id=\"stop1\" offset=\"1\" stop-color=\"#1c1c2f\" stop-opacity=\"1\"/>\u003c/linearGradient>\u003c/defs>\u003cpath id=\"boundary\" fill=\"none\" stroke-width=\"35\" d=\"M422 56c-7 24 3 53 2 83l-94-4v93l92-4-5 105-43-3C189 247 38 189 177 445c13 23 75 75 39 110 14 37 45 29 63 72 7 19 11 92-29 117-6 3-66 18-70 24-33 41-15 110 45 114 42 2 453 3 497-2 67-7 77-77 46-116-4-6-57-14-72-25-27-20-41-87-34-112 9-39 45-36 55-68-57-41 31-83 45-110 133-252 2-202-189-122l-48 1-5-104 91 4v-93l-93 4c-3-28 10-63 2-83z\" class=\"base stroke-color\"/>\u003cpath id=\"main\" fill=\"url(#main-gradient)\" d=\"M422 56c-7 24 3 53 2 83l-94-4v93l92-4-5 105-43-3C189 247 38 189 177 445c13 23 75 75 39 110 14 37 45 29 63 72 7 19 11 92-29 117-6 3-66 18-70 24-33 41-15 110 45 114 42 2 453 3 497-2 67-7 77-77 46-116-4-6-57-14-72-25-27-20-41-87-34-112 9-39 45-36 55-68-57-41 31-83 45-110 133-252 2-202-189-122l-48 1-5-104 91 4v-93l-93 4c-3-28 10-63 2-83z\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"deco-side\" fill=\"none\" d=\"M696 880c67-7 81-68 50-107-4-6-52-9-67-20-27-20-42-101-36-126 10-39 36-36 46-68-47-45 31-74 45-100 133-253 41-194-171-119l-52-1-5-130 87 4 2-67-90 2c-6-29 11-58 3-82m-91 146-75-1\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-lines\" fill=\"none\" d=\"M258 560c152 17 275 15 382 0M311 728h242zm-56 65h429z\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-top\" fill=\"none\" d=\"M376 335c-55-13-170-60-216-59-13 0-21 4-22 13m72 176c58 71 494 59 555-95\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003c/svg>", "celtic/bN": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" id=\"knight\" viewBox=\"0 0 933 933\">\u003cstyle id=\"style-base\">.base{fill-opacity:1;fill-rule:evenodd;stroke-miterlimit:4;stroke-dasharray:none;stroke-linecap:round;stroke-linejoin:round;stroke-opacity:1}.stroke-medium{stroke-width:20}.stroke-color{stroke:#000}\u003c/style>\u003cdefs id=\"defs2202\">\u003clinearGradient xlink:href=\"#fillGradient\" id=\"main-gradient\" x1=\"824.6\" x2=\"992.7\" y1=\"119.5\" y2=\"168.5\" gradientTransform=\"translate(-3372 -24)scale(4.2241)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"fillGradient\">\u003cstop id=\"stop0\" offset=\"0\" stop-color=\"#7f899b\" stop-opacity=\"1\"/>\u003cstop id=\"stop1\" offset=\"1\" stop-color=\"#1c1c2f\" stop-opacity=\"1\"/>\u003c/linearGradient>\u003c/defs>\u003cpath id=\"boundary\" fill=\"none\" stroke-width=\"35\" d=\"m394 44-24 83-59-68-4 89c-91 91-38 111-172 316-9 13-25 24-29 42-15 80 88 60 106 69 71-57 100-58 137-98 42 15 108-3 147-45-26 77-136 132-169 267 39 37 0 74-47 71-52 12-34 109 19 109l452-3c63 0 72-92 30-108-40 0-58-41-26-69 4-74 3-143-12-214-2-7 2-22 10-24-6-23-30-45-40-69-5-11-18-17 19-18-11-22-61-58-76-78-6-7 25-13 19-19-35-37-85-50-109-68-8-6 23-15 14-21-33-21-102-48-145-65z\" class=\"base stroke-color\"/>\u003cpath id=\"main\" fill=\"url(#main-gradient)\" d=\"m394 44-24 83-59-68-4 89c-91 91-38 111-172 316-9 13-25 24-29 42-15 80 88 60 106 69 71-57 100-58 137-98 42 15 108-3 147-45-26 77-136 132-169 267 39 37 0 74-47 71-52 12-34 109 19 109l452-3c63 0 72-92 30-108-40 0-58-41-26-69 4-74 3-143-12-214-2-7 2-22 10-24-6-23-30-45-40-69-5-11-18-17 19-18-11-22-61-58-76-78-6-7 25-13 19-19-35-37-85-50-109-68-8-6 23-15 14-21-33-21-102-48-145-65z\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"eyebrow\" fill=\"none\" d=\"M336 282c-28 2-50 16-65 41\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"eye\" fill=\"none\" d=\"M310 316c12 8 25 5 22-12\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"nose\" fill=\"none\" d=\"M155 501c-13-5-23 17-15 17\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"cheek\" fill=\"none\" d=\"M508 405c10-13 9-19 11-27\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"deco-lines\" fill=\"none\" d=\"M644 699H370zm64 64H360z\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-side\" fill=\"none\" d=\"M723 876c63 0 78-76 36-92-39 0-58-60-25-88 3-74 3-143-13-213-2-7 2-23 11-24-7-24-31-36-41-60-5-12-18-17 20-19-12-21-61-57-77-77-5-7 25-13 19-20-34-36-84-49-109-68-8-6 23-14 15-20-33-22-81-55-124-72\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003c/svg>", "celtic/bP": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" id=\"pawn\" viewBox=\"0 0 933.3 933.3\">\u003cstyle id=\"style-base\">.base{fill-opacity:1;fill-rule:evenodd;stroke-miterlimit:4;stroke-dasharray:none;stroke-linecap:round;stroke-linejoin:round;stroke-opacity:1}.stroke-medium{stroke-width:20}.stroke-color{stroke:#000}\u003c/style>\u003cdefs id=\"defs2718\">\u003clinearGradient xlink:href=\"#fillGradient\" id=\"main-gradient\" x1=\"462.1\" x2=\"1135.2\" y1=\"776.1\" y2=\"839.4\" gradientTransform=\"matrix(.64593 0 0 .64727 -26.8 91.2)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"fillGradient\">\u003cstop id=\"stop0\" offset=\"0\" stop-color=\"#7f899b\" stop-opacity=\"1\"/>\u003cstop id=\"stop1\" offset=\"1\" stop-color=\"#1c1c2f\" stop-opacity=\"1\"/>\u003c/linearGradient>\u003c/defs>\u003cpath id=\"boundary\" fill=\"none\" stroke-width=\"35\" d=\"M464 199.7c-72.1.9-129.8 57.9-134.5 124.2-2.4 33 45.3 89 73.2 106.6-137.4 31-2.7 70.6-2.7 127.7 0 39.4-53.5 65.7-24.2 91-15.9 64.2-62.6 87.4-119.2 113.5-27.9 35.7-13 95.3 39.4 98.7 36.7 2.4 307.5 3 345.4-1.1 58.3-6.4 67.4-67.3 40.5-101-57-17.6-118.7-42.6-131.1-108.7 30.3-25.4-31.6-52.2-31.6-92.4 0-57.1 150.2-90.4 6.4-127.7 27.9-17.6 72.4-73.6 73.2-106.6 1.6-64.7-65.8-125-134.7-124.2Z\" class=\"base stroke-color\"/>\u003cpath id=\"main\" fill=\"url(#main-gradient)\" d=\"M464 199.7c-72.1.9-129.8 57.9-134.5 124.2-2.4 33 45.3 89 73.2 106.6-137.4 31-2.7 70.6-2.7 127.7 0 39.4-53.5 65.7-24.2 91-15.9 64.2-62.6 87.4-119.2 113.5-27.9 35.7-13 95.3 39.4 98.7 36.7 2.4 307.5 3 345.4-1.1 58.3-6.4 67.4-67.3 40.5-101-57-17.6-118.7-42.6-131.1-108.7 30.3-25.4-31.6-52.2-31.6-92.4 0-57.1 150.2-90.4 6.4-127.7 27.9-17.6 72.4-73.6 73.2-106.6 1.6-64.7-65.8-125-134.7-124.2Z\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"deco-side\" fill=\"none\" d=\"M617.8 863.6c58.3-6.4 67.4-58 40.5-91.6-57-17.7-118.7-52-131.1-118 30.2-25.5-31.6-52.3-31.6-92.5 0-57.1 150.2-90.4 6.4-127.7 27.9-17.6 72.4-73.6 73.2-106.6 1.6-64.7-58.2-120-127.2-119.2\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-lines\" fill=\"none\" d=\"M416.6 466h94.8zM408 627.7h112.2zm-99.4 153.5h320z\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003c/svg>", "celtic/bQ": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" id=\"queen\" viewBox=\"0 0 933 933\">\u003cstyle id=\"style-base\">.base{fill-opacity:1;fill-rule:evenodd;stroke-miterlimit:4;stroke-dasharray:none;stroke-linecap:round;stroke-linejoin:round;stroke-opacity:1}.stroke-medium{stroke-width:20}.stroke-color{stroke:#000}\u003c/style>\u003cdefs id=\"defs1194\">\u003clinearGradient xlink:href=\"#fillGradient\" id=\"main-gradient\" x1=\"660.5\" x2=\"757.7\" y1=\"90.4\" y2=\"103.7\" gradientTransform=\"matrix(6.24848 0 0 7.12396 -3975 -259)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"fillGradient\">\u003cstop id=\"stop0\" offset=\"0\" stop-color=\"#7f899b\" stop-opacity=\"1\"/>\u003cstop id=\"stop1\" offset=\"1\" stop-color=\"#1c1c2f\" stop-opacity=\"1\"/>\u003c/linearGradient>\u003c/defs>\u003cpath id=\"boundary\" fill=\"none\" stroke-width=\"35\" d=\"M593 82c-29 0-53 22-53 48 0 17 10 32 25 41-43 105-76 239-108 240-44 0-70-137-99-236 15-8 26-24 26-41 0-27-24-48-53-48s-52 21-52 48c0 23 18 42 42 46 10 109 28 237-10 259-39 23-84-108-150-212 8-9 13-20 13-32 0-26-23-48-52-48s-52 22-53 48c-2 41 44 48 53 48 50 127 52 174 80 292 10 39 46 39 63 81 8 19 11 93-28 117-6 4-65 19-69 24-32 41-15 110 45 114 43 3 450 4 493-1 67-8 78-78 47-116-5-6-56-14-71-25-27-20-40-88-34-113 10-39 47-35 56-68 38-140 36-179 97-305h4c29 0 53-21 53-48 0-26-24-48-53-48s-53 22-53 48c0 13 6 24 14 32-76 95-128 230-165 209-44-25-10-144 5-260 23-5 39-24 39-46 0-26-23-48-52-48\" class=\"base stroke-color\"/>\u003cpath id=\"main\" fill=\"url(#main-gradient)\" d=\"M593 82c-29 0-53 22-53 48 0 17 10 32 25 41-43 105-76 239-108 240-44 0-70-137-99-236 15-8 26-24 26-41 0-27-24-48-53-48s-52 21-52 48c0 23 18 42 42 46 10 109 28 237-10 259-39 23-84-108-150-212 8-9 13-20 13-32 0-26-23-48-52-48s-52 22-53 48c-2 41 44 48 53 48 50 127 52 174 80 292 10 39 46 39 63 81 8 19 11 93-28 117-6 4-65 19-69 24-32 41-15 110 45 114 43 3 450 4 493-1 67-8 78-78 47-116-5-6-56-14-71-25-27-20-40-88-34-113 10-39 47-35 56-68 38-140 36-179 97-305h4c29 0 53-21 53-48 0-26-24-48-53-48s-53 22-53 48c0 13 6 24 14 32-76 95-128 230-165 209-44-25-10-144 5-260 23-5 39-24 39-46 0-26-23-48-52-48\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"deco-lines\" fill=\"none\" d=\"M284 578h317zm12 140h243zm-55 74h428z\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-side\" fill=\"none\" d=\"M590 440c-53-47-15-146-2-264 22-6 39-24 39-46 0-27-24-39-53-39m111 780c67-7 78-68 47-107-5-6-56-13-71-24-27-20-40-107-34-132 10-39 44-35 54-68 42-140 38-170 99-296h4c29 0 55-21 55-47 0-27-24-39-53-39\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003c/svg>", "celtic/bR": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" id=\"rook\" viewBox=\"0 0 933 933\">\u003cstyle id=\"style-base\">.base{fill-opacity:1;fill-rule:evenodd;stroke-miterlimit:4;stroke-dasharray:none;stroke-linecap:round;stroke-linejoin:round;stroke-opacity:1}.stroke-medium{stroke-width:20}.stroke-color{stroke:#000}\u003c/style>\u003cdefs id=\"defs1553\">\u003clinearGradient xlink:href=\"#fillGradient\" id=\"main-gradient\" x1=\"660.5\" x2=\"757.7\" y1=\"90.4\" y2=\"103.7\" gradientTransform=\"matrix(6.24848 0 0 7.11058 -3961 -265)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"fillGradient\">\u003cstop id=\"stop0\" offset=\"0\" stop-color=\"#7f899b\" stop-opacity=\"1\"/>\u003cstop id=\"stop1\" offset=\"1\" stop-color=\"#1c1c2f\" stop-opacity=\"1\"/>\u003c/linearGradient>\u003c/defs>\u003cpath id=\"boundary\" fill=\"none\" stroke-width=\"35\" d=\"M775 112H649v81l-114 9v-80l-131 1v81l-109-11v-81l-117 3c-12 98 48 121 7 191l101 53c5 107 28 247 19 315-35 27 32 53-55 71-10 2-58 9-62 14-32 41-15 110 45 114 43 3 432 3 476-2 67-7 77-77 46-116-4-6-42-12-59-15-78-13-19-43-54-62-11-74 9-210 20-320l104-51c-32-77 20-88 9-195\" class=\"base stroke-color\"/>\u003cpath id=\"main\" fill=\"url(#main-gradient)\" d=\"M775 112H649v81l-114 9v-80l-131 1v81l-109-11v-81l-117 3c-12 98 48 121 7 191l101 53c5 107 28 247 19 315-35 27 32 53-55 71-10 2-58 9-62 14-32 41-15 110 45 114 43 3 432 3 476-2 67-7 77-77 46-116-4-6-42-12-59-15-78-13-19-43-54-62-11-74 9-210 20-320l104-51c-32-77 20-88 9-195\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"deco-lines\" fill=\"none\" d=\"m239 277 389 2zm100 81h215zm0 331h243Zm-80 86h429Z\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-side\" fill=\"none\" d=\"M670 871c67-7 100-61 69-99-5-6-43-16-60-19-78-13-21-56-56-75-11-74 11-223 23-333l99-51c-28-59 21-100 9-182\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003c/svg>", "celtic/wB": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" id=\"bishop\" viewBox=\"0 0 933 933\">\u003cstyle id=\"style-base\">.base{fill-opacity:1;fill-rule:evenodd;stroke-miterlimit:4;stroke-dasharray:none;stroke-linecap:round;stroke-linejoin:round;stroke-opacity:1}.stroke-medium{stroke-width:20}.stroke-color{stroke:#000}\u003c/style>\u003cdefs id=\"defs1927\">\u003clinearGradient xlink:href=\"#fillGradient\" id=\"main-gradient\" x1=\"683\" x2=\"739.5\" y1=\"74\" y2=\"69\" gradientTransform=\"matrix(6.26023 0 0 7.12396 -3967 -262)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"fillGradient\">\u003cstop id=\"stop0\" offset=\"0\" stop-color=\"#fff\" stop-opacity=\"1\"/>\u003cstop id=\"stop1\" offset=\"1\" stop-color=\"#bfd3d7\" stop-opacity=\"1\"/>\u003c/linearGradient>\u003c/defs>\u003cpath id=\"boundary\" fill=\"none\" stroke-width=\"35\" d=\"M468 50c-34 0-62 23-62 52 0 8 2 16 6 23-71 20-122 79-122 164 3 78 42 150 105 194-63 25-3 53-3 118-46 83-62 91-140 149-6 4-52 9-57 14-32 42-15 110 46 114 42 3 417 4 460-1 67-7 78-78 47-116-5-6-52-12-59-16-61-33-139-82-160-144 0-65 71-93 8-118 65-45 102-110 109-194 4-46-21-92-60-125l-65 146c-6 15-23 21-38 15-15-7-22-24-15-39l67-153a197 197 0 0 0-13-5c5-8 8-17 8-26 0-29-28-52-62-52\" class=\"base stroke-color\"/>\u003cpath id=\"main\" fill=\"url(#main-gradient)\" d=\"M468 50c-34 0-62 23-62 52 0 8 2 16 6 23-71 20-122 79-122 164 3 78 42 150 105 194-63 25-3 53-3 118-46 83-62 91-140 149-6 4-52 9-57 14-32 42-15 110 46 114 42 3 417 4 460-1 67-7 78-78 47-116-5-6-52-12-59-16-61-33-139-82-160-144 0-65 71-93 8-118 65-45 102-110 109-194 4-46-21-92-60-125l-65 146c-6 15-23 21-38 15-15-7-22-24-15-39l67-153a197 197 0 0 0-13-5c5-8 8-17 8-26 0-29-28-52-62-52\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"deco-lines\" fill=\"none\" d=\"M413 510h105zm-20 200h145zm-100 80h355z\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-top\" fill=\"none\" d=\"M350 410c40 48 237 35 287-129\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-side\" fill=\"none\" d=\"M685 867c67-7 77-49 46-88-5-6-52-11-58-15-62-34-139-92-160-153 0-66 70-113 7-137 65-45 102-110 110-195 4-46-5-52-44-85\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003c/svg>", "celtic/wK": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" id=\"king\" viewBox=\"0 0 933 933\">\u003cstyle id=\"style-base\">.base{fill-opacity:1;fill-rule:evenodd;stroke-miterlimit:4;stroke-dasharray:none;stroke-linecap:round;stroke-linejoin:round;stroke-opacity:1}.stroke-medium{stroke-width:20}.stroke-color{stroke:#000}\u003c/style>\u003cdefs id=\"defs787\">\u003clinearGradient xlink:href=\"#fillGradient\" id=\"main-gradient\" x1=\"660.5\" x2=\"757.7\" y1=\"90.4\" y2=\"103.7\" gradientTransform=\"matrix(6.24848 0 0 7.12397 -3963 -235)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"fillGradient\">\u003cstop id=\"stop0\" offset=\"0\" stop-color=\"#fff\" stop-opacity=\"1\"/>\u003cstop id=\"stop1\" offset=\"1\" stop-color=\"#bfd3d7\" stop-opacity=\"1\"/>\u003c/linearGradient>\u003c/defs>\u003cpath id=\"boundary\" fill=\"none\" stroke-width=\"35\" d=\"M422 56c-7 24 3 53 2 83l-94-4v93l92-4-5 105-43-3C189 247 38 189 177 445c13 23 75 75 39 110 14 37 45 29 63 72 7 19 11 92-29 117-6 3-66 18-70 24-33 41-15 110 45 114 42 2 453 3 497-2 67-7 77-77 46-116-4-6-57-14-72-25-27-20-41-87-34-112 9-39 45-36 55-68-57-41 31-83 45-110 133-252 2-202-189-122l-48 1-5-104 91 4v-93l-93 4c-3-28 10-63 2-83z\" class=\"base stroke-color\"/>\u003cpath id=\"main\" fill=\"url(#main-gradient)\" d=\"M422 56c-7 24 3 53 2 83l-94-4v93l92-4-5 105-43-3C189 247 38 189 177 445c13 23 75 75 39 110 14 37 45 29 63 72 7 19 11 92-29 117-6 3-66 18-70 24-33 41-15 110 45 114 42 2 453 3 497-2 67-7 77-77 46-116-4-6-57-14-72-25-27-20-41-87-34-112 9-39 45-36 55-68-57-41 31-83 45-110 133-252 2-202-189-122l-48 1-5-104 91 4v-93l-93 4c-3-28 10-63 2-83z\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"deco-side\" fill=\"none\" d=\"M696 880c67-7 81-68 50-107-4-6-52-9-67-20-27-20-42-101-36-126 10-39 36-36 46-68-47-45 31-74 45-100 133-253 41-194-171-119l-52-1-5-130 87 4 2-67-90 2c-6-29 11-58 3-82m-91 146-75-1\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-lines\" fill=\"none\" d=\"M258 560c152 17 275 15 382 0M311 728h242zm-56 65h429z\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-top\" fill=\"none\" d=\"M376 335c-55-13-170-60-216-59-13 0-21 4-22 13m72 176c58 71 494 59 555-95\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003c/svg>", "celtic/wN": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" id=\"knight\" viewBox=\"0 0 933 933\">\u003cstyle id=\"style-base\">.base{fill-opacity:1;fill-rule:evenodd;stroke-miterlimit:4;stroke-dasharray:none;stroke-linecap:round;stroke-linejoin:round;stroke-opacity:1}.stroke-medium{stroke-width:20}.stroke-color{stroke:#000}\u003c/style>\u003cdefs id=\"defs2202\">\u003clinearGradient xlink:href=\"#fillGradient\" id=\"main-gradient\" x1=\"824.6\" x2=\"992.7\" y1=\"119.5\" y2=\"168.5\" gradientTransform=\"translate(-3372 -24)scale(4.2241)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"fillGradient\">\u003cstop id=\"stop0\" offset=\"0\" stop-color=\"#fff\" stop-opacity=\"1\"/>\u003cstop id=\"stop1\" offset=\"1\" stop-color=\"#bfd3d7\" stop-opacity=\"1\"/>\u003c/linearGradient>\u003c/defs>\u003cpath id=\"boundary\" fill=\"none\" stroke-width=\"35\" d=\"m394 44-24 83-59-68-4 89c-91 91-38 111-172 316-9 13-25 24-29 42-15 80 88 60 106 69 71-57 100-58 137-98 42 15 108-3 147-45-26 77-136 132-169 267 39 37 0 74-47 71-52 12-34 109 19 109l452-3c63 0 72-92 30-108-40 0-58-41-26-69 4-74 3-143-12-214-2-7 2-22 10-24-6-23-30-45-40-69-5-11-18-17 19-18-11-22-61-58-76-78-6-7 25-13 19-19-35-37-85-50-109-68-8-6 23-15 14-21-33-21-102-48-145-65z\" class=\"base stroke-color\"/>\u003cpath id=\"main\" fill=\"url(#main-gradient)\" d=\"m394 44-24 83-59-68-4 89c-91 91-38 111-172 316-9 13-25 24-29 42-15 80 88 60 106 69 71-57 100-58 137-98 42 15 108-3 147-45-26 77-136 132-169 267 39 37 0 74-47 71-52 12-34 109 19 109l452-3c63 0 72-92 30-108-40 0-58-41-26-69 4-74 3-143-12-214-2-7 2-22 10-24-6-23-30-45-40-69-5-11-18-17 19-18-11-22-61-58-76-78-6-7 25-13 19-19-35-37-85-50-109-68-8-6 23-15 14-21-33-21-102-48-145-65z\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"eyebrow\" fill=\"none\" d=\"M336 282c-28 2-50 16-65 41\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"eye\" fill=\"none\" d=\"M310 316c12 8 25 5 22-12\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"nose\" fill=\"none\" d=\"M155 501c-13-5-23 17-15 17\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"cheek\" fill=\"none\" d=\"M508 405c10-13 9-19 11-27\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"deco-lines\" fill=\"none\" d=\"M644 699H370zm64 64H360z\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-side\" fill=\"none\" d=\"M723 876c63 0 78-76 36-92-39 0-58-60-25-88 3-74 3-143-13-213-2-7 2-23 11-24-7-24-31-36-41-60-5-12-18-17 20-19-12-21-61-57-77-77-5-7 25-13 19-20-34-36-84-49-109-68-8-6 23-14 15-20-33-22-81-55-124-72\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003c/svg>", "celtic/wP": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" id=\"pawn\" viewBox=\"0 0 933 933\">\u003cstyle id=\"style-base\">.base{fill-opacity:1;fill-rule:evenodd;stroke-miterlimit:4;stroke-dasharray:none;stroke-linecap:round;stroke-linejoin:round;stroke-opacity:1}.stroke-medium{stroke-width:20}.stroke-color{stroke:#000}\u003c/style>\u003cdefs id=\"defs2718\">\u003clinearGradient xlink:href=\"#fillGradient\" id=\"main-gradient\" x1=\"462.1\" x2=\"1135.2\" y1=\"776.1\" y2=\"839.4\" gradientTransform=\"matrix(.64593 0 0 .64727 -27 91)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"fillGradient\">\u003cstop id=\"stop0\" offset=\"0\" stop-color=\"#fff\" stop-opacity=\"1\"/>\u003cstop id=\"stop1\" offset=\"1\" stop-color=\"#bfd3d7\" stop-opacity=\"1\"/>\u003c/linearGradient>\u003c/defs>\u003cpath id=\"boundary\" fill=\"none\" stroke-width=\"35\" d=\"M464 200c-72 1-130 58-135 124-2 33 46 89 74 106-138 31-3 71-3 128 0 40-53 66-24 91-16 64-63 88-119 114-28 35-13 95 39 98 37 3 307 3 345-1 59-6 68-67 41-101-57-17-119-42-131-108 30-26-32-53-32-93 0-57 150-90 7-128 27-17 72-73 73-106 1-65-66-125-135-124\" class=\"base stroke-color\"/>\u003cpath id=\"main\" fill=\"url(#main-gradient)\" d=\"M464 200c-72 1-130 58-135 124-2 33 46 89 74 106-138 31-3 71-3 128 0 40-53 66-24 91-16 64-63 88-119 114-28 35-13 95 39 98 37 3 307 3 345-1 59-6 68-67 41-101-57-17-119-42-131-108 30-26-32-53-32-93 0-57 150-90 7-128 27-17 72-73 73-106 1-65-66-125-135-124\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"deco-side\" fill=\"none\" d=\"M618 864c58-7 67-58 40-92-57-18-118-52-131-118 30-25-31-52-31-93 0-57 150-90 6-127 28-18 72-74 73-107 2-65-58-120-127-119\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-lines\" fill=\"none\" d=\"M417 466h94zm-9 162h112zm-99 153h320z\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003c/svg>", "celtic/wQ": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" id=\"queen\" viewBox=\"0 0 933 933\">\u003cstyle id=\"style-base\">.base{fill-opacity:1;fill-rule:evenodd;stroke-miterlimit:4;stroke-dasharray:none;stroke-linecap:round;stroke-linejoin:round;stroke-opacity:1}.stroke-medium{stroke-width:20}.stroke-color{stroke:#000}\u003c/style>\u003cdefs id=\"defs1194\">\u003clinearGradient xlink:href=\"#fillGradient\" id=\"main-gradient\" x1=\"660.5\" x2=\"757.7\" y1=\"90.4\" y2=\"103.7\" gradientTransform=\"matrix(6.24848 0 0 7.12396 -3975 -259)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"fillGradient\">\u003cstop id=\"stop0\" offset=\"0\" stop-color=\"#fff\" stop-opacity=\"1\"/>\u003cstop id=\"stop1\" offset=\"1\" stop-color=\"#bfd3d7\" stop-opacity=\"1\"/>\u003c/linearGradient>\u003c/defs>\u003cpath id=\"boundary\" fill=\"none\" stroke-width=\"35\" d=\"M593 82c-29 0-53 22-53 48 0 17 10 32 25 41-43 105-76 239-108 240-44 0-70-137-99-236 15-8 26-24 26-41 0-27-24-48-53-48s-52 21-52 48c0 23 18 42 42 46 10 109 28 237-10 259-39 23-84-108-150-212 8-9 13-20 13-32 0-26-23-48-52-48s-52 22-53 48c-2 41 44 48 53 48 50 127 52 174 80 292 10 39 46 39 63 81 8 19 11 93-28 117-6 4-65 19-69 24-32 41-15 110 45 114 43 3 450 4 493-1 67-8 78-78 47-116-5-6-56-14-71-25-27-20-40-88-34-113 10-39 47-35 56-68 38-140 36-179 97-305h4c29 0 53-21 53-48 0-26-24-48-53-48s-53 22-53 48c0 13 6 24 14 32-76 95-128 230-165 209-44-25-10-144 5-260 23-5 39-24 39-46 0-26-23-48-52-48\" class=\"base stroke-color\"/>\u003cpath id=\"main\" fill=\"url(#main-gradient)\" d=\"M593 82c-29 0-53 22-53 48 0 17 10 32 25 41-43 105-76 239-108 240-44 0-70-137-99-236 15-8 26-24 26-41 0-27-24-48-53-48s-52 21-52 48c0 23 18 42 42 46 10 109 28 237-10 259-39 23-84-108-150-212 8-9 13-20 13-32 0-26-23-48-52-48s-52 22-53 48c-2 41 44 48 53 48 50 127 52 174 80 292 10 39 46 39 63 81 8 19 11 93-28 117-6 4-65 19-69 24-32 41-15 110 45 114 43 3 450 4 493-1 67-8 78-78 47-116-5-6-56-14-71-25-27-20-40-88-34-113 10-39 47-35 56-68 38-140 36-179 97-305h4c29 0 53-21 53-48 0-26-24-48-53-48s-53 22-53 48c0 13 6 24 14 32-76 95-128 230-165 209-44-25-10-144 5-260 23-5 39-24 39-46 0-26-23-48-52-48\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"deco-lines\" fill=\"none\" d=\"M284 578h317zm12 140h243zm-55 74h428z\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-side\" fill=\"none\" d=\"M590 440c-53-47-15-146-2-264 22-6 39-24 39-46 0-27-24-39-53-39m111 780c67-7 78-68 47-107-5-6-56-13-71-24-27-20-40-107-34-132 10-39 44-35 54-68 42-140 38-170 99-296h4c29 0 55-21 55-47 0-27-24-39-53-39\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003c/svg>", "celtic/wR": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" id=\"rook\" viewBox=\"0 0 933 933\">\u003cstyle id=\"style-base\">.base{fill-opacity:1;fill-rule:evenodd;stroke-miterlimit:4;stroke-dasharray:none;stroke-linecap:round;stroke-linejoin:round;stroke-opacity:1}.stroke-medium{stroke-width:20}.stroke-color{stroke:#000}\u003c/style>\u003cdefs id=\"defs1553\">\u003clinearGradient xlink:href=\"#fillGradient\" id=\"main-gradient\" x1=\"660.5\" x2=\"757.7\" y1=\"90.4\" y2=\"103.7\" gradientTransform=\"matrix(6.24848 0 0 7.11058 -3961 -265)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"fillGradient\">\u003cstop id=\"stop0\" offset=\"0\" stop-color=\"#fff\" stop-opacity=\"1\"/>\u003cstop id=\"stop1\" offset=\"1\" stop-color=\"#bfd3d7\" stop-opacity=\"1\"/>\u003c/linearGradient>\u003c/defs>\u003cpath id=\"boundary\" fill=\"none\" stroke-width=\"35\" d=\"M775 112H649v81l-114 9v-80l-131 1v81l-109-11v-81l-117 3c-12 98 48 121 7 191l101 53c5 107 28 247 19 315-35 27 32 53-55 71-10 2-58 9-62 14-32 41-15 110 45 114 43 3 432 3 476-2 67-7 77-77 46-116-4-6-42-12-59-15-78-13-19-43-54-62-11-74 9-210 20-320l104-51c-32-77 20-88 9-195\" class=\"base stroke-color\"/>\u003cpath id=\"main\" fill=\"url(#main-gradient)\" d=\"M775 112H649v81l-114 9v-80l-131 1v81l-109-11v-81l-117 3c-12 98 48 121 7 191l101 53c5 107 28 247 19 315-35 27 32 53-55 71-10 2-58 9-62 14-32 41-15 110 45 114 43 3 432 3 476-2 67-7 77-77 46-116-4-6-42-12-59-15-78-13-19-43-54-62-11-74 9-210 20-320l104-51c-32-77 20-88 9-195\" class=\"base stroke-color stroke-medium\"/>\u003cpath id=\"deco-lines\" fill=\"none\" d=\"m239 277 389 2zm100 81h215zm0 331h243Zm-80 86h429Z\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003cpath id=\"deco-side\" fill=\"none\" d=\"M670 871c67-7 100-61 69-99-5-6-43-16-60-19-78-13-21-56-56-75-11-74 11-223 23-333l99-51c-28-59 21-100 9-182\" class=\"base stroke-color stroke-medium\" opacity=\".5\"/>\u003c/svg>", "leipzig/bB": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"192\" height=\"191.906\" viewBox=\"0 0 50.8 50.775\">\u003cg fill=\"#fff\">\u003cpath d=\"M105.915 151.3q-.397-.249-1.116-1.042-.124-.124-.248-.224-.124-.124-.248-.272-.199-.125-.397-.125-1.29 0-.968.968.15.223.125.198.173.174 1.19 1.117.471.446.893.644.223.15.447.15.744 0 .744-.745 0-.298-.422-.67zm1.885-12.626-.446-1.712q-1.96-.545-4.688-.545-2.506 0-4.49.496l-.496 1.711q2.158-.57 4.986-.57 3.026 0 5.134.62m-2.703 2.704-2.407.992-2.38-.992 2.38-.993z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-77.24 -107.445)\"/>\u003cpath d=\"M107.9 140.088q-2.109-.57-5.16-.57-2.852 0-5.035.52l-.348.967 2.109.472-2.183 1.389-.471-.1-.596 1.787q.521-.546 2.357-.918 1.835-.372 4.241-.372 2.357 0 4.168.372 1.835.372 2.38.893l-.62-1.786-.62.124-2.182-1.39 2.232-.47zm-.82-12.973v-2.778h-2.976v-3.87h-2.753v3.87h-3.026v2.778h3.026v5.531h2.753v-5.531zM99.367 151.3q-.273.272-.273.62 0 .744.744.744.223 0 .397-.124.421-.224.818-.62.893-.844 1.24-1.141.05-.05.05-.174 0-.967-.967-.967-.174 0-.323.148-.223.224-.545.472-.298.223-.546.52-.223.273-.595.521zm12.625-22.622q.347-1.34-.769-4.986t-3.472-6.102q-.298-.223-.62-.199-.422.025-.794.348-.372.322-.1.769 2.903 1.91 4.341 5.308 1.439 3.373 1.414 4.862\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-77.24 -107.445)\"/>\u003cpath d=\"M102.666 152.217q-1.836 2.654-4.961 2.654-.323 0-.645-.025-.298-.05-.596-.074-.719-.025-2.108-.248-1.389-.248-3.1-1.116-1.514-1.315-3.845-1.315-1.786 0-3.1.844-.373.173-.919.719-.992 1.066-1.612 1.166-.496-.248-.52-.844-.125-1.165 1.71-3.001-.322.05-1.215.298-.744.223-.992.223-.818.124-.868.025-.273-.273.198-1.117.397-.719 1.538-1.265.15-.074.943-.421 2.307-1.216 4.837-1.216 3.696 0 6.672 2.506 1.19.396 2.406.396 3.721 0 3.845-3.075-2.406-.224-4.018-.819-1.588-.595-1.588-1.389l1.985-6.598q-1.737-2.728-2.878-5.556-1.14-2.828-1.14-5.358 0-7.59 8.234-11.658 0-.323.075-.968-.844-.694-.844-1.76 0-2.283 2.307-2.283 2.282 0 2.282 2.282 0 .992-.72 1.662 0 .77.2 1.042.421.595 1.116.62.719-.025 1.19-.645.1-.149.199-.918-.645-.67-.645-1.662 0-2.331 2.331-2.331t2.332 2.331q0 1.315-1.141 2.034-.1.497-.05.794 4.192 4.961 3.647 11.46-.174 1.86-.57 3.671-.398 1.786-1.39 3.373-.372.844-1.166 1.91-.769 1.042-1.34 1.96l1.96 6.598q-.024.794-1.637 1.39-1.612.594-4.068.818.124 3.075 3.87 3.075 1.215 0 2.406-.396 2.952-2.506 6.672-2.506 2.53 0 4.812 1.216.298.149.521.248.224.099.447.173 1.116.57 1.538 1.265.074.224.223.571t-.025.546q-.074.099-.868-.025-.248 0-.992-.223-.918-.248-1.24-.298 1.835 1.86 1.736 3.001-.05.57-.546.844-.62-.1-1.612-1.166-.496-.496-.893-.72-1.39-.843-3.1-.843-2.382 0-3.87 1.315-1.712.868-3.1 1.116-1.39.223-2.084.248-.298.025-.62.074-.323.025-.62.025-3.2 0-4.986-2.654\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-77.24 -107.445)\"/>\u003c/g>\u003cpath d=\"M105.915 151.3q-.397-.249-1.116-1.042-.124-.124-.248-.224-.124-.124-.248-.272-.199-.125-.397-.125-1.29 0-.968.968.15.223.125.198.173.174 1.19 1.117.471.446.893.644.223.15.447.15.744 0 .744-.745 0-.298-.422-.67zm1.885-12.626-.446-1.712q-1.96-.545-4.688-.545-2.506 0-4.49.496l-.496 1.711q2.158-.57 4.986-.57 3.026 0 5.134.62m-2.704 2.704-2.406.992-2.38-.992 2.38-.993zm2.803-1.29q-2.108-.57-5.159-.57-2.852 0-5.035.52l-.348.967 2.109.472-2.183 1.389-.471-.1-.596 1.787q.521-.546 2.357-.918 1.835-.372 4.241-.372 2.357 0 4.168.372 1.835.372 2.38.893l-.62-1.786-.62.124-2.182-1.39 2.232-.47zm-.818-12.973v-2.778h-2.977v-3.87h-2.753v3.87h-3.026v2.778h3.026v5.531h2.753v-5.531zm-7.714 24.184q-.273.273-.273.62 0 .745.744.745.223 0 .397-.124.421-.224.818-.62.893-.844 1.24-1.141.05-.05.05-.174 0-.967-.967-.967-.174 0-.323.148-.223.224-.545.472-.298.223-.546.52-.223.273-.595.521m12.625-22.621q.347-1.34-.769-4.986t-3.472-6.102q-.298-.223-.62-.199-.422.025-.794.348-.372.322-.1.769 2.903 1.91 4.341 5.308 1.439 3.373 1.414 4.862m-9.326 23.54q-1.836 2.653-4.961 2.653-.323 0-.645-.025-.298-.05-.596-.074-.719-.025-2.108-.248-1.389-.248-3.1-1.116-1.514-1.315-3.845-1.315-1.786 0-3.1.844-.373.173-.919.719-.992 1.066-1.612 1.166-.496-.248-.52-.844-.125-1.165 1.71-3.001-.322.05-1.215.298-.744.223-.992.223-.818.124-.868.025-.273-.273.198-1.117.397-.719 1.538-1.265.15-.074.943-.421 2.307-1.216 4.837-1.216 3.696 0 6.672 2.506 1.19.396 2.406.396 3.721 0 3.845-3.075-2.406-.224-4.018-.819-1.588-.595-1.588-1.389l1.985-6.598q-1.737-2.728-2.878-5.556-1.14-2.828-1.14-5.358 0-7.59 8.234-11.658 0-.323.075-.968-.844-.694-.844-1.76 0-2.283 2.307-2.283 2.282 0 2.282 2.282 0 .992-.72 1.662 0 .77.2 1.042.421.595 1.116.62.719-.025 1.19-.645.1-.149.199-.918-.645-.67-.645-1.662 0-2.331 2.331-2.331t2.332 2.331q0 1.315-1.141 2.034-.1.497-.05.794 4.192 4.961 3.647 11.46-.174 1.86-.57 3.671-.398 1.786-1.39 3.373-.372.844-1.166 1.91-.769 1.042-1.34 1.96l1.96 6.598q-.024.794-1.637 1.39-1.612.594-4.068.818.124 3.075 3.87 3.075 1.215 0 2.406-.396 2.952-2.506 6.672-2.506 2.53 0 4.812 1.216.298.149.521.248.224.099.447.173 1.116.57 1.538 1.265.074.224.223.571t-.025.546q-.074.099-.868-.025-.248 0-.992-.223-.918-.248-1.24-.298 1.835 1.86 1.736 3.001-.05.57-.546.844-.62-.1-1.612-1.166-.496-.496-.893-.72-1.39-.843-3.1-.843-2.382 0-3.87 1.315-1.712.868-3.1 1.116-1.39.223-2.084.248-.298.025-.62.074-.323.025-.62.025-3.2 0-4.986-2.654z\" aria-label=\"v\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-77.24 -107.445)\"/>\u003c/svg>", "leipzig/bK": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"192\" height=\"191.906\" viewBox=\"0 0 50.8 50.775\">\u003cg fill=\"#fff\">\u003cpath d=\"m71.017 116.387 2.084 1.612 2.604-.893-2.058-1.612z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-37.952 -79.85)\"/>\u003cpath d=\"M77.144 115.965q.174.521.174.992 0 1.464-1.067 2.258-.1.421-.149.843.918 1.29.918 2.084 0 2.083-4.018 3.571t-9.65 1.489q-5.655 0-9.673-1.489-3.994-1.488-3.994-3.571 0-.819.968-2.134-.05-.272-.15-.769-1.09-.793-1.09-2.282 0-.47.148-.967.248-.62-.099-.967-.347-.348-.794-.968-.397-1.24-.397-1.711.025-.224.075-.496.074-.273.074-.645-1.091-1.092-2.282-2.06-1.166-.991-1.835-2.38-.794-1.637-1.464-3.3-.645-1.686-.645-3.298 0-3.051 1.613-5.16 1.612-2.108 4.365-3.299 3.671-.248 3.1-.248 4.317 0 7.84 3.2v-8.706h8.457v8.73q3.523-3.224 7.888-3.224-.62 0 3.1.248 2.705 1.19 4.317 3.3 1.637 2.108 1.637 5.159 0 1.612-.67 3.274-.645 1.662-1.414 3.299-.67 1.414-1.86 2.456-1.19 1.041-2.257 2.083-.025.298.025.57.074.273.099.497.025.347-.397 1.711-.446.62-.794.968-.322.347-.099.942\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-37.952 -79.85)\"/>\u003cpath d=\"M73.721 123.084q-.1-.546-.347-1.19-.273-.596-.57-.794-.274-.223-.497-.57-2.505-1.588-8.905-1.415-6.499-.173-8.979 1.414-.298.298-.595.521-.273.223-.472.819-.272.62-.347 1.215-.05.794.695.794.719 0 .694-.77.223-2.48 8.905-2.48 8.756 0 9.004 2.48-.05.77.695.77.719 0 .719-.794m-7.64-14.634q.323 0 .645.049.323.025.62.025-.198-2.257.199-3.696.148-.546.545-.595.57-.1.819.62.198 1.19-.397 3.795.992.173 1.464.173.148-3.82 1.165-6.077.298-.595.993-.595.843 0 .793.819.05.05.05.768 0 1.266-1.414 5.383.72.248 1.24.199.273-.72.546-1.514.298-.818.744-1.736.199-.471.57-.471.422 0 .522.818.024.695-1.464 3.175.62.298 1.24.323.298-.595.546-1.116.273-.521.57-1.34.546-1.587.447-3.026-.198-.868-.967-.868-.372 0-.918.595.124-.794.124-.992 0-1.042-.521-1.96-.496-.942-1.712-1.29-.893.05-1.86 1.092t-1.29 2.456q-.273-.869-.72-.993-.446-.124-.594-.124-.298 0-.57.174-.993 1.141-1.216 3.473-.075.52-.1 1.017-.024.496-.099 1.438zm-5.531.024q-.075-.918-.1-1.414-.024-.496-.074-1.017-.298-2.38-1.215-3.472-.248-.174-.596-.174-.148 0-.62.124-.446.124-.67.967-.347-1.413-1.314-2.455-.943-1.042-1.836-1.092-1.24.372-1.736 1.315-.496.918-.496 1.96 0 .47.124.992-.595-.62-.918-.62-.794 0-.967.893-.124 1.538.446 3.001.273.819.521 1.364.273.521.595 1.116.596-.024 1.24-.322-1.512-2.456-1.463-3.175.025-.819.496-.819.372 0 .596.472.421.893.694 1.711.298.819.595 1.538.596 0 1.24-.198-1.438-4.192-1.438-5.408 0-.67.05-.744 0-.843.793-.843.695 0 1.017.62.993 2.257 1.166 6.077.496-.025 1.439-.174-.595-2.654-.372-3.795.223-.744.794-.645.421.1.545.596.397 1.562.199 3.72.397-.05 1.265-.099m2.803-13.915q-1.216 0-2.084.868t-.868 2.083q0 1.24.868 2.109.868.843 2.084.843 2.951 0 2.951-2.952 0-2.951-2.951-2.951m.297-5.333q-.149-.075-.297-.075-.273 0-.397.1l-1.588-1.613h-.57v.695l1.562 1.562q-.074.15-.074.323 0 .149.074.298l-1.562 1.587v.645h.57l1.563-1.563q.174.075.422.075.198 0 .322-.05l1.563 1.538h.67v-.57L64.32 90.64q.074-.174.074-.422 0-.223-.099-.397l1.613-1.587v-.596h-.695zm3.002 26.392-3.349-1.588-3.225 1.588 3.35 1.612zm-10.766.769-2.629-.893-2.059 1.612 2.605.893z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-37.952 -79.85)\"/>\u003cpath d=\"M75.16 114.08q1.116-.124 1.116-1.24 0-.72-.645-1.092-2.084-.843-5.308-1.364-3.2-.546-6.995-.546-7.962 0-12.353 1.96-.546.422-.546 1.042 0 1.265 1.265 1.215 4.416-1.662 11.634-1.662 7.317 0 11.832 1.687M58.962 97.114q-2.877-3.051-6.523-3.051-3.349 0-5.085 2.232-1.117 1.414-1.117 3.845 0 1.91.546 3.646.025.496.62.496.596 0 .645-.595-.198-1.265-.198-2.257 0-2.06.967-3.25 1.39-1.885 4.316-1.885 2.877 0 5.383 2.282.496 0 .496-.918 0-.198-.05-.545m8.658 0q-.05.347-.05.545 0 .918.496.918 2.48-2.282 5.407-2.282 2.877 0 4.291 1.885.968 1.19.968 3.25 0 .992-.199 2.257.025.595.645.595t.62-.496q.546-1.736.546-3.646 0-2.431-1.116-3.845-1.761-2.232-5.085-2.232-3.671 0-6.524 3.05z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-37.952 -79.85)\"/>\u003c/g>\u003cpath d=\"m71.017 116.387 2.084 1.612 2.604-.893-2.058-1.612zm6.127-.422q.174.521.174.992 0 1.464-1.067 2.258-.1.421-.149.843.918 1.29.918 2.084 0 2.083-4.018 3.571t-9.65 1.489q-5.655 0-9.673-1.489-3.994-1.488-3.994-3.571 0-.819.968-2.134-.05-.272-.15-.769-1.09-.793-1.09-2.282 0-.47.148-.967.248-.62-.099-.967-.347-.348-.794-.968-.397-1.24-.397-1.711.025-.224.075-.496.074-.273.074-.645-1.091-1.092-2.282-2.06-1.166-.991-1.835-2.38-.794-1.637-1.464-3.3-.645-1.686-.645-3.298 0-3.051 1.613-5.16 1.612-2.108 4.365-3.299 3.671-.248 3.1-.248 4.317 0 7.84 3.2v-8.706h8.457v8.73q3.523-3.224 7.888-3.224-.62 0 3.1.248 2.705 1.19 4.317 3.3 1.637 2.108 1.637 5.159 0 1.612-.67 3.274-.645 1.662-1.414 3.299-.67 1.414-1.86 2.456-1.19 1.041-2.257 2.083-.025.298.025.57.074.273.099.497.025.347-.397 1.711-.446.62-.794.968-.322.347-.099.942m-3.423 7.12q-.1-.547-.347-1.191-.273-.596-.57-.794-.274-.223-.497-.57-2.505-1.588-8.905-1.415-6.499-.173-8.979 1.414-.298.298-.595.521-.273.223-.472.819-.272.62-.347 1.215-.05.794.695.794.719 0 .694-.77.223-2.48 8.905-2.48 8.756 0 9.004 2.48-.05.77.695.77.719 0 .719-.794zm-7.64-14.636q.323 0 .645.05.323.025.62.025-.198-2.257.199-3.696.148-.546.545-.595.57-.1.819.62.198 1.19-.397 3.795.992.173 1.464.173.148-3.82 1.165-6.077.298-.595.993-.595.843 0 .793.819.05.05.05.768 0 1.266-1.414 5.383.72.248 1.24.199.273-.72.546-1.514.298-.818.744-1.736.199-.471.57-.471.422 0 .522.818.024.695-1.464 3.175.62.298 1.24.323.298-.595.546-1.116.273-.521.57-1.34.546-1.587.447-3.026-.198-.868-.967-.868-.372 0-.918.595.124-.794.124-.992 0-1.042-.521-1.96-.496-.942-1.712-1.29-.893.05-1.86 1.092t-1.29 2.456q-.273-.869-.72-.993-.446-.124-.594-.124-.298 0-.57.174-.993 1.141-1.216 3.473-.075.52-.1 1.017-.024.496-.099 1.438m-5.531.025q-.075-.918-.1-1.414-.024-.496-.074-1.017-.298-2.38-1.215-3.472-.248-.174-.596-.174-.148 0-.62.124-.446.124-.67.967-.347-1.413-1.314-2.455-.943-1.042-1.836-1.092-1.24.372-1.736 1.315-.496.918-.496 1.96 0 .47.124.992-.595-.62-.918-.62-.794 0-.967.893-.124 1.538.446 3.001.273.819.521 1.364.273.521.595 1.116.596-.024 1.24-.322-1.512-2.456-1.463-3.175.025-.819.496-.819.372 0 .596.472.421.893.694 1.711.298.819.595 1.538.596 0 1.24-.198-1.438-4.192-1.438-5.408 0-.67.05-.744 0-.843.793-.843.695 0 1.017.62.993 2.257 1.166 6.077.496-.025 1.439-.174-.595-2.654-.372-3.795.223-.744.794-.645.421.1.545.596.397 1.562.199 3.72.397-.05 1.265-.099m2.803-13.915q-1.216 0-2.084.868t-.868 2.083q0 1.24.868 2.109.868.843 2.084.843 2.951 0 2.951-2.952 0-2.951-2.951-2.951m.297-5.333q-.149-.075-.297-.075-.273 0-.397.1l-1.588-1.613h-.57v.695l1.562 1.562q-.074.15-.074.323 0 .149.074.298l-1.562 1.587v.645h.57l1.563-1.563q.174.075.422.075.198 0 .322-.05l1.563 1.538h.67v-.57L64.32 90.64q.074-.174.074-.422 0-.223-.099-.397l1.613-1.587v-.596h-.695zm3.002 26.392-3.349-1.588-3.225 1.588 3.35 1.612zm-10.766.769-2.629-.893-2.059 1.612 2.605.893zm19.274-2.307q1.116-.124 1.116-1.24 0-.72-.645-1.092-2.084-.843-5.308-1.364-3.2-.546-6.995-.546-7.962 0-12.353 1.96-.546.422-.546 1.042 0 1.265 1.265 1.215 4.416-1.662 11.634-1.662 7.317 0 11.832 1.687M58.962 97.114q-2.877-3.051-6.523-3.051-3.349 0-5.085 2.232-1.117 1.414-1.117 3.845 0 1.91.546 3.646.025.496.62.496.596 0 .645-.595-.198-1.265-.198-2.257 0-2.06.967-3.25 1.39-1.885 4.316-1.885 2.877 0 5.383 2.282.496 0 .496-.918 0-.198-.05-.545m8.657 0q-.05.347-.05.545 0 .918.497.918 2.48-2.282 5.407-2.282 2.877 0 4.291 1.885.968 1.19.968 3.25 0 .992-.199 2.257.025.595.645.595t.62-.496q.546-1.736.546-3.646 0-2.431-1.116-3.845-1.761-2.232-5.085-2.232-3.671 0-6.524 3.05z\" aria-label=\"l\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-37.952 -79.85)\"/>\u003c/svg>", "leipzig/bN": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"192\" height=\"191.906\" viewBox=\"0 0 50.8 50.775\">\u003cg fill=\"#fff\">\u003cpath d=\"M120.548 117.973q.62-.124 1.39-.273.793-.174 1.686-.472.794-.248.521-.893-.174-.272-.496-.272-1.761.396-3.324.47.595-.222 1.24-.446.645-.248 1.265-.545 1.935-.918 2.555-4.019.124-.719-.471-.818-.521-.05-.819.421-.595 2.208-1.885 2.977-.421.248-.868.446-.446.199-.893.422.496-.52.918-1.265.769-1.29 1.042-4.564-.174-.868-.869-.645-.223.124-.297.223-.447 3.523-1.216 4.639-.272.273-.372.471-.223.174-.421.347l-.348.298q-.421.546-.421 1.24 0 .844.471 1.538.496.695 1.612.72\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-91.874 -87.934)\"/>\u003cpath d=\"M118.787 101.254q6.871 3.374 10.145 8.285 2.01 3.05 2.68 7.243.669 4.192.669 9.4-.124 2.01 1.116 3.523 1.265 1.513 2.828 1.19.471-15.08-5.358-22.993-1.786-2.381-4.986-4.614-3.2-2.232-7.143-3.993 0 .52.024 1.066.025.521.025.893m-14.585 20.762q.273-.447.62-.868.372-.447.67-.993.546-1.116-.546-1.314-.198-.05-.446.05-.72.967-1.563 1.959-.124.1-.57.496-.224.744-.025 1.141.322.744 1.215.1.447-.348.645-.571m8.731-6.376q.075-.297.174-.594.124-.298.198-.596.224-.967-.545-.967-.273 0-.67.446l-.347.794q-.174.372-.273.695-.075.248-.223.694-.05.372.297.546.521.298 1.067-.471.173-.174.322-.546zm-11.583 1.985q.247-.347.57-.694.322-.372.57-.819.497-.918-.47-1.066-.15-.025-.423.024-.595.77-1.389 1.613-.297.223-.496.397-.198.62-.024.917.297.62 1.09.1.398-.298.571-.472zm7.317-11.013q.173 1.067.57 1.215.397.15 1.117.1.967-.075 1.488-.397 1.042-.67 1.835-2.902-.793.248-1.488.248t-1.662.074q-1.364.124-1.86 1.662\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-91.874 -87.934)\"/>\u003cpath d=\"M108.344 120.999q-.347.372-.57.545-.199.15-.347.298-.124.124-1.613 1.637-.57.62-1.364.794-.52.149-1.463-.124-3.101-.819-4.887-3.274-.695-.918-.992-2.208-.273-1.315.273-3.324.545-2.034 3.944-4.638 3.696-2.828 4.34-4.49.546-.967 1.24-2.133.72-1.166 1.687-2.257.596-.422 1.117-.968.545-.57 1.066-1.166v-3.05q1.364.272 2.01.793.297.323.644.596.372.272.67.595.62-1.116.794-1.86.025-.174.173-.695.15-.52.298-1.712.372-.099.645.199 1.141 1.29 2.158 2.877 4.54 1.811 8.285 4.291 3.77 2.48 5.78 5.16 5.68 7.714 5.68 22.72 0 3.151-.323 5.756h-33.858q-.323-3.225 3.423-6.846 1.686-1.638 3.497-3.175 1.836-1.538 3.572-3.126 3.225-2.976 3.572-4.762-.124-.298-.471-.397-.869.52-1.737.67-.868.148-1.711.198l-1.092.05q-.52 0-1.24-.249-.967 1.092-1.662 1.886-.67.769-1.538 1.389\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-91.874 -87.934)\"/>\u003c/g>\u003cpath d=\"M120.548 117.973q.62-.124 1.39-.273.793-.174 1.686-.472.794-.248.521-.893-.174-.272-.496-.272-1.761.396-3.324.47.595-.222 1.24-.446.645-.248 1.265-.545 1.935-.918 2.555-4.019.124-.719-.471-.818-.521-.05-.819.421-.595 2.208-1.885 2.977-.421.248-.868.446-.446.199-.893.422.496-.52.918-1.265.769-1.29 1.042-4.564-.174-.868-.869-.645-.223.124-.297.223-.447 3.523-1.216 4.639-.272.273-.372.471-.223.174-.421.347l-.348.298q-.421.546-.421 1.24 0 .844.471 1.538.496.695 1.612.72m-1.76-16.719q6.87 3.374 10.144 8.285 2.01 3.05 2.68 7.243.669 4.192.669 9.4-.124 2.01 1.116 3.523 1.265 1.513 2.828 1.19.471-15.08-5.358-22.993-1.786-2.381-4.986-4.614-3.2-2.232-7.143-3.993 0 .52.024 1.066.025.521.025.893zm-14.586 20.762q.273-.447.62-.868.372-.447.67-.993.546-1.116-.546-1.314-.198-.05-.446.05-.72.967-1.563 1.959-.124.1-.57.496-.224.744-.025 1.141.322.744 1.215.1.447-.348.645-.571m8.731-6.375q.075-.298.174-.595.124-.298.198-.596.224-.967-.545-.967-.273 0-.67.446l-.347.794q-.174.372-.273.695-.075.248-.223.694-.05.372.297.546.521.298 1.067-.471.173-.174.322-.546m-11.584 1.984q.248-.347.571-.694.322-.372.57-.819.497-.918-.47-1.066-.15-.025-.423.024-.595.77-1.389 1.613-.297.223-.496.397-.198.62-.024.917.297.62 1.09.1.398-.298.571-.472m7.318-11.013q.173 1.067.57 1.215.397.15 1.117.1.967-.075 1.488-.397 1.042-.67 1.835-2.902-.793.248-1.488.248t-1.662.074q-1.364.124-1.86 1.662m-.323 14.387q-.347.372-.57.545-.199.15-.347.298-.124.124-1.613 1.637-.57.62-1.364.794-.52.149-1.463-.124-3.101-.819-4.887-3.274-.695-.918-.992-2.208-.273-1.315.273-3.324.545-2.034 3.944-4.638 3.696-2.828 4.34-4.49.546-.967 1.24-2.133.72-1.166 1.687-2.257.596-.422 1.117-.968.545-.57 1.066-1.166v-3.05q1.364.272 2.01.793.297.323.644.596.372.272.67.595.62-1.116.794-1.86.025-.174.173-.695.15-.52.298-1.712.372-.099.645.199 1.141 1.29 2.158 2.877 4.54 1.811 8.285 4.291 3.77 2.48 5.78 5.16 5.68 7.714 5.68 22.72 0 3.151-.323 5.756h-33.858q-.323-3.225 3.423-6.846 1.686-1.638 3.497-3.175 1.836-1.538 3.572-3.126 3.225-2.976 3.572-4.762-.124-.298-.471-.397-.868.52-1.737.67-.868.148-1.711.198l-1.092.05q-.52 0-1.24-.249-.967 1.092-1.662 1.886-.67.769-1.538 1.389\" aria-label=\"m\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-91.874 -87.934)\"/>\u003c/svg>", "leipzig/bP": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"192\" height=\"191.906\" viewBox=\"0 0 50.8 50.775\">\u003cpath d=\"M67.36 136.047H53.843q.472-5.333 4.54-9.004.67-.62.744-.67 2.108-1.737 3.596-4.143-3.82-2.505-3.82-7.069 0-2.828 1.712-5.085.57-.72 1.215-1.637.67-.918 1.067-1.786-.595.149-1.81.471-1.191.323-1.762.546 1.712-1.587 3.25-3.77 1.562-2.183 1.835-4.639-1.265-1.29-1.265-3.026t1.216-2.976q1.24-1.24 3-1.24 1.712 0 2.953 1.24 1.24 1.24 1.24 2.976 0 1.761-1.265 3.026.273 2.456 1.835 4.639 1.588 2.183 3.3 3.77-.571-.223-1.811-.546-1.216-.322-1.811-.47.397.867 1.042 1.785.67.918 1.265 1.637 1.711 2.257 1.711 5.085 0 4.564-3.82 7.07 1.414 2.38 3.572 4.142.372.297.744.67 4.093 3.67 4.54 9.004z\" aria-label=\"o\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-41.961 -88.67)\"/>\u003c/svg>", "leipzig/bQ": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"192\" height=\"191.906\" viewBox=\"0 0 50.8 50.775\">\u003cg fill=\"#fff\">\u003cpath d=\"m120.427 152.763.744 8.037.793 7.987q.025.57.571.57.397-.024.546-.346 2.158-5.21 3.175-8.062 1.041-2.877 1.265-3.547-1.141-1.091-1.141-2.456 0-1.19.843-2.034.868-.868 2.084-.868 1.19 0 2.034.868.868.844.868 2.034 0 2.158-2.233 2.927l-1.81 10.815q-.124.744.52.744.521 0 .794-.273 2.977-2.976 4.267-4.613 1.314-1.637 1.835-2.282-.545-.72-.545-1.737 0-2.902 2.902-2.902 1.19 0 2.034.868.868.844.868 2.034 0 1.216-.868 2.06-.844.842-2.034.842-.372 0-.67-.074-1.984 4.291-3.175 8.78-1.017 3.647-1.265 6.921.149.695.174.72-.075-.298.099.57.099.397.099.77-.149.396-.62.892-.422.471-.62 1.86.917 1.29.917 2.084 0 2.084-4.018 3.572t-9.649 1.488q-5.655 0-9.674-1.488-3.993-1.488-3.993-3.572 0-.818.967-2.133-.298-1.414-.645-1.81-.496-.497-.645-.894 0-.322.075-.744.05-.198.074-.347.025-.174.05-.248.099-.273.198-.77-.248-3.125-1.215-6.87-1.29-4.713-3.2-8.83-.422.123-.868.123-2.902 0-2.902-2.902t2.902-2.902 2.902 2.902q0 .893-.447 1.613 1.464 1.86 2.927 3.472 1.489 1.588 3.275 3.498.223.322.644.322.72 0 .645-.744-.05-.223-.62-3.547l-1.24-7.243q-2.356-.645-2.356-2.952 0-1.19.843-2.034.868-.868 2.059-.868 2.902 0 2.902 2.902 0 1.29-.992 2.357.124.52.62 2.083.496 1.538 1.538 4.068.57 1.39 1.14 2.803.596 1.39 1.191 2.754.15.322.521.322.521-.025.596-.546.05-.297 1.513-15.999-1.762-.942-1.762-2.803 0-1.19.844-2.058.843-.869 2.059-.869 1.19 0 2.034.869.868.868.868 2.058 0 1.687-1.613 2.778z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-93.812 -143.66)\"/>\u003cpath d=\"M113.73 178.362q-1.365 0-1.365 1.439 0 1.463 1.364 1.463 1.39 0 1.39-1.463 0-1.44-1.39-1.44zm-7.566-5.209q.298 1.017.52 1.835.249.794.422 1.737.15.074.447.074 2.084-.62 5.11-1.091 3.05-.471 6.548-.471 3.572 0 6.648.496 3.076.47 5.16 1.091.123 0 .371-.1.15-.892.397-1.661.248-.794.546-1.836-2.828-.645-6.177-1.265t-6.945-.62-6.87.62q-3.275.596-6.177 1.19zm24.904 7.813-1.786-1.711-2.282.918 1.81 1.711zm-8.707-1.761-3.2-1.662-3.075 1.662 3.2 1.687zm-10.715.992-2.506-.843-1.984 1.563 2.48.843zm13.022-1.835q-1.389 0-1.389 1.439 0 1.463 1.39 1.463t1.388-1.463q0-1.44-1.389-1.44zm5.432 8.608q-.148-.745-.347-1.241-.298-.645-.595-.843-.298-.224-.546-.571-1.315-.843-3.696-1.439-2.356-.62-5.705-.545-3.423-.075-5.755.545-2.331.596-3.621 1.439-.323.298-.62.546-.298.223-.521.843-.248.744-.347 1.265-.05.844.744.844.744 0 .744-.82.223-2.579 9.327-2.579 9.202 0 9.45 2.58-.05.819.744.819.744 0 .744-.844z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-93.812 -143.66)\"/>\u003c/g>\u003cpath d=\"m120.427 152.763.744 8.037.793 7.987q.025.57.571.57.397-.024.546-.346 2.158-5.21 3.175-8.062 1.041-2.877 1.265-3.547-1.141-1.091-1.141-2.456 0-1.19.843-2.034.868-.868 2.084-.868 1.19 0 2.034.868.868.844.868 2.034 0 2.158-2.233 2.927l-1.81 10.815q-.124.744.52.744.521 0 .794-.273 2.977-2.976 4.267-4.613 1.314-1.637 1.835-2.282-.545-.72-.545-1.737 0-2.902 2.902-2.902 1.19 0 2.034.868.868.844.868 2.034 0 1.216-.868 2.06-.844.842-2.034.842-.372 0-.67-.074-1.984 4.291-3.175 8.78-1.017 3.647-1.265 6.921.149.695.174.72-.075-.298.099.57.099.397.099.77-.149.396-.62.892-.422.471-.62 1.86.917 1.29.917 2.084 0 2.084-4.018 3.572t-9.649 1.488q-5.655 0-9.674-1.488-3.993-1.488-3.993-3.572 0-.818.967-2.133-.298-1.414-.645-1.81-.496-.497-.645-.894 0-.322.075-.744.05-.198.074-.347.025-.174.05-.248.099-.273.198-.77-.248-3.125-1.215-6.87-1.29-4.713-3.2-8.83-.422.123-.868.123-2.902 0-2.902-2.902t2.902-2.902 2.902 2.902q0 .893-.447 1.613 1.464 1.86 2.927 3.472 1.489 1.588 3.275 3.498.223.322.644.322.72 0 .645-.744-.05-.223-.62-3.547l-1.24-7.243q-2.356-.645-2.356-2.952 0-1.19.843-2.034.868-.868 2.059-.868 2.902 0 2.902 2.902 0 1.29-.992 2.357.124.52.62 2.083.496 1.538 1.538 4.068.57 1.39 1.14 2.803.596 1.39 1.191 2.754.15.322.521.322.521-.025.596-.546.05-.297 1.513-15.999-1.762-.942-1.762-2.803 0-1.19.844-2.058.843-.869 2.059-.869 1.19 0 2.034.869.868.868.868 2.058 0 1.687-1.613 2.778zm-6.698 25.599q-1.364 0-1.364 1.439 0 1.463 1.364 1.463 1.39 0 1.39-1.463 0-1.44-1.39-1.44zm-7.565-5.21q.298 1.018.52 1.836.249.794.422 1.737.15.074.447.074 2.084-.62 5.11-1.091 3.05-.471 6.548-.471 3.572 0 6.648.496 3.076.47 5.16 1.091.123 0 .371-.1.15-.892.397-1.661.248-.794.546-1.836-2.828-.645-6.177-1.265t-6.945-.62-6.87.62q-3.275.596-6.177 1.19m24.904 7.814-1.786-1.711-2.282.918 1.81 1.711zm-8.707-1.76-3.2-1.663-3.075 1.662 3.2 1.687zm-10.715.991-2.506-.843-1.984 1.563 2.48.843zm13.022-1.835q-1.389 0-1.389 1.439 0 1.463 1.39 1.463t1.388-1.463q0-1.44-1.389-1.44zm5.432 8.607q-.148-.744-.347-1.24-.298-.645-.595-.843-.298-.224-.546-.571-1.315-.843-3.696-1.439-2.356-.62-5.705-.545-3.423-.075-5.755.545-2.331.596-3.621 1.439-.323.298-.62.546-.298.223-.521.843-.248.744-.347 1.265-.05.843.744.843.744 0 .744-.818.223-2.58 9.327-2.58 9.202 0 9.45 2.58-.05.818.744.818.744 0 .744-.843\" aria-label=\"w\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-93.812 -143.66)\"/>\u003c/svg>", "leipzig/bR": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"192\" height=\"191.906\" viewBox=\"0 0 50.8 50.775\">\u003cg fill=\"#fff\">\u003cpath d=\"M100.837 95.408h3.423v3.374h5.134v-3.374h5.904v8.855l-3.994 4.614q1.29 1.637.05 3.448-.199.322-.199.595 0 .323.199.62.52.77.496 2.183 0 1.39-.52 2.183-.175.248-.175.52 0 .348.224.646 1.165 1.76-.05 3.472-.174.298-.174.571t.174.57q.546.819.546 2.283 0 1.438-.596 2.133l4.019 2.009v2.133h1.662v7.193H84.689v-7.168h1.687v-2.133l3.993-2.034q-.595-.695-.595-2.133t.545-2.258q.199-.273.199-.57 0-.248-.199-.57-1.215-1.737-.024-3.473.223-.397.223-.645t-.174-.546q-.545-.794-.57-2.183 0-1.414.52-2.183.224-.297.224-.62 0-.273-.199-.57-1.265-1.811.05-3.473l-3.993-4.589v-8.855h5.903v3.349l5.11.024v-3.373z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-75.437 -92.01)\"/>\u003cpath d=\"M88.137 101.709v2.158l6.325-.298q3.175-.174 6.375-.174 3.125 0 6.3.199 3.2.198 6.4.273v-2.158zm1.066 29.219q-1.066.1-1.066 1.067 0 1.067 1.066 1.067l11.634-.397 11.633.397q1.067 0 1.067-1.067 0-.967-1.067-1.067-2.902-.173-5.829-.297-2.902-.149-5.804-.149t-5.83.149q-2.902.124-5.804.297m12.899-6.722q.72-.57 2.108-.57 1.414 0 2.158.57.744.596.744 1.786.025 1.19-.744 1.563-.794.422-2.158.422t-2.108-.422q-.794-.372-.77-1.563.026-1.19.77-1.786m-6.797 0q.744-.57 2.133-.57 1.39 0 2.134.57.744.596.67 1.786-.05 1.19-.67 1.563-.645.422-2.183.397-1.513-.05-2.084-.397-.595-.322-.67-1.538-.074-1.215.67-1.81z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-75.437 -92.01)\"/>\u003cpath d=\"M100.837 106.322q-2.357 0-5.457.323-3.1.297-3.895.545-.818.298-.744.943.075.645.744.843.67.224 2.654-.05 1.985-.272 2.456.05.447.348.447 1.637 0 1.265-.447 1.737-.471.471-2.555.124-2.059-.347-2.555-.124t-.397.818q.1.57.397.844.298.297.868-.124.596-.422.893.124.298.595.298 1.711t-.298 1.662q-.297.57-.893.149-.57-.447-.868-.149-.322.323-.347.967 0 .62.347.794.323.223 2.48-.099 2.159-.347 2.63.1.447.47.447 1.661 0 1.19-.447 1.712-.471.545-2.654.173-2.158-.397-2.456-.173-.967.793 0 1.686.298.298.868-.124.596-.421.893.124.298.57.298 1.687t-.298 1.662q-.297.595-.893.174-.57-.447-.868-.174-.297.298-.471.893-.174.57.471.794.496.198 3.275-.075 2.778-.273 6.077-.273 3.274 0 6.126.224 2.853.198 3.225.124.521-.075.397-.72-.1-.67-.397-.967-.322-.273-.918.174-.57.421-.843-.174-.298-.546-.298-1.662t.298-1.687q.273-.545.868-.124t.893.124q.918-.917 0-1.686-.298-.224-2.555.124-2.257.347-2.58-.124-.322-.447-.372-1.563-.024-1.141.372-1.81.397-.67 2.58-.249 2.208.422 2.555.248.298-.149.298-.793t-.298-.968q-.322-.298-.918.149-.57.422-.843-.149-.298-.546-.298-1.662t.298-1.711q.273-.546.843-.124.596.421.918.124.298-.273.323-.844.05-.595-.323-.818-.422-.223-2.58.124t-2.555-.124q-.396-.472-.396-1.687t.396-1.687q.397-.446 2.431-.05 2.034.398 2.704.05.645-.322.695-.893.074-.595-.695-.893-.818-.248-3.944-.545-3.1-.323-5.407-.323\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-75.437 -92.01)\"/>\u003cpath d=\"M98.778 108.976q.694-.57 2.034-.57 1.364 0 2.083.57.72.596.72 1.687t-.72 1.687q-.719.595-2.083.595-1.34 0-2.034-.595-.72-.596-.72-1.687t.72-1.687m3.324 5.036q.72-.57 2.108-.57 1.414 0 2.158.57.744.595.744 1.711 0 1.092-.744 1.662-.744.595-2.158.595-1.389 0-2.108-.595-.744-.57-.744-1.662 0-1.116.744-1.711m-6.797 0q.744-.57 2.133-.57 1.39 0 2.134.57.744.595.744 1.711 0 1.092-.744 1.662-.744.595-2.134.595-1.389 0-2.133-.595-.744-.57-.744-1.662 0-1.116.744-1.711m3.473 5.134q.694-.57 2.034-.57 1.364 0 2.083.57.72.596.72 1.712 0 1.091-.72 1.662-.719.595-2.083.595-1.34 0-2.034-.595-.72-.57-.72-1.662 0-1.116.72-1.712M86.45 134.748v1.687h28.798v-1.687z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-75.437 -92.01)\"/>\u003c/g>\u003cpath d=\"M100.837 95.408h3.423v3.374h5.134v-3.374h5.904v8.855l-3.994 4.614q1.29 1.637.05 3.448-.199.322-.199.595 0 .323.199.62.52.77.496 2.183 0 1.39-.52 2.183-.175.248-.175.52 0 .348.224.646 1.165 1.76-.05 3.472-.174.298-.174.571t.174.57q.546.819.546 2.283 0 1.438-.596 2.133l4.019 2.009v2.133h1.662v7.193H84.689v-7.168h1.687v-2.133l3.993-2.034q-.595-.695-.595-2.133t.545-2.258q.199-.273.199-.57 0-.248-.199-.57-1.215-1.737-.024-3.473.223-.397.223-.645t-.174-.546q-.545-.794-.57-2.183 0-1.414.52-2.183.224-.297.224-.62 0-.273-.199-.57-1.265-1.811.05-3.473l-3.993-4.589v-8.855h5.903v3.349l5.11.024v-3.373zm-12.7 6.3v2.159l6.325-.298q3.175-.174 6.375-.174 3.125 0 6.3.199 3.2.198 6.4.273v-2.158zm1.066 29.22q-1.066.1-1.066 1.067 0 1.067 1.066 1.067l11.634-.397 11.633.397q1.067 0 1.067-1.067 0-.967-1.067-1.067-2.902-.173-5.829-.297-2.902-.149-5.804-.149t-5.83.149q-2.902.124-5.804.297m12.899-6.722q.72-.57 2.108-.57 1.414 0 2.158.57.744.596.744 1.786.025 1.19-.744 1.563-.794.422-2.158.422t-2.108-.422q-.794-.372-.77-1.563.026-1.19.77-1.786m-6.797 0q.744-.57 2.133-.57 1.39 0 2.134.57.744.596.67 1.786-.05 1.19-.67 1.563-.645.422-2.183.397-1.513-.05-2.084-.397-.595-.322-.67-1.538-.074-1.215.67-1.81zm5.532-17.884q-2.357 0-5.457.323-3.1.297-3.895.545-.818.298-.744.943.075.645.744.843.67.224 2.654-.05 1.985-.272 2.456.05.447.348.447 1.637 0 1.265-.447 1.737-.471.471-2.555.124-2.059-.347-2.555-.124t-.397.818q.1.57.397.844.298.297.868-.124.596-.422.893.124.298.595.298 1.711t-.298 1.662q-.297.57-.893.149-.57-.447-.868-.149-.322.323-.347.967 0 .62.347.794.323.223 2.48-.099 2.159-.347 2.63.1.447.47.447 1.661 0 1.19-.447 1.712-.471.545-2.654.173-2.158-.397-2.456-.173-.967.793 0 1.686.298.298.868-.124.596-.421.893.124.298.57.298 1.687t-.298 1.662q-.297.595-.893.174-.57-.447-.868-.174-.297.298-.471.893-.174.57.471.794.496.198 3.275-.075 2.778-.273 6.077-.273 3.274 0 6.126.224 2.853.198 3.225.124.521-.075.397-.72-.1-.67-.397-.967-.322-.273-.918.174-.57.421-.843-.174-.298-.546-.298-1.662t.298-1.687q.273-.545.868-.124t.893.124q.918-.917 0-1.686-.298-.224-2.555.124-2.257.347-2.58-.124-.322-.447-.372-1.563-.024-1.141.372-1.81.397-.67 2.58-.249 2.208.422 2.555.248.298-.149.298-.793t-.298-.968q-.322-.298-.918.149-.57.422-.843-.149-.298-.546-.298-1.662t.298-1.711q.273-.546.843-.124.596.421.918.124.298-.273.323-.844.05-.595-.323-.818-.422-.223-2.58.124t-2.555-.124q-.396-.472-.396-1.687t.396-1.687q.397-.446 2.431-.05 2.034.398 2.704.05.645-.322.695-.893.074-.595-.695-.893-.818-.248-3.944-.545-3.1-.323-5.407-.323m-2.06 2.654q.695-.57 2.035-.57 1.364 0 2.083.57.72.596.72 1.687t-.72 1.687q-.719.595-2.083.595-1.34 0-2.034-.595-.72-.596-.72-1.687t.72-1.687zm3.325 5.036q.72-.57 2.108-.57 1.414 0 2.158.57.744.595.744 1.711 0 1.092-.744 1.662-.744.595-2.158.595-1.389 0-2.108-.595-.744-.57-.744-1.662 0-1.116.744-1.711m-6.797 0q.744-.57 2.133-.57 1.39 0 2.134.57.744.595.744 1.711 0 1.092-.744 1.662-.744.595-2.134.595-1.389 0-2.133-.595-.744-.57-.744-1.662 0-1.116.744-1.711m3.473 5.134q.694-.57 2.034-.57 1.364 0 2.083.57.72.596.72 1.712 0 1.091-.72 1.662-.719.595-2.083.595-1.34 0-2.034-.595-.72-.57-.72-1.662 0-1.116.72-1.712M86.45 134.748v1.687h28.798v-1.687z\" aria-label=\"t\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-75.437 -92.01)\"/>\u003c/svg>", "leipzig/wB": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"192\" height=\"191.906\" viewBox=\"0 0 50.8 50.775\">\u003cg fill=\"#fff\">\u003cpath d=\"M68.203 125q-2.803 0-4.787.497-1.985.496-1.985 1.19t1.985 1.191q1.984.471 4.787.471t4.787-.47q2.01-.497 2.01-1.191t-2.01-1.191Q71.006 125 68.203 125m5.606-30.559q-1.067 0-1.067 1.042 0 1.067 1.067 1.067t1.067-1.067q0-1.042-1.067-1.042m-5.953-.074q-1.017 0-1.017 1.017t1.017 1.017 1.017-1.017-1.017-1.017m4.043 14.113v-1.264h-3.175v-4.242h-1.265v4.242h-3.175v1.265h3.175v5.928h1.265v-5.928z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-42.63 -89.605)\"/>\u003cpath d=\"M72.966 109.547H69.79v5.929h-3.399v-5.929h-3.175v-3.373h3.175v-4.242h3.399v4.242h3.175zm-2.481 13.494-2.406-.992-2.381.992 2.381.992zm7.243-13.32q.273-1.34-.843-4.936-1.092-3.622-3.25-6.003-.322-.198-.57-.173-.372.05-.695.372-.297.322-.074.769 2.63 1.786 4.018 5.134 1.39 3.349 1.414 4.837\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-42.63 -89.605)\"/>\u003cpath d=\"M62.548 119.221q2.38-.793 5.531-.793 3.274 0 5.581.793 3.026-6.102 3.026-9.574 0-5.879-8.508-11.435-8.483 5.556-8.483 11.435 0 3.745 2.853 9.574m10.641 2.53-.447-1.562q-2.083-.496-4.688-.496-2.555 0-4.49.446l-.496 1.588q2.06-.546 4.986-.546 3.076 0 5.135.57m.893 2.654-.546-1.76-2.208.47 2.183 1.415zm-11.857.025.447.1 2.182-1.414-2.108-.472z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-42.63 -89.605)\"/>\u003cpath d=\"M68.054 134.377q-1.835 2.654-4.96 2.654-.323 0-.646-.025-.297-.05-.595-.074-.72-.025-2.108-.248-1.39-.248-3.1-1.116-1.514-1.315-3.846-1.315-1.786 0-3.1.843-.372.174-.918.72-.992 1.066-1.612 1.165-.496-.248-.521-.843-.124-1.166 1.711-3.001-.322.05-1.215.297-.744.224-.992.224-.819.124-.868.024-.273-.272.198-1.116.397-.72 1.538-1.265.149-.074.942-.421 2.307-1.216 4.837-1.216 3.696 0 6.673 2.505 1.19.397 2.406.397 3.72 0 3.845-3.076-2.406-.223-4.019-.818-1.587-.595-1.587-1.39l1.984-6.597q-1.736-2.729-2.877-5.556-1.141-2.828-1.141-5.358 0-7.59 8.235-11.658 0-.323.074-.968-.843-.694-.843-1.761 0-2.282 2.307-2.282 2.282 0 2.282 2.282 0 .992-.72 1.662 0 .769.199 1.042.422.595 1.116.62.72-.025 1.19-.645.1-.149.2-.918-.646-.67-.646-1.662 0-2.331 2.332-2.331t2.332 2.331q0 1.315-1.141 2.034-.1.496-.05.794 4.192 4.96 3.646 11.46-.173 1.86-.57 3.67-.397 1.787-1.39 3.374-.371.844-1.165 1.91-.77 1.042-1.34 1.96l1.96 6.598q-.025.794-1.637 1.389t-4.068.818q.124 3.076 3.87 3.076 1.215 0 2.405-.397 2.952-2.505 6.673-2.505 2.53 0 4.812 1.216.298.148.52.248.224.099.447.173 1.117.57 1.538 1.265.075.223.224.57.148.348-.025.546-.075.1-.868-.024-.248 0-.993-.224-.917-.248-1.24-.297 1.836 1.86 1.736 3.001-.05.57-.545.843-.62-.099-1.613-1.165-.496-.496-.892-.72-1.39-.843-3.101-.843-2.381 0-3.87 1.315-1.711.868-3.1 1.116-1.39.223-2.084.248-.297.025-.62.074-.322.025-.62.025-3.2 0-4.986-2.654\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-42.63 -89.605)\"/>\u003cpath d=\"M68.054 132.566q.075 0 1.637 1.513 1.439 1.365 3.523 1.365h1.016q1.067-.075 2.035-.248.967-.199 2.306-.745 2.58-1.786 4.763-1.786.942 0 1.736.224.323.074.372.173.075.075.57.298 1.539.794.77.174-.744-.645-.57-.943.148-.322 1.14-.695 1.017-.372-1.438-.595-1.24-.422-2.58-.422-2.977 0-6.077 2.407-1.092.595-1.86.67-.745.074-1.414.024-1.935-.074-2.605-.52-.645-.472-1.166-1.043-.496-.52-.967-2.009-.248-.794-1.19-.893-.968.1-1.191.893-.447 1.488-.968 2.01-.52.57-1.19 1.041-.645.447-2.555.521-.695.05-1.464-.025-.744-.074-1.81-.67-3.15-2.406-6.078-2.406-1.364 0-2.58.422-2.48.223-1.488.595 1.017.373 1.191.695.149.298-.62.943-.744.62.818-.174.447-.223.521-.298.075-.099.397-.173.77-.224 1.761-.224 2.158 0 4.738 1.786 1.34.546 2.282.745.967.173 2.084.248h1.017q2.058 0 3.522-1.365 1.538-1.513 1.612-1.513\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-42.63 -89.605)\"/>\u003c/g>\u003cpath d=\"M68.203 125q-2.803 0-4.787.497-1.985.496-1.985 1.19t1.985 1.191q1.984.471 4.787.471t4.787-.47q2.01-.497 2.01-1.191t-2.01-1.191Q71.006 125 68.203 125m5.606-30.559q-1.067 0-1.067 1.042 0 1.067 1.067 1.067t1.067-1.067q0-1.042-1.067-1.042m-5.953-.074q-1.017 0-1.017 1.017t1.017 1.017 1.017-1.017-1.017-1.017m4.043 14.114v-1.265h-3.175v-4.242h-1.265v4.242h-3.175v1.265h3.175v5.928h1.265v-5.928zm1.067 1.066H69.79v5.929h-3.399v-5.929h-3.175v-3.373h3.175v-4.242h3.399v4.242h3.175zm-2.48 13.494-2.407-.992-2.381.992 2.381.992zm7.242-13.32q.273-1.34-.843-4.936-1.092-3.622-3.25-6.003-.322-.198-.57-.173-.372.05-.695.372-.297.322-.074.769 2.63 1.786 4.018 5.134 1.39 3.349 1.414 4.837m-15.18 9.5q2.38-.793 5.531-.793 3.274 0 5.581.793 3.026-6.102 3.026-9.574 0-5.879-8.508-11.435-8.483 5.556-8.483 11.435 0 3.745 2.853 9.574m10.64 2.53-.446-1.562q-2.083-.496-4.688-.496-2.555 0-4.49.446l-.496 1.588q2.06-.546 4.986-.546 3.076 0 5.135.57zm.894 2.654-.546-1.76-2.208.47 2.183 1.415zm-11.857.025.447.1 2.182-1.414-2.108-.472zm5.83 9.947q-1.836 2.654-4.962 2.654-.322 0-.645-.025-.297-.05-.595-.074-.72-.025-2.108-.248-1.39-.248-3.1-1.116-1.514-1.315-3.846-1.315-1.786 0-3.1.843-.372.174-.918.72-.992 1.066-1.612 1.165-.496-.248-.521-.843-.124-1.166 1.711-3.001-.322.05-1.215.297-.744.224-.992.224-.819.124-.868.024-.273-.272.198-1.116.397-.72 1.538-1.265.149-.074.942-.421 2.307-1.216 4.837-1.216 3.696 0 6.673 2.505 1.19.397 2.406.397 3.72 0 3.845-3.076-2.406-.223-4.019-.818-1.587-.595-1.587-1.39l1.984-6.597q-1.736-2.729-2.877-5.556-1.141-2.828-1.141-5.358 0-7.59 8.235-11.658 0-.323.074-.968-.843-.694-.843-1.761 0-2.282 2.307-2.282 2.282 0 2.282 2.282 0 .992-.72 1.662 0 .769.199 1.042.422.595 1.116.62.72-.025 1.19-.645.1-.149.2-.918-.646-.67-.646-1.662 0-2.331 2.332-2.331t2.332 2.331q0 1.315-1.141 2.034-.1.496-.05.794 4.192 4.96 3.646 11.46-.173 1.86-.57 3.67-.397 1.787-1.39 3.374-.371.844-1.165 1.91-.77 1.042-1.34 1.96l1.96 6.598q-.025.794-1.637 1.389t-4.068.818q.124 3.076 3.87 3.076 1.215 0 2.405-.397 2.952-2.505 6.673-2.505 2.53 0 4.812 1.216.298.148.52.248.224.099.447.173 1.117.57 1.538 1.265.075.223.224.57.148.348-.025.546-.075.1-.868-.024-.248 0-.993-.224-.917-.248-1.24-.297 1.836 1.86 1.736 3.001-.05.57-.545.843-.62-.099-1.613-1.165-.496-.496-.892-.72-1.39-.843-3.101-.843-2.381 0-3.87 1.315-1.711.868-3.1 1.116-1.39.223-2.084.248-.297.025-.62.074-.322.025-.62.025-3.2 0-4.986-2.654zm0-1.81q.074 0 1.636 1.512 1.439 1.365 3.523 1.365h1.016q1.067-.075 2.035-.248.967-.199 2.306-.745 2.58-1.786 4.763-1.786.942 0 1.736.224.323.074.372.173.075.075.57.298 1.539.794.77.174-.744-.645-.57-.943.148-.322 1.14-.695 1.017-.372-1.438-.595-1.24-.422-2.58-.422-2.977 0-6.077 2.407-1.092.595-1.86.67-.745.074-1.414.024-1.935-.074-2.605-.52-.645-.472-1.166-1.043-.496-.52-.967-2.009-.248-.794-1.19-.893-.968.1-1.191.893-.447 1.488-.968 2.01-.52.57-1.19 1.041-.645.447-2.555.521-.695.05-1.464-.025-.744-.074-1.81-.67-3.15-2.406-6.078-2.406-1.364 0-2.58.422-2.48.223-1.488.595 1.017.373 1.191.695.149.298-.62.943-.744.62.818-.174.447-.223.521-.298.075-.099.397-.173.77-.224 1.761-.224 2.158 0 4.738 1.786 1.34.546 2.282.745.967.173 2.084.248h1.017q2.058 0 3.522-1.365 1.538-1.513 1.612-1.513z\" aria-label=\"b\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-42.63 -89.605)\"/>\u003c/svg>", "leipzig/wK": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"192\" height=\"191.906\" viewBox=\"0 0 50.8 50.775\">\u003cg fill=\"#fff\">\u003cpath d=\"m84.553 130.992-2.406-.794-1.86 1.488 2.356.794z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-66.817 -94.95)\"/>\u003cpath d=\"M106.01 131.066q.173.52.173.992 0 1.464-1.067 2.257-.099.422-.149.844.918 1.29.918 2.083 0 2.084-4.018 3.572-4.019 1.488-9.65 1.488-5.655 0-9.673-1.488-3.994-1.488-3.994-3.572 0-.818.968-2.133-.05-.273-.149-.769-1.091-.794-1.091-2.282 0-.471.148-.967.248-.62-.099-.968-.347-.347-.794-.967-.396-1.24-.396-1.712.024-.223.074-.496.074-.273.074-.645-1.091-1.091-2.282-2.058-1.165-.993-1.835-2.382-.794-1.637-1.464-3.299-.645-1.686-.645-3.299 0-3.05 1.613-5.159 1.612-2.108 4.365-3.3 3.671-.247 3.1-.247 4.317 0 7.84 3.2v-8.707h8.458v8.731q3.522-3.224 7.887-3.224-.62 0 3.101.248 2.704 1.19 4.316 3.299 1.637 2.108 1.637 5.16 0 1.612-.67 3.274-.644 1.661-1.413 3.299-.67 1.413-1.86 2.455-1.191 1.042-2.258 2.084-.025.297.025.57.074.273.099.496.025.348-.397 1.712-.446.62-.794.967-.322.348-.099.943z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-66.817 -94.95)\"/>\u003cpath d=\"M92.218 109.56q-2.555 0-2.555 2.555t2.555 2.555 2.555-2.555-2.555-2.555m-.992-4.49-1.762-1.71v3.794l1.762-1.414q-.075-.099-.075-.322 0-.149.075-.347zm.57 1.315-1.488 1.613h3.82l-1.588-1.588q-.248.05-.322.05-.248 0-.422-.075m1.414-.57 1.761 1.34v-3.796l-1.786 1.637q.075.199.075.422 0 .149-.05.397m-.695-1.415 1.613-1.91h-3.82l1.513 1.936q.149-.075.397-.075.099 0 .297.05zm2.705 25.823-3.052-1.464-2.927 1.464 3.026 1.463zm-4.962-6.747q-.025-3.051-.52-6.127-.497-3.1-.993-3.77-3.076-3.399-6.945-3.399-3.324 0-5.06 2.233-1.141 1.463-1.141 3.845 0 4.96 3.696 9.276.421-.198.818-.347l.843-.297q-.223-.497-.446-.943-.223-.447-.471-1.166-.472-1.389-.372-2.63.173-.768.843-.768.298 0 .794.52-.124-.669-.124-.843 0-2.306 1.96-2.852 2.058.1 2.728 3.076.223-.744.62-.844.397-.099.52-.099.298 0 .522.149.843 1.042 1.041 3.026.05.447.05.868.025.422.1 1.19.768-.148 1.537-.098\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-66.817 -94.95)\"/>\u003cpath d=\"M82.842 124.32q-.224-.571-.472-1.266-.223-.695-.595-1.488-.198-.397-.496-.397-.422 0-.447.694-.05.596 1.216 2.729.198-.074.397-.124.223-.075.397-.149zm2.48-.373q-.1-3.25-.967-5.259-.298-.52-.868-.52-.72 0-.72.719-.025.025-.025.645 0 1.066 1.216 4.663 1.042-.198 1.364-.248m2.332-.248q.124-1.91-.199-3.225-.099-.421-.471-.52-.52-.075-.695.57-.198 1.067.348 3.299.496-.124 1.017-.124m15.626 12.303q-.198-1.786-4.96-2.728-1.489-.298-3.002-.348t-3.1-.124q-1.563.15-2.952.223-1.364.075-2.48.298-5.482 1.116-5.606 2.68-.199.297-.199.62 0 1.115 1.786 2.232 0-1.141.397-1.712l.447-.546.496-.595q2.232-1.34 8.16-1.19 5.805-.15 8.087 1.19.545.695.942 1.141.397.62.397 1.712 1.786-1.117 1.786-2.233 0-.322-.198-.62z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-66.817 -94.95)\"/>\u003cpath d=\"M100.403 138.309q0-2.233-8.235-2.233-8.111 0-8.111 2.233.52 2.208 8.21 2.208 7.566 0 8.136-2.208m-.297-7.317 1.885 1.488 2.381-.794-1.885-1.488zm5.01-5.482q3.547-4.39 3.547-9.252 0-2.382-1.14-3.845-1.762-2.233-5.06-2.233-3.895 0-6.946 3.399-.521.67-1.017 3.77-.496 3.076-.521 6.127.893-.075 1.587.099.025-.77.025-1.19.025-.422.1-.869.173-1.984 1.041-3.026.199-.149.521-.149.124 0 .521.1t.62.843q.645-2.977 2.729-3.076 1.96.546 1.96 2.852 0 .174-.125.844.472-.521.794-.521.645 0 .843.769.075 1.24-.372 2.63-.273.718-.496 1.165-.198.446-.422.893l.893.347q.472.149.918.323\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-66.817 -94.95)\"/>\u003cpath d=\"M101.42 124.32q.15.073.348.148.223.05.446.124 1.24-2.133 1.216-2.729-.05-.694-.447-.694-.322 0-.496.397-.397.793-.645 1.488-.223.695-.422 1.265zm-2.48-.373q.298.05 1.364.248 1.216-3.597 1.216-4.663 0-.62-.025-.645 0-.72-.72-.72-.595 0-.868.521-.893 2.01-.967 5.259m-2.332-.248q.521 0 1.017.124.521-2.232.347-3.3-.198-.644-.694-.57-.397.1-.471.521-.348 1.315-.199 3.225m7.417 5.481q1.116-.123 1.116-1.24 0-.719-.645-1.09-2.083-.844-5.308-1.365-3.2-.546-6.995-.546-7.962 0-12.353 1.96-.545.421-.545 1.042 0 1.265 1.265 1.215 4.415-1.662 11.633-1.662 7.317 0 11.832 1.687z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-66.817 -94.95)\"/>\u003c/g>\u003cpath d=\"m84.553 130.992-2.406-.794-1.86 1.488 2.356.794zm21.456.074q.174.52.174.992 0 1.464-1.067 2.257-.099.422-.149.844.918 1.29.918 2.083 0 2.084-4.018 3.572-4.019 1.488-9.65 1.488-5.655 0-9.673-1.488-3.994-1.488-3.994-3.572 0-.818.968-2.133-.05-.273-.149-.769-1.091-.794-1.091-2.282 0-.471.148-.967.248-.62-.099-.968-.347-.347-.794-.967-.396-1.24-.396-1.712.024-.223.074-.496.074-.273.074-.645-1.091-1.091-2.282-2.058-1.165-.993-1.835-2.382-.794-1.637-1.464-3.299-.645-1.686-.645-3.299 0-3.05 1.613-5.159 1.612-2.108 4.365-3.3 3.671-.247 3.1-.247 4.317 0 7.84 3.2v-8.707h8.458v8.731q3.522-3.224 7.887-3.224-.62 0 3.101.248 2.704 1.19 4.316 3.299 1.637 2.108 1.637 5.16 0 1.612-.67 3.274-.644 1.661-1.413 3.299-.67 1.413-1.86 2.455-1.191 1.042-2.258 2.084-.025.297.025.57.074.273.099.496.025.348-.397 1.712-.446.62-.794.967-.322.348-.099.943M92.218 109.56q-2.555 0-2.555 2.555t2.555 2.555 2.555-2.555-2.555-2.555m-.992-4.49-1.762-1.71v3.794l1.762-1.414q-.075-.099-.075-.322 0-.149.075-.347zm.57 1.315-1.488 1.613h3.82l-1.588-1.588q-.248.05-.322.05-.248 0-.422-.075m1.414-.57 1.761 1.34v-3.796l-1.786 1.637q.075.199.075.422 0 .149-.05.397m-.695-1.414 1.613-1.91h-3.82l1.513 1.935q.149-.075.397-.075.099 0 .297.05m2.704 25.822-3.05-1.464-2.928 1.464 3.026 1.463zm-4.96-6.747q-.026-3.051-.522-6.127-.496-3.1-.992-3.77-3.076-3.399-6.945-3.399-3.324 0-5.06 2.233-1.141 1.463-1.141 3.845 0 4.96 3.696 9.276.421-.198.818-.347l.843-.297q-.223-.497-.446-.943-.223-.447-.471-1.166-.472-1.389-.372-2.63.173-.768.843-.768.298 0 .794.52-.124-.669-.124-.843 0-2.306 1.96-2.852 2.058.1 2.728 3.076.223-.744.62-.844.397-.099.52-.099.298 0 .522.149.843 1.042 1.041 3.026.05.447.05.868.025.422.1 1.19.768-.148 1.537-.098zm-7.417.843q-.224-.57-.472-1.265-.223-.695-.595-1.488-.198-.397-.496-.397-.422 0-.447.694-.05.596 1.216 2.729.198-.074.397-.124.223-.075.397-.149m2.48-.372q-.1-3.25-.967-5.259-.298-.52-.868-.52-.72 0-.72.719-.025.025-.025.645 0 1.066 1.216 4.663 1.042-.198 1.364-.248m2.332-.248q.124-1.91-.199-3.225-.099-.421-.471-.52-.52-.075-.695.57-.198 1.067.348 3.299.496-.124 1.017-.124m15.627 12.303q-.199-1.786-4.961-2.728-1.489-.298-3.002-.348t-3.1-.124q-1.563.15-2.952.223-1.364.075-2.48.298-5.482 1.116-5.606 2.68-.199.297-.199.62 0 1.115 1.786 2.232 0-1.141.397-1.712l.447-.546.496-.595q2.232-1.34 8.16-1.19 5.805-.15 8.087 1.19.545.695.942 1.141.397.62.397 1.712 1.786-1.117 1.786-2.233 0-.322-.198-.62m-2.878 2.307q0-2.233-8.235-2.233-8.111 0-8.111 2.233.52 2.208 8.21 2.208 7.566 0 8.136-2.208m-.297-7.317 1.885 1.488 2.381-.794-1.885-1.488zm5.01-5.482q3.547-4.39 3.547-9.252 0-2.382-1.14-3.845-1.762-2.233-5.06-2.233-3.895 0-6.946 3.399-.521.67-1.017 3.77-.496 3.076-.521 6.127.893-.075 1.587.099.025-.77.025-1.19.025-.422.1-.869.173-1.984 1.041-3.026.199-.149.521-.149.124 0 .521.1t.62.843q.645-2.977 2.729-3.076 1.96.546 1.96 2.852 0 .174-.125.844.472-.521.794-.521.645 0 .843.769.075 1.24-.372 2.63-.273.718-.496 1.165-.198.446-.422.893l.893.347q.472.149.918.323m-3.696-1.191q.15.074.348.149.223.05.446.124 1.24-2.133 1.216-2.729-.05-.694-.447-.694-.322 0-.496.397-.397.793-.645 1.488-.223.695-.422 1.265m-2.48-.372q.298.05 1.364.248 1.216-3.597 1.216-4.663 0-.62-.025-.645 0-.72-.72-.72-.595 0-.868.521-.893 2.01-.967 5.259m-2.332-.248q.521 0 1.017.124.521-2.232.347-3.3-.198-.644-.694-.57-.397.1-.471.521-.348 1.315-.199 3.225m7.417 5.482q1.116-.124 1.116-1.24 0-.72-.645-1.092-2.083-.843-5.308-1.364-3.2-.546-6.995-.546-7.962 0-12.353 1.96-.545.421-.545 1.042 0 1.265 1.265 1.215 4.415-1.662 11.633-1.662 7.317 0 11.832 1.687\" aria-label=\"k\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-66.817 -94.95)\"/>\u003c/svg>", "leipzig/wN": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"192\" height=\"191.906\" viewBox=\"0 0 50.8 50.775\">\u003cg fill=\"#fff\">\u003cpath d=\"M93.803 122.503q-.199.248-.521.471-.695.521-.992-.099-.174-.298.024-.918.348-.297.472-.397.769-.917 1.265-1.612.248-.05.372-.025.868.15.446 1.067-.223.446-.545.818-.298.348-.521.695m7.342-11.013q.496-1.538 1.885-1.662.943-.075 1.637-.075.695 0 1.489-.248-.794 2.233-1.811 2.902-.546.323-1.513.397-.72.05-1.117-.099-.396-.149-.57-1.215\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-83.856 -92.812)\"/>\u003cpath d=\"M99.508 124.686q1.19-.844 1.687-1.761.52-.943 1.413-1.786.025-.298.075-.67t.099-.794q.174-.173.273-.198.72-.223.843.645 0 .248-.05.496-.024.223.025.397.15.173 1.117.372 3.572.124 6.573-2.68 0-.024.149-.222.173-.199.198-.248.744-1.117 1.19-4.639.05-.1.274-.223.645-.223.818.645-.223 3.2-.967 4.564-.397.72-.893 1.265.422-.223.843-.422t.819-.446q1.265-.77 1.81-2.977.273-.471.794-.422.546.1.422.819-.57 3.1-2.43 4.018-.596.298-1.216.546-.596.223-1.166.447 1.463-.075 3.175-.472.322 0 .446.273.224.496-.471.893-3.497.967-4.44.868-.67 2.109-3.274 4.639-1.439 1.389-2.977 2.703-1.538 1.29-3.026 2.58-3.299 2.902-4.018 5.656 5.68.024 9.425.024h13.271q3.2-.024 7.789-.024.347 0 .272-1.24-.05-1.24-.173-2.308-1.34.15-2.53-1.389-1.19-1.562-1.092-3.571.025-5.21-.67-9.377-.67-4.192-2.678-7.267-3.274-4.961-10.393-8.434-.1.62-.224 1.141-.198.794-.744.52-.52-.173-.545-.669.099-.446.124-.67-.025-.074-.05-.173-.025-.124-.025-.223-.248-1.29-1.414-2.927-.198 1.041-.397 1.414-.198.372-.347.644-.273.397-.496.77-.198.371-.471.818-.273-.298-.596-.695-.297-.421-.545-.719-.224-.223-.447-.422-.198-.223-.794-.372.521 1.935-.272 2.654-.397.397-.869 1.067-.47.645-1.066 1.19-.347.373-.868.869-.496.471-.844 1.24-.471 1.439-1.86 2.902-1.364 1.439-3.001 2.902-3.572 3.175-4.044 4.614-.644 1.736.075 3.373.67 1.464 1.835 1.91.695.273 1.712-1.041 1.091-1.315 1.439-1.216.645.174.421.918-.124.422-.793 1.215-.695.77-.72 1.017-.124.298.496.472.77.198 2.878-1.86.248-.249.52-.447.298-.223.596-.496\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-83.856 -92.812)\"/>\u003cpath d=\"M100.326 125.876q-.347.372-.57.546-.199.149-.372.298-.223.198-1.588 1.637-.57.595-1.364.794-.57.148-1.463-.124-3.101-.819-4.887-3.275-.72-.917-1.017-2.207-.273-1.315.298-3.324.545-2.059 3.919-4.639 3.696-2.803 4.366-4.49.545-.967 1.24-2.132.694-1.166 1.662-2.258.595-.421 1.116-.967.546-.57 1.091-1.166v-3.05q1.39.272 1.985.793.297.322.67.595.371.273.67.596.62-1.117.793-1.86.025-.174.149-.695.149-.521.297-1.712.372-.074.645.199 1.166 1.265 2.183 2.877 4.54 1.81 8.285 4.291 3.77 2.48 5.755 5.16 5.705 7.739 5.705 22.72 0 3.15-.323 5.755H95.713q-.323-3.224 3.423-6.846 1.687-1.637 3.497-3.175 1.836-1.538 3.572-3.125 3.225-2.977 3.572-4.763-.124-.297-.471-.397-.868.521-1.737.67-.868.149-1.711.199l-1.092.05q-.52 0-1.24-.249-.967 1.092-1.662 1.885-.67.77-1.538 1.39z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-83.856 -92.812)\"/>\u003c/g>\u003cpath d=\"M93.803 122.503q-.199.248-.521.471-.695.521-.992-.099-.174-.298.024-.918.348-.297.472-.397.769-.917 1.265-1.612.248-.05.372-.025.868.15.446 1.067-.223.446-.545.818-.298.348-.521.695m7.342-11.013q.496-1.538 1.885-1.662.943-.075 1.637-.075.695 0 1.489-.248-.794 2.233-1.811 2.902-.546.323-1.513.397-.72.05-1.117-.099-.396-.149-.57-1.215m-1.637 13.196q1.19-.844 1.687-1.761.52-.943 1.413-1.786.025-.298.075-.67t.099-.794q.174-.173.273-.198.72-.223.843.645 0 .248-.05.496-.024.223.025.397.15.173 1.117.372 3.572.124 6.573-2.68 0-.024.149-.222.173-.199.198-.248.744-1.117 1.19-4.639.05-.1.274-.223.645-.223.818.645-.223 3.2-.967 4.564-.397.72-.893 1.265.422-.223.843-.422t.819-.446q1.265-.77 1.81-2.977.273-.471.794-.422.546.1.422.819-.57 3.1-2.43 4.018-.596.298-1.216.546-.596.223-1.166.447 1.463-.075 3.175-.472.322 0 .446.273.224.496-.471.893-3.497.967-4.44.868-.67 2.109-3.274 4.639-1.439 1.389-2.977 2.703-1.538 1.29-3.026 2.58-3.299 2.902-4.018 5.656 5.68.024 9.425.024h13.271q3.2-.024 7.789-.024.347 0 .272-1.24-.05-1.24-.173-2.308-1.34.15-2.53-1.389-1.19-1.562-1.092-3.571.025-5.21-.67-9.377-.67-4.192-2.678-7.267-3.274-4.961-10.393-8.434-.1.62-.224 1.141-.198.794-.744.52-.52-.173-.545-.669.099-.446.124-.67-.025-.074-.05-.173-.025-.124-.025-.223-.248-1.29-1.414-2.927-.198 1.041-.397 1.414-.198.372-.347.644-.273.397-.496.77-.198.371-.471.818-.273-.298-.596-.695-.297-.421-.545-.719-.224-.223-.447-.422-.198-.223-.794-.372.521 1.935-.272 2.654-.397.397-.869 1.067-.47.645-1.066 1.19-.347.373-.868.869-.496.471-.844 1.24-.471 1.439-1.86 2.902-1.364 1.439-3.001 2.902-3.572 3.175-4.044 4.614-.644 1.736.075 3.373.67 1.464 1.835 1.91.695.273 1.712-1.041 1.091-1.315 1.439-1.216.645.174.421.918-.124.422-.793 1.215-.695.77-.72 1.017-.124.298.496.472.77.198 2.878-1.86.248-.249.52-.447.298-.223.596-.496m.818 1.19q-.347.372-.57.546-.199.149-.372.298-.223.198-1.588 1.637-.57.595-1.364.794-.57.148-1.463-.124-3.101-.819-4.887-3.275-.72-.917-1.017-2.207-.273-1.315.298-3.324.545-2.059 3.919-4.639 3.696-2.803 4.366-4.49.545-.967 1.24-2.132.694-1.166 1.662-2.258.595-.421 1.116-.967.546-.57 1.091-1.166v-3.05q1.39.272 1.985.793.297.322.67.595.371.273.67.596.62-1.117.793-1.86.025-.174.149-.695.149-.521.297-1.712.372-.074.645.199 1.166 1.265 2.183 2.877 4.54 1.81 8.285 4.291 3.77 2.48 5.755 5.16 5.705 7.739 5.705 22.72 0 3.15-.323 5.755H95.713q-.323-3.224 3.423-6.846 1.687-1.637 3.497-3.175 1.836-1.538 3.572-3.125 3.225-2.977 3.572-4.763-.124-.297-.471-.397-.868.521-1.737.67-.868.149-1.711.199l-1.092.05q-.52 0-1.24-.249-.967 1.092-1.662 1.885-.67.77-1.538 1.39z\" aria-label=\"n\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-83.856 -92.812)\"/>\u003c/svg>", "leipzig/wP": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"192\" height=\"191.906\" viewBox=\"0 0 50.8 50.775\">\u003cg fill=\"#fff\">\u003cpath d=\"M88.333 72.903h11.46q-.745-2.952-2.853-5.234-.819-.942-1.538-1.563-2.381-1.934-3.894-4.564-1.588.596-3.175.596-1.638 0-3.175-.596-1.613 2.68-3.895 4.564-.744.62-1.538 1.563-2.133 2.282-2.852 5.234zm0-12.427q2.803 0 4.787-1.985t1.984-4.812q0-2.307-1.438-4.142-1.662-2.133-2.555-4.515-1.489-.198-2.778-.198-1.365 0-2.779.198-1.017 2.53-2.58 4.515-1.438 1.835-1.438 4.142 0 2.828 1.984 4.812t4.813 1.985m0-23.193q2.53 0 2.53-2.53t-2.53-2.53-2.53 2.53 2.53 2.53m0 5.854q1.885 0 3.348.472-.57-1.042-1.19-2.307-.596-1.29-.77-2.555-.694.198-1.388.198-.745 0-1.414-.198-.199 1.265-.794 2.555-.595 1.265-1.141 2.307 1.96-.472 3.349-.472\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-62.933 -27.188)\"/>\u003cpath d=\"M88.333 74.565H74.814q.471-5.333 4.54-9.004.669-.62.743-.67 2.109-1.736 3.597-4.142-3.82-2.506-3.82-7.07 0-2.827 1.712-5.085.57-.72 1.215-1.637.67-.918 1.067-1.786-.596.15-1.811.472-1.19.322-1.761.545 1.711-1.587 3.25-3.77 1.562-2.183 1.835-4.639-1.265-1.29-1.265-3.026t1.215-2.976q1.24-1.24 3.002-1.24 1.711 0 2.951 1.24t1.24 2.976q0 1.761-1.264 3.026.272 2.456 1.835 4.639 1.588 2.183 3.3 3.77-.571-.223-1.812-.545-1.215-.323-1.81-.472.397.868 1.041 1.786.67.918 1.265 1.637 1.712 2.258 1.712 5.085 0 4.564-3.82 7.07 1.414 2.38 3.572 4.142.372.298.744.67 4.093 3.67 4.54 9.004z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-62.933 -27.188)\"/>\u003c/g>\u003cpath d=\"M88.333 72.903h11.46q-.745-2.952-2.853-5.234-.819-.942-1.538-1.563-2.381-1.934-3.894-4.564-1.588.596-3.175.596-1.638 0-3.175-.596-1.613 2.68-3.895 4.564-.744.62-1.538 1.563-2.133 2.282-2.852 5.234zm0-12.427q2.803 0 4.787-1.985t1.984-4.812q0-2.307-1.438-4.142-1.662-2.133-2.555-4.515-1.489-.198-2.778-.198-1.365 0-2.779.198-1.017 2.53-2.58 4.515-1.438 1.835-1.438 4.142 0 2.828 1.984 4.812t4.813 1.985m0-23.193q2.53 0 2.53-2.53t-2.53-2.53-2.53 2.53 2.53 2.53m0 5.854q1.885 0 3.348.472-.57-1.042-1.19-2.307-.596-1.29-.77-2.555-.694.198-1.388.198-.745 0-1.414-.198-.199 1.265-.794 2.555-.595 1.265-1.141 2.307 1.96-.472 3.349-.472m0 31.428H74.814q.471-5.333 4.54-9.004.669-.62.743-.67 2.109-1.736 3.597-4.142-3.82-2.506-3.82-7.07 0-2.827 1.712-5.085.57-.72 1.215-1.637.67-.918 1.067-1.786-.596.15-1.811.472-1.19.322-1.761.545 1.711-1.587 3.25-3.77 1.562-2.183 1.835-4.639-1.265-1.29-1.265-3.026t1.215-2.976q1.24-1.24 3.002-1.24 1.711 0 2.951 1.24t1.24 2.976q0 1.761-1.264 3.026.272 2.456 1.835 4.639 1.588 2.183 3.3 3.77-.571-.223-1.812-.545-1.215-.323-1.81-.472.397.868 1.041 1.786.67.918 1.265 1.637 1.712 2.258 1.712 5.085 0 4.564-3.82 7.07 1.414 2.38 3.572 4.142.372.298.744.67 4.093 3.67 4.54 9.004z\" aria-label=\"p\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-62.933 -27.188)\"/>\u003c/svg>", "leipzig/wQ": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"192\" height=\"191.906\" viewBox=\"0 0 50.8 50.775\">\u003cg fill=\"#fff\">\u003cpath d=\"M86.365 126.453q-.694-.596-2.133-2.357-2.505-2.828-2.803-2.828-.248 0-.248.348 0 .446.794 1.81.694 1.96 1.14 3.597 1.117-.223 3.25-.57m5.855-.497q-.646-.545-1.241-1.81-.72-1.464-1.736-4.54-.397-1.215-.744-2.058-.348-.844-.497-.819-.074.025-.074.397.025.372.025.595 0 .67.62 3.399.595 2.827.595 4.043.025.744-.149 1.066 1.29-.173 3.2-.273zm6.374-.074q-.72-.818-.943-2.753-.099-.77-.272-2.208-.15-1.463-.224-3.621-.074-1.563-.248-2.704-.173-1.141-.347-1.19-.198.049-.347 1.19-.124 1.14-.199 2.704-.124 2.158-.297 3.621-.174 1.439-.248 2.208-.224 2.083-.943 2.753.496 0 .992-.074.521-.1 1.042-.1.52 0 1.017.1.52.074 1.017.074m5.531.323q-.173-.373-.173-1.042 0-1.265.62-4.043.595-2.779.595-3.399 0-.793-.025-.818-.347-.075-1.265 2.703-.942 2.878-1.736 4.54-.57 1.19-1.215 1.835 1.165.05 3.2.224zm5.954.818q.223-.918.496-1.81.297-.918.595-1.811.794-1.464.794-1.786 0-.348-.248-.348-.397 0-2.803 2.803-.744.868-1.265 1.489-.521.595-.868.942 1.686.223 3.299.521m-32.395-12.725q-1.662 0-1.662 1.662 0 1.687 1.662 1.687 1.686 0 1.686-1.687 0-1.662-1.686-1.662\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-71.16 -99.093)\"/>\u003cpath d=\"m97.775 108.196.745 8.037.793 7.987q.025.57.57.57.398-.024.547-.347 2.158-5.209 3.175-8.061 1.041-2.878 1.265-3.547-1.141-1.092-1.141-2.456 0-1.19.843-2.034.868-.868 2.084-.868 1.19 0 2.034.868.868.843.868 2.034 0 2.158-2.233 2.927l-1.81 10.815q-.124.744.52.744.521 0 .794-.273 2.977-2.976 4.267-4.613 1.314-1.638 1.835-2.283-.546-.719-.546-1.736 0-2.902 2.903-2.902 1.19 0 2.034.868.868.844.868 2.034 0 1.216-.868 2.059-.844.843-2.034.843-.372 0-.67-.074-1.985 4.291-3.175 8.78-1.017 3.647-1.265 6.921.149.695.173.72-.074-.298.1.57.099.397.099.77-.149.396-.62.892-.422.471-.62 1.86.917 1.29.917 2.084 0 2.084-4.018 3.572t-9.649 1.488q-5.655 0-9.674-1.488-3.993-1.488-3.993-3.572 0-.819.967-2.133-.298-1.414-.645-1.811-.496-.496-.645-.893 0-.322.075-.744.05-.199.074-.347.025-.174.05-.248.099-.273.198-.77-.248-3.125-1.215-6.87-1.29-4.713-3.2-8.83-.422.123-.868.123-2.903 0-2.903-2.902t2.903-2.902 2.902 2.902q0 .893-.447 1.612 1.464 1.86 2.927 3.473 1.489 1.588 3.274 3.498.224.322.645.322.72 0 .645-.744-.05-.223-.62-3.547l-1.24-7.243q-2.356-.645-2.356-2.952 0-1.19.843-2.034.868-.868 2.059-.868 2.902 0 2.902 2.902 0 1.29-.992 2.357.124.52.62 2.083.496 1.538 1.538 4.068.57 1.39 1.14 2.803.596 1.39 1.191 2.753.15.323.521.323.521-.025.595-.546.05-.298 1.514-15.999-1.762-.942-1.762-2.803 0-1.19.844-2.059.843-.868 2.059-.868 1.19 0 2.034.868.868.869.868 2.06 0 1.686-1.613 2.777\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-71.16 -99.093)\"/>\u003cpath d=\"M91.078 133.844q-1.314 0-1.314 1.39t1.314 1.388q1.34 0 1.34-1.389t-1.34-1.389m-7.565-4.961q.297 1.216.52 2.208.249.967.422 2.108.199.1.447.1 4.415-1.662 11.633-1.662 7.318 0 11.832 1.686.248-.05.372-.124.149-1.116.397-2.034.248-.942.546-2.182-2.828-.794-6.177-1.315-3.348-.546-6.945-.546t-6.87.521q-3.275.521-6.177 1.24m24.904 7.517-1.786-1.712-2.282.917 1.81 1.712z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-71.16 -99.093)\"/>\u003cpath d=\"m99.71 134.638-3.2-1.662-3.075 1.662 3.2 1.687zm-10.715.992-2.506-.843-1.984 1.563 2.48.843zm26.293-21.332q-1.687 0-1.687 1.662 0 1.687 1.687 1.687 1.661 0 1.661-1.687 0-1.662-1.661-1.662m-28.972-5.606q-1.662 0-1.662 1.687 0 1.662 1.662 1.662 1.686 0 1.686-1.662 0-1.687-1.686-1.687m10.17-4.961q-1.662 0-1.662 1.687 0 1.662 1.662 1.662t1.662-1.662q0-1.687-1.662-1.687m10.17 4.961q-1.687 0-1.687 1.687 0 1.662 1.687 1.662 1.661 0 1.661-1.662 0-1.687-1.661-1.687m-4.639 25.152q-1.315 0-1.315 1.39t1.315 1.388q1.34 0 1.34-1.389t-1.34-1.389m-5.457 4.44q-4.713 0-8.012.72-3.274.72-3.274 2.059 0 1.389 3.274 2.232 3.3.843 8.012.843 4.688 0 8.062-.843 3.398-.843 3.398-2.232 0-1.34-3.398-2.06-3.374-.719-8.062-.719\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-71.16 -99.093)\"/>\u003c/g>\u003cpath d=\"M86.365 126.453q-.694-.596-2.133-2.357-2.505-2.828-2.803-2.828-.248 0-.248.348 0 .446.794 1.81.694 1.96 1.14 3.597 1.117-.223 3.25-.57m5.854-.497q-.645-.545-1.24-1.81-.72-1.464-1.736-4.54-.397-1.215-.744-2.058-.348-.844-.497-.819-.074.025-.074.397.025.372.025.595 0 .67.62 3.399.595 2.827.595 4.043.025.744-.149 1.066 1.29-.173 3.2-.273m6.375-.074q-.72-.818-.943-2.753-.099-.77-.272-2.208-.15-1.463-.224-3.621-.074-1.563-.248-2.704-.173-1.141-.347-1.19-.198.049-.347 1.19-.124 1.14-.199 2.704-.124 2.158-.297 3.621-.174 1.439-.248 2.208-.224 2.083-.943 2.753.496 0 .992-.074.521-.1 1.042-.1.52 0 1.017.1.52.074 1.017.074m5.531.323q-.173-.373-.173-1.042 0-1.265.62-4.043.595-2.779.595-3.399 0-.793-.025-.818-.347-.075-1.265 2.703-.942 2.878-1.736 4.54-.57 1.19-1.215 1.835 1.165.05 3.2.224zm5.954.818q.223-.918.496-1.81.297-.918.595-1.811.794-1.464.794-1.786 0-.348-.248-.348-.397 0-2.803 2.803-.744.868-1.265 1.489-.521.595-.868.942 1.686.223 3.299.521m-32.395-12.725q-1.662 0-1.662 1.662 0 1.687 1.662 1.687 1.686 0 1.686-1.687 0-1.662-1.686-1.662m20.091-6.102.745 8.037.793 7.987q.025.57.57.57.398-.024.547-.347 2.158-5.209 3.175-8.061 1.041-2.878 1.265-3.547-1.141-1.092-1.141-2.456 0-1.19.843-2.034.868-.868 2.084-.868 1.19 0 2.034.868.868.843.868 2.034 0 2.158-2.233 2.927l-1.81 10.815q-.124.744.52.744.521 0 .794-.273 2.977-2.976 4.267-4.613 1.314-1.638 1.835-2.283-.546-.719-.546-1.736 0-2.902 2.903-2.902 1.19 0 2.034.868.868.844.868 2.034 0 1.216-.868 2.059-.844.843-2.034.843-.372 0-.67-.074-1.985 4.291-3.175 8.78-1.017 3.647-1.265 6.921.149.695.173.72-.074-.298.1.57.099.397.099.77-.149.396-.62.892-.422.471-.62 1.86.917 1.29.917 2.084 0 2.084-4.018 3.572t-9.649 1.488q-5.655 0-9.674-1.488-3.993-1.488-3.993-3.572 0-.819.967-2.133-.298-1.414-.645-1.811-.496-.496-.645-.893 0-.322.075-.744.05-.199.074-.347.025-.174.05-.248.099-.273.198-.77-.248-3.125-1.215-6.87-1.29-4.713-3.2-8.83-.422.123-.868.123-2.903 0-2.903-2.902t2.903-2.902 2.902 2.902q0 .893-.447 1.612 1.464 1.86 2.927 3.473 1.489 1.588 3.274 3.498.224.322.645.322.72 0 .645-.744-.05-.223-.62-3.547l-1.24-7.243q-2.356-.645-2.356-2.952 0-1.19.843-2.034.868-.868 2.059-.868 2.902 0 2.902 2.902 0 1.29-.992 2.357.124.52.62 2.083.496 1.538 1.538 4.068.57 1.39 1.14 2.803.596 1.39 1.191 2.753.15.323.521.323.521-.025.595-.546.05-.298 1.514-15.999-1.762-.942-1.762-2.803 0-1.19.844-2.059.843-.868 2.059-.868 1.19 0 2.034.868.868.869.868 2.06 0 1.686-1.613 2.777m-6.697 25.648q-1.314 0-1.314 1.39t1.314 1.388q1.34 0 1.34-1.389t-1.34-1.389m-7.565-4.96q.297 1.215.52 2.207.249.967.422 2.108.199.1.447.1 4.415-1.662 11.633-1.662 7.318 0 11.832 1.686.248-.05.372-.124.149-1.116.397-2.034.248-.942.546-2.182-2.828-.794-6.177-1.315-3.348-.546-6.945-.546t-6.87.521q-3.275.521-6.177 1.24zm24.904 7.515-1.786-1.711-2.282.917 1.81 1.712zm-8.707-1.76-3.2-1.663-3.075 1.662 3.2 1.687zm-10.715.991-2.506-.843-1.984 1.563 2.48.843zm26.293-21.332q-1.687 0-1.687 1.662 0 1.687 1.687 1.687 1.661 0 1.661-1.687 0-1.662-1.661-1.662m-28.972-5.606q-1.662 0-1.662 1.687 0 1.662 1.662 1.662 1.686 0 1.686-1.662 0-1.687-1.686-1.687m10.17-4.96q-1.662 0-1.662 1.686 0 1.662 1.662 1.662t1.662-1.662q0-1.687-1.662-1.687zm10.17 4.96q-1.687 0-1.687 1.687 0 1.662 1.687 1.662 1.661 0 1.661-1.662 0-1.687-1.661-1.687m-4.639 25.152q-1.315 0-1.315 1.39t1.315 1.388q1.34 0 1.34-1.389t-1.34-1.389m-5.457 4.44q-4.713 0-8.012.72-3.274.72-3.274 2.059 0 1.389 3.274 2.232 3.3.843 8.012.843 4.688 0 8.062-.843 3.398-.843 3.398-2.232 0-1.34-3.398-2.06-3.374-.719-8.062-.719\" aria-label=\"q\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-71.16 -99.093)\"/>\u003c/svg>", "leipzig/wR": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"192\" height=\"191.906\" viewBox=\"0 0 50.8 50.775\">\u003cg fill=\"#fff\">\u003cpath d=\"M102.24 112.112h3.423v3.374h5.134v-3.374h5.904v8.856l-3.994 4.613q1.29 1.638.05 3.448-.198.323-.198.596 0 .322.198.62.52.769.496 2.183 0 1.389-.52 2.182-.174.248-.174.521 0 .348.223.645 1.166 1.761-.05 3.473-.173.297-.173.57t.173.57q.546.82.546 2.283 0 1.439-.595 2.133l4.018 2.01v2.132h1.662v7.194H86.092v-7.169h1.687v-2.133l3.993-2.034q-.595-.694-.595-2.133t.546-2.257q.198-.273.198-.57 0-.249-.198-.571-1.216-1.737-.025-3.473.223-.397.223-.645t-.174-.546q-.545-.793-.57-2.182 0-1.414.52-2.183.224-.298.224-.62 0-.273-.198-.57-1.265-1.812.05-3.474l-3.994-4.588v-8.856h5.903v3.349l5.11.025v-3.374z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-76.84 -108.715)\"/>\u003cpath d=\"M93.087 124.366q4.242-.67 9.153-.67 4.986 0 9.227.67l1.439-1.81q-5.06-.894-10.666-.894-5.656 0-10.691.893zm-5.234 26.293v3.795h28.749v-3.795zm14.387-5.06q-5.16 0-9.352.347l-3.348 1.786v1.24h25.4v-1.24l-1.687-.893q-.843-.446-1.662-.893-4.465-.347-9.351-.347m12.7-31.799h-2.555v3.472h-8.483v-3.448h-3.349v3.448h-8.458v-3.473H89.54v6.301q3.175-.199 6.325-.372 3.175-.174 6.375-.174 6.027 0 12.7.546zm-8.21 11.88q-.82.596-.82 1.687 0 1.092.82 1.687.768.595 2.282.595 1.513 0 2.306-.595.794-.595.794-1.687 0-1.091-.794-1.686-.793-.57-2.306-.57-1.514 0-2.283.57zm-6.673 0q-.769.596-.769 1.687 0 1.092.769 1.687.744.595 2.158.595 1.439 0 2.208-.595.744-.595.744-1.687 0-1.091-.744-1.686-.77-.57-2.208-.57-1.414 0-2.158.57zm-6.896 0q-.818.596-.818 1.687 0 1.092.818 1.687.77.595 2.258.595 1.513 0 2.331-.595.794-.595.794-1.687 0-1.091-.794-1.686-.818-.57-2.331-.57-1.489 0-2.258.57zm16.669 5.036q-.298.595-.298 1.712 0 1.09.298 1.661.273.596.868.596t.893-.596q.298-.57.298-1.661 0-1.117-.298-1.712-.297-.546-.893-.546t-.868.546m-6.35 0q-.744.595-.744 1.712 0 1.09.744 1.661.744.596 2.133.596 1.414 0 2.158-.596.744-.57.744-1.661 0-1.117-.744-1.712-.744-.57-2.158-.57-1.389 0-2.133.57m-6.772 0q-.744.595-.744 1.712 0 1.09.744 1.661.72.596 2.134.596 1.413 0 2.158-.596.719-.57.719-1.661 0-1.117-.72-1.712-.744-.57-2.157-.57-1.414 0-2.134.57m-3.82 0q-.297.595-.297 1.712 0 1.09.297 1.661.298.596.869.596.595 0 .893-.596.297-.57.297-1.661 0-1.117-.297-1.712-.298-.546-.893-.546-.57 0-.869.546m16.942 10.194q-.298.571-.298 1.687 0 1.117.298 1.687.273.57.868.57t.893-.57.298-1.687q0-1.116-.298-1.686-.297-.546-.893-.546t-.868.546zm-16.942 0q-.297.571-.297 1.687 0 1.117.297 1.687.298.57.869.57.595 0 .893-.57.297-.57.297-1.687 0-1.116-.297-1.686-.298-.546-.893-.546-.57 0-.869.546zm3.82 0q-.744.596-.744 1.787 0 1.19.744 1.587.695.397 2.183.397 1.513 0 2.109-.397.57-.397.645-1.587.074-1.19-.645-1.786-.745-.57-2.158-.57-1.414 0-2.134.57zm6.772 0q-.744.596-.744 1.787 0 1.19.744 1.587.72.397 2.133.397 1.439 0 2.158-.397.695-.397.72-1.587.024-1.19-.72-1.786-.744-.57-2.158-.57-1.389 0-2.133.57zm3.25-5.06q-.82.596-.82 1.712 0 1.092.82 1.662.768.595 2.282.595 1.513 0 2.306-.595.794-.57.794-1.662 0-1.116-.794-1.711-.793-.57-2.306-.57-1.514 0-2.283.57zm-6.673 0q-.769.596-.769 1.712 0 1.092.769 1.662.744.595 2.158.595 1.439 0 2.208-.595.744-.57.744-1.662 0-1.116-.744-1.711-.77-.57-2.208-.57-1.414 0-2.158.57zm-6.896 0q-.818.596-.818 1.712 0 1.092.818 1.662.77.595 2.258.595 1.513 0 2.331-.595.794-.57.794-1.662 0-1.116-.794-1.711-.818-.57-2.331-.57-1.489 0-2.258.57z\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-76.84 -108.715)\"/>\u003c/g>\u003cpath d=\"M102.24 112.112h3.423v3.374h5.134v-3.374h5.904v8.856l-3.994 4.613q1.29 1.638.05 3.448-.198.323-.198.596 0 .322.198.62.52.769.496 2.183 0 1.389-.52 2.182-.174.248-.174.521 0 .348.223.645 1.166 1.761-.05 3.473-.173.297-.173.57t.173.57q.546.82.546 2.283 0 1.439-.595 2.133l4.018 2.01v2.132h1.662v7.194H86.092v-7.169h1.687v-2.133l3.993-2.034q-.595-.694-.595-2.133t.546-2.257q.198-.273.198-.57 0-.249-.198-.571-1.216-1.737-.025-3.473.223-.397.223-.645t-.174-.546q-.545-.793-.57-2.182 0-1.414.52-2.183.224-.298.224-.62 0-.273-.198-.57-1.265-1.812.05-3.474l-3.994-4.588v-8.856h5.903v3.349l5.11.025v-3.374zm-9.153 12.254q4.242-.67 9.153-.67 4.986 0 9.227.67l1.439-1.81q-5.06-.894-10.666-.894-5.656 0-10.691.893zm-5.234 26.293v3.795h28.749v-3.795zm14.387-5.06q-5.16 0-9.352.347l-3.348 1.786v1.24h25.4v-1.24l-1.687-.893q-.843-.446-1.662-.893-4.465-.347-9.351-.347m12.7-31.8h-2.555v3.473h-8.483v-3.448h-3.349v3.448h-8.458v-3.473H89.54v6.301q3.175-.199 6.325-.372 3.175-.174 6.375-.174 6.027 0 12.7.546zm-8.21 11.882q-.82.595-.82 1.686 0 1.092.82 1.687.768.595 2.282.595 1.513 0 2.306-.595.794-.595.794-1.687 0-1.091-.794-1.686-.793-.57-2.306-.57-1.514 0-2.283.57zm-6.673 0q-.769.595-.769 1.686 0 1.092.769 1.687.744.595 2.158.595 1.439 0 2.208-.595.744-.595.744-1.687 0-1.091-.744-1.686-.77-.57-2.208-.57-1.414 0-2.158.57m-6.896 0q-.818.595-.818 1.686 0 1.092.818 1.687.77.595 2.258.595 1.513 0 2.331-.595.794-.595.794-1.687 0-1.091-.794-1.686-.818-.57-2.331-.57-1.489 0-2.258.57m16.67 5.035q-.299.595-.299 1.712 0 1.09.298 1.661.273.596.868.596t.893-.596q.298-.57.298-1.661 0-1.117-.298-1.712-.297-.546-.893-.546t-.868.546zm-6.35 0q-.745.595-.745 1.712 0 1.09.744 1.661.744.596 2.133.596 1.414 0 2.158-.596.744-.57.744-1.661 0-1.117-.744-1.712-.744-.57-2.158-.57-1.389 0-2.133.57zm-6.773 0q-.744.595-.744 1.712 0 1.09.744 1.661.72.596 2.134.596 1.413 0 2.158-.596.719-.57.719-1.661 0-1.117-.72-1.712-.744-.57-2.157-.57-1.414 0-2.134.57m-3.82 0q-.297.595-.297 1.712 0 1.09.297 1.661.298.596.869.596.595 0 .893-.596.297-.57.297-1.661 0-1.117-.297-1.712-.298-.546-.893-.546-.57 0-.869.546m16.942 10.195q-.298.57-.298 1.686 0 1.117.298 1.687.273.57.868.57t.893-.57.298-1.687q0-1.116-.298-1.686-.297-.546-.893-.546t-.868.546m-16.942 0q-.297.57-.297 1.686 0 1.117.297 1.687.298.57.869.57.595 0 .893-.57.297-.57.297-1.687 0-1.116-.297-1.686-.298-.546-.893-.546-.57 0-.869.546m3.82 0q-.744.595-.744 1.786 0 1.19.744 1.587.695.397 2.183.397 1.513 0 2.109-.397.57-.397.645-1.587.074-1.19-.645-1.786-.745-.57-2.158-.57-1.414 0-2.134.57m6.772 0q-.744.595-.744 1.786 0 1.19.744 1.587.72.397 2.133.397 1.439 0 2.158-.397.695-.397.72-1.587.024-1.19-.72-1.786-.744-.57-2.158-.57-1.389 0-2.133.57m3.25-5.06q-.82.595-.82 1.711 0 1.092.82 1.662.768.595 2.282.595 1.513 0 2.306-.595.794-.57.794-1.662 0-1.116-.794-1.711-.793-.57-2.306-.57-1.514 0-2.283.57zm-6.673 0q-.769.595-.769 1.711 0 1.092.769 1.662.744.595 2.158.595 1.439 0 2.208-.595.744-.57.744-1.662 0-1.116-.744-1.711-.77-.57-2.208-.57-1.414 0-2.158.57m-6.896 0q-.818.595-.818 1.711 0 1.092.818 1.662.77.595 2.258.595 1.513 0 2.331-.595.794-.57.794-1.662 0-1.116-.794-1.711-.818-.57-2.331-.57-1.489 0-2.258.57\" aria-label=\"r\" style=\"font-feature-settings:normal;font-variant-caps:normal;font-variant-ligatures:normal;font-variant-numeric:normal\" transform=\"translate(-76.84 -108.715)\"/>\u003c/svg>", "maestro/bB": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 1.5 50 50\">\u003cdefs>\u003cfilter id=\"d\" width=\"1.16\" height=\"1.07\" x=\"-.08\" y=\"-.03\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".41\"/>\u003c/filter>\u003cfilter id=\"e\" width=\"1.3\" height=\"1.17\" x=\"-.15\" y=\"-.08\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".62\"/>\u003c/filter>\u003cfilter id=\"h\" width=\"1.22\" height=\"1.44\" x=\"-.11\" y=\"-.22\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".42\"/>\u003c/filter>\u003cfilter id=\"i\" width=\"1.29\" height=\"1.58\" x=\"-.14\" y=\"-.29\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".35\"/>\u003c/filter>\u003cfilter id=\"j\" width=\"1.39\" height=\"1.15\" x=\"-.2\" y=\"-.07\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".12\"/>\u003c/filter>\u003cfilter id=\"k\" width=\"1.43\" height=\"1.35\" x=\"-.21\" y=\"-.17\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".27\"/>\u003c/filter>\u003clinearGradient xlink:href=\"#a\" id=\"b\" x1=\"14.56\" x2=\"35.92\" y1=\"25.93\" y2=\"25.93\" gradientTransform=\"matrix(1.0739 0 0 1.0269 -2.26 -.38)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"a\" x1=\"9.24\" x2=\"40.76\" y1=\"27.27\" y2=\"27.27\" gradientTransform=\"matrix(1.0155 0 0 1.0103 -.39 .48)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#737373\"/>\u003cstop offset=\"1\" stop-color=\"#303030\"/>\u003c/linearGradient>\u003clinearGradient xlink:href=\"#a\" id=\"c\" x1=\"21.35\" x2=\"29.14\" y1=\"10.31\" y2=\"10.31\" gradientTransform=\"matrix(.83475 0 0 .90883 3.75 1.1)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"f\" x1=\"5.61\" x2=\"25.92\" y1=\"42.3\" y2=\"42.3\" gradientTransform=\"matrix(1.0856 0 0 .94062 -2.56 2.94)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"g\" x1=\"24.85\" x2=\"45.16\" y1=\"42.3\" y2=\"42.3\" gradientTransform=\"matrix(1.0856 0 0 .94062 -2.56 2.94)\" gradientUnits=\"userSpaceOnUse\"/>\u003c/defs>\u003cpath fill=\"url(#b)\" stroke=\"#000\" stroke-linecap=\"round\" d=\"m31.02 32.27 4.72-5.95-10.19-12.97h-.7v-.01h-.71L13.95 26.3l4.73 5.95-1.55 4.86c-.03.39 3.1 2.04 7.72 2.04s7.74-1.65 7.71-2.04z\"/>\u003cpath fill=\"url(#c)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M24.83 7.7c-1.55 0-2.81 1.24-2.81 2.77s1.26 2.76 2.8 2.76 2.81-1.24 2.81-2.77a2.79 2.79 0 0 0-2.8-2.76\"/>\u003cpath fill=\"none\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M22.1 24.66h5.5m-2.75-2.75v5.5\"/>\u003cpath d=\"M-549.75-422.16c3.41 1.81.5 4.93-1.53 5.2.47.2.98.32 1.53.32 5.53-1.76 1.32-5.65 0-5.52m-.69 5.52c3.1 4.11 5.85 8.46 8.73 12.7l-4.81 5.2 1.09 4.43 3 .86-1.35-4.67 4.57-5.81-9.86-12.7h-.68v-.01z\" filter=\"url(#d)\" opacity=\".2\" style=\"mix-blend-mode:normal\" transform=\"matrix(1.0334 0 0 1.0218 592.95 439.08)\"/>\u003cpath d=\"M26.07 35.62c-3.08.01-6.4.5-8.37 1.77 2.19 1.5 5.8 1.82 8.89 1.77-7.14-1.45 2.03-2.97 4.84-3a25.13 25.13 0 0 0-5.36-.54\" opacity=\".15\"/>\u003cpath fill=\"none\" stroke=\"#000\" d=\"M17.13 37.12s1.93-1.56 7.72-1.56 7.71 1.56 7.71 1.56m-13.88-4.86s1.86-1.02 6.17-1.03c4.31 0 6.18 1.03 6.18 1.03\"/>\u003cpath fill=\"#fff\" d=\"m18.87 31.58-4.17-5.26 9.74-12.43-8.08 12.38z\" filter=\"url(#e)\" opacity=\".3\"/>\u003cpath d=\"M25 39.16c-5.62 0-7.3-1.77-7.3-1.77s1.68-1.77 7.3-1.77 7.3 1.77 7.3 1.77-1.68 1.77-7.3 1.77\" opacity=\".2\"/>\u003cpath fill=\"url(#f)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M22.65 39.16c-5.2 6.25-11.79-2.92-18.53 3.48l1.96 3.66C10.48 40.62 25 51.5 25 39.16z\"/>\u003cpath fill=\"url(#g)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M27.35 39.16c5.2 6.25 11.79-2.92 18.53 3.48l-1.97 3.66C39.51 40.62 25 51.5 25 39.16z\"/>\u003cpath fill=\"#fff\" d=\"m4.83 42.73 1.4 2.6-.34-2.34c3.12-2.39 5.96-1.62 8.04-1.6 0 0-5.85-1.95-9.1 1.35z\" filter=\"url(#h)\" opacity=\".3\"/>\u003cpath fill=\"#fff\" d=\"m45.24 42.77-.49.89c-1.9-2.33-3.74-2.76-5.32-2.76 0 0 3.02-.72 5.81 1.87\" filter=\"url(#i)\" opacity=\".2\"/>\u003cpath fill=\"#fff\" d=\"M23.67 12.37c-.25.06-2.6-2.42.42-3.98-.09 0-1.76 2.14-.42 3.98\" filter=\"url(#j)\" opacity=\".2\"/>\u003cpath fill=\"#fff\" d=\"m603.76-67.57 1.05-3.3s.37-.26 1.45-.44c0 0-.74 2.23.51 3.04-2.15.34-2.53.56-3.01.7\" filter=\"url(#k)\" opacity=\".1\" transform=\"matrix(1.0007 0 0 .98931 -586.04 102.79)\"/>\u003c/svg>", "maestro/bK": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 1.5 50 50\">\u003cdefs>\u003cfilter id=\"e\" width=\"1.17\" height=\"1.07\" x=\"-.09\" y=\"-.03\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".39\"/>\u003c/filter>\u003cfilter id=\"g\" width=\"1.21\" height=\"1.06\" x=\"-.1\" y=\"-.03\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".17\"/>\u003c/filter>\u003cfilter id=\"h\" width=\"1.12\" height=\"1.08\" x=\"-.06\" y=\"-.04\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".26\"/>\u003c/filter>\u003cfilter id=\"i\" width=\"1.25\" height=\"1.19\" x=\"-.13\" y=\"-.09\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".51\"/>\u003c/filter>\u003cfilter id=\"j\" width=\"1.36\" height=\"1.15\" x=\"-.18\" y=\"-.08\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".27\"/>\u003c/filter>\u003cfilter id=\"k\" width=\"1.21\" height=\"1.22\" x=\"-.11\" y=\"-.11\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".39\"/>\u003c/filter>\u003cfilter id=\"l\" width=\"1.46\" height=\"1.33\" x=\"-.23\" y=\"-.17\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".34\"/>\u003c/filter>\u003cfilter id=\"m\" width=\"1.45\" height=\"1.33\" x=\"-.23\" y=\"-.17\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".3\"/>\u003c/filter>\u003clinearGradient id=\"a\" x1=\"9.24\" x2=\"40.76\" y1=\"27.27\" y2=\"27.27\" gradientTransform=\"matrix(1.0155 0 0 1.0103 -.39 .48)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#737373\"/>\u003cstop offset=\"1\" stop-color=\"#303030\"/>\u003c/linearGradient>\u003clinearGradient xlink:href=\"#a\" id=\"b\" x1=\"-505.97\" x2=\"-484.22\" y1=\"-408.5\" y2=\"-408.5\" gradientTransform=\"matrix(1.0113 0 0 1.0008 536.22 433.79)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"c\" x1=\"-520.15\" x2=\"-490.84\" y1=\"-394.44\" y2=\"-394.44\" gradientTransform=\"matrix(1.0113 0 0 1.0008 536.22 433.79)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"d\" x1=\"-526.74\" x2=\"-504.98\" y1=\"-408.5\" y2=\"-408.5\" gradientTransform=\"matrix(1.0113 0 0 1.0008 536.22 433.79)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"f\" x1=\"-510.08\" x2=\"-500.85\" y1=\"-412.72\" y2=\"-412.72\" gradientTransform=\"matrix(1.0113 0 0 1.0008 536.22 433.79)\" gradientUnits=\"userSpaceOnUse\"/>\u003c/defs>\u003cpath fill=\"url(#b)\" stroke=\"#000\" d=\"M29.13 18.8c6.39-5.75 17.55-2.61 16.85 6.8-.68 6.17-7.01 8.35-7.01 8.35s-3.83-2.23-13.94-2.23l-.01-3.99z\"/>\u003cpath fill=\"url(#c)\" stroke=\"#000\" d=\"m37.94 38.83 1.3 5.28S35.48 46.34 25 46.34 10.75 44.1 10.75 44.1l1.3-5.28-.99-4.88s3.65-2.23 13.94-2.23c10.3 0 13.94 2.23 13.94 2.23z\"/>\u003cpath fill=\"none\" stroke=\"#000\" d=\"M10.75 44.1s3.78-2.22 14.25-2.22 14.25 2.23 14.25 2.23m-27.2-5.28s3.4-2.23 12.99-2.23S38 38.83 38 38.83\"/>\u003cpath fill=\"url(#d)\" stroke=\"#000\" d=\"M20.9 18.8c-6.39-5.75-17.54-2.61-16.85 6.8.68 6.17 7.01 8.35 7.01 8.35S14.9 31.72 25 31.72l.02-3.99z\"/>\u003cpath fill=\"#59917a\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M21.65 9.91h6.73m-3.36-3.58v7.98\"/>\u003cpath d=\"M-494.08-417.53a11.67 11.67 0 0 0-1.73.15c9.09-.23 13.44 11.95 1.4 16.48l-1.28 4.96 1.53 5.48 2.96 1.1-1.5-5.46 1-5.21s6.27-1.78 6.93-7.82c.5-4.62-2.55-9.73-9.31-9.68\" filter=\"url(#e)\" opacity=\".2\" style=\"mix-blend-mode:normal\" transform=\"matrix(1.0113 0 0 1.0008 536.22 433.79)\"/>\u003cpath fill=\"url(#f)\" stroke=\"#000\" stroke-linejoin=\"round\" d=\"m20.9 18.8 4.13 8.65 4.13-8.66s.7-4.77-4.13-4.77-4.13 4.77-4.13 4.77z\"/>\u003cpath d=\"M-505.48-419.2c4.76.97.87 10.52.02 13.19.02.02 3.07-5.4 4.02-8.92.09-4.5-3.87-4.39-4.04-4.27\" filter=\"url(#g)\" opacity=\".2\" style=\"mix-blend-mode:normal\" transform=\"matrix(1.0113 0 0 1.0008 536.22 433.79)\"/>\u003cpath d=\"M-505.49-402.26v-.07l.01-3.4s-2.68-6.9-4.05-8.91c-1.33-1.97-3.78-2.93-6.56-2.79 3.97 1.77 8.93 10.03 10.6 15.17\" filter=\"url(#h)\" opacity=\".2\" style=\"mix-blend-mode:normal\" transform=\"matrix(1.0113 0 0 1.0008 536.22 433.79)\"/>\u003cpath fill=\"#fff\" d=\"M6.31 29.53a8.15 8.15 0 0 1-1.44-6.64c1.43-7.07 9.46-6.3 9.46-6.3-11.6 3.47-7.88 12.97-8.02 12.94\" filter=\"url(#i)\" opacity=\".3\"/>\u003cpath fill=\"#fff\" d=\"m23.57 23.02-2.11-4.4s-.7-4.12 3.54-4.05c-4.22 1.33-1.43 8.45-1.43 8.45\" filter=\"url(#j)\" opacity=\".25\"/>\u003cpath fill=\"#fff\" d=\"m27.03 24.96 2.75-5.93s2.44-2.22 6.11-2.57c-3.94 1.03-6.33 4.87-8.86 8.5\" filter=\"url(#k)\" opacity=\".2\"/>\u003cpath d=\"M25.32 41.92c-10.31 0-14.57 2.19-14.57 2.19s4.26 2.18 14.57 2.18h.02c-15.44-2 7.31-3.8 8.28-3.81a57.55 57.55 0 0 0-8.3-.55z\" opacity=\".15\"/>\u003cpath d=\"M25 46.3c-9.24 0-13.74-2.21-13.74-2.21s4.5-2.21 13.74-2.21 13.74 2.2 13.74 2.2S34.24 46.3 25 46.3\" opacity=\".2\"/>\u003cpath fill=\"#fff\" d=\"M12.53 39.17c.85-.45 1.73-.64 2.6-.96-.6.84-.64 2.72-.37 4.06 0 0-.89.12-3.23.9z\" filter=\"url(#l)\" opacity=\".1\"/>\u003cpath fill=\"#fff\" d=\"M12.46 38.02s.3-.29 2.42-.88c-1.59-1.6-1.4-3.44-1.57-3.51-.57.17-1.12.39-1.65.63z\" filter=\"url(#m)\" opacity=\".15\"/>\u003c/svg>", "maestro/bN": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 1.5 50 50\">\u003cdefs>\u003cfilter id=\"c\" width=\"1.128\" height=\"1.077\" x=\"-.064\" y=\"-.038\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".57\"/>\u003c/filter>\u003cfilter id=\"e\" width=\"1.216\" height=\"1.115\" x=\"-.108\" y=\"-.057\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".527\"/>\u003c/filter>\u003cfilter id=\"f\" width=\"1.307\" height=\"1.167\" x=\"-.153\" y=\"-.083\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".612\"/>\u003c/filter>\u003cfilter id=\"g\" width=\"1.469\" height=\"1.834\" x=\"-.234\" y=\"-.417\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".299\"/>\u003c/filter>\u003cfilter id=\"h\" width=\"1.461\" height=\"1.329\" x=\"-.231\" y=\"-.164\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".312\"/>\u003c/filter>\u003cfilter id=\"i\" width=\"1.238\" height=\"1.198\" x=\"-.119\" y=\"-.099\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".467\"/>\u003c/filter>\u003cfilter id=\"j\" width=\"1.358\" height=\"1.415\" x=\"-.179\" y=\"-.207\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".292\"/>\u003c/filter>\u003cfilter id=\"k\" width=\"1.641\" height=\"1.823\" x=\"-.321\" y=\"-.411\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\"1.013\"/>\u003c/filter>\u003cfilter id=\"l\" width=\"1.479\" height=\"1.139\" x=\"-.239\" y=\"-.07\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".279\"/>\u003c/filter>\u003clinearGradient xlink:href=\"#a\" id=\"b\" x1=\"-736.5\" x2=\"-696.5\" y1=\"-367.96\" y2=\"-367.96\" gradientTransform=\"matrix(.99995 0 0 .99606 740.69 393.31)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"a\" x1=\"9.241\" x2=\"40.761\" y1=\"27.266\" y2=\"27.266\" gradientTransform=\"matrix(1.0155 0 0 1.0103 -.389 .482)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#737373\"/>\u003cstop offset=\"1\" stop-color=\"#303030\"/>\u003c/linearGradient>\u003clinearGradient xlink:href=\"#a\" id=\"d\" x1=\"-116.32\" x2=\"-77.199\" y1=\"299.9\" y2=\"299.9\" gradientTransform=\"matrix(1.1045 0 0 1.0827 130.81 -314.94)\" gradientUnits=\"userSpaceOnUse\"/>\u003c/defs>\u003cpath fill=\"url(#b)\" stroke=\"#000\" stroke-dashoffset=\"1.852\" stroke-linecap=\"round\" d=\"M10.393 35.883c2.887 2.407 4.157-.702 5.178-3.053 1.398-3.953 7.128-1.826 8.733-6.795 2.83 11.085-9.865 8.393-9.264 20.26h28.386c1.913-22.102-5.002-37.42-25.957-35.287-2.083-2.176-4.992-3.558-4.992-3.558-1.13 2.085-1.012 4.716.667 5.722.439.4-3.527 2.078-2.996 7.892 0 0-3.192 5.317-5.055 8.811-1.356 2.732 1.074 6.265 4.536 6.59\"/>\u003cpath d=\"M16.859 17.328a.472.472 0 0 0-.053.006c-2.943.479-3.352 3.258-3.352 3.258a.55.55 0 0 0 1.079.218s.172-2.023 2.451-2.393a.549.549 0 0 0-.125-1.089\" color=\"#000\" style=\"font-feature-settings:normal;font-variant-alternates:normal;font-variant-caps:normal;font-variant-east-asian:normal;font-variant-ligatures:normal;font-variant-numeric:normal;font-variant-position:normal;font-variation-settings:normal;inline-size:0;isolation:auto;mix-blend-mode:normal;shape-margin:0;shape-padding:0;text-decoration-color:#000;text-decoration-line:none;text-decoration-style:solid;text-indent:0;text-orientation:mixed;text-transform:none;white-space:normal\"/>\u003cpath d=\"M16.7 19.572a1.117 1.204 69.395 0 1-.943 1.366 1.117 1.204 69.395 0 1-1.401-.825 1.117 1.204 69.395 0 1 .943-1.366 1.117 1.204 69.395 0 1 1.401.825\" paint-order=\"markers fill stroke\"/>\u003cpath d=\"M8.419 29.95a.55.55 0 0 0-.384.16c-.438.436-.669.85-.78 1.172-.11.323-.093.617-.093.617a.55.55 0 0 0 .597.495c.304-.027.715-.248.687-.55 0 0-.014 0 .04-.162.056-.16.184-.42.514-.749.215-.214.028-.609-.188-.823a.552.552 0 0 0-.393-.16\" color=\"#000\" style=\"font-feature-settings:normal;font-variant-alternates:normal;font-variant-caps:normal;font-variant-east-asian:normal;font-variant-ligatures:normal;font-variant-numeric:normal;font-variant-position:normal;font-variation-settings:normal;inline-size:0;isolation:auto;mix-blend-mode:normal;shape-margin:0;shape-padding:0;text-decoration-color:#000;text-decoration-line:none;text-decoration-style:solid;text-indent:0;text-orientation:mixed;text-transform:none;white-space:normal\"/>\u003cpath d=\"M-718.42-382.86c17.099.645 19.298 14.991 17.595 34.473h3.526c1.754-20.341-3.914-34.957-21.01-35.602z\" filter=\"url(#c)\" opacity=\".2\" transform=\"matrix(.99995 0 0 .99606 740.69 393.31)\"/>\u003cpath fill=\"url(#d)\" stroke=\"#000\" stroke-linecap=\"round\" d=\"M17.454 12.38s.652-4.143 3.9-4.848c0 0 2.08 1.085 1.664 5.969\" paint-order=\"markers fill stroke\"/>\u003cpath fill=\"none\" stroke=\"#000\" stroke-linecap=\"round\" d=\"M12.206 33.765c-.306.526-1.452 1.747-2.575 2.701\"/>\u003cpath fill=\"#fff\" d=\"m5.427 30.42 4.195-7.324 1.172-1.892s-.797-4.414 2.719-7.38c0 0 .554-.615.003-1.107-.553-.492-1.936-2.128-.753-4.336-.077-.022.274 4.806 4.353 4.864-3.919 1.25-6.11 4.99-5.15 8.582-.736 1.173-1.458 2.08-2.375 3.208-.82 1.01-1.796 2.196-3.078 3.907-.34.454-.7.944-1.085 1.478z\" filter=\"url(#e)\" opacity=\".3\" style=\"mix-blend-mode:normal\"/>\u003cpath fill=\"#fff\" d=\"M15.757 45.676c-.744-9.435 10.084-8.795 9.438-17.61 1.104 10.971-7.883 9.13-9.438 17.61\" filter=\"url(#f)\" opacity=\".2\"/>\u003cpath fill=\"#fff\" d=\"M-733.97-364.25c-.015.573 1.587-1.887 3.06-.439-.597-1.43-2.217-1.902-3.06.439\" filter=\"url(#g)\" opacity=\".2\" transform=\"matrix(.99995 0 0 .99606 740.69 393.31)\"/>\u003cpath fill=\"#fff\" d=\"M18.027 12.578s.58-3.7 3.249-4.46c-1.554 1.972-1.745 5.155-3.249 4.46\" filter=\"url(#h)\" opacity=\".2\"/>\u003cpath d=\"M-716.03-369.64c.405-1.184.326-3.052-.03-3.612-2.96 8.671-8.246 5.492-9.102 11.347 1.64-3.708 7.813-2.42 9.132-7.735\" filter=\"url(#i)\" opacity=\".2\" transform=\"matrix(.99995 0 0 .99606 740.69 393.31)\"/>\u003cpath fill=\"#fff\" d=\"M-723.87-377.47c-3.217.615-3.405 3.277-3.405 3.277s-.499.21-.49-.328c-.231-.688 1.215-3.475 3.895-2.949\" filter=\"url(#j)\" opacity=\".2\" transform=\"matrix(.99995 0 0 .99606 740.69 393.31)\"/>\u003cpath fill=\"#fff\" d=\"M-723.63-356.13c-6.532-.827-7.581 5.84-7.581 5.84 1.11-2.066 4.294-4.784 7.581-5.84\" filter=\"url(#k)\" opacity=\".1\" transform=\"matrix(.76507 0 0 .92137 575.69 349.88)\"/>\u003cpath fill=\"none\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M24.304 26.035s.399-.909.744-3.487\"/>\u003cpath d=\"M23.987 32.169c.364-.026 5.37-6.215 1.061-9.62l-.51 4.556c.107 1.682.437 3.359-.551 5.064\" filter=\"url(#l)\" opacity=\".2\"/>\u003c/svg>", "maestro/bP": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 1.5 50 50\">\u003cdefs>\u003cfilter id=\"e\" width=\"1.46\" height=\"1.33\" x=\"-.23\" y=\"-.16\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".67\"/>\u003c/filter>\u003cfilter id=\"f\" width=\"1.55\" height=\"1.29\" x=\"-.27\" y=\"-.15\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".49\"/>\u003c/filter>\u003cfilter id=\"g\" width=\"1.61\" height=\"1.59\" x=\"-.3\" y=\"-.3\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".39\"/>\u003c/filter>\u003cfilter id=\"h\" width=\"1.1\" height=\"1.09\" x=\"-.05\" y=\"-.05\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".34\"/>\u003c/filter>\u003cfilter id=\"i\" width=\"1.15\" height=\"1.07\" x=\"-.07\" y=\"-.04\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".27\"/>\u003c/filter>\u003clinearGradient xlink:href=\"#a\" id=\"b\" x1=\"779.03\" x2=\"794.63\" y1=\"54.45\" y2=\"54.45\" gradientTransform=\"matrix(.98131 0 0 .97235 -747.13 -34.82)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"a\" x1=\"9.24\" x2=\"40.76\" y1=\"27.27\" y2=\"27.27\" gradientTransform=\"matrix(1.0155 0 0 1.0103 -.39 .48)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#737373\"/>\u003cstop offset=\"1\" stop-color=\"#303030\"/>\u003c/linearGradient>\u003clinearGradient xlink:href=\"#a\" id=\"c\" x1=\"777.73\" x2=\"795.93\" y1=\"63.42\" y2=\"63.42\" gradientTransform=\"matrix(.98131 0 0 .97235 -747.13 -34.82)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"d\" x1=\"772.83\" x2=\"800.83\" y1=\"74.58\" y2=\"74.58\" gradientTransform=\"matrix(.98131 0 0 .97235 -747.13 -34.82)\" gradientUnits=\"userSpaceOnUse\"/>\u003c/defs>\u003cellipse cx=\"25\" cy=\"18.13\" fill=\"url(#b)\" stroke=\"#000\" stroke-linejoin=\"round\" paint-order=\"markers fill stroke\" rx=\"7.16\" ry=\"6.83\"/>\u003cpath fill=\"url(#c)\" stroke=\"#000\" d=\"M25 24.6c-5.23.04-7.99-.03-8.4 4.5h16.8c-.42-4.53-3.17-4.46-8.4-4.5z\"/>\u003cpath fill=\"url(#d)\" stroke=\"#000\" d=\"M20.48 29.1c.5 6.8-9.3 8-8.7 17.2h26.44c.6-9.2-9.2-10.4-8.7-17.2H25z\"/>\u003cpath fill=\"#fff\" d=\"M19.88 21.63c-.52.22-4.58-7.63 4.87-9.77.72-.12 1.25.64 0 1.04 0 0-7.73 3.34-4.87 8.73\" filter=\"url(#e)\" opacity=\".25\"/>\u003cpath fill=\"#fff\" d=\"M12.5 45.7c-.32-1.24-.2-3.97 3.52-8-.37 2.43-3.07 5.39-.9 8.02z\" filter=\"url(#f)\" opacity=\".2\"/>\u003cpath fill=\"#fff\" d=\"M17.28 28.56s-.02-2.9 3.1-3.15c-1.07 1.22-1.45 1.91-.93 3.18z\" filter=\"url(#g)\" opacity=\".2\"/>\u003cpath d=\"M275.09-101.12c.23 6.04 18.73 9.31 16.55 17.68 1.29-7.88-9.28-10.09-8.87-17.68z\" filter=\"url(#h)\" opacity=\".15\" style=\"mix-blend-mode:normal\" transform=\"matrix(.98092 0 0 .9722 -247.86 127.42)\"/>\u003cpath d=\"M278.37-118.34c4.97.66 6.6 10.5 1.92 13.45 0 0 3.4.52 3.97 2.7.17.65.47 2.17.47 2.17h2.2s-.2-1.54-.47-2.16c-.9-2.04-4.69-2.77-4.69-2.77 1.87-1.18 3.9-4.25 3.9-6.36.39-4.55-5.5-7.55-7.3-7.03\" filter=\"url(#i)\" opacity=\".2\" style=\"mix-blend-mode:normal\" transform=\"matrix(.98092 0 0 .9722 -248.05 126.34)\"/>\u003c/svg>", "maestro/bQ": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 1.5 50 50\">\u003cdefs>\u003cfilter id=\"d\" width=\"1.19\" height=\"1.06\" x=\"-.1\" y=\"-.03\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".39\"/>\u003c/filter>\u003cfilter id=\"i\" width=\"1.21\" height=\"1.06\" x=\"-.1\" y=\"-.03\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".22\"/>\u003c/filter>\u003cfilter id=\"j\" width=\"1.4\" height=\"1.05\" x=\"-.2\" y=\"-.03\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".2\"/>\u003c/filter>\u003cfilter id=\"k\" width=\"1.33\" height=\"1.06\" x=\"-.16\" y=\"-.03\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".21\"/>\u003c/filter>\u003cfilter id=\"l\" width=\"1.17\" height=\"1.07\" x=\"-.08\" y=\"-.03\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".23\"/>\u003c/filter>\u003cfilter id=\"m\" width=\"1.12\" height=\"1.08\" x=\"-.06\" y=\"-.04\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".24\"/>\u003c/filter>\u003cfilter id=\"n\" width=\"1.33\" height=\"1.16\" x=\"-.16\" y=\"-.08\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".14\"/>\u003c/filter>\u003cfilter id=\"o\" width=\"1.33\" height=\"1.16\" x=\"-.16\" y=\"-.08\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".14\"/>\u003c/filter>\u003cfilter id=\"p\" width=\"1.33\" height=\"1.16\" x=\"-.17\" y=\"-.08\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".14\"/>\u003c/filter>\u003cfilter id=\"q\" width=\"1.33\" height=\"1.16\" x=\"-.17\" y=\"-.08\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".14\"/>\u003c/filter>\u003cfilter id=\"r\" width=\"1.33\" height=\"1.16\" x=\"-.17\" y=\"-.08\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".14\"/>\u003c/filter>\u003cfilter id=\"s\" width=\"1.46\" height=\"1.33\" x=\"-.23\" y=\"-.17\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".34\"/>\u003c/filter>\u003cfilter id=\"t\" width=\"1.39\" height=\"1.38\" x=\"-.19\" y=\"-.19\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".4\"/>\u003c/filter>\u003clinearGradient xlink:href=\"#a\" id=\"b\" x1=\"-25.02\" x2=\"14.08\" y1=\"-249.82\" y2=\"-249.82\" gradientTransform=\"matrix(.99988 0 0 .97754 30.45 272.6)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"a\" x1=\"9.24\" x2=\"40.76\" y1=\"27.27\" y2=\"27.27\" gradientTransform=\"matrix(1.0155 0 0 1.0103 -.39 .48)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#737373\"/>\u003cstop offset=\"1\" stop-color=\"#303030\"/>\u003c/linearGradient>\u003clinearGradient xlink:href=\"#a\" id=\"c\" x1=\"-27.91\" x2=\"-21.13\" y1=\"-264.3\" y2=\"-264.3\" gradientTransform=\"matrix(.99988 0 0 .97754 29.93 272.6)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"e\" x1=\"-18.93\" x2=\"-12.15\" y1=\"-267.53\" y2=\"-267.53\" gradientTransform=\"matrix(.99988 0 0 .97754 30.45 272.6)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"f\" x1=\"-8.86\" x2=\"-2.08\" y1=\"-268.55\" y2=\"-268.55\" gradientTransform=\"matrix(.99988 0 0 .97754 30.45 272.6)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"g\" x1=\"1.21\" x2=\"8\" y1=\"-267.53\" y2=\"-267.53\" gradientTransform=\"matrix(.99988 0 0 .97754 30.45 272.6)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"h\" x1=\"10.2\" x2=\"16.98\" y1=\"-264.3\" y2=\"-264.3\" gradientTransform=\"matrix(.99988 0 0 .97754 30.98 272.6)\" gradientUnits=\"userSpaceOnUse\"/>\u003c/defs>\u003cpath fill=\"url(#b)\" stroke=\"#000\" stroke-linecap=\"round\" d=\"m37.16 38.87 3.17-4.8 4.24-19.83-9.66 14.8.15-17.44-6.9 16.4-3.17-17.93L21.82 28l-6.9-16.41.14 17.44-9.65-14.8 4.24 19.82 3.36 4.81-1.41 5.39S16 46.3 25 46.3s13.39-2.04 13.39-2.04z\"/>\u003cpath fill=\"none\" stroke=\"#000\" stroke-linecap=\"round\" d=\"M9.75 34.06c1.34.18 1.64-.35 2.05-1.9 0 0 2.5 1.34 3.77 1.06 1.36-.3 2.47-2.17 2.47-2.17s2.11 1.56 3.38 1.45c1.47-.12 3.5-1.98 3.5-1.98s2.03 1.86 3.5 1.98c1.27.1 3.39-1.45 3.39-1.45s1.1 1.87 2.47 2.17c1.27.28 3.76-1.06 3.76-1.06.41 1.55.84 2.09 2.19 1.9\"/>\u003cellipse cx=\"5.41\" cy=\"14.24\" fill=\"url(#c)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" rx=\"2.89\" ry=\"2.8\"/>\u003cpath d=\"M13.56-262.78c-1.2 4.73-4.7 13.53-6.05 18.22l-3.74 4.82 1.08 4.99 3.08 1.16-1.23-5.51 2.97-4.68z\" filter=\"url(#d)\" opacity=\".2\" style=\"mix-blend-mode:normal\" transform=\"matrix(.99988 0 0 .97754 30.45 272.6)\"/>\u003cpath d=\"M24.5 41.69c-4.84 0-9.67.86-12.9 2.57 3.23 1.71 8.07 1.75 12.91 1.75-11.92-1.88 1.96-3.7 6.74-3.73-2.13-.4-4.44-.59-6.75-.59\" opacity=\".15\"/>\u003cpath fill=\"none\" stroke=\"#000\" d=\"M11.6 44.26S16 42.12 25 42.12s13.39 2.14 13.39 2.14m-25.53-5.39s3.66-2.04 12.15-2.04 12.15 2.04 12.15 2.04\"/>\u003cellipse cx=\"14.92\" cy=\"11.08\" fill=\"url(#e)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" rx=\"2.89\" ry=\"2.8\"/>\u003cellipse cx=\"24.99\" cy=\"10.08\" fill=\"url(#f)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" rx=\"2.89\" ry=\"2.8\"/>\u003cellipse cx=\"35.06\" cy=\"11.08\" fill=\"url(#g)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" rx=\"2.89\" ry=\"2.8\"/>\u003cellipse cx=\"44.57\" cy=\"14.24\" fill=\"url(#h)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" rx=\"2.89\" ry=\"2.8\"/>\u003cpath fill=\"#fff\" d=\"m6.39 16.87 3.73 16.64s.8.06 1.27-2.3z\" filter=\"url(#i)\" opacity=\".3\"/>\u003cpath fill=\"#fff\" d=\"m15.52 14.5 2.34 15.17c-.62 1.08-1.47 2-2.16 2.17z\" filter=\"url(#j)\" opacity=\".25\"/>\u003cpath fill=\"#fff\" d=\"M21.99 31.03 25 13.42l-.14 15.75c-1.06.92-2.15 1.86-2.88 1.86z\" filter=\"url(#k)\" opacity=\".2\"/>\u003cpath fill=\"#fff\" d=\"m34.46 14.6-6.78 16.2c.02-.1.47 1.4 3.83-1.25z\" filter=\"url(#l)\" opacity=\".15\"/>\u003cpath fill=\"#fff\" d=\"m33.92 31.8 9.22-14.32-5.6 13.35s-3.15 1.73-3.62.98z\" filter=\"url(#m)\" opacity=\".1\"/>\u003cpath fill=\"#fff\" d=\"M4.18 16.16s-3.01-2.7.94-4.17c.09.01-1.83 2.15-.94 4.17\" filter=\"url(#n)\" opacity=\".25\"/>\u003cpath fill=\"#fff\" d=\"M13.83 13.03s-3.02-2.7.93-4.17c.1 0-1.8 2.06-.93 4.17\" filter=\"url(#o)\" opacity=\".2\"/>\u003cpath fill=\"#fff\" d=\"M23.85 12s-3.02-2.69.93-4.16c.06 0-1.92 2.09-.93 4.17z\" filter=\"url(#p)\" opacity=\".2\"/>\u003cpath fill=\"#fff\" d=\"M33.94 13s-3.02-2.7.93-4.18c.04 0-1.92 2.1-.93 4.17z\" filter=\"url(#q)\" opacity=\".15\"/>\u003cpath fill=\"#fff\" d=\"M43.43 16.15s-3.02-2.7.93-4.17c.05.02-1.88 2.19-.93 4.17\" filter=\"url(#r)\" opacity=\".1\"/>\u003cpath d=\"M25 46.4c-9.01 0-13.4-2.14-13.4-2.14S16 42.12 25 42.12s13.38 2.14 13.38 2.14S34 46.4 25 46.4M6.77 12.41c.08.03 2.32 1.75-.15 3.87-.07-.13 1.17-2 .15-3.87m9.57-3.16c.08.02 2.31 1.75-.15 3.86-.08-.12 1.16-2 .15-3.86m10.09-.97c.08.02 2.3 1.75-.15 3.86-.08-.12 1.16-2 .14-3.86zm10.09.99c.07.03 2.3 1.75-.15 3.86-.08-.12 1.16-2 .14-3.86zm9.54 3.3c.08.02 2.31 1.74-.15 3.86-.07-.13 1.16-2 .15-3.87z\" opacity=\".2\"/>\u003cpath fill=\"#fff\" d=\"M13.51 39.22c.85-.45 1.7-.66 2.57-.87-.58.83-.61 2.63-.33 3.97 0 0-.9.13-3.23.9z\" filter=\"url(#s)\" opacity=\".1\"/>\u003cpath fill=\"#fff\" d=\"M13.15 38.08c.1-.01.33-.29 2.59-.95a18.02 18.02 0 0 1-3.55-4.07c-.33.91-.78 1.51-1.42 1.58z\" filter=\"url(#t)\" opacity=\".15\"/>\u003c/svg>", "maestro/bR": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 1.5 50 50\">\u003cdefs>\u003cfilter id=\"b\" width=\"1.223\" height=\"1.061\" x=\"-.112\" y=\"-.03\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".463\"/>\u003c/filter>\u003cfilter id=\"c\" width=\"1.255\" height=\"1.187\" x=\"-.127\" y=\"-.094\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".264\"/>\u003c/filter>\u003cfilter id=\"d\" width=\"1.296\" height=\"1.17\" x=\"-.148\" y=\"-.085\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".373\"/>\u003c/filter>\u003cfilter id=\"e\" width=\"1.171\" height=\"1.294\" x=\"-.085\" y=\"-.147\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".173\"/>\u003c/filter>\u003cfilter id=\"f\" width=\"1.277\" height=\"1.177\" x=\"-.139\" y=\"-.088\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".119\"/>\u003c/filter>\u003cfilter id=\"g\" width=\"1.164\" height=\"1.315\" x=\"-.082\" y=\"-.158\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".24\"/>\u003c/filter>\u003cfilter id=\"h\" width=\"1.195\" height=\"1.242\" x=\"-.097\" y=\"-.121\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".123\"/>\u003c/filter>\u003cfilter id=\"i\" width=\"1.195\" height=\"1.242\" x=\"-.097\" y=\"-.121\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".123\"/>\u003c/filter>\u003clinearGradient id=\"a\" x1=\"9.005\" x2=\"40.995\" y1=\"26.762\" y2=\"26.762\" gradientTransform=\"translate(0 1.029)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#737373\"/>\u003cstop offset=\"1\" stop-color=\"#303030\"/>\u003c/linearGradient>\u003clinearGradient id=\"j\" x1=\"-36.133\" x2=\"-9.938\" y1=\"-313.97\" y2=\"-313.97\" gradientTransform=\"matrix(-1 0 0 1 1.964 333.28)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\"/>\u003cstop offset=\"1\" stop-opacity=\"0\"/>\u003c/linearGradient>\u003c/defs>\u003cpath fill=\"url(#a)\" stroke=\"#000\" stroke-linecap=\"round\" d=\"M12.973 41.57h24.121m-24.127-4.371h24.066m-20.061-4.052H33.03M17.062 21.53h15.879m-21.038-4.432h26.196m-26.196-7.81v7.81l5.158 4.433-.09 11.618-4.003 4.051v4.371H9.505v4.726h30.99V41.57h-3.462V37.2l-4.004-4.052-.09-11.618 5.159-4.433v-7.81h-5.593v3.347h-4.613V9.286h-5.783v3.348h-4.613V9.286z\"/>\u003cpath d=\"M46.199-268.38v7.725l-5.02 4.386.089 11.489 4.413 4.006v4.323h2.829v4.673h2.632v-4.673h-3.358v-4.322L43.9-244.78l-.088-11.492 5.002-4.383v-7.725z\" filter=\"url(#b)\" opacity=\".2\" style=\"mix-blend-mode:normal\" transform=\"matrix(1.031 0 0 1.0112 -12.232 280.67)\"/>\u003cpath fill=\"#fff\" d=\"m12.466 16.525-.041-6.675 3.328-.095-1.997.711v5.356l4.704.667z\" filter=\"url(#c)\" opacity=\".25\" style=\"mix-blend-mode:normal\"/>\u003cpath fill=\"#fff\" d=\"M17.596 22.031h7.58l-6.467 1v8.598l-1.161.922z\" filter=\"url(#d)\" opacity=\".25\" style=\"mix-blend-mode:normal\"/>\u003cpath fill=\"#fff\" d=\"m14.358 36.582 2.86-2.83h1.479l-2.4 2.83z\" filter=\"url(#e)\" opacity=\".15\" style=\"mix-blend-mode:normal\"/>\u003cpath fill=\"#fff\" d=\"m13.518 37.794.005 3.214h1.524l-.003-3.225z\" filter=\"url(#f)\" opacity=\".1\" style=\"mix-blend-mode:normal\"/>\u003cpath fill=\"#fff\" d=\"M10.067 42.104h1.015v2.66l3.872.987h-4.887z\" filter=\"url(#g)\" opacity=\".15\" style=\"mix-blend-mode:normal\"/>\u003cpath fill=\"#fff\" d=\"m22.651 9.794-.017 2.433c.658-1.23 1.363-2.176 3.026-2.424z\" filter=\"url(#h)\" opacity=\".15\" style=\"mix-blend-mode:normal\"/>\u003cpath fill=\"#fff\" d=\"m33.051 9.807-.017 2.433c.388-1.52 1.111-2.39 3.026-2.425z\" filter=\"url(#i)\" opacity=\".1\" style=\"mix-blend-mode:normal\"/>\u003cpath fill=\"url(#j)\" d=\"M38.098 17.097H11.903l5.16 4.433H32.94z\" opacity=\".2\"/>\u003c/svg>", "maestro/wB": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 1.5 50 50\">\u003cdefs>\u003clinearGradient id=\"a\" x1=\"9.241\" x2=\"40.761\" y1=\"27.266\" y2=\"27.266\" gradientTransform=\"matrix(.98495 0 0 .98605 .376 .641)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#ece9df\"/>\u003cstop offset=\"1\" stop-color=\"#f4e0c8\"/>\u003c/linearGradient>\u003clinearGradient xlink:href=\"#a\" id=\"b\" x1=\"14.558\" x2=\"35.921\" y1=\"25.93\" y2=\"25.93\" gradientTransform=\"matrix(1.0739 0 0 1.0269 -2.26 -.38)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"c\" x1=\"21.347\" x2=\"29.141\" y1=\"10.312\" y2=\"10.312\" gradientTransform=\"matrix(.83475 0 0 .90883 3.752 1.094)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"e\" x1=\"5.612\" x2=\"25.919\" y1=\"42.295\" y2=\"42.295\" gradientTransform=\"matrix(1.0856 0 0 .94062 -2.716 2.942)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"f\" x1=\"24.848\" x2=\"45.155\" y1=\"42.295\" y2=\"42.295\" gradientTransform=\"matrix(1.0856 0 0 .94062 -2.716 2.942)\" gradientUnits=\"userSpaceOnUse\"/>\u003cfilter id=\"g\" width=\"1\" height=\"1\" x=\"0\" y=\"0\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur/>\u003c/filter>\u003cfilter id=\"d\" width=\"1.162\" height=\"1.068\" x=\"-.081\" y=\"-.034\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".407\"/>\u003c/filter>\u003c/defs>\u003cpath fill=\"url(#b)\" stroke=\"#000\" stroke-linecap=\"round\" d=\"m31.016 32.267 4.726-5.943-10.19-12.975h-.7v-.01h-.712L13.95 26.312l4.726 5.943-1.543 4.867c-.03.386 3.095 2.034 7.713 2.034s7.745-1.648 7.714-2.034z\"/>\u003cpath fill=\"url(#c)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M24.826 7.698c-1.55 0-2.807 1.239-2.807 2.767s1.257 2.767 2.807 2.767 2.805-1.239 2.805-2.767-1.255-2.767-2.805-2.767\"/>\u003cpath fill=\"none\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M22.096 24.66h5.5m-2.75-2.75v5.5\"/>\u003cpath d=\"M-549.75-422.16c3.412 1.813.501 4.931-1.526 5.206.462.197.978.31 1.526.31 5.528-1.76 1.318-5.644 0-5.516m-.688 5.518c3.092 4.115 5.848 8.46 8.724 12.71l-4.806 5.199 1.09 4.422 3 .863-1.354-4.67 4.573-5.815-9.86-12.698h-.678v-.01z\" filter=\"url(#d)\" opacity=\".15\" style=\"mix-blend-mode:normal\" transform=\"matrix(1.0334 0 0 1.0218 592.95 439.08)\"/>\u003cpath d=\"M26.073 35.618c-3.087.012-6.397.504-8.369 1.768 2.182 1.501 5.798 1.826 8.885 1.77-7.14-1.445 2.03-2.966 4.844-3.001-1.522-.368-3.71-.544-5.36-.537\" opacity=\".15\"/>\u003cpath fill=\"none\" stroke=\"#000\" d=\"M17.134 37.123s1.925-1.566 7.714-1.566 7.713 1.566 7.713 1.566m-13.885-4.867s1.863-1.021 6.175-1.022c4.312 0 6.175 1.022 6.175 1.022\"/>\u003cpath fill=\"#fff\" d=\"M18.872 31.579s.003.008 0 0l-4.17-5.259 9.735-12.43-8.076 12.384z\" opacity=\".8\"/>\u003cpath d=\"M25 39.156c-5.617 0-7.296-1.77-7.296-1.77s1.679-1.77 7.296-1.77 7.296 1.77 7.296 1.77-1.679 1.77-7.296 1.77\" opacity=\".15\"/>\u003cpath fill=\"url(#e)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M22.488 39.156c-5.193 6.258-11.79-2.915-18.533 3.487l1.968 3.653c4.398-5.672 18.915 5.213 18.915-7.14z\"/>\u003cpath fill=\"url(#f)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M27.188 39.156c5.193 6.258 11.79-2.915 18.532 3.487l-1.968 3.653c-4.398-5.672-18.915 5.213-18.915-7.14z\"/>\u003cpath fill=\"#fff\" d=\"m4.672 42.735 1.404 2.59-.346-2.333c3.12-2.388 5.957-1.62 8.04-1.599 0 0-5.851-1.955-9.098 1.342m40.408.034-.49.889c-1.905-2.325-3.739-2.756-5.319-2.76 0 0 3.018-.718 5.809 1.871M23.672 12.366c-.25.066-2.603-2.42.418-3.975-.09-.01-1.758 2.142-.418 3.975\"/>\u003cpath fill=\"#fff\" d=\"m603.76-67.566 1.05-3.309s.37-.256 1.454-.433c0 0-.745 2.224.508 3.042-2.154.336-2.536.554-3.012.7\" filter=\"url(#g)\" opacity=\".7\" transform=\"matrix(1.0007 0 0 .98931 -586.04 102.79)\"/>\u003c/svg>", "maestro/wK": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 1.5 50 50\">\u003cdefs>\u003clinearGradient xlink:href=\"#a\" id=\"b\" x1=\"-505.97\" x2=\"-484.22\" y1=\"-408.5\" y2=\"-408.5\" gradientTransform=\"matrix(1.0113 0 0 1.0008 536.22 433.79)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient id=\"a\" x1=\"9.241\" x2=\"40.761\" y1=\"27.266\" y2=\"27.266\" gradientTransform=\"matrix(.98495 0 0 .98605 .376 .641)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#ece9df\"/>\u003cstop offset=\"1\" stop-color=\"#f4e0c8\"/>\u003c/linearGradient>\u003clinearGradient xlink:href=\"#a\" id=\"c\" x1=\"-520.15\" x2=\"-490.84\" y1=\"-394.44\" y2=\"-394.44\" gradientTransform=\"matrix(1.0113 0 0 1.0008 536.22 433.79)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"d\" x1=\"-526.74\" x2=\"-504.98\" y1=\"-408.5\" y2=\"-408.5\" gradientTransform=\"matrix(1.0113 0 0 1.0008 536.22 433.79)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"f\" x1=\"-510.08\" x2=\"-500.85\" y1=\"-412.72\" y2=\"-412.72\" gradientTransform=\"matrix(1.0113 0 0 1.0008 536.22 433.79)\" gradientUnits=\"userSpaceOnUse\"/>\u003cfilter id=\"e\" width=\"1.169\" height=\"1.067\" x=\"-.085\" y=\"-.033\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".392\"/>\u003c/filter>\u003cfilter id=\"g\" width=\"1.205\" height=\"1.063\" x=\"-.102\" y=\"-.031\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".172\"/>\u003c/filter>\u003cfilter id=\"h\" width=\"1.117\" height=\"1.081\" x=\"-.058\" y=\"-.041\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".258\"/>\u003c/filter>\u003c/defs>\u003cpath fill=\"url(#b)\" stroke=\"#000\" d=\"M29.132 18.792c6.387-5.74 17.544-2.606 16.851 6.813-.679 6.17-7.013 8.347-7.013 8.347s-3.827-2.228-13.94-2.228l-.014-3.993z\"/>\u003cpath fill=\"url(#c)\" stroke=\"#000\" d=\"m37.942 38.831 1.304 5.276S35.468 46.335 25 46.335s-14.247-2.228-14.247-2.228l1.304-5.276-.996-4.878s3.645-2.229 13.94-2.229c10.296 0 13.94 2.228 13.94 2.228z\"/>\u003cpath fill=\"none\" stroke=\"#000\" d=\"M10.754 44.106s3.779-2.228 14.248-2.228 14.248 2.228 14.248 2.228m-27.192-5.275s3.394-2.228 12.978-2.228 12.977 2.228 12.977 2.228\"/>\u003cpath fill=\"url(#d)\" stroke=\"#000\" d=\"M20.9 18.792c-6.387-5.74-17.544-2.606-16.851 6.813.679 6.17 7.013 8.347 7.013 8.347s3.827-2.228 13.94-2.228l.014-3.993z\"/>\u003cpath fill=\"#59917a\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M21.65 9.911h6.733M25.016 6.33v7.98\"/>\u003cpath d=\"M-494.08-417.53a11.67 11.67 0 0 0-1.732.146c9.088-.224 13.443 11.958 1.394 16.485l-1.272 4.958 1.526 5.482 2.961 1.105-1.489-5.469.987-5.207s6.273-1.781 6.934-7.82c.506-4.624-2.547-9.727-9.309-9.68\" filter=\"url(#e)\" opacity=\".15\" style=\"mix-blend-mode:normal\" transform=\"matrix(1.0113 0 0 1.0008 536.22 433.79)\"/>\u003cpath fill=\"url(#f)\" stroke=\"#000\" stroke-linejoin=\"round\" d=\"m20.9 18.792 4.13 8.653 4.13-8.653s.702-4.768-4.13-4.768c-4.833 0-4.13 4.768-4.13 4.768z\"/>\u003cpath d=\"M-505.48-419.2c4.757.97.867 10.52.016 13.186.024.025 3.078-5.404 4.02-8.913.09-4.504-3.867-4.392-4.036-4.273\" filter=\"url(#g)\" opacity=\".15\" style=\"mix-blend-mode:normal\" transform=\"matrix(1.0113 0 0 1.0008 536.22 433.79)\"/>\u003cpath d=\"M-505.49-402.26v-.075l.015-3.396s-2.681-6.895-4.052-8.914c-1.333-1.963-3.778-2.93-6.565-2.784 3.972 1.765 8.937 10.029 10.602 15.169\" filter=\"url(#h)\" opacity=\".15\" style=\"mix-blend-mode:normal\" transform=\"matrix(1.0113 0 0 1.0008 536.22 433.79)\"/>\u003cpath fill=\"#fff\" d=\"M6.314 29.527c-1.196-1.647-2.01-3.85-1.445-6.636 1.436-7.074 9.457-6.296 9.457-6.296C2.73 20.063 6.454 29.557 6.314 29.527\" opacity=\".8\"/>\u003cpath fill=\"#fff\" d=\"m23.57 23.025-2.114-4.402s-.69-4.12 3.54-4.056c-4.212 1.33-1.426 8.458-1.426 8.458m3.456 1.934 2.752-5.929s2.447-2.223 6.116-2.571c-3.947 1.032-6.33 4.875-8.868 8.5\"/>\u003cpath d=\"M25.318 41.924c-10.311 0-14.564 2.183-14.564 2.183s4.253 2.182 14.564 2.182h.021c-15.44-1.99 7.315-3.803 8.284-3.81-2.173-.317-4.917-.554-8.305-.554z\" opacity=\".15\"/>\u003cpath d=\"M25 46.296c-9.241 0-13.744-2.209-13.744-2.209S15.759 41.878 25 41.878s13.744 2.21 13.744 2.21S34.241 46.295 25 46.295z\" opacity=\".15\"/>\u003cpath fill=\"#fff\" d=\"M12.528 39.169c.85-.45 1.729-.643 2.593-.962-.587.841-.634 2.724-.357 4.062 0 0-.892.125-3.232.905z\" opacity=\".7\"/>\u003cpath fill=\"#fff\" d=\"M12.464 38.021s.3-.288 2.416-.877c-1.59-1.601-1.4-3.446-1.575-3.516-.566.168-1.111.39-1.65.628z\" opacity=\".8\"/>\u003c/svg>", "maestro/wN": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 1.5 50 50\">\u003cdefs>\u003cfilter id=\"c\" width=\"1.128\" height=\"1.077\" x=\"-.064\" y=\"-.038\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".57\"/>\u003c/filter>\u003cfilter id=\"e\" width=\"1.469\" height=\"1.834\" x=\"-.234\" y=\"-.417\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".299\"/>\u003c/filter>\u003cfilter id=\"f\" width=\"1.238\" height=\"1.198\" x=\"-.119\" y=\"-.099\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".467\"/>\u003c/filter>\u003cfilter id=\"g\" width=\"1.089\" height=\"1.104\" x=\"-.045\" y=\"-.052\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".073\"/>\u003c/filter>\u003cfilter id=\"h\" width=\"1.641\" height=\"1.823\" x=\"-.321\" y=\"-.411\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\"1.013\"/>\u003c/filter>\u003cfilter id=\"i\" width=\"1.479\" height=\"1.139\" x=\"-.239\" y=\"-.07\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".279\"/>\u003c/filter>\u003clinearGradient id=\"a\" x1=\"9.241\" x2=\"40.761\" y1=\"27.266\" y2=\"27.266\" gradientTransform=\"matrix(.98495 0 0 .98605 .376 .641)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#ece9df\"/>\u003cstop offset=\"1\" stop-color=\"#f4e0c8\"/>\u003c/linearGradient>\u003clinearGradient xlink:href=\"#a\" id=\"b\" x1=\"-736.5\" x2=\"-696.5\" y1=\"-367.96\" y2=\"-367.96\" gradientTransform=\"matrix(.99995 0 0 .99606 740.69 393.31)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"d\" x1=\"-116.32\" x2=\"-77.199\" y1=\"299.9\" y2=\"299.9\" gradientTransform=\"matrix(1.1045 0 0 1.0827 130.81 -314.94)\" gradientUnits=\"userSpaceOnUse\"/>\u003c/defs>\u003cpath fill=\"url(#b)\" stroke=\"#000\" stroke-dashoffset=\"1.852\" stroke-linecap=\"round\" d=\"M10.393 35.883c2.887 2.407 4.157-.702 5.178-3.053 1.398-3.953 7.128-1.826 8.733-6.795 2.83 11.085-9.865 8.393-9.264 20.26h28.386c1.913-22.102-5.002-37.42-25.957-35.287-2.083-2.176-4.992-3.558-4.992-3.558-1.13 2.085-1.012 4.716.667 5.722.439.4-3.527 2.078-2.996 7.892 0 0-3.192 5.317-5.055 8.811-1.356 2.732 1.074 6.265 4.536 6.59\"/>\u003cpath d=\"M16.859 17.328a.472.472 0 0 0-.053.006c-2.943.479-3.352 3.258-3.352 3.258a.55.55 0 0 0 1.079.218s.172-2.023 2.451-2.393a.549.549 0 0 0-.125-1.089\" color=\"#000\" style=\"font-feature-settings:normal;font-variant-alternates:normal;font-variant-caps:normal;font-variant-east-asian:normal;font-variant-ligatures:normal;font-variant-numeric:normal;font-variant-position:normal;font-variation-settings:normal;inline-size:0;isolation:auto;mix-blend-mode:normal;shape-margin:0;shape-padding:0;text-decoration-color:#000;text-decoration-line:none;text-decoration-style:solid;text-indent:0;text-orientation:mixed;text-transform:none;white-space:normal\"/>\u003cpath d=\"M16.7 19.572a1.117 1.204 69.395 0 1-.943 1.366 1.117 1.204 69.395 0 1-1.401-.825 1.117 1.204 69.395 0 1 .943-1.366 1.117 1.204 69.395 0 1 1.401.825\" paint-order=\"markers fill stroke\"/>\u003cpath d=\"M8.419 29.95a.55.55 0 0 0-.384.16c-.438.436-.669.85-.78 1.172-.11.323-.093.617-.093.617a.55.55 0 0 0 .597.495c.304-.027.715-.248.687-.55 0 0-.014 0 .04-.162.056-.16.184-.42.514-.749.215-.214.028-.609-.188-.823a.552.552 0 0 0-.393-.16\" color=\"#000\" style=\"font-feature-settings:normal;font-variant-alternates:normal;font-variant-caps:normal;font-variant-east-asian:normal;font-variant-ligatures:normal;font-variant-numeric:normal;font-variant-position:normal;font-variation-settings:normal;inline-size:0;isolation:auto;mix-blend-mode:normal;shape-margin:0;shape-padding:0;text-decoration-color:#000;text-decoration-line:none;text-decoration-style:solid;text-indent:0;text-orientation:mixed;text-transform:none;white-space:normal\"/>\u003cpath d=\"M-718.42-382.86c17.099.645 19.298 14.991 17.595 34.473h3.526c1.754-20.341-3.914-34.957-21.01-35.602z\" filter=\"url(#c)\" opacity=\".15\" transform=\"matrix(.99995 0 0 .99606 740.69 393.31)\"/>\u003cpath fill=\"url(#d)\" stroke=\"#000\" stroke-linecap=\"round\" d=\"M17.454 12.38s.652-4.143 3.9-4.848c0 0 2.08 1.085 1.664 5.969\" paint-order=\"markers fill stroke\"/>\u003cpath fill=\"none\" stroke=\"#000\" stroke-linecap=\"round\" d=\"M12.206 33.765c-.306.526-1.452 1.747-2.575 2.701\"/>\u003cpath fill=\"#fff\" d=\"m5.427 30.42 4.195-7.324 1.172-1.892s-.797-4.414 2.719-7.38c0 0 .554-.615.003-1.107-.553-.492-1.936-2.128-.753-4.336-.077-.022.274 4.806 4.353 4.864-3.919 1.25-6.11 4.99-5.15 8.582-.736 1.173-1.458 2.08-2.375 3.208-.82 1.01-1.796 2.196-3.078 3.907-.34.454-.7.944-1.085 1.478z\" opacity=\".8\" style=\"mix-blend-mode:normal\"/>\u003cpath fill=\"#fff\" d=\"M15.757 45.676c-.744-9.435 10.084-8.795 9.438-17.61 1.104 10.971-7.883 9.13-9.438 17.61\" opacity=\".7\"/>\u003cpath fill=\"#fff\" d=\"M-733.97-364.25c-.015.573 1.587-1.887 3.06-.439-.597-1.43-2.217-1.902-3.06.439\" filter=\"url(#e)\" transform=\"matrix(.99995 0 0 .99606 740.69 393.31)\"/>\u003cpath fill=\"#fff\" d=\"M18.027 12.578s.58-3.7 3.249-4.46c-1.554 1.972-1.745 5.155-3.249 4.46\" opacity=\".8\"/>\u003cpath d=\"M-716.03-369.64c.405-1.184.326-3.052-.03-3.612-2.96 8.671-8.246 5.492-9.102 11.347 1.64-3.708 7.813-2.42 9.132-7.735\" filter=\"url(#f)\" opacity=\".15\" transform=\"matrix(.99995 0 0 .99606 740.69 393.31)\"/>\u003cpath fill=\"#fff\" d=\"M-723.87-377.47c-3.217.615-3.405 3.277-3.405 3.277s-.499.21-.49-.328c-.231-.688 1.215-3.475 3.895-2.949\" filter=\"url(#g)\" opacity=\".8\" transform=\"matrix(.99995 0 0 .99606 740.69 393.31)\"/>\u003cpath fill=\"#fff\" d=\"M-723.63-356.13c-6.532-.827-7.581 5.84-7.581 5.84 1.11-2.066 4.294-4.784 7.581-5.84\" filter=\"url(#h)\" transform=\"matrix(.76507 0 0 .92137 575.69 349.88)\"/>\u003cpath fill=\"none\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M24.304 26.035s.399-.909.744-3.487\"/>\u003cpath d=\"M23.987 32.169c.364-.026 5.37-6.215 1.061-9.62l-.51 4.556c.107 1.682.437 3.359-.551 5.064\" filter=\"url(#i)\" opacity=\".15\"/>\u003c/svg>", "maestro/wP": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 1.5 50 50\">\u003cdefs>\u003clinearGradient id=\"a\" x1=\"9.241\" x2=\"40.761\" y1=\"27.266\" y2=\"27.266\" gradientTransform=\"matrix(.98495 0 0 .98605 .376 .641)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#ece9df\"/>\u003cstop offset=\"1\" stop-color=\"#f4e0c8\"/>\u003c/linearGradient>\u003clinearGradient xlink:href=\"#a\" id=\"b\" x1=\"779.03\" x2=\"794.63\" y1=\"54.449\" y2=\"54.449\" gradientTransform=\"matrix(.98131 0 0 .97235 -747.13 -34.817)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"c\" x1=\"777.73\" x2=\"795.93\" y1=\"63.423\" y2=\"63.423\" gradientTransform=\"matrix(.98131 0 0 .97235 -747.13 -34.817)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"d\" x1=\"772.83\" x2=\"800.83\" y1=\"74.581\" y2=\"74.581\" gradientTransform=\"matrix(.98131 0 0 .97235 -747.13 -34.817)\" gradientUnits=\"userSpaceOnUse\"/>\u003cfilter id=\"e\" width=\"1.099\" height=\"1.093\" x=\"-.049\" y=\"-.047\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".344\"/>\u003c/filter>\u003cfilter id=\"f\" width=\"1.151\" height=\"1.07\" x=\"-.075\" y=\"-.035\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".269\"/>\u003c/filter>\u003c/defs>\u003cellipse cx=\"25\" cy=\"18.126\" fill=\"url(#b)\" stroke=\"#000\" stroke-linejoin=\"round\" paint-order=\"markers fill stroke\" rx=\"7.161\" ry=\"6.834\"/>\u003cpath fill=\"url(#c)\" stroke=\"#000\" d=\"M25 24.598c-5.228.044-7.985-.028-8.394 4.508h16.788c-.41-4.536-3.165-4.464-8.394-4.508z\"/>\u003cpath fill=\"url(#d)\" stroke=\"#000\" d=\"M20.484 29.106c.496 6.787-9.303 7.996-8.706 17.19h26.444c.597-9.194-9.202-10.403-8.706-17.19H25z\"/>\u003cpath fill=\"#fff\" d=\"M19.884 21.629c-.528.225-4.585-7.628 4.867-9.772.717-.119 1.252.64.008 1.04 0 0-7.74 3.346-4.875 8.732\" opacity=\".8\"/>\u003cpath fill=\"#fff\" d=\"M12.504 45.701c-.324-1.24-.204-3.973 3.513-8.008-.37 2.437-3.065 5.393-.9 8.024z\" opacity=\".7\"/>\u003cpath fill=\"#fff\" d=\"M17.282 28.557s-.026-2.905 3.106-3.142c-1.079 1.212-1.462 1.906-.933 3.174z\" opacity=\".8\"/>\u003cpath d=\"M275.09-101.12c.228 6.037 18.734 9.314 16.553 17.682 1.286-7.878-9.282-10.089-8.875-17.682z\" filter=\"url(#e)\" opacity=\".1\" style=\"mix-blend-mode:normal\" transform=\"matrix(.98092 0 0 .9722 -247.86 127.42)\"/>\u003cpath d=\"M278.37-118.34c4.975.663 6.596 10.501 1.92 13.454 0 0 3.409.512 3.967 2.688.17.66.468 2.181.468 2.181h2.202s-.196-1.54-.47-2.164c-.888-2.035-4.685-2.771-4.685-2.771 1.871-1.18 3.898-4.253 3.898-6.358.388-4.551-5.508-7.548-7.3-7.03\" filter=\"url(#f)\" opacity=\".15\" style=\"mix-blend-mode:normal\" transform=\"matrix(.98092 0 0 .9722 -248.05 126.34)\"/>\u003c/svg>", "maestro/wQ": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 1.5 50 50\">\u003cdefs>\u003clinearGradient id=\"a\" x1=\"9.241\" x2=\"40.761\" y1=\"27.266\" y2=\"27.266\" gradientTransform=\"matrix(.98495 0 0 .98605 .376 .641)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#ece9df\"/>\u003cstop offset=\"1\" stop-color=\"#f4e0c8\"/>\u003c/linearGradient>\u003clinearGradient xlink:href=\"#a\" id=\"b\" x1=\"-25.017\" x2=\"14.084\" y1=\"-249.82\" y2=\"-249.82\" gradientTransform=\"matrix(.99988 0 0 .97754 30.455 272.6)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"c\" x1=\"-27.911\" x2=\"-21.13\" y1=\"-264.3\" y2=\"-264.3\" gradientTransform=\"matrix(.99988 0 0 .97754 29.927 272.6)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"e\" x1=\"-18.928\" x2=\"-12.147\" y1=\"-267.53\" y2=\"-267.53\" gradientTransform=\"matrix(.99988 0 0 .97754 30.455 272.6)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"f\" x1=\"-8.857\" x2=\"-2.076\" y1=\"-268.55\" y2=\"-268.55\" gradientTransform=\"matrix(.99988 0 0 .97754 30.455 272.6)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"g\" x1=\"1.214\" x2=\"7.995\" y1=\"-267.53\" y2=\"-267.53\" gradientTransform=\"matrix(.99988 0 0 .97754 30.455 272.6)\" gradientUnits=\"userSpaceOnUse\"/>\u003clinearGradient xlink:href=\"#a\" id=\"h\" x1=\"10.196\" x2=\"16.978\" y1=\"-264.3\" y2=\"-264.3\" gradientTransform=\"matrix(.99988 0 0 .97754 30.983 272.6)\" gradientUnits=\"userSpaceOnUse\"/>\u003cfilter id=\"d\" width=\"1.19\" height=\"1.064\" x=\"-.095\" y=\"-.032\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".388\"/>\u003c/filter>\u003c/defs>\u003cpath fill=\"url(#b)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-width=\"1.001\" d=\"m37.159 38.874 3.17-4.809 4.239-19.826-9.653 14.798.144-17.439-6.903 16.413-3.167-17.929-3.167 17.927-6.902-16.413.144 17.44-9.654-14.8 4.24 19.827 3.36 4.809-1.41 5.385s4.397 2.039 13.4 2.039c9.005 0 13.39-2.038 13.39-2.038z\"/>\u003cpath fill=\"none\" stroke=\"#000\" stroke-linecap=\"round\" stroke-width=\"1.001\" d=\"M9.747 34.064c1.347.18 1.645-.355 2.056-1.906 0 0 2.488 1.343 3.762 1.062 1.365-.301 2.474-2.172 2.474-2.172s2.113 1.559 3.38 1.454c1.475-.122 3.504-1.98 3.504-1.98s2.029 1.858 3.503 1.98c1.268.105 3.38-1.454 3.38-1.454s1.11 1.87 2.475 2.172c1.274.281 3.762-1.062 3.762-1.062.411 1.551.84 2.088 2.187 1.907\"/>\u003cellipse cx=\"5.41\" cy=\"14.238\" fill=\"url(#c)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.001\" rx=\"2.894\" ry=\"2.799\"/>\u003cpath d=\"M13.559-262.78c-1.191 4.726-4.701 13.531-6.049 18.221l-3.738 4.819 1.08 4.99 3.08 1.16-1.227-5.51 2.961-4.677z\" filter=\"url(#d)\" opacity=\".15\" style=\"mix-blend-mode:normal\" transform=\"matrix(.99988 0 0 .97754 30.455 272.6)\"/>\u003cpath d=\"M24.496 41.69c-4.835 0-9.67.857-12.894 2.57 3.226 1.714 8.068 1.746 12.908 1.745-11.917-1.877 1.961-3.693 6.74-3.726-2.135-.391-4.443-.589-6.753-.589z\" opacity=\".15\"/>\u003cpath fill=\"none\" stroke=\"#000\" stroke-width=\"1.001\" d=\"M11.601 44.26s4.388-2.136 13.392-2.136 13.392 2.136 13.392 2.136m-25.528-5.386s3.666-2.04 12.151-2.04 12.151 2.04 12.151 2.04\"/>\u003cellipse cx=\"14.92\" cy=\"11.08\" fill=\"url(#e)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.002\" rx=\"2.894\" ry=\"2.799\"/>\u003cellipse cx=\"24.989\" cy=\"10.082\" fill=\"url(#f)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.002\" rx=\"2.894\" ry=\"2.799\"/>\u003cellipse cx=\"35.059\" cy=\"11.082\" fill=\"url(#g)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.002\" rx=\"2.894\" ry=\"2.799\"/>\u003cellipse cx=\"44.568\" cy=\"14.239\" fill=\"url(#h)\" stroke=\"#000\" stroke-linecap=\"round\" stroke-linejoin=\"round\" stroke-width=\"1.002\" rx=\"2.894\" ry=\"2.799\"/>\u003cpath fill=\"#fff\" d=\"m6.657 17.385 3.462 16.129s.794.057 1.273-2.295z\" opacity=\".8\"/>\u003cpath fill=\"#fff\" d=\"m15.522 14.499 2.34 15.169c-.625 1.087-1.471 2-2.163 2.17zm6.464 16.528 3.027-17.612-.139 15.757c-1.066.913-2.15 1.858-2.888 1.855m12.473-16.422-6.78 16.182c.016-.092.467 1.394 3.83-1.244z\" opacity=\".9\"/>\u003cpath fill=\"#fff\" d=\"m33.921 31.807 9.219-14.326-5.598 13.346s-3.153 1.734-3.621.98\" opacity=\".7\"/>\u003cpath fill=\"#fff\" d=\"M4.184 16.16s-3.017-2.692.934-4.17c.088.013-1.833 2.155-.934 4.17m9.647-3.129s-3.018-2.692.934-4.17c.09 0-1.796 2.054-.934 4.17m10.018-1.025s-3.018-2.692.934-4.17c.059 0-1.927 2.09-.934 4.17m10.086.986s-3.018-2.692.934-4.17c.044-.004-1.919 2.093-.934 4.17m9.496 3.158s-3.018-2.692.934-4.17c.046.017-1.882 2.19-.934 4.17\"/>\u003cpath d=\"M24.993 46.396c-9.004 0-13.392-2.136-13.392-2.136s4.387-2.137 13.392-2.137c9.004 0 13.392 2.137 13.392 2.137s-4.388 2.136-13.392 2.136M6.771 12.412c.08.026 2.315 1.75-.147 3.864-.074-.124 1.162-2.001.147-3.864m9.565-3.166c.08.026 2.314 1.75-.148 3.863-.074-.124 1.162-2 .148-3.863m10.089-.97c.08.026 2.314 1.75-.148 3.864-.074-.124 1.162-2.001.148-3.864m10.09.992c.08.027 2.314 1.751-.148 3.864-.074-.124 1.162-2 .148-3.864m9.544 3.297c.08.026 2.314 1.75-.148 3.864-.074-.124 1.162-2.001.148-3.864\" opacity=\".15\"/>\u003cpath fill=\"#fff\" d=\"M13.514 39.223c.848-.45 1.7-.66 2.571-.878-.587.84-.616 2.64-.34 3.978 0 0-.89.125-3.224.905z\" opacity=\".7\"/>\u003cpath fill=\"#fff\" d=\"M13.146 38.084c.11-.016.33-.29 2.591-.951-2.014-1.585-3.55-4.075-3.55-4.075-.329.914-.773 1.514-1.415 1.58z\" opacity=\".8\"/>\u003c/svg>", "maestro/wR": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 1.5 50 50\">\u003cdefs>\u003clinearGradient id=\"a\" x1=\"9.005\" x2=\"40.995\" y1=\"26.762\" y2=\"26.762\" gradientTransform=\"translate(0 1.029)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#ece9df\"/>\u003cstop offset=\"1\" stop-color=\"#f4e0c8\"/>\u003c/linearGradient>\u003clinearGradient id=\"c\" x1=\"-36.133\" x2=\"-9.938\" y1=\"-313.97\" y2=\"-313.97\" gradientTransform=\"matrix(-1 0 0 1 1.964 333.28)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\"/>\u003cstop offset=\"1\" stop-opacity=\"0\"/>\u003c/linearGradient>\u003cfilter id=\"b\" width=\"1.223\" height=\"1.061\" x=\"-.112\" y=\"-.03\" color-interpolation-filters=\"sRGB\">\u003cfeGaussianBlur stdDeviation=\".463\"/>\u003c/filter>\u003c/defs>\u003cpath fill=\"url(#a)\" stroke=\"#000\" stroke-linecap=\"round\" d=\"M12.973 41.57h24.121m-24.127-4.371h24.066m-20.061-4.052H33.03M17.062 21.53h15.879m-21.038-4.432h26.196m-26.196-7.81v7.81l5.158 4.433-.09 11.618-4.003 4.051v4.371H9.505v4.726h30.99V41.57h-3.462V37.2l-4.004-4.052-.09-11.618 5.159-4.433v-7.81h-5.593v3.347h-4.613V9.286h-5.783v3.348h-4.613V9.286z\"/>\u003cpath d=\"M46.199-268.38v7.725l-5.02 4.386.089 11.489 4.413 4.006v4.323h2.829v4.673h2.632v-4.673h-3.358v-4.322L43.9-244.78l-.088-11.492 5.002-4.383v-7.725z\" filter=\"url(#b)\" opacity=\".15\" style=\"mix-blend-mode:normal\" transform=\"matrix(1.031 0 0 1.0112 -12.232 280.67)\"/>\u003cpath fill=\"#fff\" d=\"m12.466 16.525-.041-6.675 3.328-.095-1.997.711v5.356l4.704.667zm5.13 5.506h7.58l-6.467 1v8.598l-1.161.922z\" opacity=\".8\" style=\"mix-blend-mode:normal\"/>\u003cpath fill=\"#fff\" d=\"m14.358 36.582 2.86-2.83h1.479l-2.4 2.83zm-.84 1.212.005 3.214h1.524l-.003-3.225zm-3.451 4.31h1.015v2.66l3.872.987h-4.887z\" opacity=\".7\" style=\"mix-blend-mode:normal\"/>\u003cpath fill=\"#fff\" d=\"m22.651 9.794-.017 2.433c.658-1.23 1.363-2.176 3.026-2.424z\" opacity=\".8\" style=\"mix-blend-mode:normal\"/>\u003cpath fill=\"#fff\" d=\"m33.051 9.807-.017 2.433c.388-1.52 1.111-2.39 3.026-2.425z\" opacity=\".7\" style=\"mix-blend-mode:normal\"/>\u003cpath fill=\"url(#c)\" d=\"M38.098 17.097H11.903l5.16 4.433H32.94z\" opacity=\".15\"/>\u003c/svg>", "merida/bB": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003clinearGradient id=\"a\" x1=\"21.094\" x2=\"77.669\" y1=\"37.101\" y2=\"37.469\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#fff\"/>\u003cstop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0\"/>\u003c/linearGradient>\u003cpath fill=\"#1f1a17\" d=\"M25 42.162c-.229.94-.516 1.592-.847 1.956-.33.364-.762.745-1.312 1.143-.593.415-1.295.762-2.108 1.05s-1.71.364-2.701.211l-6.968-.965a2.858 2.858 0 0 0-.762 0c-.22.034-.432.051-.635.051-.347 0-.787.076-1.32.237-.543.153-.958.381-1.254.677l-2.405-3.945c.297-.33.56-.559.788-.694.237-.127.508-.271.821-.415a9.179 9.179 0 0 1 3.073-.821c.466-.034.923-.043 1.364-.026a9.8 9.8 0 0 0 1.397-.05c.889.152 1.786.287 2.684.406.905.127 1.811.254 2.717.39.991 0 1.66-.102 2.007-.297.186-.102.474-.288.872-.55.398-.263.796-.652 1.194-1.169-.88-.093-1.77-.262-2.684-.508a24.094 24.094 0 0 1-2.405-.753l2.583-6.401c-1.296-.745-2.193-1.338-2.71-1.795a5.3 5.3 0 0 1-1.21-1.575c-.432-.762-.712-1.498-.83-2.21a9.341 9.341 0 0 1-.16-1.913c.016-.99.245-2.083.702-3.285.457-1.194 1.312-2.27 2.565-3.209a79.091 79.091 0 0 0 3.057-2.455 27.746 27.746 0 0 0 2.946-2.955c-1.22-.627-1.829-1.626-1.829-2.997 0-.932.322-1.72.974-2.388.652-.66 1.456-.99 2.396-.99.923 0 1.719.33 2.38.99.66.669.99 1.456.99 2.388q0 2.031-1.83 2.997a26.796 26.796 0 0 0 2.914 2.955 56.74 56.74 0 0 0 3.09 2.455c1.236.94 2.083 2.015 2.523 3.209.449 1.202.694 2.294.72 3.285 0 .567-.051 1.202-.17 1.913s-.38 1.448-.796 2.21a6.084 6.084 0 0 1-1.253 1.575c-.5.457-1.388 1.05-2.667 1.795l2.583 6.4c-.729.263-1.55.517-2.456.754-.914.246-1.786.415-2.633.508.381.517.77.906 1.168 1.169.398.262.695.448.898.55.347.195 1.016.296 2.007.296a263.35 263.35 0 0 1 2.692-.39 81.13 81.13 0 0 0 2.718-.406c.44.051.889.068 1.346.051a13.12 13.12 0 0 1 1.405.026 9.627 9.627 0 0 1 3.074.82c.296.145.567.289.804.416.246.135.508.364.804.694l-2.43 3.945c-.296-.296-.71-.524-1.253-.677-.533-.16-.965-.237-1.295-.237-.22 0-.44-.017-.66-.05a2.794 2.794 0 0 0-.754 0l-6.95.964c-.992.153-1.914.085-2.761-.194-.855-.28-1.558-.652-2.1-1.118-.542-.449-.982-.83-1.304-1.151-.321-.322-.592-.957-.804-1.897\"/>\u003cpath fill=\"url(#a)\" d=\"M24.086 23.705v2.108c0 .61.304.914.914.914s.914-.304.914-.914v-2.134h2.236c.575 0 .872-.296.872-.897 0-.593-.297-.889-.872-.889h-2.236v-2.235c0-.61-.304-.915-.914-.915s-.914.305-.914.915v2.235H21.9c-.584 0-.872.296-.872.889 0 .601.288.897.872.897zm7.51 13.741-1.042-2.531c-1.685-.364-3.539-.542-5.554-.542-1.998 0-3.835.178-5.503.542l-1.042 2.506c2.05-.517 4.234-.77 6.545-.77 2.286 0 4.479.262 6.596.795m-2.083-5.114-.72-1.735v-.67a27.03 27.03 0 0 0-3.793-.27 27.35 27.35 0 0 0-3.768.27l-.025.67-.669 1.735A25.85 25.85 0 0 1 25 31.96c1.592 0 3.09.127 4.513.372m-.864 9.381c-.66-.5-1.33-1.287-1.99-2.362h-.787c0 .813.186 1.6.567 2.362zm-5.114 0c.381-.812.576-1.6.576-2.362h-.796c-.643 1.059-1.312 1.846-2.015 2.362z\"/>\u003c/svg>", "merida/bK": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003clinearGradient id=\"a\" x1=\"21.13\" x2=\"77.764\" y1=\"37.224\" y2=\"37.469\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#fff\"/>\u003cstop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0\"/>\u003c/linearGradient>\u003cpath fill=\"#1f1a17\" d=\"M25.821 12.022h-1.76v-3.25h-2.067c-.558 0-.838-.272-.838-.822v-.025c0-.542.28-.813.838-.813h2.066V5.004c0-.585.297-.872.89-.872.575 0 .871.287.871.872v2.108h2.134c.542 0 .813.27.813.813v.025c0 .55-.271.821-.813.821l-2.117.026zM11.03 37.744l-.813-4.64c-.017 0-.042-.033-.076-.101-.085-.119-.322-.271-.711-.457-.381-.195-.838-.517-1.346-.982a41.99 41.99 0 0 1-1.702-1.49 8.509 8.509 0 0 1-1.1-1.237C4.273 27.45 3.705 25.772 3.595 23.8c-.17-1.897.601-3.794 2.303-5.682 1.719-1.88 4.047-2.768 6.968-2.65 1.092.068 2.38.33 3.844.796.483.195.974.39 1.482.576l1.498.584c.263.136.5.271.695.398a4.38 4.38 0 0 1-.127-1.041c0-1.287.457-2.388 1.38-3.302.914-.906 2.023-1.372 3.31-1.389 1.287 0 2.388.466 3.302 1.38.906.915 1.363 2.015 1.363 3.285 0 .263-.034.61-.101 1.042.228-.144.457-.271.669-.373.762-.33 1.76-.72 3.005-1.16 1.423-.482 2.701-.753 3.844-.821 2.921-.136 5.241.753 6.943 2.65 1.668 1.888 2.447 3.785 2.328 5.681-.127 1.973-.703 3.65-1.71 5.038-.33.449-.703.863-1.118 1.253a40.5 40.5 0 0 1-1.66 1.473c-.541.466-1.007.796-1.388.982-.38.186-.6.347-.669.457a.294.294 0 0 1-.05.077c-.017.017-.026.034-.026.05l-.796 4.666 1.643 6.121c-.83.745-2.684 1.355-5.554 1.837-2.879.483-6.206.72-9.974.72-3.835 0-7.214-.254-10.118-.754-2.912-.508-4.741-1.143-5.486-1.896z\"/>\u003cpath fill=\"url(#a)\" d=\"M24.95 20.675a2.295 2.295 0 0 0-.128-.423 5.606 5.606 0 0 0-.245-.72c-.051-.11-.119-.254-.195-.431a9.028 9.028 0 0 1-.254-.56c-.05-.118-.11-.27-.186-.456-.068-.195-.136-.373-.187-.534a1.735 1.735 0 0 1-.067-.474c0-.872.415-1.312 1.261-1.312.88 0 1.313.431 1.313 1.287 0 .22-.034.372-.094.474-.237.626-.355.965-.372 1.016-.254.5-.406.821-.474.965-.119.27-.195.508-.22.72-.051.101-.085.186-.102.262s-.034.136-.05.186m-2.778 8.56c-2.066.034-3.954.136-5.673.322-1.71.178-3.03.44-3.979.77a18.973 18.973 0 0 0-1.719-1.854 33.007 33.007 0 0 1-1.727-1.744c-.83-.847-1.236-1.77-1.236-2.777 0-1.245.203-2.15.618-2.726.44-.67 1.135-1.16 2.058-1.482a8.486 8.486 0 0 1 2.802-.483c1.194 0 2.328.263 3.42.796 1.076.56 1.787 1.008 2.134 1.338 1.126 1.143 2.007 2.38 2.633 3.717.212.5.373 1.194.483 2.074.11.89.17 1.567.186 2.05zm2.777-4.318c.119-.466.212-.787.296-.965.17-.643.356-1.194.576-1.643.093-.279.237-.6.432-.973.186-.373.39-.805.61-1.279.127-.28.27-.626.415-1.033.152-.406.304-.804.448-1.202.136-.33.203-.686.203-1.067 0-.813-.296-1.498-.872-2.066-.575-.575-1.278-.863-2.108-.863-1.964 0-2.955.99-2.955 2.955 0 .38.068.736.203 1.066.365 1.076.644 1.82.839 2.236.22.474.415.906.6 1.278.179.373.34.694.466.974.22.55.398 1.092.55 1.642.035.093.128.415.297.94m-.889 6.223c0-.66-.017-1.575-.05-2.735-.034-1.168-.161-2.142-.373-2.92-.677-2.21-1.702-3.997-3.082-5.351-.711-.695-1.795-1.347-3.268-1.94-1.685-.66-3.285-.99-4.792-.99-2.608 0-4.547.931-5.8 2.803-.711.99-1.067 2.235-1.067 3.716 0 1.626.398 2.955 1.186 3.997.415.592 1.21 1.329 2.387 2.21 1.169.872 2.168 1.684 2.972 2.43 1.44-.314 3.065-.585 4.877-.822 1.812-.229 4.149-.364 7.01-.398m13.784 11.735-.737-2.93c-3.225-.736-7.281-1.109-12.158-1.109-4.826 0-8.864.373-12.107 1.11l-.787 2.954c3.14-.956 7.442-1.439 12.92-1.439 2.624 0 5.071.136 7.315.398 2.252.262 4.106.601 5.554 1.016m-.643-7.417c-3.04-.838-7.096-1.261-12.15-1.261-5.097 0-9.195.431-12.302 1.287l.372 2.506c3.125-.813 7.095-1.22 11.93-1.22 4.809 0 8.729.398 11.752 1.194zm-11.363-4.292c2.845.05 5.182.194 7.002.423 1.812.229 3.455.508 4.91.821.907-.897 1.914-1.744 3.023-2.557s1.888-1.507 2.337-2.083c.788-1.075 1.186-2.413 1.186-4.021 0-1.465-.356-2.701-1.067-3.692-1.27-1.87-3.218-2.802-5.825-2.802-1.524 0-3.108.33-4.767.99-1.507.593-2.59 1.237-3.277 1.93-1.405 1.364-2.43 3.15-3.073 5.36-.246.762-.381 1.727-.407 2.904s-.042 2.083-.042 2.727m1.812-1.93c0-.483.06-1.16.16-2.05.111-.88.28-1.575.509-2.074.618-1.338 1.49-2.574 2.633-3.717.33-.33 1.042-.779 2.134-1.338a7.655 7.655 0 0 1 3.446-.796c.93 0 1.845.161 2.768.483.915.322 1.609.813 2.066 1.482.415.559.627 1.464.627 2.726 0 .99-.407 1.913-1.22 2.777a40.35 40.35 0 0 1-1.71 1.651c-.61.55-1.202 1.202-1.76 1.947-.958-.33-2.295-.592-4.006-.77-1.71-.186-3.59-.288-5.647-.322z\"/>\u003c/svg>", "merida/bN": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003clinearGradient id=\"a\" x1=\"21.253\" x2=\"77.641\" y1=\"37.592\" y2=\"37.469\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#fff\"/>\u003cstop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0\"/>\u003c/linearGradient>\u003cpath fill=\"#1f1a17\" d=\"M26.178 9.395c2.6.17 5.004.838 7.222 2.015 2.21 1.169 4.098 2.676 5.656 4.513 1.092 1.287 2.117 2.845 3.082 4.665a28.684 28.684 0 0 1 2.32 5.774 36.511 36.511 0 0 1 1.253 7.46c.177 2.599.262 5.012.262 7.23v5.402H15.468c-.153 0-.22-.407-.212-1.21.009-.814.06-1.466.16-1.965.06-.398.221-.957.467-1.685.254-.728.66-1.609 1.244-2.65.263-.534.89-1.304 1.88-2.32.999-1.016 2.133-2.201 3.429-3.539.745-.762 1.32-1.719 1.744-2.879.423-1.151.601-2.201.533-3.15a8.37 8.37 0 0 1-2.006 1.22c-3.505 1.253-6.045 3.073-7.612 5.452-.118.153-.49.822-1.117 2.015-.33.627-.618 1.059-.847 1.287-.313.314-.77.491-1.363.525-.923.043-1.643-.398-2.16-1.346-.693.203-1.312.288-1.862.254-.923-.347-1.592-.72-2.006-1.117-.847-.847-1.389-1.685-1.651-2.532a9.43 9.43 0 0 1-.381-2.726c0-1.389.855-3.226 2.582-5.512 2.015-2.625 3.09-4.631 3.217-6.003 0-.593.06-1.261.178-2.007a4.198 4.198 0 0 1 .618-1.49c.22-.33.364-.558.432-.677.076-.127.212-.313.415-.559.144-.203.27-.355.372-.457.093-.11.22-.254.373-.44.178-.212.406-.457.694-.745a18.06 18.06 0 0 1-1.067-7.46c3.285 1.169 6.054 3.015 8.28 5.53.551-1.872 1.626-3.387 3.226-4.539 1.321.923 2.371 2.15 3.15 3.666\"/>\u003cpath fill=\"url(#a)\" d=\"m15.688 17.786.542-.28c.5-.194.652-.559.474-1.092-.195-.491-.576-.66-1.143-.491-1.947.711-3.294 2.015-4.039 3.92-.118.542.076.914.593 1.118.516.16.864-.017 1.041-.55.136-.28.229-.466.297-.543.186.144.423.246.72.297 1.007.16 1.6-.28 1.76-1.338a1.498 1.498 0 0 0-.245-1.041M11.573 34.55c.06-.153.17-.373.322-.67.28-.693.415-1.108.415-1.244-.026-.457-.271-.694-.72-.694-.33 0-.711.474-1.16 1.414a.97.97 0 0 1-.296.347c-.449.466-.381.855.194 1.168.534.314.94.212 1.245-.321m14.63-9.204c1.16-1.524 1.728-3.217 1.71-5.08-.067-.55-.38-.82-.94-.82-.761 0-1.057.279-.897.837.051.915-.033 1.668-.27 2.261-.382.94-.805 1.643-1.262 2.108-.254.5-.102.864.449 1.092.525.246.931.119 1.21-.398M19.726 13.24a6.798 6.798 0 0 1 .051-1.93c-.99.194-1.922.66-2.802 1.388-.525.28-.652.67-.373 1.169.28.508.67.592 1.169.245.347-.186.669-.355.956-.508.288-.16.618-.28 1-.364zm23.25 31.454c-.017 0 0-.449.042-1.346.131-3.108.096-6.221.076-9.33a26.837 26.837 0 0 0-.889-6.613c-.84-3.31-2.124-6.485-4.072-9.297-2.634-3.845-6.814-6.033-11.286-6.976.126.766.033 1.54.076 2.311a25.82 25.82 0 0 1 4.538 2.032c4.241 2.555 6.414 7.276 7.197 11.93 1.272 6.154.453 11.557.813 17.289zM9.439 30.139c.475-.34.525-.729.144-1.194-.398-.381-.83-.415-1.312-.102-1.007.66-1.55 1.533-1.617 2.608.017.542.347.804.974.77.592-.05.88-.355.863-.922.136-.525.449-.915.948-1.16\"/>\u003c/svg>", "merida/bP": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003cpath fill=\"#1f1a17\" d=\"M25 46.448H11.606a13.139 13.139 0 0 1-.99-5.043c0-2.975.863-5.644 2.598-8.018 1.736-2.365 3.971-4.054 6.697-5.067a6.824 6.824 0 0 1-2.861-2.398c-.737-1.071-1.1-2.283-1.1-3.634 0-1.69.575-3.156 1.735-4.392 1.151-1.244 2.574-1.961 4.267-2.15-1.346-.981-2.015-2.283-2.015-3.89 0-1.351.491-2.513 1.482-3.477.982-.964 2.176-1.442 3.581-1.442 1.389 0 2.582.478 3.573 1.442s1.49 2.126 1.49 3.477c0 1.607-.669 2.909-2.015 3.89 1.693.189 3.116.906 4.267 2.15 1.16 1.236 1.736 2.703 1.736 4.392 0 1.351-.373 2.563-1.126 3.634a7.036 7.036 0 0 1-2.862 2.398c2.726 1.013 4.962 2.702 6.697 5.067 1.736 2.374 2.6 5.043 2.6 8.018q0 2.6085-.966 5.043z\"/>\u003c/svg>", "merida/bQ": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003clinearGradient id=\"a\" x1=\"21.253\" x2=\"77.764\" y1=\"37.224\" y2=\"37.36\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#fff\"/>\u003cstop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0\"/>\u003c/linearGradient>\u003cpath fill=\"#1f1a17\" d=\"M24.95 10.752c-.94 0-1.745-.33-2.397-.99s-.974-1.465-.974-2.405c0-.931.322-1.727.974-2.387s1.456-.99 2.396-.99c.923 0 1.727.33 2.396.99a3.23 3.23 0 0 1 1 2.387c0 .94-.33 1.744-1 2.405-.669.66-1.473.99-2.396.99zm15.281 33.19c-.812.71-2.633 1.304-5.46 1.786-2.828.474-6.088.72-9.771.72-3.75 0-7.053-.254-9.898-.745-2.844-.5-4.64-1.118-5.384-1.863l1.566-5.952-.694-3.895L8.405 30.2 6.297 14.774l1.21-.474 6.8 11.455.152-13.64 1.685-.296 5.182 13.716 2.776-14.757h1.72l2.776 14.706L33.73 11.82l1.71.296.153 13.64 6.824-11.48 1.16.541-2.058 15.359-2.21 3.793-.694 3.945zM14.535 11.989c-.948 0-1.752-.322-2.413-.974-.66-.652-.99-1.456-.99-2.396 0-.923.33-1.719.99-2.38s1.465-.99 2.413-.99c.923 0 1.719.33 2.38.99s.99 1.457.99 2.38c0 .94-.33 1.744-.99 2.396a3.266 3.266 0 0 1-2.38.974m20.828 0c-.94 0-1.736-.322-2.387-.974-.652-.652-.982-1.456-.982-2.396 0-.923.33-1.719.982-2.38s1.447-.99 2.387-.99c.948 0 1.753.33 2.413.99s.99 1.457.99 2.38c0 .94-.33 1.744-.99 2.396s-1.465.974-2.413.974M5.4 14.723c-.94 0-1.736-.33-2.388-.982s-.982-1.448-.982-2.396c0-.923.33-1.719.982-2.388C3.664 8.28 4.46 7.95 5.4 7.95c.948 0 1.744.33 2.413 1.007.66.67.99 1.465.99 2.388 0 .948-.33 1.744-.99 2.396a3.323 3.323 0 0 1-2.413.982m39.141 0c-.94 0-1.744-.33-2.404-.982s-.991-1.448-.991-2.396q0-1.3845.99-2.388c.66-.677 1.465-1.007 2.405-1.007.931 0 1.727.33 2.388 1.007.66.67.99 1.465.99 2.388 0 .948-.33 1.744-.99 2.396a3.28 3.28 0 0 1-2.388.982\"/>\u003cpath fill=\"url(#a)\" d=\"M37.2 35.73c-3.04-.84-7.095-1.262-12.15-1.262-5.096 0-9.194.431-12.301 1.286l.372 2.507c3.124-.813 7.095-1.22 11.93-1.22 4.809 0 8.729.398 11.752 1.194zm1.736-4.437c-1.372-.5-3.302-.906-5.791-1.228-2.49-.322-5.233-.483-8.247-.483-2.946 0-5.638.153-8.085.458-2.447.304-4.378.702-5.783 1.202l1.245 2.252c1.388-.406 3.191-.703 5.41-.89 2.21-.177 4.631-.27 7.264-.27s5.063.093 7.29.27q3.3525.2805 5.436.915zm-1.092 11.853-.737-2.93c-3.226-.736-7.281-1.109-12.158-1.109-4.826 0-8.864.373-12.107 1.11l-.788 2.954c3.142-.956 7.443-1.44 12.92-1.44 2.625 0 5.072.136 7.316.399 2.252.262 4.106.601 5.554 1.016\"/>\u003c/svg>", "merida/bR": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003clinearGradient id=\"a\" x1=\"21.192\" x2=\"77.736\" y1=\"37.552\" y2=\"37.429\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#fff\"/>\u003cstop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0\"/>\u003c/linearGradient>\u003cpath fill=\"#1f1a17\" d=\"M28.408 9.22h4.216V5.825h6.799v9.296l-5.503 4.242v11.862l4.216 4.216v5.08h3.793v5.927H8.071V40.52h3.793v-5.08l4.242-4.216V19.363l-5.504-4.242V5.825h6.774V9.22h4.242V5.825h6.79z\"/>\u003cpath fill=\"url(#a)\" d=\"M25.013 35.043h-10.27L13.6 36.11v1.44h22.826v-1.44l-1.143-1.067zM13.6 40.123v2.532h22.826v-2.532zM25.013 13.04h-12.7v1.142l1.812 1.364h21.801l1.761-1.364V13.04zm0 4.19h-8.679l1.482 1.169v1.414h14.393v-1.414l1.482-1.168zm0 13.547h-7.197v1.143l-1.482 1.44h17.357l-1.482-1.44v-1.143z\"/>\u003c/svg>", "merida/wB": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003clinearGradient id=\"a\" x1=\"21.13\" x2=\"77.641\" y1=\"37.592\" y2=\"37.469\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#fff\"/>\u003cstop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0\"/>\u003c/linearGradient>\u003cpath fill=\"#1f1a17\" d=\"M25.447 42.008c-.228.94-.516 1.592-.846 1.956s-.762.745-1.313 1.143c-.592.415-1.295.762-2.108 1.05s-1.71.364-2.7.211l-6.969-.965a2.858 2.858 0 0 0-.762 0c-.22.034-.432.051-.635.051-.347 0-.787.076-1.32.237-.542.152-.957.381-1.254.677l-2.404-3.945c.296-.33.559-.559.787-.694.237-.127.508-.271.821-.415a9.179 9.179 0 0 1 3.074-.822c.466-.033.923-.042 1.363-.025a9.8 9.8 0 0 0 1.397-.05c.89.152 1.786.287 2.684.406.906.127 1.812.254 2.718.39.99 0 1.66-.102 2.006-.297.187-.102.474-.288.872-.55.398-.263.796-.652 1.194-1.169-.88-.093-1.77-.262-2.684-.508a24.094 24.094 0 0 1-2.404-.753l2.582-6.401c-1.295-.745-2.193-1.338-2.71-1.795a5.3 5.3 0 0 1-1.21-1.575c-.432-.762-.711-1.499-.83-2.21a9.341 9.341 0 0 1-.16-1.913c.016-.99.245-2.083.702-3.285.457-1.194 1.312-2.27 2.566-3.21a79.091 79.091 0 0 0 3.056-2.455 27.746 27.746 0 0 0 2.946-2.954c-1.219-.627-1.828-1.626-1.828-2.998 0-.93.321-1.718.973-2.387.652-.66 1.457-.99 2.396-.99.923 0 1.72.33 2.38.99.66.669.99 1.456.99 2.387 0 1.355-.61 2.354-1.829 2.998a26.796 26.796 0 0 0 2.913 2.954c.982.839 2.015 1.66 3.09 2.456 1.236.94 2.083 2.015 2.523 3.209.449 1.202.694 2.294.72 3.285 0 .567-.05 1.202-.17 1.913s-.38 1.448-.795 2.21a6.084 6.084 0 0 1-1.253 1.575c-.5.457-1.389 1.05-2.667 1.795l2.582 6.4a28.57 28.57 0 0 1-2.455.754c-.915.246-1.787.415-2.634.508.381.517.771.906 1.169 1.168.398.263.694.45.897.55.347.196 1.016.297 2.007.297a263.35 263.35 0 0 1 2.692-.39 81.13 81.13 0 0 0 2.718-.406c.44.051.89.068 1.346.051a13.12 13.12 0 0 1 1.406.025 9.627 9.627 0 0 1 3.073.822c.297.144.567.288.805.415.245.135.508.364.804.694l-2.43 3.945c-.296-.296-.711-.525-1.253-.677-.534-.16-.965-.237-1.296-.237-.22 0-.44-.017-.66-.05a2.794 2.794 0 0 0-.753 0l-6.952.964c-.99.153-1.913.085-2.76-.194-.855-.28-1.558-.652-2.1-1.118a20.04 20.04 0 0 1-1.303-1.151c-.322-.322-.593-.957-.805-1.897\"/>\u003cpath fill=\"url(#a)\" d=\"M26.32 39.197c0 1.092.245 2.024.753 2.794.5.77 1.041 1.372 1.626 1.795.905.669 2.235 1 3.987 1 .432 0 1.279-.094 2.532-.28a74.737 74.737 0 0 1 2.48-.356c.627-.076 1.05-.135 1.27-.186a6.53 6.53 0 0 1 1.982.05c.262.068.559.128.88.187a1.6 1.6 0 0 1 .805.38l1.194-1.93a7.372 7.372 0 0 0-2.16-.72c-1.252-.22-2.353-.262-3.301-.151-.28.033-.644.118-1.101.245-.457.136-1.067.263-1.846.372-1.676.272-2.557.399-2.658.399-.644 0-1.203-.077-1.685-.246a10.37 10.37 0 0 1-1.287-.542c-.88-.398-1.77-1.338-2.684-2.81zm-1.762 0h-.795c-.932 1.49-1.812 2.43-2.659 2.811-.398.195-.83.373-1.312.542-.483.17-1.033.246-1.66.246-.118 0-.999-.127-2.658-.398-.788-.11-1.423-.238-1.88-.373a8.828 8.828 0 0 0-1.092-.245c-.948-.11-2.04-.068-3.302.152a7.056 7.056 0 0 0-2.134.72l1.194 1.93c.195-.195.457-.322.779-.381.322-.06.618-.119.88-.186a6.53 6.53 0 0 1 1.982-.051c.22.05.643.11 1.27.186.626.076 1.465.195 2.506.356 1.236.186 2.083.28 2.531.28 1.736 0 3.065-.331 3.988-1 .567-.423 1.1-1.024 1.6-1.795.508-.77.762-1.702.762-2.794m.89-9.347c1.6 0 3.14.127 4.614.372 1.617-.575 2.794-1.481 3.522-2.7a6.745 6.745 0 0 0 .94-3.497c0-.762-.187-1.6-.568-2.523-.38-.915-.999-1.744-1.862-2.49-.974-.812-2.04-1.701-3.2-2.666a33.093 33.093 0 0 1-3.447-3.387c-1.16 1.287-2.311 2.421-3.47 3.387a406.55 406.55 0 0 0-3.176 2.667c-.88.745-1.499 1.574-1.871 2.489-.373.923-.559 1.76-.559 2.523 0 1.27.305 2.438.914 3.497.712 1.219 1.897 2.125 3.548 2.7a27.749 27.749 0 0 1 4.614-.372zm0 4.513c1.938 0 3.793.194 5.579.575l-1.185-3.056a28.297 28.297 0 0 0-4.395-.347c-1.507 0-2.98.118-4.41.347l-1.194 3.056c1.769-.38 3.64-.575 5.604-.575zm0-23.538c1.126 0 1.684-.559 1.684-1.685s-.559-1.693-1.685-1.693-1.684.567-1.684 1.693.558 1.685 1.684 1.685zm0 27.009a18.97 18.97 0 0 0 3.285-.28c1.066-.194 2.1-.423 3.09-.685-1.94-.508-4.064-.77-6.376-.77-2.345 0-4.47.262-6.375.77.957.262 1.973.49 3.048.686a19.46 19.46 0 0 0 3.327.279zm-.89-14.334-2.065-.026c-.56 0-.839-.279-.839-.846 0-.559.28-.838.839-.838h2.065v-2.134c0-.576.297-.872.89-.872.575 0 .872.296.872.872v2.134h2.133c.542 0 .813.28.813.838 0 .567-.271.846-.813.846H26.32v2.032c0 .602-.297.898-.873.898-.592 0-.889-.296-.889-.898z\"/>\u003c/svg>", "merida/wK": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003clinearGradient id=\"a\" x1=\"21.376\" x2=\"77.641\" y1=\"37.346\" y2=\"37.346\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#fff\"/>\u003cstop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0\"/>\u003c/linearGradient>\u003cpath fill=\"#1f1a17\" d=\"M25.821 12.022h-1.76v-3.25h-2.067c-.558 0-.838-.272-.838-.822v-.025c0-.542.28-.813.838-.813h2.066V5.004c0-.585.297-.872.89-.872.575 0 .871.287.871.872v2.108h2.134c.542 0 .813.27.813.813v.025c0 .55-.271.821-.813.821l-2.117.026zM11.03 37.744l-.813-4.64c-.017 0-.042-.033-.076-.101-.085-.119-.322-.271-.711-.457-.381-.195-.838-.517-1.346-.982a41.99 41.99 0 0 1-1.702-1.49 8.509 8.509 0 0 1-1.1-1.237C4.273 27.45 3.705 25.772 3.595 23.8c-.17-1.897.601-3.794 2.303-5.682 1.719-1.88 4.047-2.768 6.968-2.65 1.092.068 2.38.33 3.844.796.483.195.974.39 1.482.576l1.498.584c.263.136.5.271.695.398a4.38 4.38 0 0 1-.127-1.041c0-1.287.457-2.388 1.38-3.302.914-.906 2.023-1.372 3.31-1.389 1.287 0 2.388.466 3.302 1.38.906.915 1.363 2.015 1.363 3.285 0 .263-.034.61-.101 1.042.228-.144.457-.271.669-.373.762-.33 1.76-.72 3.005-1.16 1.423-.482 2.701-.753 3.844-.821 2.921-.136 5.241.753 6.943 2.65 1.668 1.888 2.447 3.785 2.328 5.681-.127 1.973-.703 3.65-1.71 5.038-.33.449-.703.863-1.118 1.253a40.5 40.5 0 0 1-1.66 1.473c-.541.466-1.007.796-1.388.982-.38.186-.6.347-.669.457a.294.294 0 0 1-.05.077c-.017.017-.026.034-.026.05l-.796 4.666 1.643 6.121c-.83.745-2.684 1.355-5.554 1.837-2.879.483-6.206.72-9.974.72-3.835 0-7.214-.254-10.118-.754-2.912-.508-4.741-1.143-5.486-1.896z\"/>\u003cpath fill=\"url(#a)\" d=\"M25.796 29.532c2.845.033 5.444.203 7.806.508 2.37.304 4.225.694 5.563 1.151a126.32 126.32 0 0 0 2.057-1.651 12.018 12.018 0 0 0 1.863-1.846c.787-1.007 1.185-2.337 1.185-3.996 0-1.482-.356-2.726-1.067-3.717-1.27-1.854-3.209-2.777-5.8-2.777-1.557 0-3.149.322-4.792.965-1.439.584-2.531 1.228-3.268 1.94-1.388 1.388-2.421 3.174-3.082 5.35-.228.779-.364 1.49-.406 2.125s-.06 1.287-.06 1.947zm-13.25 6.697c3.14-.796 7.306-1.194 12.505-1.194 5.088 0 9.203.38 12.327 1.143l.618-3.65c-3.327-.871-7.67-1.312-13.047-1.312-5.41 0-9.745.45-13.022 1.338zm25.298 4.41-.737-2.844c-3.276-.728-7.332-1.092-12.158-1.092-4.809 0-8.856.364-12.133 1.092l-.787 2.87c3.158-.923 7.468-1.388 12.946-1.388 5.444 0 9.728.457 12.869 1.363zm.652 2.338c-3.192-1.287-7.68-1.94-13.445-1.94-5.986 0-10.516.661-13.598 1.99 2.913 1.152 7.417 1.736 13.522 1.736 2.912 0 5.562-.16 7.958-.483 2.405-.321 4.25-.762 5.563-1.303M24.077 29.532c-.008-.644-.034-1.287-.068-1.922s-.16-1.347-.372-2.126c-.677-2.21-1.702-3.996-3.082-5.35-.711-.695-1.795-1.347-3.268-1.94-1.685-.66-3.285-.99-4.792-.99-2.608 0-4.547.931-5.8 2.803-.711.99-1.067 2.235-1.067 3.716 0 1.626.398 2.955 1.186 3.997.482.61 1.092 1.227 1.837 1.837s1.44 1.168 2.083 1.66c2.895-1.042 7.34-1.6 13.343-1.685m.872-4.615c.119-.465.212-.787.296-.965.17-.643.356-1.194.576-1.643.093-.279.237-.6.432-.973.186-.373.39-.805.61-1.279.127-.28.27-.626.415-1.033.152-.406.304-.804.448-1.202.136-.33.203-.686.203-1.067 0-.813-.296-1.498-.872-2.066-.575-.575-1.278-.863-2.108-.863-1.964 0-2.955.99-2.955 2.955 0 .38.068.736.203 1.067.365 1.075.644 1.82.839 2.235.22.474.415.906.6 1.278.179.373.34.694.466.974.22.55.398 1.092.55 1.642.035.094.128.415.297.94\"/>\u003c/svg>", "merida/wN": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003clinearGradient id=\"a\" x1=\"21.405\" x2=\"77.641\" y1=\"37.346\" y2=\"37.346\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#fff\"/>\u003cstop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0\"/>\u003c/linearGradient>\u003cpath fill=\"#1f1a17\" d=\"M26.178 9.395c2.6.17 5.004.838 7.222 2.015 2.21 1.169 4.098 2.676 5.656 4.513 1.092 1.287 2.117 2.845 3.082 4.665a28.684 28.684 0 0 1 2.32 5.774 36.511 36.511 0 0 1 1.253 7.46c.177 2.599.262 5.012.262 7.23v5.402H15.468c-.153 0-.22-.407-.212-1.21.009-.814.06-1.466.16-1.965.06-.398.221-.957.467-1.685.254-.728.66-1.609 1.244-2.65.263-.534.89-1.304 1.88-2.32.999-1.016 2.133-2.201 3.429-3.539.745-.762 1.32-1.719 1.744-2.879.423-1.151.601-2.201.533-3.15a8.37 8.37 0 0 1-2.006 1.22c-3.505 1.253-6.045 3.073-7.612 5.452-.118.153-.49.822-1.117 2.015-.33.627-.618 1.059-.847 1.287-.313.314-.77.491-1.363.525-.923.043-1.643-.398-2.16-1.346-.693.203-1.312.288-1.862.254-.923-.347-1.592-.72-2.006-1.117-.847-.847-1.389-1.685-1.651-2.532a9.43 9.43 0 0 1-.381-2.726c0-1.389.855-3.226 2.582-5.512 2.015-2.625 3.09-4.631 3.217-6.003 0-.593.06-1.261.178-2.007a4.198 4.198 0 0 1 .618-1.49c.22-.33.364-.558.432-.677.076-.127.212-.313.415-.559.144-.203.27-.355.372-.457.093-.11.22-.254.373-.44.178-.212.406-.457.694-.745a18.06 18.06 0 0 1-1.067-7.46c3.285 1.169 6.054 3.015 8.28 5.53.551-1.872 1.626-3.387 3.226-4.539 1.321.923 2.371 2.15 3.15 3.666\"/>\u003cpath fill=\"url(#a)\" d=\"M42.976 44.693c-.017 0 0-.449.042-1.346.051-.906.076-1.88.076-2.921.017-2.066.017-4.2 0-6.41a26.837 26.837 0 0 0-.889-6.612c-.567-2.117-1.185-3.92-1.862-5.419-.678-1.498-1.414-2.785-2.21-3.878-1.185-1.786-2.811-3.302-4.86-4.538-2.049-1.244-4.19-2.057-6.426-2.438.152.813.22 1.609.203 2.387-.034.593-.313.89-.847.89-.61 0-.88-.297-.82-.89.05-2.184-.729-4.055-2.33-5.604-1.252 1.32-1.938 2.853-2.031 4.605-.034.585-.33.839-.898.77-.525-.016-.787-.32-.787-.914 0 0 .017-.067.042-.203-.677.22-1.388.525-2.133.923-.474.33-.864.246-1.16-.245-.297-.5-.17-.89.398-1.169.71-.364 1.244-.635 1.608-.821a17.634 17.634 0 0 0-4.86-3.522 17.31 17.31 0 0 0 1.889 6.528c.279.423.211.804-.204 1.134-.465.364-.855.313-1.168-.17a8.87 8.87 0 0 1-.491-.897c-.347.347-.584.61-.694.77-.119.153-.322.483-.61.991-.288.517-.5.94-.635 1.27-.144.415-.212.745-.186 1.008.025.254.05.533.067.855a7.61 7.61 0 0 1-1.007 2.752 133.71 133.71 0 0 1-1.998 3.15 127.607 127.607 0 0 1-1.787 2.675c-.415.601-.728 1.354-.94 2.286-.152.559-.152 1.244 0 2.04.144.805.475 1.431.966 1.88.762.77 1.498 1.126 2.21 1.067.228 0 .541-.093.93-.28.39-.178.687-.525.907-1.041.423-.94.779-1.414 1.067-1.414.406 0 .635.237.668.694 0 .102-.135.517-.397 1.245-.153.33-.348.677-.593 1.041-.322.432-.457.61-.423.542.262.948.702 1.11 1.312.5.178-.178.39-.525.618-1.016q.3555-.75 1.092-2.007c.584-.982 1.202-1.77 1.863-2.388.66-.61 1.244-1.109 1.76-1.481.297-.22.661-.466 1.093-.745.432-.288 1.008-.576 1.736-.872.576-.229 1.219-.517 1.922-.856s1.329-.77 1.87-1.303c.763-.745 1.347-1.66 1.762-2.752.22-.61.296-1.363.245-2.26-.144-.56.136-.839.847-.839.533 0 .83.271.898.821 0 1.863-.534 3.565-1.592 5.106.347 1.058.44 2.218.27 3.471-.143 1.008-.499 2.091-1.05 3.243-.558 1.143-1.676 2.421-3.36 3.827-3.43 2.845-5.046 5.774-4.86 8.78h12.175zM9.338 29.613c-.483.297-.77.695-.872 1.194.017.542-.237.839-.762.89-.584.067-.88-.178-.898-.746.068-1.092.55-1.955 1.465-2.599.432-.347.83-.322 1.194.093.364.449.322.838-.127 1.169zm7.366-11.827c.212.33.296.677.245 1.041-.16 1.058-.753 1.499-1.76 1.338a1.596 1.596 0 0 1-.72-.296c-.06.076-.161.262-.297.541-.178.534-.525.712-1.041.55-.508-.202-.711-.575-.593-1.117.745-1.905 2.091-3.209 4.039-3.92.567-.17.94 0 1.117.491.204.534.051.898-.448 1.092a2.745 2.745 0 0 1-.271.136c-.085.042-.17.093-.271.144\"/>\u003c/svg>", "merida/wP": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003clinearGradient id=\"a\" x1=\"21.13\" x2=\"77.764\" y1=\"37.346\" y2=\"37.469\" gradientTransform=\"matrix(1 0 0 .97324 0 1.243)\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#fff\"/>\u003cstop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0\"/>\u003c/linearGradient>\u003cpath fill=\"#1f1a17\" d=\"M25 46.448H11.606a13.139 13.139 0 0 1-.99-5.043c0-2.975.863-5.644 2.598-8.018 1.736-2.365 3.971-4.054 6.697-5.067a6.824 6.824 0 0 1-2.861-2.398c-.737-1.071-1.1-2.283-1.1-3.634 0-1.69.575-3.156 1.735-4.392 1.151-1.244 2.574-1.961 4.267-2.15-1.346-.981-2.015-2.283-2.015-3.89 0-1.351.491-2.513 1.482-3.477.982-.964 2.176-1.442 3.581-1.442 1.389 0 2.582.478 3.573 1.442.99.964 1.49 2.126 1.49 3.477 0 1.607-.669 2.909-2.015 3.89 1.693.189 3.116.906 4.267 2.15 1.16 1.236 1.736 2.703 1.736 4.392 0 1.351-.373 2.563-1.126 3.634a7.036 7.036 0 0 1-2.862 2.398c2.726 1.013 4.962 2.702 6.697 5.067 1.736 2.374 2.6 5.043 2.6 8.018q0 2.6085-.966 5.043z\"/>\u003cpath fill=\"url(#a)\" d=\"M25 44.808h12.175a11.79 11.79 0 0 0 .525-3.403c0-2.513-.711-4.787-2.142-6.831-1.43-2.044-3.277-3.552-5.52-4.516-1.584-.62-1.643-.659-1.643-1.738 0-.849.559-1.475 1.668-1.879 1.533-1.046 2.303-2.43 2.303-4.153 0-1.244-.432-2.324-1.287-3.263-.864-.931-1.905-1.467-3.124-1.615-1-.083-1.49-.626-1.49-1.64 0-.453.178-.873.542-1.26.897-.676 1.346-1.558 1.346-2.654 0-.898-.339-1.673-1-2.315-.66-.643-1.447-.964-2.353-.964-.94 0-1.744.32-2.396.964a3.136 3.136 0 0 0-.974 2.315c0 1.08.44 1.961 1.338 2.653.364.355.542.775.542 1.261 0 1.014-.483 1.557-1.465 1.64a4.9 4.9 0 0 0-3.133 1.615c-.855.94-1.278 2.019-1.278 3.263 0 1.722.77 3.107 2.303 4.153 1.11.412 1.668 1.046 1.668 1.879 0 1.08-.068 1.118-1.668 1.738-2.244.964-4.081 2.472-5.503 4.516-1.423 2.044-2.134 4.318-2.134 6.831 0 1.195.178 2.324.525 3.403z\"/>\u003c/svg>", "merida/wQ": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003clinearGradient id=\"a\" x1=\"21.253\" x2=\"77.641\" y1=\"37.224\" y2=\"37.346\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#fff\"/>\u003cstop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0\"/>\u003c/linearGradient>\u003cpath fill=\"#1f1a17\" stroke=\"#1f1a17\" stroke-width=\".076\" d=\"M44.541 14.723c-.94 0-1.744-.33-2.404-.982s-.991-1.448-.991-2.396q0-1.3845.99-2.388c.66-.677 1.465-1.007 2.405-1.007.931 0 1.727.33 2.388 1.007.66.67.99 1.465.99 2.388 0 .948-.33 1.744-.99 2.396a3.28 3.28 0 0 1-2.388.982zm-4.31 29.219c-.812.71-2.633 1.304-5.46 1.786-2.828.474-6.088.72-9.771.72-3.75 0-7.053-.254-9.898-.745-2.844-.5-4.64-1.118-5.384-1.863l1.566-5.952-.694-3.895L8.405 30.2 6.297 14.774l1.21-.474 6.8 11.455.152-13.64 1.685-.296 5.182 13.716 2.776-14.757h1.72l2.776 14.706L33.73 11.82l1.71.296.153 13.64 6.824-11.48 1.16.541-2.058 15.359-2.21 3.793-.694 3.945zM14.535 11.988c-.948 0-1.752-.321-2.413-.973-.66-.652-.99-1.456-.99-2.396 0-.923.33-1.719.99-2.38s1.465-.99 2.413-.99c.923 0 1.719.33 2.38.99s.99 1.457.99 2.38c0 .94-.33 1.744-.99 2.396a3.266 3.266 0 0 1-2.38.973zM5.4 14.723c-.94 0-1.736-.33-2.388-.982s-.982-1.448-.982-2.396c0-.923.33-1.719.982-2.388C3.664 8.28 4.46 7.95 5.4 7.95c.948 0 1.744.33 2.413 1.007.66.67.99 1.465.99 2.388 0 .948-.33 1.744-.99 2.396a3.323 3.323 0 0 1-2.413.982zm19.55-3.97c-.94 0-1.745-.33-2.397-.991-.652-.66-.974-1.465-.974-2.405 0-.931.322-1.727.974-2.387s1.456-.99 2.396-.99c.923 0 1.727.33 2.396.99a3.23 3.23 0 0 1 1 2.387c0 .94-.33 1.744-1 2.405-.669.66-1.473.99-2.396.99zm10.413 1.235c-.94 0-1.736-.321-2.387-.973-.652-.652-.983-1.456-.983-2.396 0-.923.33-1.719.983-2.38s1.447-.99 2.387-.99c.948 0 1.753.33 2.413.99s.99 1.457.99 2.38c0 .94-.33 1.744-.99 2.396s-1.465.973-2.413.973z\"/>\u003cpath fill=\"url(#a)\" stroke=\"#1f1a17\" stroke-width=\".076\" d=\"M38.217 43.044c-3.023-1.253-7.417-1.88-13.166-1.88-5.876 0-10.313.644-13.327 1.931 2.896 1.143 7.316 1.71 13.25 1.71 2.845 0 5.445-.152 7.798-.465 2.363-.314 4.175-.745 5.445-1.296zM24.949 9.017c1.11 0 1.66-.56 1.66-1.66 0-1.092-.55-1.642-1.66-1.642-1.092 0-1.634.55-1.634 1.642 0 1.1.542 1.66 1.634 1.66zm12.624 24.976c-3.192-.812-7.366-1.21-12.522-1.21-5.292 0-9.517.406-12.675 1.236l.373 2.379c3.217-.762 7.323-1.143 12.302-1.143 4.944 0 8.975.372 12.099 1.117zm.618-1.49 1.617-2.853a6.432 6.432 0 0 1-2.43.474c-2.218 0-3.987-.897-5.308-2.7-.99.82-2.1 1.235-3.328 1.235-1.583 0-2.853-.618-3.793-1.862-1.058 1.16-2.32 1.744-3.793 1.744-1.194 0-2.286-.406-3.276-1.22-1.389 1.77-3.184 2.65-5.385 2.65a7.055 7.055 0 0 1-2.506-.465l1.735 2.972c3.21-.923 7.62-1.389 13.225-1.389 5.707 0 10.118.474 13.242 1.414zm-11.108-5.926-2.108-12.133-2.109 11.989c.051-.034.161-.119.348-.254.38-.745.956-1.118 1.735-1.118.847 0 1.389.373 1.634 1.118.102.101.271.237.5.398zm6.866.474V15.56l-4.09 11.261c.314-.11.577-.262.797-.44.33-.415.779-.627 1.338-.627.66 0 1.193.297 1.591.872.043.068.102.136.17.212.067.076.135.144.194.212zm-13.936-.347L15.95 15.562v11.336c.043-.067.119-.144.22-.245.33-.694.872-1.042 1.634-1.042.627 0 1.143.263 1.541.796.449.195.67.297.67.297zm-6.3 1.388L8.38 18.89l1.363 8.382c.94.66 1.863.99 2.752.99.347 0 .753-.059 1.219-.169zm22.395.119c.381.118.805.178 1.27.178 1.008 0 1.948-.314 2.828-.94l1.363-8.585zm1.49 12.556-.745-2.803c-3.242-.71-7.205-1.066-11.904-1.066-4.648 0-8.61.355-11.878 1.066l-.771 2.828c3.073-.931 7.298-1.388 12.675-1.388 5.24 0 9.448.448 12.623 1.363zM14.535 10.253c1.084 0 1.634-.542 1.634-1.634s-.55-1.634-1.634-1.634c-1.109 0-1.668.542-1.668 1.634s.56 1.634 1.668 1.634zm20.828 0c1.11 0 1.668-.542 1.668-1.634s-.559-1.634-1.668-1.634c-1.083 0-1.634.542-1.634 1.634s.55 1.634 1.634 1.634zM5.4 12.988c1.109 0 1.668-.55 1.668-1.643 0-1.11-.56-1.66-1.668-1.66-1.084 0-1.634.55-1.634 1.66 0 1.092.55 1.643 1.634 1.643zm39.141 0c1.092 0 1.643-.55 1.643-1.643 0-1.11-.55-1.66-1.643-1.66-1.1 0-1.66.55-1.66 1.66 0 1.092.56 1.643 1.66 1.643z\"/>\u003c/svg>", "merida/wR": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003clinearGradient id=\"a\" x1=\"21.376\" x2=\"77.641\" y1=\"37.469\" y2=\"37.469\" gradientUnits=\"userSpaceOnUse\">\u003cstop offset=\"0\" stop-color=\"#fff\"/>\u003cstop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0\"/>\u003c/linearGradient>\u003cpath fill=\"#1f1a17\" d=\"M28.408 9.22h4.216V5.825h6.799v9.296l-5.503 4.242v11.862l4.216 4.216v5.08h3.793v5.927H8.071V40.52h3.793v-5.08l4.242-4.216V19.363l-5.504-4.242V5.825h6.774V9.22h4.242V5.825h6.79z\"/>\u003cpath fill=\"url(#a)\" d=\"m33.073 17.678 3.15-2.557h-22.42l3.175 2.557zm7.197 24.528H9.756v2.557H40.27zm-3.844-5.055H13.6v3.37h22.826zm-4.217-17.788H17.816v11.862h14.393zm5.504-5.927V7.51h-3.395v3.395h-7.646V7.51h-3.344v3.395h-7.62V7.51h-3.395v5.926zm-1.914 22.005-2.548-2.531H16.8l-2.6 2.531z\"/>\u003c/svg>", "tatiana/bB": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003cpath fill=\"#545454\" stroke=\"#1e1e1e\" stroke-linejoin=\"round\" stroke-width=\"1.5\" d=\"M25.004 5.75c-1.683 0-3.047 1.099-3.047 2.453 0 .503.194.993.554 1.405-2.54 3.306-8.781 9.8-8.985 16.336-.087 3.375 3.933 8.723 4.107 9.26.174.535 1.333.933 3.268 1.176-1.33 4.59-10.098-1.079-14.147 3.37l1.842 4.5c5.573-3.122 9.967 3.15 16.409-3.422v.001c6.44 6.57 10.835.299 16.407 3.421l1.842-4.5c-4.05-4.448-12.817 1.22-14.148-3.37 1.936-.243 3.095-.64 3.269-1.177.174-.536 4.193-5.884 4.107-9.26-.205-6.535-6.445-13.028-8.986-16.335.36-.412.554-.902.554-1.405 0-1.354-1.363-2.452-3.046-2.453z\" style=\"paint-order:normal\"/>\u003cpath d=\"M25.004 21.106c-.699 0-1.02.342-1.02 1.025v2.453h-2.388c-.64 0-.96.31-.96.931 0 .622.32.932.96.932h2.389V28.9c0 .683.35 1.025 1.019 1.025.67 0 1.02-.342 1.02-1.025v-2.453h2.475c.612 0 .932-.31.932-.932 0-.62-.32-.931-.932-.931h-2.476V22.13c0-.683-.35-1.025-1.019-1.025z\" class=\"st32\" opacity=\".5\"/>\u003cpath d=\"M25.004 5.75c-.827 0-1.62.27-2.194.75 3.937.194 4.045 2.262 3.072 3.475 1.102 2.394 2.82 4.2 4.161 6.431 0 0 11.604 21.888-13.358 17.253 0 0 .63 1.553 2.03 2.28.7.364 1.164.396 2.185.441 1.324.08 5.334.537 6.306.69 1.937 7.056 13.332.012 15.127 4.93l.921-2.249c-3.726-4.452-9.996 1.063-14.057-3.31 1.38-.214 2.392-.603 2.954-.898 0-.143 4.422-6.065 4.331-9.6-.204-6.534-6.443-13.026-8.985-16.334.36-.412.554-.904.554-1.407 0-1.354-1.364-2.452-3.047-2.452\" opacity=\".4\" style=\"opacity:.25;paint-order:normal\"/>\u003cpath fill=\"#fff\" d=\"M23.797 6.898c-.714.32-1.265.95-1.002 1.779.085.32.315.507.466.79a.91.91 0 0 1-.143.73c-1.576 1.946-5.566 6.411-7.414 10.599-.704 1.735-1.565 3.746-1.396 5.648.475 3.413 3.388 7.392 3.388 7.392s-2.053-4.357-2.246-7.021c-.032-7.08 5.8-12.424 8.301-17.1-.379-1.577-1.172-1.464.046-2.817M9.01 43.191c0-.058-1.345-3.262-1.345-3.262 2.92-2.56 8.37-.3 11.229-.952-4.286.847-7.639-.51-10.069 1.09z\" opacity=\".25\"/>\u003c/svg>", "tatiana/bK": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003cg stroke-width=\"1.04\">\u003cpath fill=\"#545454\" stroke=\"#141414\" stroke-width=\"1.559\" d=\"M3281.9-2090.7c6.361 0 11.51-.56 11.51-1.249l1.342-6.525c11.336-7.821 6.689-19.658-3.35-19.615-2.083.01-4.893.53-6.264 1.338l-.876-4.1h3.895c1.17.13 1.77-1.6 1.77-2.668 0-1.067-.592-2.667-1.77-2.667h-3.388v-3.092c0-.97-1.804-1.455-2.89-1.455s-2.892.485-2.892 1.455v3.092h-3.388c-1.18 0-1.77 1.6-1.77 2.667 0 1.068.6 2.799 1.77 2.668h3.895l-.876 4.1c-1.37-.807-4.18-1.328-6.264-1.338-10.038-.043-14.685 11.794-3.35 19.615l1.342 6.525c0 .689 5.15 1.246 11.51 1.249h.023z\" style=\"paint-order:normal\" transform=\"matrix(.96234 0 0 .9617 -3133.3 2054.9)\"/>\u003cpath d=\"M3287.7-2126.4c-.55-.01-.968.097-.986.185.738.752 3.757 4.344-3.738 3.792-.902.506.15 7.329.891 9.249 0 0 1.22-.547 2.05-.977 14.764-4.253 12.707 12.372 3.903 15.299-5.255.795-13.114 1.12-18.294.35l.413 2.538c6.744.603 6.596.464 15.112.59 4.2 2.842-11.95 3.965-16.7 3.396.092.263 23.03 1.225 23.058.036l1.342-6.56c11.335-7.821 6.69-19.657-3.348-19.615-.876 0-1.877.103-2.849.271l-3.411 1.065-.876-4.099h3.894c1.027.294 1.743-1.58 1.77-2.668.151-2.251-1.43-2.704-2.228-2.852z\" opacity=\".4\" style=\"opacity:.25\" transform=\"matrix(.96234 0 0 .9617 -3133.3 2054.9)\"/>\u003cpath fill=\"#fff\" d=\"M3282.9-2129.8c-.942-.253-2.572-.194-3.17.55-.044.056-.034.215-.033.296l.028 3.576h-3.453c-.296 0-.787-.016-.97.088-.37.206-.717.94-.75 1.79-.027.689.5 1.896.877 1.93.237.02.576-.029 1.182-.01-1.884-.7-1.398-3.503-.2-3.451l3.63-.028-.046-3.143c-.014-.97.65-1.471 1.737-1.471.427 0 1.428.04 1.924.191-.519-.301-.757-.316-.757-.316zm-3 10.6-.77 3.661c-1.37-.807-4.11-1.766-6.193-1.775-9.415-.753-14.415 10.655-3.24 18.389l1.349 6.62.108.015-.452-6.716c-10.51-7.743-6.864-17.498 3.174-17.455 2.084.01 4.254.978 5.625 1.785l.908-6.87z\" opacity=\".25\" style=\"paint-order:normal\" transform=\"matrix(.96234 0 0 .9617 -3133.3 2054.9)\"/>\u003c/g>\u003c/svg>", "tatiana/bN": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003cpath d=\"m22.803 5.768-2.495.468-.995 3.425-2.169-1.423-1.427.424.76 4.951-9.702 14.98c-.358 5.956 1.871 6.017 6.143 7.647 4.973-7.019 10.689-5.016 15.371-10.323.563 6.622-15.845 9.2-13.646 18.275l27.09.058c3.811-16.778 1.02-27.75-14.607-33.796z\" style=\"clip-rule:evenodd;fill-rule:evenodd;fill:#545454;image-rendering:optimizeQuality;paint-order:normal;shape-rendering:geometricPrecision;stroke-linejoin:round;stroke-width:1.5;stroke:#1e1e1e\"/>\u003cpath d=\"M21.619 17.718c-.45-.01-.835.285-1.09.609-.414.533-.63 1.178-.748 1.82-.044.278-.094.558-.077.838.026.098.144.063.217.044.632-.118 1.29-.128 1.907-.316.447-.14.801-.464 1.034-.84.233-.36.333-.773.471-1.168.061-.138.045-.315-.096-.407-.232-.16-.513-.242-.772-.356-.254-.097-.505-.23-.788-.224h-.059z\" style=\"clip-rule:evenodd;fill-rule:evenodd;image-rendering:optimizeQuality;opacity:.5;paint-order:fill markers stroke;shape-rendering:geometricPrecision\"/>\u003cpath d=\"m22.803 5.768-1.247.234 3.807 5.702c19.045 8.125 18.868 24.79 6.86 32.524l9.51.021c3.81-16.778 1.023-27.75-14.604-33.796z\" style=\"clip-rule:evenodd;fill-rule:evenodd;image-rendering:optimizeQuality;opacity:.25;shape-rendering:geometricPrecision\"/>\u003cpath d=\"M16.586 9.211c.146 1.706.874 4.43.571 4.836l-9.61 14.73c-.323 3.61 1.066 4.888 1.342 4.832-.087.01-1.418-2.128-.53-4.647l9.67-14.883-1.432-4.858c-.14-.132.159.072-.01-.01z\" style=\"clip-rule:evenodd;fill-rule:evenodd;fill:#fff;image-rendering:optimizeQuality;opacity:.25;paint-order:normal;shape-rendering:geometricPrecision\"/>\u003cpath d=\"M27.442 25.617s2.02-2.624 1.99-3.823 1.065 5.553-1.303 6.363c-.098-.413.272-1.709.198-1.993-.32-1.224-.884-.417-.885-.547z\" style=\"clip-rule:evenodd;fill-rule:evenodd;image-rendering:optimizeQuality;opacity:.25;shape-rendering:geometricPrecision;stroke-width:.26458px;stroke:#000\"/>\u003cpath d=\"M28.727 28.005c-2.834 6.232-14.734 8.14-13.325 15.542-1.072-6.537 13.176-8.88 13.325-15.542\" style=\"fill:#fff;opacity:.25\"/>\u003cpath d=\"M10.763 28.109s-.047 2.386-1.561 2.185c0 0-1.834-1.016 1.561-2.185\" style=\"fill:#000;opacity:.5\"/>\u003c/svg>", "tatiana/bP": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003cpath d=\"M25 11.961c-3.39 0-6.032 2.505-6.032 5.818 0 1.704.716 3.333 1.976 4.514-3.896 1.692-3.644 2.322-3.236 6.479h3.776c-1.66 8.227-9.02 6.338-8.862 15.47h24.755c.16-9.132-7.201-7.242-8.861-15.47h3.776c.408-4.157.66-4.787-3.237-6.48a6.189 6.189 0 0 0 1.976-4.513c0-3.313-2.64-5.818-6.031-5.818z\" style=\"fill:#545454;paint-order:normal;stroke-linejoin:round;stroke-width:1.5;stroke:#1e1e1e\"/>\u003cpath d=\"M24.999 11.96c-.594 0-1.164.081-1.702.226 8.042 1.26 6.731 8.948 2.355 10.106 1.836.664 3.7 1.606 4.342 2.453.58.767.142 2.534.142 2.534l-12.555.204.128 1.02 5.694.021c1.711 8.098 14.126 6.628 13.968 15.718.158-9.09-7.118-7.642-8.829-15.74h3.752c.309-4.98 1.019-3.604-3.238-6.21a6.198 6.198 0 0 0 1.976-4.513c0-3.314-2.643-5.82-6.033-5.82z\" style=\"fill:#000;opacity:.25\"/>\u003cpath d=\"M23.738 12.775c-.301-.106-4.279 1.244-3.986 5.297.12 1.658 1.217 3.176 1.38 3.141l.493.559s-.946-1.995-.946-3.7c0-3.157 3.064-5.3 3.064-5.3zm-1.571 16.489c-1.968 8.064-8.231 6.47-8.75 14.133v-.016c1.76-6.292 7.394-5.506 9.136-14.063z\" style=\"fill:#fff;opacity:.25;paint-order:normal\"/>\u003cpath d=\"M22.256 22.461c-1.397.672-3.813 1.37-3.942 2.788l1.761-.404c.144-.32.641-1.406 2.21-2.392z\" style=\"fill:#fff;opacity:.25\"/>\u003c/svg>", "tatiana/bQ": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003cg stroke-width=\"1.026\">\u003cpath fill=\"#545454\" stroke=\"#1e1e1e\" stroke-width=\"1.538\" d=\"M3475.9-2129.1a4.37 4.37 0 0 0-4.373 4.367c0 1.98 1.34 3.71 3.258 4.216v11.158l-5.362-7.492c.485-.72.746-1.568.746-2.435a4.37 4.37 0 0 0-4.375-4.367 4.37 4.37 0 0 0-4.373 4.367c.065 2.14 1.935 3.816 4.328 4.365l.88 4.236 1.76 8.474 2.765 5.191 1.12 6.47c0 .801 4.318 1.45 9.647 1.45s9.648-.649 9.648-1.45l1.12-6.47 2.765-5.19 1.76-8.475.879-4.236c2.393-.55 4.264-2.225 4.328-4.365a4.37 4.37 0 0 0-4.373-4.367 4.37 4.37 0 0 0-4.374 4.367c0 .867.26 1.715.745 2.435l-5.361 7.493v-11.16a4.368 4.368 0 0 0 3.257-4.215 4.37 4.37 0 0 0-4.373-4.367 4.37 4.37 0 0 0-4.374 4.367c0 1.425.702 2.759 1.873 3.573l-3.52 10.364-3.52-10.364a4.358 4.358 0 0 0 1.874-3.573 4.37 4.37 0 0 0-4.374-4.367z\" style=\"paint-order:normal\" transform=\"matrix(.98735 0 0 .96296 -3412.8 2056)\"/>\u003cpath d=\"M3498.4-2124c.95.986 3.299 5.321-2.077 8.733l-5.191 13.456c-6.962 1.255-14.694 1.553-20.32-.42l1.905 3.125c6.593 2.295 17.806.487 17.806.487-1.074 3.57-2.579 6.848-5.665 9.425 0 0 4.52.12 6.612-1.376l1.57-6.797 2.765-5.19 1.76-8.474.879-4.236c2.393-.55 4.264-2.225 4.328-4.365a4.37 4.37 0 0 0-4.372-4.368\" opacity=\".4\" style=\"opacity:.25\" transform=\"matrix(.98735 0 0 .96296 -3412.8 2056)\"/>\u003cpath fill=\"#010101\" d=\"M3475.9-2129.1c-.265 0-.524.028-.776.073 3.03 1.854 2.41 6 1.605 7.374l5.192 8.659-.776-1.801-2.744-6.364a4.357 4.357 0 0 0 1.874-3.574 4.37 4.37 0 0 0-4.375-4.367m12 0c-.265 0-.524.028-.776.073 4.562 1.318 1.776 6.566.654 6.989l1.238 10.482v-8.961a4.368 4.368 0 0 0 3.257-4.216 4.37 4.37 0 0 0-4.373-4.367m-22.2 5.4c-.266 0-.524.027-.776.073 3.285 1.245 3.06 4.466 2.378 6.646l7.388 7.575-5.361-7.492a4.36 4.36 0 0 0 .745-2.435 4.37 4.37 0 0 0-4.374-4.367\" opacity=\".25\" style=\"paint-order:normal\" transform=\"matrix(.98735 0 0 .96296 -3412.8 2056)\"/>\u003cpath fill=\"#fff\" d=\"M6.887 12.406s-3.273 2.607.121 5.31c-.22-.55-.906-3.764-.121-5.31m10.466-5.489c-.36-.155-3.303 2.198-1.152 5.149.099-.478-.836-3.765 1.152-5.149m12.144-.096c-.359-.155-3.504 2.177-1.308 5.201-.168-.554-.718-4.233 1.308-5.2zM9.75 18.858l2.653 12.572 2.754 5.045 1.087 6.177.702.226-1.085-6.452-2.804-4.972zm29.72-6.741c-.36-.155-3.474 2.267-1.293 5.246-.21-.984-1.033-4.354 1.292-5.246z\" opacity=\".25\"/>\u003c/g>\u003c/svg>", "tatiana/bR": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003cg stroke-width=\"1.079\">\u003cpath d=\"m3329.1-2128.5-.643 2.608-3.389.194-.589-2.593-4.87 1.003v7.87c.846 2.112 1.968 2.466 3.027 3.027h2.162l-3.148 17.25c-4.314 2.456-5.284 3.57-5.284 8.502h31.034c0-4.933-.97-6.046-5.283-8.502l-3.148-17.25h2.161c1.06-.56 2.182-.915 3.027-3.027v-7.87l-4.87-1.003-.589 2.592-3.388-.194-.643-2.608h-2.784z\" style=\"fill:#545454;stroke-width:1.6185;stroke:#1e1e1e\" transform=\"matrix(.91877 0 0 .93482 -3036.3 1998.5)\"/>\u003cpath d=\"M3341.8-2127.8c4.172 12.439-14.069 10.218-21.331 9.793 0 0 .085 1.6 2.246 1.604h2.197-.036l-.092.503c13.852-1.045 11.329 3.048 13.773 15.557l-16.717.578-.111.613-1.051.613c5.434.595 23.899-3.102 22.257 7.89h4.543c.262-5.094-1.767-6.688-5.284-8.503l-2.962-17.53c.3-.194.96 0 1.922-.161 1.28-.213 2.624-1.483 3.08-2.748v-7.554z\" opacity=\".4\" style=\"opacity:.25\" transform=\"matrix(.91877 0 0 .93482 -3036.3 1998.5)\"/>\u003cpath fill=\"#fff\" d=\"m14.384 10.418 2.172-.444c-1.21.475-1.62 3.045-2.105 6.36-.145.994-.068-5.916-.068-5.916zm8.544-.935-.572 2.4 1.947-2.407zm9.372.281-.5 2.303 1.411-2.109zM19.07 20.608l-2.738 15.027L19.819 20.7zM11.444 43.23c-.013-.043-.031-1.011.152-1.914.209-1.022.696-2.007 1.488-2.64 1.462-1.168 2.688-1.829 2.826-1.833-2.104 1.629-4.051 3.62-4.466 6.387\" opacity=\".25\"/>\u003c/g>\u003c/svg>", "tatiana/wB": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003cpath fill=\"#e9e9e9\" stroke=\"#2a2a2a\" stroke-linejoin=\"round\" stroke-width=\"1.5\" d=\"M25 5.75c-1.683 0-3.047 1.099-3.047 2.453 0 .503.194.993.554 1.405-2.54 3.306-8.781 9.8-8.985 16.336-.087 3.375 3.933 8.723 4.107 9.26.174.535 1.333.933 3.268 1.176-1.33 4.59-10.097-1.079-14.147 3.37l1.842 4.5c5.573-3.122 9.967 3.15 16.408-3.422v.001c6.44 6.57 10.835.299 16.407 3.421l1.842-4.5c-4.05-4.448-12.817 1.22-14.148-3.37 1.936-.243 3.095-.64 3.269-1.177.174-.536 4.194-5.884 4.107-9.26-.205-6.535-6.445-13.028-8.986-16.335.36-.412.554-.902.554-1.405 0-1.354-1.363-2.452-3.046-2.453z\" style=\"paint-order:normal\"/>\u003cpath d=\"M25 21.106c-.699 0-1.02.342-1.02 1.025v2.453h-2.388c-.64 0-.96.31-.96.931 0 .622.32.932.96.932h2.389V28.9c0 .683.35 1.025 1.019 1.025.67 0 1.02-.342 1.02-1.025v-2.453h2.475c.612 0 .932-.31.932-.932 0-.62-.32-.931-.932-.931h-2.476V22.13c0-.683-.35-1.025-1.019-1.025z\" class=\"st32\" opacity=\".5\"/>\u003cpath d=\"M25 5.75c-.827 0-1.62.27-2.194.75 3.937.194 4.045 2.262 3.072 3.475 1.102 2.394 2.82 4.2 4.161 6.431 0 0 11.604 21.888-13.358 17.253 0 0 .63 1.553 2.03 2.28.7.364 1.164.396 2.185.441 1.323.08 5.334.537 6.306.69 1.937 7.056 13.332.012 15.127 4.93l.921-2.249c-3.726-4.452-9.996 1.063-14.057-3.31 1.38-.214 2.392-.603 2.954-.898 0-.143 4.422-6.065 4.331-9.6-.204-6.534-6.443-13.026-8.984-16.334.359-.412.553-.904.553-1.407 0-1.354-1.364-2.452-3.047-2.452\" opacity=\".4\" style=\"opacity:.2;paint-order:normal\"/>\u003cpath fill=\"#fff\" d=\"M23.793 6.898c-.714.32-1.265.95-1.002 1.779.085.32.315.507.466.79a.91.91 0 0 1-.143.73c-1.576 1.946-5.566 6.411-7.414 10.599-.704 1.735-1.565 3.746-1.396 5.648.475 3.413 3.388 7.392 3.388 7.392s-2.053-4.357-2.246-7.021c-.032-7.08 5.8-12.424 8.301-17.1-.379-1.577-1.172-1.464.046-2.817M9.007 43.191c0-.058-1.345-3.262-1.345-3.262 2.92-2.56 8.369-.3 11.229-.952-4.286.847-7.639-.51-10.07 1.09z\"/>\u003c/svg>", "tatiana/wK": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003cg stroke-width=\"1.04\">\u003cpath fill=\"#e9e9e9\" stroke=\"#2a2a2a\" stroke-width=\"1.559\" d=\"M3281.9-2090.7c6.361 0 11.51-.56 11.51-1.249l1.342-6.525c11.336-7.821 6.689-19.658-3.35-19.615-2.083.01-4.893.53-6.264 1.338l-.876-4.1h3.895c1.17.13 1.77-1.6 1.77-2.668 0-1.067-.592-2.667-1.77-2.667h-3.388v-3.092c0-.97-1.804-1.455-2.89-1.455s-2.892.485-2.892 1.455v3.092h-3.388c-1.18 0-1.77 1.6-1.77 2.667 0 1.068.6 2.799 1.77 2.668h3.895l-.876 4.1c-1.37-.807-4.18-1.328-6.264-1.338-10.038-.043-14.685 11.794-3.35 19.615l1.342 6.525c0 .689 5.15 1.246 11.51 1.249h.023z\" style=\"paint-order:normal\" transform=\"matrix(.96234 0 0 .9617 -3133.3 2054.9)\"/>\u003cpath d=\"M3287.7-2126.4c-.55-.01-.968.097-.986.185.738.752 3.757 4.344-3.738 3.792-.902.506.15 7.329.891 9.249 0 0 1.22-.547 2.05-.977 14.764-4.253 12.707 12.372 3.903 15.299-5.255.795-13.114 1.12-18.294.35l.413 2.538c6.744.603 6.596.464 15.112.59 4.2 2.842-11.95 3.965-16.7 3.396.092.263 23.03 1.225 23.058.036l1.342-6.56c11.335-7.821 6.69-19.657-3.348-19.615-.876 0-1.877.103-2.849.271l-3.411 1.065-.876-4.099h3.894c1.027.294 1.743-1.58 1.77-2.668.151-2.251-1.43-2.704-2.228-2.852z\" opacity=\".4\" style=\"opacity:.2\" transform=\"matrix(.96234 0 0 .9617 -3133.3 2054.9)\"/>\u003cpath fill=\"#fff\" d=\"M3282.9-2129.8c-.942-.253-2.572-.194-3.17.55-.044.056-.034.215-.033.296l.028 3.576h-3.453c-.296 0-.787-.016-.97.088-.37.206-.717.94-.75 1.79-.027.689.5 1.896.877 1.93.237.02.576-.029 1.182-.01-1.884-.7-1.398-3.503-.2-3.451l3.63-.028-.046-3.143c-.014-.97.65-1.471 1.737-1.471.427 0 1.428.04 1.924.191-.519-.301-.757-.316-.757-.316zm-3 10.6-.77 3.661c-1.37-.807-4.11-1.766-6.193-1.775-9.415-.753-14.415 10.655-3.24 18.389l1.349 6.62.108.015-.452-6.716c-10.51-7.743-6.864-17.498 3.174-17.455 2.084.01 4.254.978 5.625 1.785l.908-6.87z\" style=\"paint-order:normal\" transform=\"matrix(.96234 0 0 .9617 -3133.3 2054.9)\"/>\u003c/g>\u003c/svg>", "tatiana/wN": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003cpath d=\"m22.803 5.768-2.495.468-.995 3.425-2.169-1.423-1.427.424.76 4.951-9.702 14.98c-.358 5.956 1.871 6.017 6.143 7.647 4.973-7.019 10.689-5.016 15.371-10.323.563 6.622-15.845 9.2-13.646 18.275l27.09.058c3.811-16.778 1.02-27.75-14.607-33.796z\" style=\"clip-rule:evenodd;fill-rule:evenodd;fill:#e9e9e9;image-rendering:optimizeQuality;paint-order:normal;shape-rendering:geometricPrecision;stroke-linejoin:round;stroke-width:1.5;stroke:#2a2a2a\"/>\u003cpath d=\"M21.619 17.718c-.45-.01-.835.285-1.09.609-.414.533-.63 1.178-.748 1.82-.044.278-.094.558-.077.838.026.098.144.063.217.044.632-.118 1.29-.128 1.907-.316.447-.14.801-.464 1.034-.84.233-.36.333-.773.471-1.168.061-.138.045-.315-.096-.407-.232-.16-.513-.242-.772-.356-.254-.097-.505-.23-.788-.224h-.059z\" style=\"clip-rule:evenodd;fill-rule:evenodd;image-rendering:optimizeQuality;opacity:.5;paint-order:fill markers stroke;shape-rendering:geometricPrecision\"/>\u003cpath d=\"m22.803 5.768-1.247.234 3.807 5.702c19.045 8.125 18.868 24.79 6.86 32.524l9.51.021c3.81-16.778 1.023-27.75-14.604-33.796z\" style=\"clip-rule:evenodd;fill-rule:evenodd;image-rendering:optimizeQuality;opacity:.2;shape-rendering:geometricPrecision\"/>\u003cpath d=\"M16.586 9.211c.146 1.706.874 4.43.571 4.836l-9.61 14.73c-.323 3.61 1.066 4.888 1.342 4.832-.087.01-1.418-2.128-.53-4.647l9.67-14.883-1.432-4.858c-.14-.132.159.072-.01-.01z\" style=\"clip-rule:evenodd;fill-rule:evenodd;fill:#fff;image-rendering:optimizeQuality;paint-order:normal;shape-rendering:geometricPrecision\"/>\u003cpath d=\"M27.442 25.617s2.02-2.624 1.99-3.823 1.065 5.553-1.303 6.363c-.098-.413.272-1.709.198-1.993-.32-1.224-.884-.417-.885-.547z\" style=\"clip-rule:evenodd;fill-rule:evenodd;image-rendering:optimizeQuality;opacity:.2;shape-rendering:geometricPrecision;stroke-width:.26458px;stroke:#000\"/>\u003cpath d=\"M28.727 28.005c-2.834 6.232-14.734 8.14-13.325 15.542-1.072-6.537 13.176-8.88 13.325-15.542\" style=\"fill:#fff\"/>\u003cpath d=\"M10.763 28.109s-.047 2.386-1.561 2.185c0 0-1.834-1.016 1.561-2.185\" style=\"fill:#000;opacity:.5\"/>\u003c/svg>", "tatiana/wP": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003cpath d=\"M25 11.961c-3.39 0-6.032 2.505-6.032 5.818 0 1.704.716 3.333 1.976 4.514-3.896 1.692-3.644 2.322-3.236 6.479h3.776c-1.66 8.227-9.02 6.338-8.862 15.47h24.755c.16-9.132-7.201-7.242-8.861-15.47h3.776c.408-4.157.66-4.787-3.237-6.48a6.189 6.189 0 0 0 1.976-4.513c0-3.313-2.64-5.818-6.031-5.818z\" style=\"fill:#e9e9e9;paint-order:normal;stroke-linejoin:round;stroke-width:1.5;stroke:#2a2a2a\"/>\u003cpath d=\"M24.999 11.96c-.594 0-1.164.081-1.702.226 8.042 1.26 6.731 8.948 2.355 10.106 1.836.664 3.7 1.606 4.342 2.453.58.767.142 2.534.142 2.534l-12.555.204.128 1.02 5.694.021c1.711 8.098 14.126 6.628 13.968 15.718.158-9.09-7.118-7.642-8.829-15.74h3.752c.309-4.98 1.019-3.604-3.238-6.21a6.198 6.198 0 0 0 1.976-4.513c0-3.314-2.643-5.82-6.033-5.82z\" style=\"fill:#000;opacity:.2\"/>\u003cpath d=\"M23.738 12.775c-.301-.106-4.279 1.244-3.986 5.297.12 1.658 1.217 3.176 1.38 3.141l.493.559s-.946-1.995-.946-3.7c0-3.157 3.064-5.3 3.064-5.3zm-1.571 16.489c-1.968 8.064-8.231 6.47-8.75 14.133v-.016c1.76-6.292 7.394-5.506 9.136-14.063z\" style=\"fill:#fff;paint-order:normal\"/>\u003cpath d=\"M22.256 22.461c-1.397.672-3.813 1.37-3.942 2.788l1.761-.404c.144-.32.641-1.406 2.21-2.392z\" style=\"fill:#fff\"/>\u003c/svg>", "tatiana/wQ": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003cg stroke-width=\"1.026\">\u003cpath fill=\"#e9e9e9\" stroke=\"#2a2a2a\" stroke-width=\"1.538\" d=\"M3475.9-2129.1a4.37 4.37 0 0 0-4.373 4.367c0 1.98 1.34 3.71 3.258 4.216v11.158l-5.362-7.492c.485-.72.746-1.568.746-2.435a4.37 4.37 0 0 0-4.375-4.367 4.37 4.37 0 0 0-4.373 4.367c.065 2.14 1.935 3.816 4.328 4.365l.88 4.236 1.76 8.474 2.765 5.191 1.12 6.47c0 .801 4.318 1.45 9.647 1.45s9.648-.649 9.648-1.45l1.12-6.47 2.765-5.19 1.76-8.475.879-4.236c2.393-.55 4.264-2.225 4.328-4.365a4.37 4.37 0 0 0-4.373-4.367 4.37 4.37 0 0 0-4.374 4.367c0 .867.26 1.715.745 2.435l-5.361 7.493v-11.16a4.368 4.368 0 0 0 3.257-4.215 4.37 4.37 0 0 0-4.373-4.367 4.37 4.37 0 0 0-4.374 4.367c0 1.425.702 2.759 1.873 3.573l-3.52 10.364-3.52-10.364a4.358 4.358 0 0 0 1.874-3.573 4.37 4.37 0 0 0-4.374-4.367z\" style=\"paint-order:normal\" transform=\"matrix(.98734 0 0 .96296 -3412.8 2056)\"/>\u003cpath d=\"M3498.4-2124c.95.986 3.299 5.321-2.077 8.733l-5.191 13.456c-6.962 1.255-14.694 1.553-20.32-.42l1.905 3.125c6.593 2.295 17.806.487 17.806.487-1.074 3.57-2.579 6.848-5.665 9.425 0 0 4.52.12 6.612-1.376l1.57-6.797 2.765-5.19 1.76-8.474.879-4.236c2.393-.55 4.264-2.225 4.328-4.365a4.37 4.37 0 0 0-4.372-4.368\" opacity=\".4\" style=\"opacity:.2\" transform=\"matrix(.98734 0 0 .96296 -3412.8 2056)\"/>\u003cpath fill=\"#010101\" d=\"M3475.9-2129.1c-.265 0-.524.028-.776.073 3.03 1.854 2.41 6 1.605 7.374l5.192 8.659-.776-1.801-2.744-6.364a4.357 4.357 0 0 0 1.874-3.574 4.37 4.37 0 0 0-4.375-4.367m12 0c-.265 0-.524.028-.776.073 4.562 1.318 1.776 6.566.654 6.989l1.238 10.482v-8.961a4.368 4.368 0 0 0 3.257-4.216 4.37 4.37 0 0 0-4.373-4.367m-22.2 5.4c-.266 0-.524.027-.776.073 3.285 1.245 3.06 4.466 2.378 6.646l7.388 7.575-5.361-7.492a4.36 4.36 0 0 0 .745-2.435 4.37 4.37 0 0 0-4.374-4.367\" opacity=\".25\" style=\"paint-order:normal\" transform=\"matrix(.98734 0 0 .96296 -3412.8 2056)\"/>\u003cpath fill=\"#fff\" d=\"M6.852 12.406s-3.273 2.607.121 5.31c-.219-.55-.906-3.764-.12-5.31zm10.466-5.489c-.359-.155-3.303 2.198-1.152 5.149.099-.478-.836-3.765 1.152-5.149m12.144-.096c-.359-.155-3.504 2.177-1.307 5.201-.168-.554-.719-4.233 1.307-5.2zM9.715 18.858l2.653 12.572 2.754 5.045 1.088 6.177.702.226-1.085-6.452-2.805-4.972zm29.719-6.741c-.359-.155-3.473 2.267-1.292 5.246-.21-.984-1.032-4.354 1.292-5.246\"/>\u003c/g>\u003c/svg>", "tatiana/wR": "\u003csvg xmlns=\"http://www.w3.org/2000/svg\" style=\"color-scheme:light only\" width=\"50mm\" height=\"50mm\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" image-rendering=\"optimizeQuality\" shape-rendering=\"geometricPrecision\" text-rendering=\"geometricPrecision\" viewBox=\"0 0 50 50\">\u003cg stroke-width=\"1.079\">\u003cpath d=\"m3329.1-2128.5-.643 2.608-3.389.194-.589-2.593-4.87 1.003v7.87c.846 2.112 1.968 2.466 3.027 3.027h2.162l-3.148 17.25c-4.314 2.456-5.284 3.57-5.284 8.502h31.034c0-4.933-.97-6.046-5.283-8.502l-3.148-17.25h2.161c1.06-.56 2.182-.915 3.027-3.027v-7.87l-4.87-1.003-.589 2.592-3.388-.194-.643-2.608h-2.784z\" style=\"fill:#e9e9e9;stroke-width:1.6185;stroke:#2a2a2a\" transform=\"matrix(.91877 0 0 .93482 -3036.3 1998.5)\"/>\u003cpath d=\"M3341.8-2127.8c4.172 12.439-14.069 10.218-21.331 9.793 0 0 .085 1.6 2.246 1.604h2.197-.036l-.092.503c13.852-1.045 11.329 3.048 13.773 15.557l-16.717.578-.111.613-1.051.613c5.434.595 23.899-3.102 22.257 7.89h4.543c.262-5.094-1.767-6.688-5.284-8.503l-2.962-17.53c.3-.194.96 0 1.922-.161 1.28-.213 2.624-1.483 3.08-2.748v-7.554z\" opacity=\".4\" style=\"opacity:.2\" transform=\"matrix(.91877 0 0 .93482 -3036.3 1998.5)\"/>\u003cpath fill=\"#fff\" d=\"m14.384 10.418 2.172-.444c-1.21.475-1.62 3.045-2.105 6.36-.145.994-.068-5.916-.068-5.916zm8.544-.935-.572 2.4 1.947-2.407zm9.372.281-.5 2.303 1.411-2.109zM19.07 20.608l-2.738 15.027L19.819 20.7zM11.444 43.23c-.013-.043-.031-1.011.152-1.914.209-1.022.696-2.007 1.488-2.64 1.462-1.168 2.688-1.829 2.826-1.833-2.104 1.629-4.051 3.62-4.466 6.387\"/>\u003c/g>\u003c/svg>"};
const PIECE_URL_CACHE = {};
function pieceUrl(code, set) {
  const st = set || pieceSetId(); const key = `${st}/${code === code.toUpperCase() ? "w" : "b"}${code.toUpperCase()}`;
  if (PIECE_URL_CACHE[key]) return PIECE_URL_CACHE[key];
  const svg = PIECE_SVG[key]; if (!svg) return "";
  return (PIECE_URL_CACHE[key] = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg));
}
function pieceNode(code, set) {
  const st = set || pieceSetId();
  if (st === "glyph") return h("span", { class: code === code.toUpperCase() ? "w" : "b", text: GLYPH[code.toLowerCase()] + "\uFE0E" });
  return h("img", { src: pieceUrl(code, st), alt: "", draggable: "false" });
}
function redrawBoards() {
  try { if (typeof replay !== "undefined" && replay) replay.board.draw(replay.board.map, replay.board.marks); } catch (e) { /* not ready */ }
  try { if (typeof C !== "undefined" && C.board) C.board.draw(C.board.map, C.board.marks); } catch (e) { /* not ready */ }
}
function applySettings() {
  const b = document.body;
  b.dataset.bsize = SET.bsize; b.dataset.board = SET.board;
  b.dataset.coords = SET.coords ? "on" : "off"; b.dataset.anim = SET.anim ? "on" : "off";
  const ac = ACCENTS.find(a => a[0] === SET.accent) || ACCENTS[0];
  document.documentElement.dataset.accent = ac[0];
  // the status bar takes the masthead's colour (see the masthead in the CSS), so it follows the theme
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.setAttribute("content", /dark/.test(m.getAttribute("media") || "") ? ac[5] : ac[3]);
  applyCtlColours();
  redrawBoards();
  if (typeof fitNames === "function") try { fitNames(); } catch (e) { /* not ready */ }
}
const COARSE = !!(window.matchMedia && (window.matchMedia("(any-pointer: coarse)").matches || window.matchMedia("(hover: none)").matches)) || (navigator.maxTouchPoints || 0) > 1;
const LOCAL_DEFAULT = { text: COARSE ? "large" : "standard", touchNav: true, view: "cards" };
let LOCAL = { ...LOCAL_DEFAULT };
try { const c = JSON.parse(localStorage.getItem("kifu-local") || "null"); if (c) LOCAL = { ...LOCAL_DEFAULT, ...c }; } catch (e) { /* defaults */ }
const TEXT_SIZE = { standard: "16px", large: "17.5px", xlarge: "19px" };
function scrollPageTop() { window.scrollTo({ top: 0 }); }
// The sticky masthead's height, for the sticky side column below it.
(function watchMasthead() {
  const m = document.querySelector(".masthead"); if (!m) return;
  const set = () => document.documentElement.style.setProperty("--mast-h", m.offsetHeight + "px");
  set(); if (window.ResizeObserver) new ResizeObserver(set).observe(m); else window.addEventListener("resize", set);
})();
function applyLocal() { const lib = document.getElementById("lib"); if (lib) lib.classList.toggle("side-hidden", LOCAL.side === false); document.body.classList.toggle("touch", COARSE); document.documentElement.style.fontSize = TEXT_SIZE[LOCAL.text] || "16px"; document.body.dataset.view = LOCAL.view === "list" ? "list" : "cards"; }
function saveLocal(patch) { LOCAL = { ...LOCAL, ...patch }; applyLocal(); try { localStorage.setItem("kifu-local", JSON.stringify(LOCAL)); } catch (e) { /* ignore */ } }
function myNames() { return String(SET.names || "").split(/[,、，\s]+/).map(x => x.trim().toLowerCase()).filter(Boolean); }
function isMine(name) { const n = String(name || "").trim().toLowerCase(); return !!n && myNames().includes(n); }
function autoFlipFor(g) { return SET.orient === "me" && !!g && isMine(g.black) && !isMine(g.white); }
const reduceMotion = () => !SET.anim || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
let toastTimer = null;
function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}
function notice(msg, warn) {
  const n = $("#notice");
  if (!msg) { n.hidden = true; return; }
  n.textContent = msg; n.className = "banner" + (warn ? " warn" : ""); n.hidden = false;
}
function parseTags(s) { return Array.from(new Set(String(s || "").split(/[\s,、，]+/).map(x => x.trim()).filter(Boolean))).slice(0, 30); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function withRetry(fn) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      const code = e && e.code;
      if (code === "unavailable" && i < 1) { await sleep(400 + Math.random() * 600); continue; }
      if (code === "resource_exhausted" && i < 4) { await sleep(1200 * (i + 1)); continue; }
      throw e;
    }
  }
}
function errText(e) {
  const code = e && e.code;
  if (code === "quota_exceeded") return "保存できる上限に達しました。不要な棋譜を削除してください。";
  if (code === "invalid_argument") return "保存できませんでした。この書庫に書き込む権限がないか、データが大きすぎます。";
  if (code === "revoked" || code === "not_granted") return "保存機能が使えなくなりました。ページを開き直してください。";
  return "保存に失敗しました。通信状況を確かめて、もう一度お試しください。";
}
async function runPool(items, limit, worker, onStep, isStopped) {
  let i = 0, done = 0;
  const run = async () => {
    while (i < items.length && !(isStopped && isStopped())) {
      const idx = i++;
      await worker(items[idx], idx);
      done++; if (onStep) onStep(done);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return done;
}

/* ---------- board ---------- */
const FILES = "abcdefgh";
const GLYPH = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };
function fenToMap(fen) {
  const map = {};
  const rows = fen.split(" ")[0].split("/");
  for (let r = 0; r < 8; r++) {
    let f = 0;
    for (const ch of rows[r] || "") {
      if (/\d/.test(ch)) f += +ch; else { map[FILES[f] + (8 - r)] = ch; f++; }
    }
  }
  return map;
}
function mapToPlacement(map) {
  const rows = [];
  for (let rk = 8; rk >= 1; rk--) {
    let row = "", empty = 0;
    for (let f = 0; f < 8; f++) {
      const p = map[FILES[f] + rk];
      if (p) { if (empty) { row += empty; empty = 0; } row += p; } else empty++;
    }
    if (empty) row += empty;
    rows.push(row);
  }
  return rows.join("/");
}
class Board {
  constructor(host, opts = {}) {
    this.flip = false; this.onSquare = opts.onSquare || null;
    this.el = h("div", { class: "board" + (this.onSquare ? " interactive" : ""), role: "img", "aria-label": "盤面" });
    this.sqLayer = h("div", { class: "squares" });
    this.pcLayer = h("div", { class: "pieces", "aria-hidden": "true" });
    this.ctlLayer = h("div", { class: "ctl-layer", "aria-hidden": "true" });
    this.ctl = null;                                            // the "マスの支配" layer, when the board has one
    this.el.append(this.sqLayer, this.ctlLayer, this.pcLayer);
    host.append(this.el);
    this.map = {}; this.marks = {};
    this.buildSquares();
    this.el.addEventListener("click", e => {
      const s = e.target.closest("[data-sq]");
      if (s && this.ctl && this.ctl.takesTap()) { this.ctl.tap(s.dataset.sq); return; }
      if (s && this.onSquare) this.onSquare(s.dataset.sq);
    });
  }
  sqAt(r, c) { return this.flip ? FILES[7 - c] + (r + 1) : FILES[c] + (8 - r); }
  rc(sq) { const f = FILES.indexOf(sq[0]), rk = +sq[1]; return this.flip ? { r: rk - 1, c: 7 - f } : { r: 8 - rk, c: f }; }
  buildSquares() {
    this.sqLayer.textContent = ""; this.squares = {};
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
      const sq = this.sqAt(r, c);
      const dark = (FILES.indexOf(sq[0]) + +sq[1]) % 2 === 1;
      const d = h("div", { class: "sq " + (dark ? "dark" : "light"), dataset: { sq } });
      if (c === 0) d.append(h("span", { class: "coord rank", text: sq[1] }));
      if (r === 7) d.append(h("span", { class: "coord file", text: sq[0] }));
      this.sqLayer.append(d); this.squares[sq] = d;
    }
  }
  setFlip(f) { if (this.flip === f) return; this.flip = f; this.buildSquares(); this.draw(this.map, this.marks); }
  draw(map, marks = {}, anim = null) {
    this.map = map; this.marks = marks;
    const targets = marks.targets || [];
    for (const [sq, d] of Object.entries(this.squares)) {
      d.classList.toggle("last", !!(marks.last && marks.last.includes(sq)));
      d.classList.toggle("sel", marks.sel === sq);
      d.classList.toggle("target", targets.includes(sq));
      d.classList.toggle("capture", targets.includes(sq) && !!map[sq]);
    }
    this.pcLayer.textContent = "";
    const moving = [];
    for (const [sq, p] of Object.entries(map)) {
      const { r, c } = this.rc(sq);
      const span = pieceSetId() === "glyph"
        ? h("span", { class: "pc " + (p === p.toUpperCase() ? "w" : "b"), text: GLYPH[p.toLowerCase()] + "\uFE0E" })
        : h("img", { class: "pc img", src: pieceUrl(p), alt: "", draggable: "false" });
      span.style.left = (c * 12.5) + "%"; span.style.top = (r * 12.5) + "%";
      this.pcLayer.append(span);
      if (anim) for (const a of anim) if (a && a.to === sq) moving.push([span, a]);
    }
    if (marks.badge) {
      const { r, c } = this.rc(marks.badge.sq);
      const b = h("span", { class: "badge nag-" + marks.badge.nag, text: NAG_SYM[marks.badge.nag] });
      b.style.left = ((c + 1) * 12.5) + "%"; b.style.top = (r * 12.5) + "%";
      this.pcLayer.append(b);
    }
    if (this.ctl) this.ctl.sync();
    if (moving.length && !reduceMotion()) {
      for (const [span, a] of moving) {
        const f = this.rc(a.from), t = this.rc(a.to);
        span.style.transition = "none";
        span.style.transform = `translate(${(f.c - t.c) * 100}%, ${(f.r - t.r) * 100}%)`;
      }
      this.pcLayer.getBoundingClientRect();
      requestAnimationFrame(() => { for (const [span] of moving) { span.style.transition = ""; span.style.transform = ""; } });
    }
  }
}
/* ---------- "マスの支配": which squares the pieces control, as a layer of its own over the board ---------- */
// the squares the piece on `sq` controls: where it could capture, so also its own side's pieces it protects.
// Pawns only diagonally; pins are not looked at.
function controlledBy(map, sq) {
  const p = map[sq]; if (!p) return [];
  const f0 = FILES.indexOf(sq[0]), r0 = +sq[1], t = p.toLowerCase(), out = [];
  const at = (f, r) => f >= 0 && f < 8 && r >= 1 && r <= 8 ? FILES[f] + r : null;
  const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]], LINE = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  if (t === "p") { const d = p === "P" ? 1 : -1; return [at(f0 - 1, r0 + d), at(f0 + 1, r0 + d)].filter(Boolean); }
  if (t === "n") return [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]].map(([a, b]) => at(f0 + a, r0 + b)).filter(Boolean);
  if (t === "k") return [...DIAG, ...LINE].map(([a, b]) => at(f0 + a, r0 + b)).filter(Boolean);
  for (const [a, b] of t === "b" ? DIAG : t === "r" ? LINE : [...DIAG, ...LINE]) {
    for (let k = 1; k < 8; k++) { const s = at(f0 + a * k, r0 + b * k); if (!s) break; out.push(s); if (map[s]) break; }
  }
  return out;
}
class ControlLayer {
  // opts: busy() = taps belong to something else for now, canMove = pieces can be moved on this board, onChange()
  constructor(board, opts = {}) {
    this.board = board; this.opts = opts; board.ctl = this;
    this.on = false; this.tool = "piece"; this.all = { w: false, b: false };
    this.picks = new Map();                                     // square → piece, follows the piece as the game moves on
    this.painted = new Set();                                   // painted by hand ("we4" = White's colour on e4); stays while the pieces move
    this.rubbed = new Set();                                    // rubbed out of a side's or a piece's colours, for this position
    this.panel = h("div", { class: "ctl-panel", role: "group", "aria-label": "マスの支配", hidden: true });
    this.toggleBtn = h("button", { class: "btn ctl-toggle", type: "button", "aria-pressed": "false", title: "マスの支配を色で見る（C キー）", onclick: () => this.toggle() }, "マスの支配");
  }
  takesTap() { return this.on && this.tool !== "move" && !(this.opts.busy && this.opts.busy()); }
  toggle(on = !this.on) {
    this.on = on; this.panel.hidden = !on;
    this.toggleBtn.setAttribute("aria-pressed", String(on));
    this.board.el.classList.toggle("ctl-on", on);
    this.render();
    if (this.opts.onChange) this.opts.onChange();
  }
  reset() { this.picks.clear(); this.painted.clear(); this.rubbed.clear(); this.render(); }      // another game
  clear() { this.all = { w: false, b: false }; this.picks.clear(); this.painted.clear(); this.rubbed.clear(); this.render(); }
  computed() {
    const map = this.board.map, got = { w: new Set(), b: new Set() };
    for (const [sq, p] of Object.entries(map)) {
      const c = p === p.toUpperCase() ? "w" : "b";
      if (this.all[c] || this.picks.get(sq) === p) for (const s of controlledBy(map, sq)) got[c].add(s);
    }
    return got;
  }
  shown() {
    const got = this.computed();
    for (const k of this.rubbed) got[k[0]].delete(k.slice(1));
    for (const k of this.painted) got[k[0]].add(k.slice(1));
    return got;
  }
  tap(sq) {
    if (this.tool === "piece") {
      const p = this.board.map[sq]; if (!p) return;
      if (this.picks.get(sq) === p) this.picks.delete(sq); else this.picks.set(sq, p);
    } else {
      const k = this.tool + sq, was = this.shown()[this.tool].has(sq), auto = this.computed()[this.tool].has(sq);
      this.painted.delete(k); this.rubbed.delete(k);
      if (was && auto) this.rubbed.add(k); else if (!was && !auto) this.painted.add(k);
    }
    this.render();
  }
  // the board was drawn again
  sync() { this.follow(this.board.map, this.board.marks.last); this.render(); }
  // Let each picked piece keep its colour on the square it moved to. A piece that is gone (taken) stays noted on its
  // last square without a colour, so stepping back brings the colour back. last = [from, to] of the move that led here.
  follow(map, last) {
    const old = this.lastMap || {}, was = this.lastMove;
    if (Object.keys(map).length === Object.keys(old).length && Object.keys(map).every(s => map[s] === old[s])) { this.lastMove = last; return; }
    this.rubbed.clear();                                        // what was rubbed out belongs to one position only
    const own = (a, b) => a && b && (a === a.toUpperCase()) === (b === b.toUpperCase());
    const next = new Map();
    for (const [sq, p] of this.picks) {
      if (old[sq] !== p || map[sq] === p) { next.set(sq, p); continue; }
      const hop = [last && [last[0], last[1]], was && [was[1], was[0]]].find(m => m && m[0] === sq && own(map[m[1]], p) && old[m[1]] !== map[m[1]]);   // also a promotion
      const to = hop ? hop[1] : (l => l.length === 1 ? l[0] : null)(Object.keys(map).filter(s => map[s] === p && old[s] !== p));
      if (to) next.set(to, map[to]); else next.set(sq, p);
    }
    this.picks = next; this.lastMap = Object.assign({}, map); this.lastMove = last;
  }
  render() {
    const el = this.board.ctlLayer; el.textContent = "";
    if (!this.on) return;
    const got = this.shown();
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
      const sq = this.board.sqAt(r, c), w = got.w.has(sq), b = got.b.has(sq);
      const pick = this.picks.has(sq) && this.picks.get(sq) === this.board.map[sq] ? (this.picks.get(sq) === this.picks.get(sq).toUpperCase() ? " pick w" : " pick b") : "";
      el.append(h("span", { class: (w && b ? "cx" : w ? "cw" : b ? "cb" : "") + pick, dataset: { c: sq } }));
    }
    this.renderPanel();
  }
  renderPanel() {
    const box = this.panel; const had = document.activeElement && box.contains(document.activeElement) ? document.activeElement.dataset.k : null;
    box.textContent = "";
    const dot = c => h("span", { class: "ctl-dot " + c, "aria-hidden": "true" });
    const btn = (k, label, title, pressed, fn, ...pre) => h("button", { class: "btn", type: "button", title, dataset: { k }, "aria-pressed": pressed == null ? null : String(!!pressed), onclick: fn }, ...pre, label);
    const all = c => btn("all" + c, c === "w" ? "白すべて" : "黒すべて", (c === "w" ? "白" : "黒") + "の駒すべてが支配するマスを出す", this.all[c], () => { this.all[c] = !this.all[c]; this.render(); }, dot(c));
    const tool = (k, label, title, ...pre) => btn("tool" + k, label, title, this.tool === k, () => { this.tool = k; this.render(); }, ...pre);
    const busy = this.opts.busy && this.opts.busy();
    const hint = this.tool === "move" ? "色を出したまま、ふだんどおり駒を動かせます。" : busy ? "変化を入れている間は、駒を押すと手になります。" : this.tool === "piece" ? "駒を押すと、その駒が支配するマスに色が付きます。もう一度押すと消えます。" : `マスを押すと、${this.tool === "w" ? "白" : "黒"}の色を塗れます。もう一度押すと消えます。駒を動かしても残ります。`;
    const pals = h("div", { class: "swatches ctl-pals", role: "group", "aria-label": "色の組み合わせ" });
    for (const p of CTL_PALS) {
      const bar = h("span", { class: "ctl-bar" }); for (const c of [p[2], p[4], p[3]]) { const i = h("i"); i.style.background = c; bar.append(i); }
      pals.append(h("button", { class: "swatch", type: "button", title: p[1], dataset: { k: "pal" + p[0] }, "aria-label": p[1], "aria-pressed": String((SET.ctlPal || "clear") === p[0]), onclick: () => { saveSettings({ ctlPal: p[0] }); this.render(); } }, bar, h("span", { class: "nm", text: p[1] })));
    }
    const depth = h("div", { class: "ctl-seg", role: "group", "aria-label": "色の濃さ" }, CTL_DEPTH.map(d => btn("dep" + d[0], d[1], "色の濃さ：" + d[1], (SET.ctlDepth || "mid") === d[0], () => { saveSettings({ ctlDepth: d[0] }); this.render(); })));
    box.append(
      h("div", { class: "ctl-row" }, all("w"), all("b"), btn("clear", "消す", "いまの色をすべて消す", null, () => this.clear())),
      h("div", { class: "ctl-row" }, h("span", { class: "ctl-lab", text: "押すと" }), tool("piece", "駒の利き", "押した駒が支配するマスに色を付ける"), tool("w", "白を塗る", "押したマスを自分で塗る（白の色）", dot("w")), tool("b", "黒を塗る", "押したマスを自分で塗る（黒の色）", dot("b")), this.opts.canMove ? tool("move", "駒を動かす", "色を出したまま、駒を動かす") : null),
      h("p", { class: "hint ctl-hint", text: hint }),
      pals, depth);
    if (had) { const f = box.querySelector(`[data-k="${had}"]`); if (f) f.focus({ preventScroll: true }); }
  }
}
function rookShift(m) {
  const rk = m.color === "w" ? "1" : "8";
  if (m.flags.includes("k")) return { from: "h" + rk, to: "f" + rk };
  if (m.flags.includes("q")) return { from: "a" + rk, to: "d" + rk };
  return null;
}
function resultLabel(r) { return r === "1/2-1/2" ? "½-½" : (r || "*"); }

/* ---------- replay viewer ---------- */
const NAV_ICONS = {
  first: '<svg viewBox="0 0 24 24"><rect x="4.5" y="5" width="2.8" height="14" rx="0.8" fill="currentColor"/><path d="M19.5 5.6v12.8a.8.8 0 0 1-1.2.7L8.6 12.7a.8.8 0 0 1 0-1.4l9.7-6.4a.8.8 0 0 1 1.2.7z" fill="currentColor"/></svg>',
  prev: '<svg viewBox="0 0 24 24"><path d="M17 5.6v12.8a.8.8 0 0 1-1.2.7L6.1 12.7a.8.8 0 0 1 0-1.4l9.7-6.4A.8.8 0 0 1 17 5.6z" fill="currentColor"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path d="M7 5.6v12.8a.8.8 0 0 0 1.2.7l9.7-6.4a.8.8 0 0 0 0-1.4L8.2 4.9A.8.8 0 0 0 7 5.6z" fill="currentColor"/></svg>',
  last: '<svg viewBox="0 0 24 24"><rect x="16.7" y="5" width="2.8" height="14" rx="0.8" fill="currentColor"/><path d="M4.5 5.6v12.8a.8.8 0 0 0 1.2.7l9.7-6.4a.8.8 0 0 0 0-1.4L5.7 4.9a.8.8 0 0 0-1.2.7z" fill="currentColor"/></svg>',
};
// A position in the game: { v: null, i: ply } on the main line, or { v: variationId, i } after the i-th move of a variation.
// A variation { id, par, at, m: [san…] } is an alternative to move `at` of its parent line (par null = main line); it
// starts from the position before that move. Variations come from the PGN (read only, ids p1, p2, …) and from the user
// (games/<id>.vs, ids u…). Own comments live in games/<id>.mc under "ply" or "variationId:i".
class Replay {
  constructor(host, opts = {}) {
    this.host = host; this.opts = opts;
    this.varBar = h("div", { class: "varbar", hidden: true, "aria-live": "polite" });
    this.wrap = h("div", { class: "board-wrap replay" });
    this.board = new Board(this.wrap);
    this.board.onSquare = sq => { if (this.entry) this.entryTap(sq); };
    this.ctl = new ControlLayer(this.board, { busy: () => !!this.entry, onChange: () => { showMastBack(); placeCtl(); queueFit(); if (this.ctl.on) showCtl(); } });
    this.hintL = h("div", { class: "tap-hint l", "aria-hidden": "true" }); this.hintR = h("div", { class: "tap-hint r", "aria-hidden": "true" });
    this.board.el.append(this.hintL, this.hintR);
    this.plyLabel = h("span", { class: "ply" });
    const b = (label, aria, fn, extra) => h("button", { class: "btn icon" + (extra ? " " + extra : ""), type: "button", "aria-label": aria, title: aria, onclick: fn }, label);
    this.playBtn = b("再生", "自動再生", () => this.togglePlay());
    const wb = (name, aria, fn, cls) => { const btn = h("button", { class: "wood " + cls, type: "button", "aria-label": aria, title: aria, onclick: () => { if (!this.entry) fn(); } }); const ic = h("span", { class: "ico", "aria-hidden": "true" }); ic.innerHTML = NAV_ICONS[name]; btn.append(ic); return btn; };
    this.extra = h("div", { class: "extra", hidden: true }, this.playBtn,
      h("button", { class: "btn", type: "button", title: "盤を上下反転（F キー）", onclick: () => this.flip() }, "⇅ 盤を反転"));
    const more = h("button", { class: "linkish more-btn", type: "button", "aria-expanded": "false" }, "その他の操作");
    more.addEventListener("click", () => { const open = this.extra.hidden; this.extra.hidden = !open; more.setAttribute("aria-expanded", String(open)); more.textContent = open ? "閉じる" : "その他の操作"; });
    this.controls = h("div", { class: "controls2" },
      h("div", { class: "navbar" },
        wb("first", "最初へ", () => { this.stop(); this.go(0); }, "end"),
        wb("prev", "1手戻る", () => { this.stop(); this.step(-1); }, "step"),
        wb("next", "1手進む", () => { this.stop(); this.step(1); }, "step"),
        wb("last", "最後へ", () => { this.stop(); this.go(this.fens.length - 1); }, "end")),
      h("div", { class: "subbar" }, this.ctl.toggleBtn, this.plyLabel, more),
      this.extra);
    this.movesEl = h("div", { class: "moves", "aria-label": "指し手" });
    this.movesEl.addEventListener("click", e => {
      if (this.entry) return;
      const btn = e.target.closest("[data-ply],[data-v]"); if (!btn) return;
      this.stop();
      if (btn.dataset.v) this.show({ v: btn.dataset.v, i: +btn.dataset.i }); else this.go(+btn.dataset.ply);
    });
    // touch: tap the right half to go forward, the left half to go back; swipe left/right as well
    let t0 = null;
    this.wrap.addEventListener("pointerdown", e => {
      if (this.entry || e.pointerType === "mouse" || !LOCAL.touchNav || (this.fens.length < 2 && !this.vars.size) || e.clientX <= EDGE) { t0 = null; return; }
      t0 = { x: e.clientX, y: e.clientY, t: performance.now(), id: e.pointerId };
    });
    this.wrap.addEventListener("pointercancel", () => { t0 = null; });
    this.wrap.addEventListener("pointerup", e => {
      if (!t0 || e.pointerId !== t0.id || this.entry) return;
      const dx = e.clientX - t0.x, dy = e.clientY - t0.y, dt = performance.now() - t0.t;
      t0 = null;
      let dir = 0;
      if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.3) dir = dx < 0 ? 1 : -1;
      else if (!this.ctl.on && Math.abs(dx) < 12 && Math.abs(dy) < 12 && dt < 500) {   // in "マスの支配" a tap colours squares
        const r = this.board.el.getBoundingClientRect();
        dir = (e.clientX - r.left) > r.width / 2 ? 1 : -1;
      }
      if (!dir) return;
      this.stop(); this.step(dir);
      const hint = dir > 0 ? this.hintR : this.hintL;
      hint.classList.add("on"); requestAnimationFrame(() => requestAnimationFrame(() => hint.classList.remove("on")));
    });
    // mouse wheel / trackpad over the board steps through the moves (down = forward, like lichess)
    let acc = 0, lastT = 0;
    this.wrap.addEventListener("wheel", e => {
      if (this.entry || e.ctrlKey || (this.fens.length < 2 && !this.vars.size) || SET.wheel === "off") return;
      let dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
      if (SET.wheel === "up") dy = -dy;
      if (Math.abs(dy) < Math.abs(e.deltaX)) return;
      e.preventDefault();
      const now = performance.now();
      if (now - lastT > 220) acc = 0;
      lastT = now;
      if (Math.abs(dy) >= 40 && e.deltaMode !== 0 || Math.abs(dy) >= 90) { acc = 0; this.stop(); this.step(dy > 0 ? 1 : -1); return; }
      acc += dy;
      while (Math.abs(acc) >= 60) { const dir = acc > 0 ? 1 : -1; acc -= dir * 60; this.stop(); this.step(dir); }
    }, { passive: false });
    this.noteEl = h("div", { class: "movenote", "aria-live": "polite", hidden: true });
    host.append(this.varBar, this.wrap, this.controls, this.ctl.panel, this.noteEl, this.movesEl);
    this.fens = [START_FEN]; this.moves = []; this.notes = null; this.mine = {}; this.editing = null; this.ply = 0; this.vp = null; this.timer = null;
    this.pgnVars = []; this.own = []; this.vars = new Map(); this.kids = new Map(); this.entry = null; this.result = "*";
  }
  load(parsed, startAt = 0) {
    this.stop();
    this.commitEdit(); this.endEntry(false); this.ctl.reset();
    this.start = parsed.startFen; this.moves = parsed.verbose; this.notes = parsed.notes || null; this.result = parsed.result || "*";
    this.mine = Object.assign({}, this.opts.mine ? this.opts.mine() : {});
    const g = new Chess(this.start);
    this.fens = [this.start];
    for (const m of this.moves) { g.move(m.san); this.fens.push(g.fen()); }
    this.pgnVars = parsed.vars || [];
    this.own = JSON.parse(JSON.stringify(this.opts.vars ? this.opts.vars() || [] : []));
    this.buildVars();
    this.renderMoves();
    this.ply = -1; this.vp = null; this.go(Math.min(startAt, this.fens.length - 1), false);
  }
  // work out every variation's positions; a variation whose start no longer exists, or whose moves are not legal
  // from there, is cut at the first bad move (and dropped when nothing is left)
  buildVars() {
    this.vars = new Map(); this.kids = new Map();
    const all = [...this.pgnVars.map(v => Object.assign({ own: false }, v)), ...this.own.map(v => ({ id: v.id, par: v.par || null, at: v.at, m: v.m || [], own: true, t: {}, nag: {} }))];
    let pending = all, progress = true;
    while (pending.length && progress) {
      progress = false; const rest = [];
      for (const v of pending) {
        const parent = v.par ? this.vars.get(v.par) : null;
        if (v.par && !parent) { if (all.some(x => x.id === v.par) && pending.some(x => x.id === v.par)) rest.push(v); continue; }
        const pf = parent ? parent.fens : this.fens;
        if (!(v.at >= 1) || v.at - 1 >= pf.length) continue;
        const g = new Chess(pf[v.at - 1]);
        const fens = [pf[v.at - 1]], verbose = [];
        for (const t of v.m) {
          const tt = /^0-0(-0)?[+#]?$/.test(t) ? t.replace(/0/g, "O") : t;
          const mv = g.move(tt, { sloppy: true }); if (!mv) break;
          verbose.push(mv); fens.push(g.fen());
        }
        progress = true;
        if (!verbose.length) continue;
        const x = { id: v.id, par: v.par || null, at: v.at, own: v.own, t: v.t || {}, nag: v.nag || {}, verbose, fens };
        this.vars.set(v.id, x);
        const k = (x.par || "") + "|" + x.at;
        if (!this.kids.has(k)) this.kids.set(k, []);
        this.kids.get(k).push(x);
      }
      pending = rest;
    }
  }
  kidsAt(par, at) { return this.kids.get((par || "") + "|" + at) || []; }
  kidsOf(par) { return [...this.vars.values()].filter(x => x.par === par).sort((a, b) => a.at - b.at); }
  lineFens(v) { return v ? this.vars.get(v).fens : this.fens; }
  lineMoves(v) { return v ? this.vars.get(v).verbose : this.moves; }
  cur() { return this.vp ? { v: this.vp.v, i: this.vp.i } : { v: null, i: this.ply }; }
  keyOf(p) { return p.v ? p.v + ":" + p.i : String(p.i); }
  posOfKey(k) { const m = String(k).match(/^(.+):(\d+)$/); if (!m) return { v: null, i: +k }; return this.vars.has(m[1]) ? { v: m[1], i: +m[2] } : null; }
  // position i = 0 of a variation is the position before its first move, which belongs to the parent line
  norm(p) { while (p.v && p.i <= 0) { const x = this.vars.get(p.v); p = { v: x.par, i: x.at - 1 }; } return p; }
  rootPos(p) { while (p.v) { const x = this.vars.get(p.v); p = { v: x.par, i: x.at - 1 }; } return p; }
  fenOf(p) { return this.lineFens(p.v)[p.i]; }
  moveAt(p) { return p.i > 0 ? this.lineMoves(p.v)[p.i - 1] : null; }
  noteAt(p) {
    if (!p.v) { const nt = this.notes && this.notes[p.i]; return nt ? { nag: nt.nag, text: nt.text } : null; }
    const x = this.vars.get(p.v); return { nag: x.nag[p.i] || 0, text: x.t[p.i] || "" };
  }
  step(d) {
    const p = this.cur();
    if (d > 0) { if (p.i < this.lineMoves(p.v).length) this.show({ v: p.v, i: p.i + 1 }); }
    else if (p.v || p.i > 0) this.show(this.norm({ v: p.v, i: p.i - 1 }));
  }
  go(n, animate = true) {
    n = Math.max(0, Math.min(this.fens.length - 1, n));
    if (n === this.ply && !this.vp) return;
    this.show({ v: null, i: n }, animate);
  }
  show(p, animate = true) {
    p = this.norm(p);
    if (p.v && !this.vars.has(p.v)) p = { v: null, i: 0 };
    const was = this.cur();
    this.commitEdit();
    let anim = null;
    if (animate && this.ply >= 0) {
      const same = was.v === p.v;
      const fwd = (same && p.i === was.i + 1) || (p.v && p.i === 1 && !same && this.isStartOf(p.v, was));
      const back = (same && p.i === was.i - 1) || (was.v && was.i === 1 && this.isStartOf(was.v, p));
      if (fwd) { const m = this.moveAt(p); anim = [{ from: m.from, to: m.to }, rookShift(m)]; }
      else if (back) { const m = this.moveAt(was); const rs = rookShift(m); anim = [{ from: m.to, to: m.from }, rs && { from: rs.to, to: rs.from }]; }
    }
    if (p.v) { this.vp = { v: p.v, i: p.i }; this.ply = this.rootPos(p).i; } else { this.vp = null; this.ply = p.i; }
    if (was.v === p.v && Math.abs(p.i - was.i) > 1 && this.ctl.picks.size) {        // a jump: follow the pieces through the moves between
      for (let i = was.i + Math.sign(p.i - was.i); i !== p.i; i += Math.sign(p.i - was.i)) { const q = this.moveAt({ v: p.v, i }); this.ctl.follow(fenToMap(this.fenOf({ v: p.v, i })), q ? [q.from, q.to] : null); }
    }
    const m = this.moveAt(p), nt = this.noteAt(p);
    const badge = nt && nt.nag && m ? { sq: m.to, nag: nt.nag } : null;
    this.board.draw(fenToMap(this.fenOf(p)), { last: m ? [m.from, m.to] : null, badge }, anim);
    this.renderNote();
    const total = this.fens.length - 1;
    this.plyLabel.textContent = p.v ? "変化 " + this.moveLabel(p) : (total ? `${p.i} / ${total}` : "");
    this.markCurrent(true);
    if (!p.v && p.i === 0) this.movesEl.scrollTop = 0;
    this.renderBar();
    if (!p.v && this.opts.onMove) this.opts.onMove(p.i);
    if (this.opts.onFen) this.opts.onFen(this.fenOf(p));
  }
  isStartOf(v, p) { const x = this.vars.get(v); return x && x.par === p.v && x.at - 1 === p.i; }
  moveLabel(p) {
    if (typeof p === "number") p = { v: null, i: p };
    if (p.i <= 0 && !p.v) return "開始局面";
    const m = this.moveAt(p), fen = this.lineFens(p.v)[p.i - 1].split(" ");
    return `${fen[5] || ""}${fen[1] === "b" ? "…" : "."} ${m.san}`;
  }
  // the move list: main line in rows; each variation as an indented line under the move it replaces
  renderMoves() {
    const el = this.movesEl; el.textContent = "";
    if (!this.moves.length && !this.vars.size) { el.append(h("div", { class: "empty", text: "指し手はまだありません" })); return; }
    let mid = false;
    const blocks = at => {
      const ks = this.kidsAt(null, at); if (!ks.length) return;
      if (mid) { el.append(h("span", { class: "fill", text: "…" })); mid = false; }
      for (const x of ks) this.renderVar(el, x, 1);
    };
    for (let ply = 1; ply <= this.moves.length; ply++) {
      const f = this.fens[ply - 1].split(" "), white = f[1] === "w", m = this.moves[ply - 1];
      if (white) el.append(h("span", { class: "no", text: (f[5] || 1) + "." }));
      else if (!mid) el.append(h("span", { class: "no", text: (f[5] || 1) + "." }), h("span", { class: "fill", text: "…" }));
      const nt = this.notes && this.notes[ply], key = String(ply);
      el.append(h("button", { type: "button", dataset: { ply: key }, title: nt && nt.text ? nt.text : null }, m.san,
        nt && nt.nag ? h("span", { class: "nag nag-" + nt.nag, title: NAG_JA[nt.nag], text: NAG_SYM[nt.nag] }) : null,
        nt && nt.text ? h("span", { class: "has-note", "aria-label": "注記のコメントあり" }) : null,
        this.mine[key] ? h("span", { class: "my-note", "aria-label": "自分のコメントあり", title: this.mine[key] }, "✎") : null));
      mid = white;
      blocks(ply);
    }
    blocks(this.moves.length + 1);
  }
  renderVar(el, x, depth) {
    const box = h("div", { class: "var d" + Math.min(depth, 5) + (x.own ? " own" : ""), role: "group", "aria-label": "変化" });
    for (let i = 1; i <= x.verbose.length; i++) {
      const f = x.fens[i - 1].split(" "), white = f[1] === "w", m = x.verbose[i - 1], key = x.id + ":" + i;
      if (white) box.append(h("span", { class: "vno", text: (f[5] || 1) + "." }));
      else if (i === 1) box.append(h("span", { class: "vno", text: (f[5] || 1) + "…" }));
      const nag = x.nag[i];
      box.append(h("button", { type: "button", dataset: { v: x.id, i: String(i) } }, m.san,
        nag ? h("span", { class: "nag nag-" + nag, title: NAG_JA[nag], text: NAG_SYM[nag] }) : null));
      if (x.t[i]) box.append(h("span", { class: "vt", text: x.t[i] }));
      if (this.mine[key]) box.append(h("span", { class: "vc", title: this.mine[key], text: "✎ " + this.mine[key] }));
    }
    // spaces between the moves, so the line reads (and copies) as "13… Bxc3 14. Nxc3"
    for (const n of [...box.childNodes].slice(1)) box.insertBefore(document.createTextNode(" "), n);
    el.append(box);
    for (const k of this.kidsOf(x.id)) this.renderVar(el, k, depth + 1);
  }
  markCurrent(scroll = false) {
    const p = this.cur();
    for (const btn of this.movesEl.querySelectorAll("[data-ply],[data-v]")) {
      const on = p.v ? (btn.dataset.v === p.v && +btn.dataset.i === p.i) : (!btn.dataset.v && +btn.dataset.ply === p.i);
      btn.setAttribute("aria-current", on ? "true" : "false");
      if (on && scroll) {
        const top = btn.offsetTop;
        if (top < this.movesEl.scrollTop || top > this.movesEl.scrollTop + this.movesEl.clientHeight - 30) this.movesEl.scrollTop = top - 60;
      }
    }
  }
  canEdit() { return !!(this.opts.canEdit && this.opts.canEdit() && this.gameId); }
  canComment() { return !!(this.opts.onComment && this.canEdit() && this.fens.length > 0); }
  // own comment of the position shown: written in the box under the board and saved when the box loses focus,
  // when another move is shown, or with 完了
  commitEdit() {
    const ed = this.editing; if (!ed) return;
    this.editing = null;
    const text = ed.ta.value.replace(/\s+$/, "");
    if (text === (this.mine[ed.key] || "")) return;
    if (text) this.mine[ed.key] = text; else delete this.mine[ed.key];
    this.opts.onComment(ed.gid, Object.assign({}, this.mine), ed.key, text);
    this.renderMoves(); this.markCurrent();
  }
  startEdit() { this.renderNote(true); }
  renderNote(edit = false) {
    const el = this.noteEl, p = this.cur(), key = this.keyOf(p), nt = this.noteAt(p);
    el.textContent = "";
    if (this.entry) { el.hidden = true; return; }
    const hasNote = nt && (nt.nag || nt.text), mine = this.mine[key] || "", can = this.canComment(), first = !p.v && p.i === 0;
    const label = this.moveLabel(p), vlabel = (p.v ? "変化 " : "") + label;
    if (!hasNote && !mine && !can) { el.hidden = true; return; }
    el.hidden = false;
    if (!first && hasNote) {
      const head = h("div", { class: "head" }, h("span", { class: "san", text: label }));
      if (nt.nag) head.append(h("span", { class: "nag nag-" + nt.nag, text: NAG_SYM[nt.nag] }), h("span", { text: NAG_JA[nt.nag] }));
      el.append(head);
    }
    if (hasNote && nt.text) el.append(h("div", { class: "txt", text: nt.text }));
    if (edit && can) {
      const ta = h("textarea", { class: "my-edit", rows: 3, "aria-label": `${vlabel} のコメント`, placeholder: "この手について思ったこと（自動で保存されます）" });
      ta.value = mine;
      const done = h("button", { class: "btn primary", type: "button" }, "完了");
      this.editing = { key, ta, gid: this.gameId };
      ta.addEventListener("blur", () => setTimeout(() => { if (this.editing && this.editing.ta === ta && document.activeElement !== done) { this.commitEdit(); this.renderNote(); } }, 0));
      done.addEventListener("click", () => { this.commitEdit(); this.renderNote(); });
      el.append(h("div", { class: "mine editing" }, h("div", { class: "mhead", text: `自分のコメント（${vlabel}）` }), ta, h("div", { class: "row" }, done)));
      ta.focus();
      return;
    }
    if (mine) el.append(h("div", { class: "mine" }, h("div", { class: "mhead", text: hasNote && !first ? "自分のコメント" : `自分のコメント（${vlabel}）` }), h("div", { class: "txt", text: mine })));
    if (can) el.append(h("div", { class: "row mine-tools" },
      h("button", { class: "linkish", type: "button", onclick: () => this.startEdit() }, mine ? "✎ コメントを直す" : (first ? "✎ 開始局面にコメントを書く" : `✎ ${label} にコメントを書く`)),
      this.opts.onVars ? h("button", { class: "linkish add-var", type: "button", onclick: () => this.beginEntry() }, "＋ ここから変化を入れる") : null));
  }
  setMine(m) { this.mine = Object.assign({}, m || {}); this.renderMoves(); this.markCurrent(); if (!this.editing) this.renderNote(); }
  // own variations changed elsewhere (another device): rebuild, staying on the same position when it still exists
  setOwn(vs, mc) {
    const key = this.keyOf(this.cur());
    this.own = JSON.parse(JSON.stringify(vs || [])); this.mine = Object.assign({}, mc || {});
    this.buildVars(); this.renderMoves();
    const p = this.posOfKey(key);
    this.vp = null; this.show(p && (!p.v || p.i <= this.vars.get(p.v).verbose.length) ? p : { v: null, i: this.ply }, false);
  }
  // ---- the bar above the board: which variation is shown, or the variation being written ----
  renderBar() {
    const bar = this.varBar; bar.textContent = "";
    const p = this.cur();
    if (this.entry) {
      const e = this.entry;
      bar.hidden = false; bar.classList.add("entering");
      const txt = this.draftText();
      bar.append(h("div", { class: "vb-main" }, h("b", { text: "変化を入力中" }),
        h("span", { class: "vb-txt", text: txt || "盤の駒を動かすと手が足されます" })));
      if (e.promo) {
        const color = new Chess(e.fens[e.fens.length - 1]).turn();
        bar.append(h("div", { class: "vb-btns promo" }, h("span", { text: "成る駒：" }), ...["q", "r", "b", "n"].map(t =>
          h("button", { type: "button", class: "btn", "aria-label": { q: "クイーン", r: "ルーク", b: "ビショップ", n: "ナイト" }[t], onclick: () => this.entryMove({ from: e.promo.from, to: e.promo.to, promotion: t }) }, pieceNode(color === "w" ? t.toUpperCase() : t)))));
        return;
      }
      bar.append(h("div", { class: "vb-btns" },
        h("button", { class: "btn", type: "button", disabled: !e.moves.length, onclick: () => { e.moves.pop(); e.fens.pop(); e.sel = null; this.drawEntry(); } }, "1手戻す"),
        h("button", { class: "btn", type: "button", onclick: () => this.endEntry(false) }, "やめる"),
        h("button", { class: "btn primary", type: "button", onclick: () => this.endEntry(true) }, "完了")));
      return;
    }
    bar.classList.remove("entering");
    if (!p.v) { bar.hidden = true; return; }
    bar.hidden = false;
    let top = this.vars.get(p.v); while (top.par) top = this.vars.get(top.par);
    const root = { v: null, i: top.at };
    const from = this.moveLabel({ v: top.id, i: 1 });
    const x = this.vars.get(p.v);
    bar.append(h("div", { class: "vb-main" }, h("b", { text: "変化を表示中" }),
      h("span", { class: "vb-txt", text: `${from} から` + (top.at <= this.moves.length ? `（本線は ${this.moveLabel(root)}）` : "") })),
      h("div", { class: "vb-btns" },
        x.own && this.canEdit() && this.opts.onVars ? h("button", { class: "btn", type: "button", onclick: () => this.cutHere() }, "この手から消す") : null,
        h("button", { class: "btn primary", type: "button", onclick: () => { this.stop(); this.show(this.rootPos(p)); } }, "本線に戻る")));
  }
  // ---- writing a variation: from the position shown, move the pieces on the board ----
  beginEntry() {
    if (!this.canEdit() || !this.opts.onVars) return;
    this.stop(); this.commitEdit();
    const p = this.cur();
    this.entry = { base: p, moves: [], fens: [this.fenOf(p)], sel: null, promo: null };
    this.host.classList.add("var-entry");
    this.board.el.classList.add("interactive");
    this.drawEntry();
  }
  drawEntry() {
    const e = this.entry; if (!e) return;
    const fen = e.fens[e.fens.length - 1], g = new Chess(fen);
    const lm = e.moves.length ? e.moves[e.moves.length - 1] : this.moveAt(e.base);
    const targets = e.sel ? g.moves({ square: e.sel, verbose: true }).map(m => m.to) : [];
    this.board.draw(fenToMap(fen), { last: lm ? [lm.from, lm.to] : null, sel: e.sel, targets });
    this.plyLabel.textContent = "変化を入力中";
    this.renderNote(); this.renderBar();
    if (this.opts.onFen) this.opts.onFen(fen);
  }
  draftText() {
    const e = this.entry; if (!e || !e.moves.length) return "";
    const out = [];
    e.moves.forEach((m, k) => { const f = e.fens[k].split(" "); if (f[1] === "w") out.push(f[5] + ". " + m.san); else out.push((k === 0 ? f[5] + "… " : "") + m.san); });
    return out.join(" ");
  }
  entryTap(sq) {
    const e = this.entry; if (!e || e.promo) return;
    const g = new Chess(e.fens[e.fens.length - 1]);
    if (e.sel) {
      const legal = g.moves({ square: e.sel, verbose: true }).filter(m => m.to === sq);
      if (legal.length) {
        if (legal.some(m => m.promotion)) { e.promo = { from: e.sel, to: sq }; e.sel = null; this.renderBar(); return; }
        this.entryMove({ from: e.sel, to: sq }); return;
      }
    }
    const pc = g.get(sq);
    e.sel = pc && pc.color === g.turn() && e.sel !== sq ? sq : null;
    this.drawEntry();
  }
  entryMove(mvIn) {
    const e = this.entry; const before = e.fens[e.fens.length - 1];
    const g = new Chess(before); const mv = g.move(mvIn);
    e.sel = null; e.promo = null;
    if (!mv) { this.drawEntry(); return; }
    // while nothing is written yet, a move that is already in the game (or in a variation) just follows it
    if (!e.moves.length) {
      const p = e.base, line = this.lineMoves(p.v);
      let nxt = null;
      if (p.i < line.length && line[p.i].san === mv.san) nxt = { v: p.v, i: p.i + 1 };
      else { const k = this.kidsAt(p.v, p.i + 1).find(x => x.verbose[0].san === mv.san); if (k) nxt = { v: k.id, i: 1 }; }
      if (nxt) {
        e.base = nxt; e.fens = [this.fenOf(nxt)];
        this.show(nxt); this.entry = e; this.drawEntry(); return;
      }
    }
    e.moves.push(mv); e.fens.push(g.fen());
    const anim = [{ from: mv.from, to: mv.to }, rookShift(mv)];
    this.drawEntry();
    this.board.draw(this.board.map, this.board.marks, anim);
  }
  endEntry(save) {
    const e = this.entry; if (!e) return;
    this.entry = null;
    this.host.classList.remove("var-entry");
    this.board.el.classList.remove("interactive");
    if (!save || !e.moves.length) { this.vp = null; this.ply = -1; this.show(e.base, false); return; }
    const sans = e.moves.map(m => m.san), p = e.base;
    let target;
    const x = p.v ? this.vars.get(p.v) : null;
    if (x && x.own && p.i === x.verbose.length) {
      const o = this.own.find(v => v.id === x.id); o.m = o.m.concat(sans);
      target = { v: x.id, i: p.i + sans.length };
    } else {
      const id = "u" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      this.own.push({ id, par: p.v, at: p.i + 1, m: sans });
      target = { v: id, i: sans.length };
    }
    this.saveVars();
    this.vp = null; this.ply = -1; this.show(target, false);
  }
  saveVars() {
    this.buildVars(); this.renderMoves();
    this.opts.onVars(this.gameId, JSON.parse(JSON.stringify(this.own)), Object.assign({}, this.mine));
  }
  // remove the move shown and everything after it in this own variation (the whole variation when it is its first move),
  // with the variations that branch off the removed part and their comments
  cutHere() {
    const p = this.cur(); const x = p.v && this.vars.get(p.v);
    if (!x || !x.own) return;
    if (!confirm(`${this.moveLabel(p)} から後の手を消しますか？（この先の変化とコメントも消えます）`)) return;
    const drop = new Set();
    const dropTree = id => { drop.add(id); for (const k of this.kidsOf(id)) dropTree(k.id); };
    if (p.i === 1) dropTree(x.id);
    else for (const k of this.kidsOf(x.id)) if (k.at > p.i) dropTree(k.id);
    for (const k of Object.keys(this.mine)) {
      const m = k.match(/^(.+):(\d+)$/); if (!m) continue;
      if (drop.has(m[1]) || (m[1] === x.id && +m[2] >= p.i)) delete this.mine[k];
    }
    this.own = this.own.filter(v => !drop.has(v.id));
    const o = this.own.find(v => v.id === x.id); if (o) o.m = o.m.slice(0, p.i - 1);
    const back = this.norm({ v: x.id, i: p.i - 1 });
    const backKey = back.v && drop.has(back.v) ? null : back;
    this.saveVars();
    this.vp = null; this.ply = -1; this.show(backKey || this.rootPos(p), false);
  }
  // the PGN with own comments as {…} and every variation as ( … ); the stored PGN is not changed
  exportPgn(raw) {
    const ownComments = Object.keys(this.mine).some(k => String(this.mine[k] || "").trim());
    if (!ownComments && !this.own.length) return raw;
    const heads = normalizeNewlines(raw).split("\n").filter(l => /^\s*\[[A-Za-z0-9_]+\s+".*"\s*\]\s*$/.test(l)).map(l => l.trim());
    const cm = s => "{" + String(s).replace(/[{}]/g, c => c === "{" ? "(" : ")").replace(/\s+/g, " ").trim() + "}";
    const line = (x, lead) => {
      const fens = x ? x.fens : this.fens, moves = x ? x.verbose : this.moves, id = x ? x.id : null;
      const out = lead ? [lead] : [];
      let needNum = true;
      if (!x) { const n0 = this.notes && this.notes[0]; if (n0 && n0.text) out.push(cm(n0.text)); if (this.mine["0"]) out.push(cm(this.mine["0"])); }
      for (let i = 1; i <= moves.length; i++) {
        const f = fens[i - 1].split(" ");
        if (f[1] === "w") out.push(f[5] + "."); else if (needNum) out.push(f[5] + "...");
        needNum = false;
        const nt = this.noteAt({ v: id, i });
        out.push(moves[i - 1].san + (nt && nt.nag ? " $" + nt.nag : ""));
        if (nt && nt.text) { out.push(cm(nt.text)); needNum = true; }
        const my = this.mine[this.keyOf({ v: id, i })];
        if (my) { out.push(cm(my)); needNum = true; }
        for (const k of this.kidsAt(id, i)) { out.push("(" + line(k) + ")"); needNum = true; }
      }
      // a variation that goes on from the end of its line: written as the last move again, then the continuation
      for (const k of this.kidsAt(id, moves.length + 1)) {
        if (!moves.length) { out.push(cm("変化：" + line(k))); continue; }
        const f = fens[moves.length - 1].split(" ");
        out.push("(" + line(k, (f[1] === "w" ? f[5] + ". " : f[5] + "... ") + moves[moves.length - 1].san) + ")");
      }
      return out.join(" ");
    };
    return heads.join("\n") + (heads.length ? "\n\n" : "") + (line(null) + " " + this.result).trim() + "\n";
  }
  flip() { this.board.setFlip(!this.board.flip); }
  togglePlay() { if (this.timer) this.stop(); else this.play(); }
  play() {
    if (this.entry) return;
    if (this.vp || this.ply >= this.fens.length - 1) this.go(this.vp ? this.ply : 0, false);
    if (this.ply >= this.fens.length - 1) this.go(0, false);
    this.playBtn.textContent = "停止"; this.playBtn.setAttribute("aria-label", "一時停止");
    this.timer = setInterval(() => { if (this.ply >= this.fens.length - 1) this.stop(); else this.go(this.ply + 1); }, Math.max(250, +SET.speed || 900));
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; this.playBtn.textContent = "再生"; this.playBtn.setAttribute("aria-label", "自動再生"); }
  currentFen() { return this.entry ? this.entry.fens[this.entry.fens.length - 1] : this.fenOf(this.cur()); }
}

/* ---------- state & data ---------- */
const use = () => Promise.resolve(null);
const S = {
  db: null, canWrite: true, loaded: false, games: new Map(),
  q: "", sort: "date-desc", tagSel: new Set(), limit: 150,
  folders: new Map(), selecting: false, picked: new Set(), visibleGames: [], folder: "all", player: "", color: "any", result: "any", fmode: null, fdraft: "",
  selId: null, detailId: null, parsedCache: new Map(),
};

function gamesArray() { return Array.from(S.games, ([id, d]) => ({ id, ...d })); }
function allTags() {
  const c = new Map();
  for (const d of S.games.values()) for (const t of (d.tags || [])) c.set(t, (c.get(t) || 0) + 1);
  return Array.from(c).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ja"));
}
/* folders */
function effParent(f) { return f && f.parent && S.folders.has(f.parent) ? f.parent : ""; }
function folderChildren(parent) {
  return Array.from(S.folders, ([id, f]) => ({ id, ...f })).filter(f => effParent(f) === parent && f.id !== parent)
    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "ja"));
}
function descendants(id) {
  const out = new Set([id]); let frontier = [id];
  for (let d = 0; d < 12 && frontier.length; d++) {
    const next = [];
    for (const p of frontier) for (const c of folderChildren(p)) if (!out.has(c.id)) { out.add(c.id); next.push(c.id); }
    frontier = next;
  }
  return out;
}
function folderPath(id) {
  const names = []; let cur = id;
  for (let d = 0; d < 12 && cur && S.folders.has(cur); d++) { names.unshift(S.folders.get(cur).name || "無題"); cur = effParent(S.folders.get(cur)); }
  return names.join(" / ");
}
function folderSelect(id, value, noneLabel) {
  const sel = h("select", { id });
  sel.append(h("option", { value: "", text: noneLabel || "未分類" }));
  const walk = (p, d) => { if (d > 10) return; for (const f of folderChildren(p)) { sel.append(h("option", { value: f.id, text: "\u3000".repeat(d) + (f.name || "無題") })); walk(f.id, d + 1); } };
  walk("", 0);
  sel.value = value && S.folders.has(value) ? value : "";
  return sel;
}
function replaceSelect(id, noneLabel, fallbackValue) {
  const old = document.getElementById(id);
  if (!old || document.activeElement === old) return;
  const sel = folderSelect(id, old.value || fallbackValue || "", noneLabel);
  sel.className = old.className; if (old.getAttribute("style")) sel.setAttribute("style", old.getAttribute("style"));
  old.replaceWith(sel);
}
/* players & results */
function playerSide(g) {
  const p = S.player.trim().toLowerCase(); if (!p) return null;
  const w = String(g.white || "").toLowerCase().includes(p), b = String(g.black || "").toLowerCase().includes(p);
  if (S.color === "w") return w ? "w" : null;
  if (S.color === "b") return b ? "b" : null;
  return w ? "w" : (b ? "b" : null);
}
function outcome(g, side) {
  const r = g.result;
  if (r === "1/2-1/2") return "draw";
  if (r !== "1-0" && r !== "0-1") return "none";
  if (!side) return r === "1-0" ? "white" : "black";
  return (r === "1-0") === (side === "w") ? "win" : "loss";
}
function nameCmp(a, b) { return (a || "\uffff").localeCompare(b || "\uffff", "ja"); }
function activeFilterCount() { return (S.q.trim() ? 1 : 0) + S.tagSel.size + (S.player.trim() ? 1 : 0) + (S.result !== "any" ? 1 : 0); }
const FAV_NAME = "Favorite";
function isVirtual(k) { return k === "all" || k === "none" || k === "fav"; }
function favCount() { let n = 0; for (const g of S.games.values()) if (g.fav) n++; return n; }
async function setFav(id, on) {
  if (!S.db || !S.canWrite) return;
  const g = S.games.get(id); if (g) g.fav = on;
  renderLibrary(); if (S.selId === id) renderDetail();
  try { await withRetry(() => S.db.doc("games/" + id).update({ fav: on, updatedAt: Date.now() })); toast(on ? FAV_NAME + " に入れました" : FAV_NAME + " から外しました"); }
  catch (e) { if (g) g.fav = !on; renderLibrary(); if (S.selId === id) renderDetail(); toast(errText(e)); }
}
function filtered() {
  const q = S.q.trim().toLowerCase();
  let arr = gamesArray();
  if (S.folder === "none") arr = arr.filter(g => !g.folder || !S.folders.has(g.folder));
  else if (S.folder === "fav") arr = arr.filter(g => g.fav);
  else if (S.folder !== "all") { const set = descendants(S.folder); arr = arr.filter(g => set.has(g.folder)); }
  if (S.player.trim()) arr = arr.filter(g => playerSide(g));
  if (S.result !== "any") arr = arr.filter(g => outcome(g, playerSide(g)) === S.result);
  if (S.tagSel.size) arr = arr.filter(g => { const t = g.tags || []; for (const s of S.tagSel) if (!t.includes(s)) return false; return true; });
  if (q) arr = arr.filter(g => [g.title, g.white, g.black, g.event, g.opening, g.eco, g.note, (g.tags || []).join(" ")].join(" ").toLowerCase().includes(q));
  const by = {
    "created-desc": (a, b) => (b.createdAt || 0) - (a.createdAt || 0),
    "created-asc": (a, b) => (a.createdAt || 0) - (b.createdAt || 0),
    // games with no date go last either way; games of the same day follow the time of day when the PGN has one
    "date-desc": (a, b) => String(b.date || "").localeCompare(String(a.date || "")) || String(b.time || "").localeCompare(String(a.time || "")) || (b.createdAt || 0) - (a.createdAt || 0),
    "date-asc": (a, b) => String(a.date || "~").localeCompare(String(b.date || "~")) || String(a.time || "~").localeCompare(String(b.time || "~")) || (a.createdAt || 0) - (b.createdAt || 0),
    "event-asc": (a, b) => nameCmp(a.event, b.event) || String(b.date || "").localeCompare(String(a.date || "")),
    "title-asc": (a, b) => String(a.title || "").localeCompare(String(b.title || ""), "ja"),
    "white-asc": (a, b) => nameCmp(a.white, b.white) || nameCmp(a.black, b.black),
    "black-asc": (a, b) => nameCmp(a.black, b.black) || nameCmp(a.white, b.white),
    "plies-desc": (a, b) => (b.plies || 0) - (a.plies || 0),
    "plies-asc": (a, b) => (a.plies || 0) - (b.plies || 0),
  }[S.sort] || ((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || (b.createdAt || 0) - (a.createdAt || 0));
  return arr.sort(by);
}

/* ---------- library view ---------- */
function renderCount() {
  $("#count").textContent = S.loaded || S.games.size ? `${S.games.size.toLocaleString()} 局` : (S.db ? "読み込み中…" : "");
}
function renderTagList() {
  const dl = $("#taglist"); dl.textContent = "";
  for (const [t] of allTags()) dl.append(h("option", { value: t }));
}
function renderPlayerList() {
  const dl = $("#playerlist"); dl.textContent = "";
  const names = new Map();
  for (const g of S.games.values()) for (const n of [g.white, g.black]) if (n) names.set(n, (names.get(n) || 0) + 1);
  for (const [n] of Array.from(names).sort((a, b) => b[1] - a[1]).slice(0, 400)) dl.append(h("option", { value: n }));
}
function playersEl(g, cls) {
  const p = S.player.trim().toLowerCase();
  const nm = (n, side) => h("span", { class: "pl" + (p && n && n.toLowerCase().includes(p) ? " me" : "") + (isMine(n) ? " mine" : "") },
    h("span", { class: "side-dot " + side, title: side === "w" ? "白" : "黒" }), h("span", { class: "sr", text: side === "w" ? "白：" : "黒：" }), n || "?");
  return h("span", { class: cls }, nm(g.white || "", "w"), h("span", { class: "vs", text: "–" }), nm(g.black || "", "b"));
}
function renderResultOptions() {
  const mode = S.player.trim() ? "player" : "plain";
  const sel = $("#result");
  $("#color").disabled = mode === "plain";
  if (sel.dataset.mode === mode) { sel.value = S.result; return; }
  sel.dataset.mode = mode; sel.textContent = "";
  const opts = mode === "player"
    ? [["any", "すべての結果"], ["win", "その対局者の勝ち"], ["loss", "その対局者の負け"], ["draw", "引き分け"], ["none", "未定・不明"]]
    : [["any", "すべての結果"], ["white", "白勝ち"], ["black", "黒勝ち"], ["draw", "引き分け"], ["none", "未定・不明"]];
  for (const [v, t] of opts) sel.append(h("option", { value: v, text: t }));
  if (!opts.some(o => o[0] === S.result)) S.result = "any";
  sel.value = S.result;
}
const FOLDER_SVG = '<svg viewBox="0 0 16 13" aria-hidden="true"><path d="M1 2.2C1 1.5 1.5 1 2.2 1h3.6l1.6 1.8h6.4c.7 0 1.2.5 1.2 1.2v6.8c0 .7-.5 1.2-1.2 1.2H2.2c-.7 0-1.2-.5-1.2-1.2z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
function folderIcon() { const span = h("span", { class: "ic" }); span.innerHTML = FOLDER_SVG; return span; }
let COLLAPSED = new Set();
try { COLLAPSED = new Set(JSON.parse(localStorage.getItem("kifu-collapsed") || "[]")); } catch (e) { /* none */ }
function toggleCollapse(id) { COLLAPSED.has(id) ? COLLAPSED.delete(id) : COLLAPSED.add(id); try { localStorage.setItem("kifu-collapsed", JSON.stringify(Array.from(COLLAPSED))); } catch (e) { /* ignore */ } renderFolders(); }
function folderCounts() {
  const direct = new Map(); let none = 0;
  for (const g of S.games.values()) { if (g.folder && S.folders.has(g.folder)) direct.set(g.folder, (direct.get(g.folder) || 0) + 1); else none++; }
  const memo = new Map();
  const total = (id, d = 0) => { if (memo.has(id)) return memo.get(id); let n = direct.get(id) || 0; if (d < 12) for (const c of folderChildren(id)) n += total(c.id, d + 1); memo.set(id, n); return n; };
  return { direct, none, total };
}
function selectFolder(key) {
  closeGame();                                                  // a folder always opens on its list, on every screen
  S.folder = key; S.cardAll = false; S.selecting = false; S.picked = new Set(); S.limit = 150; S.fmode = null; savePrefs(); renderLibrary();
  if (gridMode()) scrollPageTop();
}
function closeGame() { if (!S.selId) return; if (replay) replay.stop(); S.selId = null; rememberOpen(null); }
function backToList() { closeGame(); renderLibrary(); }
const NARROW = window.matchMedia ? window.matchMedia("(max-width: 899px)") : { matches: false };
/* ---------- folder list: a drawer on narrow screens, a column that can be hidden on wide ones ---------- */
const EDGE = 24;                                               // px from the left edge where a swipe opens the folder list
function drawerOpen() { return document.body.classList.contains("drawer-open"); }
function setDrawer(open) {
  document.body.classList.toggle("drawer-open", !!open);
  $("#drawer-scrim").hidden = !open;
  $("#menu-btn").setAttribute("aria-expanded", String(!!open));
}
function showFolders() { if (NARROW.matches) setDrawer(true); else if (LOCAL.side === false) saveLocal({ side: true }); }
function toggleFolders() {
  if (NARROW.matches) setDrawer(!drawerOpen());
  else saveLocal({ side: LOCAL.side === false });
  $("#menu-btn").setAttribute("aria-expanded", String(NARROW.matches ? drawerOpen() : LOCAL.side !== false));
}
$("#menu-btn").addEventListener("click", toggleFolders);
$("#drawer-scrim").addEventListener("click", () => setDrawer(false));
$("#folder-add").addEventListener("click", e => {
  e.preventDefault(); e.stopPropagation();                     // inside <summary>: do not fold the box
  newFolderSheet(!isVirtual(S.folder) && S.folders.has(S.folder) ? S.folder : "");
});
(function edgeSwipe() {
  let s = null;
  const blocked = () => document.querySelector(".overlay") || document.body.classList.contains("in-setup");
  document.addEventListener("touchstart", e => {
    s = null;
    if (e.touches.length !== 1 || blocked()) return;
    const t = e.touches[0], open = drawerOpen();
    if (open || t.clientX <= EDGE) s = { x: t.clientX, y: t.clientY, open };
  }, { passive: true, capture: true });
  document.addEventListener("touchmove", e => {
    if (!s) return;
    const t = e.touches[0], dx = t.clientX - s.x, dy = t.clientY - s.y;
    if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) { s = null; return; }
    if (!s.open && dx > 50) { s = null; showFolders(); }
    else if (s.open && dx < -50) { s = null; setDrawer(false); }
  }, { passive: true, capture: true });
  document.addEventListener("touchend", () => { s = null; }, { passive: true, capture: true });
})();
if (NARROW.addEventListener) NARROW.addEventListener("change", () => setDrawer(false));
function cardMode() { return LOCAL.view !== "list" && NARROW.matches; }
// wide screens: while no game is open, the folder's contents take the place of the board, beside the folder column
function overview() { return !NARROW.matches && !S.selId && S.games.size > 0; }
function gridMode() { return cardMode() || overview(); }
// wide screens: "back to the list" sits in the masthead, so it takes no height from the board
function showMastBack() {
  const off = NARROW.matches || !S.selId || !["", "#library"].includes(location.hash);
  $("#mast-back").hidden = off; $("#mast-ctl").hidden = off;
  $("#mast-ctl").setAttribute("aria-pressed", String(!!(replay && replay.ctl.on)));
}
$("#mast-ctl").addEventListener("click", () => { if (replay) replay.ctl.toggle(); });
$("#mast-back").addEventListener("click", () => { backToList(); scrollPageTop(); });
const LIST_PARTS = ["#crumbs", "#cardtools", "#grid"].map(q => $(q));
function placeList() {
  const on = overview(), box = $("#overview");
  $("#lib").classList.toggle("overview", on);
  showMastBack();
  if (on) { if (LIST_PARTS[0].parentElement !== box) box.append(...LIST_PARTS); }
  else if (LIST_PARTS[0].parentElement === box) $("#list").before(...LIST_PARTS);
}
const MOUSE = !!(window.matchMedia && window.matchMedia("(hover: hover) and (pointer: fine)").matches) && !COARSE;
// with a mouse, cards can be dragged onto a folder in the column, like the rows of the list
function dragCard(el, data) {
  if (!MOUSE || !overview() || !S.canWrite || !S.db) return;
  el.draggable = true;
  el.addEventListener("dragstart", e => { e.dataTransfer.setData("text/plain", data); e.dataTransfer.effectAllowed = "move"; });
}
const SAFE_FEN = /^[pnbrqkPNBRQK1-8\/]+$/;
function miniBoard(fen, flip) {
  const wrap = h("span", { class: "mini", role: "img", "aria-label": "局面" });
  const place = String(fen || "").split(" ")[0];
  if (!SAFE_FEN.test(place)) { wrap.className = "mini-empty"; return wrap; }
  const map = fenToMap(place + " w - - 0 1");
  let svg = '<svg viewBox="0 0 8 8" width="100%" height="100%" aria-hidden="true"><rect width="8" height="8" style="fill:var(--sq-light)"/>';
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) if ((r + c) % 2 === 1) svg += `<rect x="${c}" y="${r}" width="1" height="1" style="fill:var(--sq-dark)"/>`;
  const st = pieceSetId();
  for (const [sq, p] of Object.entries(map)) {
    if (!/^[pnbrqkPNBRQK]$/.test(p)) continue;
    const f = FILES.indexOf(sq[0]), rk = +sq[1];
    const c = flip ? 7 - f : f, r = flip ? rk - 1 : 8 - rk;
    if (st === "glyph") svg += `<text x="${c + 0.5}" y="${r + 0.86}" font-size="0.9" text-anchor="middle" class="mg ${p === p.toUpperCase() ? "w" : "b"}">${GLYPH[p.toLowerCase()]}\uFE0E</text>`;
    else svg += `<image href="${pieceUrl(p, st)}" x="${c + 0.02}" y="${r + 0.02}" width="0.96" height="0.96"/>`;
  }
  wrap.innerHTML = svg + "</svg>";
  return wrap;
}
const THUMBQ = { queue: [], busy: 0, seen: new Set() };
function needThumb(id) {
  if (!S.db || !S.canWrite || THUMBQ.seen.has(id)) return;
  THUMBQ.seen.add(id); THUMBQ.queue.push(id); pumpThumbs();
}
function pumpThumbs() {
  while (THUMBQ.busy < 2 && THUMBQ.queue.length) {
    const id = THUMBQ.queue.shift(); THUMBQ.busy++;
    (async () => {
      try {
        const g = S.games.get(id); if (!g || g.thumbFen) return;
        const snap = await S.db.doc("pgns/" + id).get();
        if (!snap.exists) return;
        const p = parseGame(String(snap.data().pgn || ""));
        if (p.ok && S.games.has(id) && !S.games.get(id).thumbFen) await S.db.doc("games/" + id).update({ thumbFen: p.finalFen });
      } catch (e) { /* skip this one */ } finally { THUMBQ.busy--; pumpThumbs(); }
    })();
  }
}
function gameThumb(g, id) { if (!g.thumbFen) needThumb(id); return miniBoard(g.thumbFen, autoFlipFor(g)); }
function coverFor(key) {
  if (!isVirtual(key)) { const f = S.folders.get(key); if (f && f.cover && S.games.has(f.cover)) { const g = S.games.get(f.cover); if (!g.thumbFen) needThumb(f.cover); return g.thumbFen || null; } }
  const set = isVirtual(key) ? null : descendants(key);
  let best = null, bestId = null;
  for (const [id, g] of S.games) {
    const inIt = key === "all" ? true : key === "fav" ? !!g.fav : key === "none" ? !(g.folder && S.folders.has(g.folder)) : set.has(g.folder);
    if (inIt && (!best || (g.createdAt || 0) > (best.createdAt || 0))) { best = g; bestId = id; }
  }
  if (!best) return null;
  if (!best.thumbFen) needThumb(bestId);
  return best.thumbFen || null;
}
/* long press (touch) and right click open a card's menu */
function attachMenu(el, open) {
  let timer = null, sx = 0, sy = 0;
  el.addEventListener("contextmenu", e => { e.preventDefault(); open(); });
  el.addEventListener("pointerdown", e => {
    if (e.pointerType === "mouse") return;
    sx = e.clientX; sy = e.clientY; clearTimeout(timer);
    timer = setTimeout(() => { el.dataset.lp = "1"; timer = null; open(); }, 520);
  });
  const cancel = () => { clearTimeout(timer); timer = null; };
  el.addEventListener("pointermove", e => { if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) cancel(); });
  el.addEventListener("pointerup", cancel); el.addEventListener("pointercancel", cancel);
  el.addEventListener("click", e => { if (el.dataset.lp === "1") { delete el.dataset.lp; e.preventDefault(); e.stopImmediatePropagation(); } }, true);
}
function kebab(label, fn) { const b = h("button", { class: "kebab", type: "button", "aria-label": label, title: label }, "⋯"); b.addEventListener("click", e => { e.stopPropagation(); fn(); }); return b; }
function folderCard(key, name, count, sub, onclick) {
  const fen = coverFor(key);
  const real = !isVirtual(key);
  const card = h("div", { class: "card-f" + (real ? "" : " special") + (key === "fav" ? " fav" : "") });
  const open = h("button", { class: "open", type: "button", onclick },
    h("span", { class: "plate" }, fen ? miniBoard(fen, false) : h("span", { class: "mini-empty" })),
    h("span", { class: "name" }, h("span", null, key === "fav" ? h("span", { class: "star-ic", "aria-hidden": "true", text: "★" }) : null, name)),
    h("span", { class: "sub", text: `${count.toLocaleString()} 局` + (sub ? `　フォルダ ${sub}` : "") }));
  card.append(h("span", { class: "tab", "aria-hidden": "true" }), open);
  if (real && S.canWrite && S.db) { card.append(kebab(`「${name}」の操作`, () => folderMenu(key))); attachMenu(open, () => folderMenu(key)); dragCard(open, "folder:" + key); }
  return card;
}
function gameCard(g) {
  const hasPlayers = !!(g.white || g.black);
  const titleIsPlayers = hasPlayers && (!g.title || g.title === `${g.white || "?"} – ${g.black || "?"}`);
  const meta = h("span", { class: "m" }, h("span", { class: "res", text: resultLabel(g.result) }));
  if (g.date) meta.append(h("span", { text: g.date }));
  meta.append(h("span", { text: `${Math.ceil((g.plies || 0) / 2)}手` }));
  const picked = S.selecting && S.picked.has(g.id);
  const card = h("div", { class: "card-g" + (S.selecting ? " selecting" : "") + (picked ? " picked" : "") });
  const open = h("button", { class: "open", type: "button", "aria-pressed": S.selecting ? String(picked) : null, onclick: () => {
    if (S.selecting) { S.picked.has(g.id) ? S.picked.delete(g.id) : S.picked.add(g.id); card.classList.toggle("picked", S.picked.has(g.id)); open.setAttribute("aria-pressed", String(S.picked.has(g.id))); renderSelBar(); return; }
    selectGame(g.id);
  } },
    h("span", { class: "plate" }, gameThumb(g, g.id)),
    titleIsPlayers ? playersEl(g, "players") : h("span", { class: "t", text: g.title || "無題の棋譜" }),
    (!titleIsPlayers && hasPlayers) ? playersEl(g, "players") : null, meta);
  card.append(open);
  if (S.selecting) card.append(h("span", { class: "check", "aria-hidden": "true" }, "✓"));
  else if (g.fav) card.append(h("span", { class: "fav-badge", title: FAV_NAME }, "★", h("span", { class: "sr", text: FAV_NAME })));
  if (S.selecting) { /* no menu while picking */ }
  else if (S.canWrite && S.db) { card.append(kebab("この棋譜の操作", () => gameMenu(g.id))); attachMenu(open, () => gameMenu(g.id)); dragCard(open, "game:" + g.id); }
  return card;
}
function renderGrid(list) {
  const grid = $("#grid"); grid.textContent = "";
  const tools = $("#cardtools"); const fa = $("#factions");
  if (fa && fa.parentElement !== tools) tools.append(fa);
  const filtersOn = activeFilterCount() > 0;
  const { none, total } = folderCounts();
  const home = cardMode() && S.folder === "all" && !S.cardAll && !filtersOn;
  if (home) {
    S.visibleGames = [];
    const cards = h("div", { class: "cards" });
    for (const f of folderChildren("")) cards.append(folderCard(f.id, f.name || "無題", total(f.id), folderChildren(f.id).length, () => selectFolder(f.id)));
    const nf = favCount();
    if (nf) cards.prepend(folderCard("fav", FAV_NAME, nf, 0, () => selectFolder("fav")));
    if (none) cards.append(folderCard("none", "未分類", none, 0, () => selectFolder("none")));
    cards.append(folderCard("all", "すべての棋譜", S.games.size, 0, () => { S.cardAll = true; S.limit = 150; renderLibrary(); scrollPageTop(); }));
    grid.append(cards);
    if (!S.games.size && S.loaded) grid.append(h("p", { class: "hint", text: "まだ棋譜がありません。上の「取り込む」か「手入力」から始めてください。" }));
    renderSelBar();
    return;
  }
  const inFolder = !isVirtual(S.folder);
  if ((inFolder || (S.folder === "all" && !cardMode())) && !filtersOn) {
    const kids = folderChildren(inFolder ? S.folder : "");
    if (kids.length) grid.append(h("h3", { class: "gsec", text: "フォルダ" }), h("div", { class: "cards" }, kids.map(k => folderCard(k.id, k.name || "無題", total(k.id), folderChildren(k.id).length, () => selectFolder(k.id)))));
  }
  const games = (inFolder && !filtersOn) ? list.filter(g => g.folder === S.folder) : list;
  S.visibleGames = games.map(g => g.id);
  grid.append(h("h3", { class: "gsec", text: `棋譜 ${games.length.toLocaleString()} 局` }));
  if (!games.length) { grid.append(h("p", { class: "hint", text: filtersOn ? "条件に合う棋譜はありません。" : S.folder === "fav" ? "まだありません。棋譜を開いて ☆ を押すと、ここに集まります。" : "この中に直接入っている棋譜はありません。" })); renderSelBar(); return; }
  grid.append(h("div", { class: "cards games" }, games.slice(0, S.limit).map(gameCard)));
  if (games.length > S.limit) grid.append(h("button", { class: "btn", type: "button", onclick: () => { S.limit += 150; renderLibrary(); } }, `さらに表示（残り ${(games.length - S.limit).toLocaleString()} 局）`));
  renderSelBar();
}
function renderFolders() {
  const tree = $("#ftree"); tree.textContent = "";
  const { none, total } = folderCounts();
  const row = (key, label, n, depth, opts = {}) => {
    const wrap = h("div", { class: "fitem" });
    for (let d = 1; d <= depth; d++) { const gd = h("span", { class: "guide" }); gd.style.left = (11 + (d - 1) * 18) + "px"; wrap.append(gd); }
    const pad = h("span", { style: `flex:none;width:${depth * 18}px` });
    const caret = h("button", { class: "caret" + (opts.kids ? "" : " none"), type: "button", "aria-label": opts.open ? "閉じる" : "開く", "aria-expanded": opts.kids ? String(!!opts.open) : null, tabindex: opts.kids ? null : "-1", onclick: () => toggleCollapse(key) }, opts.open ? "▾" : "▸");
    const b = h("button", { class: "frow", type: "button", "aria-current": S.folder === key ? "true" : "false", onclick: () => {
      if (NARROW.matches) setDrawer(false);
      selectFolder(key);
    } });
    if (opts.folder) b.append(folderIcon());
    b.append(h("span", { class: "nm", text: label }), h("span", { class: "n", text: n.toLocaleString() }));
    wrap.append(pad); if (!opts.special) wrap.append(caret); wrap.append(b);
    if (opts.folder && S.canWrite && S.db) { wrap.append(kebab(`「${label}」の操作`, () => folderMenu(key))); b.draggable = true; b.addEventListener("dragstart", e => { e.dataTransfer.setData("text/plain", "folder:" + key); e.dataTransfer.effectAllowed = "move"; }); }
    // drop target: games and folders can be dropped onto a folder (or the top / unfiled rows)
    wrap.addEventListener("dragover", e => { if (S.canWrite && S.db) { e.preventDefault(); wrap.classList.add("drop"); } });
    wrap.addEventListener("dragleave", () => wrap.classList.remove("drop"));
    wrap.addEventListener("drop", e => { e.preventDefault(); wrap.classList.remove("drop"); handleDrop(e.dataTransfer.getData("text/plain"), key); });
    tree.append(wrap);
  };
  row("all", "すべての棋譜", S.games.size, 0, { special: true });
  row("fav", "★ " + FAV_NAME, favCount(), 0, { special: true });
  row("none", "未分類", none, 0, { special: true });
  if (S.folders.size) tree.append(h("div", { class: "fsep" }));
  const walk = (parent, depth) => {
    if (depth > 10) return;
    for (const f of folderChildren(parent)) {
      const kids = folderChildren(f.id).length > 0;
      const open = kids && !COLLAPSED.has(f.id);
      row(f.id, f.name || "無題", total(f.id), depth, { folder: true, kids, open });
      if (open) walk(f.id, depth + 1);
    }
  };
  walk("", 0);
  renderFolderActions();
}
const SORTSEL = $("#sortsel");
function renderCrumbs(count) {
  const box = $("#crumbs"); box.textContent = "";
  const path = h("div", { class: "path" });
  const crumbBtn = (key, label) => h("button", { type: "button", onclick: () => selectFolder(key) }, label);
  if (S.folder === "all" && cardMode()) {
    if (S.cardAll || activeFilterCount()) path.append(h("button", { type: "button", onclick: () => selectFolder("all") }, "書庫"), h("span", { class: "sep", text: "›" }), h("span", { class: "cur", text: S.cardAll ? "すべての棋譜" : "検索結果" }));
    else path.append(h("span", { class: "cur", text: "書庫" }));
  }
  else if (S.folder === "all") path.append(h("span", { class: "cur", text: "すべての棋譜" }));
  else if (S.folder === "none" || S.folder === "fav") path.append(crumbBtn("all", cardMode() ? "書庫" : "すべて"), h("span", { class: "sep", text: "›" }), h("span", { class: "cur", text: S.folder === "fav" ? "★ " + FAV_NAME : "未分類" }));
  else {
    const chain = []; let cur = S.folder;
    for (let d = 0; d < 12 && cur && S.folders.has(cur); d++) { chain.unshift(cur); cur = effParent(S.folders.get(cur)); }
    path.append(crumbBtn("all", cardMode() ? "書庫" : "すべて"));
    chain.forEach((id, i) => {
      path.append(h("span", { class: "sep", text: "›" }));
      const nm = S.folders.get(id).name || "無題";
      path.append(i === chain.length - 1 ? h("span", { class: "cur", text: nm }) : crumbBtn(id, nm));
    });
  }
  const homeCards = cardMode() && S.folder === "all" && !S.cardAll && !activeFilterCount();
  // inside a folder: a plain "back" button to one level up, like "← 一覧へ戻る" beside a game
  if (!homeCards && gridMode() && !(S.folder === "all" && !cardMode())) {
    let up = "all";
    if (!isVirtual(S.folder) && S.folders.has(S.folder)) { const pa = effParent(S.folders.get(S.folder)); if (pa && S.folders.has(pa)) up = pa; }
    const label = up === "all" ? (cardMode() ? "← フォルダ一覧へ戻る" : "← すべての棋譜へ戻る") : `← 「${S.folders.get(up).name || "無題"}」へ戻る`;
    box.prepend(h("button", { class: "btn back-folder", type: "button", onclick: () => selectFolder(up) }, label));
  }
  const meta = h("div", { class: "meta" }, h("span", { text: homeCards ? `フォルダ ${folderChildren("").length}・棋譜 ${S.games.size.toLocaleString()} 局` : `${count.toLocaleString()} 局を表示` + (activeFilterCount() ? "（絞り込み中）" : "") }));
  // the sort control lives in this row; it is kept in SORTSEL because the row is rebuilt each time
  SORTSEL.hidden = homeCards || count <= 1;
  if (!SORTSEL.hidden) meta.append(SORTSEL);
  box.append(path, meta);
  if (!isVirtual(S.folder)) {
    const kids = folderChildren(S.folder);
    if (kids.length) {
      const { total } = folderCounts();
      box.append(h("div", { class: "subfolders" }, kids.map(k => h("button", { class: "chip", type: "button", onclick: () => selectFolder(k.id) }, folderIcon(), k.name || "無題", h("span", { class: "n", text: String(total(k.id)) })))));
    }
  }
}
function renderFolderActions() {
  const box = $("#factions"); if (!box) return;
  box.textContent = "";
  $("#folder-add").hidden = !(S.db && S.canWrite);
  if (!S.db || !S.canWrite) return;
  if (overview() || (cardMode() && !(S.folder === "all" && !S.cardAll && !activeFilterCount()))) {
    box.append(h("button", { class: "btn" + (S.selecting ? " primary" : ""), type: "button", onclick: () => { S.selecting = !S.selecting; S.picked = new Set(); renderLibrary(); } }, S.selecting ? "選択をやめる" : "選んで移動"));
  }
}
/* ---------- sheets ---------- */
function closeSheet() { const o = $("#sheet-overlay"); if (o) o.remove(); }
function openSheet(title, body, focusSel) {
  closeSheet();
  const dlg = h("div", { class: "dialog sheet", role: "dialog", "aria-modal": "true", "aria-label": title },
    h("header", null, h("h2", { text: title }), h("button", { class: "btn", type: "button", onclick: closeSheet }, "閉じる")), body);
  const ov = h("div", { class: "overlay", id: "sheet-overlay" }, dlg);
  ov.addEventListener("click", e => { if (e.target === ov) closeSheet(); });
  document.body.append(ov);
  const f = dlg.querySelector(focusSel || "input, .primary") || dlg.querySelector("button"); if (f) f.focus();
  return ov;
}
async function createFolder(name, parent) {
  const ref = S.db.collection("folders").doc();
  const data = { name, parent: parent || "", createdAt: Date.now() };
  await withRetry(() => ref.set(data));
  if (!S.folders.has(ref.id)) S.folders.set(ref.id, data);
  return ref.id;
}
function newFolderSheet(parent) {
  const inp = h("input", { type: "text", id: "nf-name", maxlength: "40", placeholder: "例：マイゼリス　自分の対局 2026年" });
  const where = folderSelect("nf-parent", parent || "", "いちばん上（書庫の直下）");
  const go = async () => {
    const name = inp.value.trim().slice(0, 40); if (!name) { inp.focus(); return; }
    try { const id = await createFolder(name, where.value); closeSheet(); toast(`フォルダ「${name}」を作りました`); selectFolder(id); }
    catch (e) { toast(errText(e)); }
  };
  inp.addEventListener("keydown", e => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); go(); } });
  openSheet("新しいフォルダ", h("div", { class: "sheet-body" },
    h("label", { class: "field" }, h("span", { text: "名前" }), inp),
    h("label", { class: "field" }, h("span", { text: "作る場所" }), where),
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "button", onclick: go }, "作る"))), "#nf-name");
}
/* folder picker: resolves the chosen folder id ("" = top / unfiled), or null when closed */
function pickFolder({ title, exclude = new Set(), current = null, rootLabel, confirmLabel = "ここへ移す" }) {
  return new Promise(resolve => {
    let done = false; const finish = v => { if (!done) { done = true; resolve(v); } };
    let chosen = null;
    const list = h("div", { class: "picker", role: "listbox", "aria-label": "移す先" });
    const go = h("button", { class: "btn primary", type: "button", disabled: true }, confirmLabel);
    const { total } = folderCounts();
    const row = (id, label, depth, disabled, isRoot, n) => {
      const b = h("button", { class: "prow" + (isRoot ? " root" : ""), type: "button", role: "option", "aria-selected": "false", disabled: disabled || null });
      b.style.paddingLeft = (12 + depth * 22) + "px";
      b.append(isRoot ? h("span", { class: "ic-root", "aria-hidden": "true", text: "◆" }) : folderIcon(), h("span", { class: "nm", text: label }));
      if (n != null) b.append(h("span", { class: "n", text: `${n.toLocaleString()} 局` }));
      if (current !== null && id === current) b.append(h("span", { class: "here", text: "いまの場所" }));
      b.addEventListener("click", () => { chosen = id; for (const x of list.querySelectorAll(".prow")) x.setAttribute("aria-selected", x === b ? "true" : "false"); go.disabled = current !== null && id === current; });
      list.append(b);
    };
    row("", rootLabel, 0, false, true, null);
    const walk = (p, d) => { if (d > 10) return; for (const f of folderChildren(p)) { const dis = exclude.has(f.id); row(f.id, f.name || "無題", d + 1, dis, false, total(f.id)); if (!dis) walk(f.id, d + 1); } };
    walk("", 0);
    // create a folder right here, then move into it
    const nfName = h("input", { type: "text", id: "pk-name", maxlength: "40", placeholder: "新しいフォルダの名前" });
    const nfBtn = h("button", { class: "btn", type: "button" }, "選んだ場所に作って移す");
    nfBtn.addEventListener("click", async () => {
      const name = nfName.value.trim().slice(0, 40); if (!name) { nfName.focus(); return; }
      try { const id = await createFolder(name, chosen || ""); closeSheet(); finish(id); } catch (e) { toast(errText(e)); }
    });
    go.addEventListener("click", () => { closeSheet(); finish(chosen); });
    const ov = openSheet(title, h("div", { class: "sheet-body" },
      h("p", { class: "hint", text: "移す先を選んで、下のボタンを押してください。" }), list,
      h("div", { class: "row" }, go),
      h("details", { class: "box" }, h("summary", null, "新しいフォルダを作って移す"), h("div", { class: "box-body" }, h("p", { class: "hint", text: "上の一覧で作る場所を選んでから（選ばなければいちばん上）、名前を入れてください。" }), h("div", { class: "row" }, nfName, nfBtn)))), ".prow.root");
    const mo = new MutationObserver(() => { if (!document.body.contains(ov)) { mo.disconnect(); finish(null); } });
    mo.observe(document.body, { childList: true });
  });
}
async function deleteFolder(id) {
  const f = S.folders.get(id); const parent = effParent(f);
  let failed = 0;
  const games = gamesArray().filter(g => g.folder === id);
  const subs = Array.from(S.folders).filter(([, v]) => v.parent === id).map(([k]) => k);
  await runPool(games, 3, async g => { try { await withRetry(() => S.db.doc("games/" + g.id).update({ folder: parent, updatedAt: Date.now() })); } catch (e) { failed++; } });
  await runPool(subs, 3, async k => { try { await withRetry(() => S.db.doc("folders/" + k).update({ parent })); } catch (e) { failed++; } });
  if (failed) { toast("一部を移せなかったため、フォルダは残しました"); return false; }
  try { await withRetry(() => S.db.doc("folders/" + id).delete()); if (S.folder === id) S.folder = parent || "all"; savePrefs(); toast("フォルダを削除しました"); renderLibrary(); return true; }
  catch (e) { toast(errText(e)); return false; }
}
async function moveFolder(id) {
  const f = S.folders.get(id); if (!f) return;
  const target = await pickFolder({ title: `「${f.name || "無題"}」の移動先`, exclude: descendants(id), current: effParent(f), rootLabel: "いちばん上（書庫の直下）" });
  if (target == null) return;
  try { await withRetry(() => S.db.doc("folders/" + id).update({ parent: target })); toast(`「${f.name}」を「${target ? folderPath(target) : "いちばん上"}」へ移しました`); }
  catch (e) { toast(errText(e)); }
}
async function moveGames(ids) {
  ids = ids.filter(id => S.games.has(id)); if (!ids.length) return false;
  const cur = ids.length === 1 ? (S.games.get(ids[0]).folder || "") : null;
  const target = await pickFolder({ title: ids.length > 1 ? `${ids.length} 局の移動先` : "棋譜の移動先", current: cur, rootLabel: "未分類（どのフォルダにも入れない）" });
  if (target == null) return false;
  let failed = 0;
  await runPool(ids, 3, async id => { try { await withRetry(() => S.db.doc("games/" + id).update({ folder: target, updatedAt: Date.now() })); } catch (e) { failed++; } });
  toast(failed ? `${failed} 局は移せませんでした` : `${ids.length} 局を「${target ? folderPath(target) : "未分類"}」へ移しました`);
  return true;
}
function handleDrop(data, key) {
  if (!data || !S.db || !S.canWrite) return;
  const [kind, id] = String(data).split(":");
  if (key === "fav") { if (kind === "game" && S.games.has(id)) setFav(id, true); else toast("Favorite に入れられるのは棋譜だけです"); return; }
  const target = key === "all" || key === "none" ? "" : key;
  if (kind === "game" && S.games.has(id)) {
    withRetry(() => S.db.doc("games/" + id).update({ folder: target, updatedAt: Date.now() })).then(() => toast(`「${target ? folderPath(target) : "未分類"}」へ移しました`), e => toast(errText(e)));
  } else if (kind === "folder" && S.folders.has(id)) {
    if (key === "none") { toast("フォルダは未分類に入れられません"); return; }
    if (descendants(id).has(target)) { toast("自分の中には移せません"); return; }
    withRetry(() => S.db.doc("folders/" + id).update({ parent: target })).then(() => toast(`「${target ? folderPath(target) : "いちばん上"}」へ移しました`), e => toast(errText(e)));
  }
}
function folderMenu(id) {
  const f = S.folders.get(id); if (!f) return;
  const { total } = folderCounts();
  const nameInp = h("input", { type: "text", id: "fm-name", maxlength: "40", value: f.name || "" });
  const saveName = async () => {
    const n = nameInp.value.trim().slice(0, 40); if (!n || n === f.name) return;
    try { await withRetry(() => S.db.doc("folders/" + id).update({ name: n })); toast("名前を変えました"); closeSheet(); } catch (e) { toast(errText(e)); }
  };
  nameInp.addEventListener("keydown", e => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); saveName(); } });
  const del = h("button", { class: "btn danger", type: "button" }, "このフォルダを削除");
  del.addEventListener("click", async () => {
    if (!del.classList.contains("armed")) { del.classList.add("armed"); del.textContent = "中身は一つ上へ移ります。もう一度押すと削除"; return; }
    del.disabled = true; del.textContent = "削除しています…";
    if (await deleteFolder(id)) closeSheet(); else { del.disabled = false; del.classList.remove("armed"); del.textContent = "このフォルダを削除"; }
  });
  const fen = coverFor(id);
  openSheet(`「${f.name || "無題"}」`, h("div", { class: "sheet-body" },
    h("div", { class: "menu-head" }, h("span", { class: "plate small" }, fen ? miniBoard(fen, false) : h("span", { class: "mini-empty" })),
      h("div", null, h("div", { class: "where", text: "場所：" + (effParent(f) ? folderPath(effParent(f)) : "いちばん上") }), h("div", { class: "hint", text: `${total(id).toLocaleString()} 局・中のフォルダ ${folderChildren(id).length}` }))),
    h("label", { class: "field" }, h("span", { text: "名前" }), h("div", { class: "row" }, nameInp, h("button", { class: "btn", type: "button", onclick: saveName }, "変える"))),
    h("div", { class: "menu-list" },
      h("button", { class: "mitem", type: "button", onclick: () => { closeSheet(); selectFolder(id); } }, "開く"),
      h("button", { class: "mitem", type: "button", onclick: () => { closeSheet(); moveFolder(id); } }, "別のフォルダの中へ移す（階層を変える）"),
      f.cover ? h("button", { class: "mitem", type: "button", onclick: async () => { try { await withRetry(() => S.db.doc("folders/" + id).update({ cover: "" })); toast("表紙を自動に戻しました"); closeSheet(); } catch (e) { toast(errText(e)); } } }, "表紙を自動に戻す") : null),
    h("div", { class: "row" }, del)), "#fm-name");
}
function gameMenu(id) {
  const g = S.games.get(id); if (!g) return;
  const del = h("button", { class: "btn danger", type: "button" }, "この棋譜を削除");
  del.addEventListener("click", async () => {
    if (!del.classList.contains("armed")) { del.classList.add("armed"); del.textContent = "もう一度押すと削除"; return; }
    try { await withRetry(() => S.db.doc("games/" + id).delete()); await withRetry(() => S.db.doc("pgns/" + id).delete()); S.parsedCache.delete(id); if (S.selId === id) { S.selId = null; D.id = null; } toast("削除しました"); closeSheet(); }
    catch (e) { toast(errText(e)); }
  });
  openSheet(g.title || "棋譜", h("div", { class: "sheet-body" },
    h("div", { class: "menu-head" }, h("span", { class: "plate small" }, gameThumb(g, id)),
      h("div", null, (g.white || g.black) ? playersEl(g, "players") : null, h("div", { class: "where", text: "フォルダ：" + (g.folder && S.folders.has(g.folder) ? folderPath(g.folder) : "未分類") }))),
    h("div", { class: "menu-list" },
      h("button", { class: "mitem", type: "button", onclick: () => { closeSheet(); selectGame(id); } }, "開く"),
      h("button", { class: "mitem", type: "button", onclick: () => { closeSheet(); setFav(id, !g.fav); } }, g.fav ? "☆ " + FAV_NAME + " から外す" : "★ " + FAV_NAME + " に入れる"),
      h("button", { class: "mitem", type: "button", onclick: () => { closeSheet(); moveGames([id]); } }, "フォルダへ移す"),
      g.folder && S.folders.has(g.folder) ? h("button", { class: "mitem", type: "button", onclick: async () => { try { await withRetry(() => S.db.doc("folders/" + g.folder).update({ cover: id })); toast("フォルダの表紙にしました"); closeSheet(); } catch (e) { toast(errText(e)); } } }, "この棋譜をフォルダの表紙にする") : null),
    h("div", { class: "row" }, del)));
}
function renderSelBar() {
  let bar = $("#selbar");
  if (!S.selecting || !gridMode()) { if (bar) bar.remove(); return; }
  if (!bar) { bar = h("div", { class: "selbar", id: "selbar", role: "toolbar", "aria-label": "選んだ棋譜の操作" }); document.body.append(bar); }
  bar.textContent = "";
  const n = S.picked.size;
  bar.append(h("span", { class: "cnt", text: n ? `${n} 局を選択中` : "棋譜を押して選んでください" }),
    h("button", { class: "btn", type: "button", onclick: () => { const all = (S.visibleGames || []).slice(0, S.limit); const allOn = all.length && all.every(id => S.picked.has(id)); S.picked = allOn ? new Set() : new Set(all); renderLibrary(); } }, "すべて選ぶ"),
    h("button", { class: "btn", type: "button", disabled: !n || null, onclick: async () => { const ids = Array.from(S.picked); const on = !ids.every(id => (S.games.get(id) || {}).fav); let failed = 0; for (const id of ids) { try { await withRetry(() => S.db.doc("games/" + id).update({ fav: on, updatedAt: Date.now() })); } catch (e) { failed++; } } toast(failed ? `${failed} 局は変更できませんでした` : `${ids.length} 局を ${FAV_NAME} ${on ? "に入れました" : "から外しました"}`); S.selecting = false; S.picked = new Set(); renderLibrary(); } }, "★ " + FAV_NAME),
    h("button", { class: "btn primary", type: "button", disabled: !n || null, onclick: async () => { if (await moveGames(Array.from(S.picked))) { S.selecting = false; S.picked = new Set(); renderLibrary(); } } }, "フォルダへ移す"),
    h("button", { class: "btn", type: "button", onclick: () => { S.selecting = false; S.picked = new Set(); renderLibrary(); } }, "完了"));
}
function renderLibrary() {
  if (S.selId && S.loaded && !S.games.has(S.selId)) S.selId = null;
  placeList();
  renderCount(); renderTagList(); renderPlayerList(); renderFolders(); renderResultOptions();
  const nAct = activeFilterCount();
  $("#filter-sum").textContent = nAct ? `絞り込みと並び順（${nAct}件の条件）` : "絞り込みと並び順";
  const tf = $("#tagfilter"); tf.textContent = "";
  const tags = allTags();
  for (const t of Array.from(S.tagSel)) if (!tags.some(x => x[0] === t)) S.tagSel.delete(t);
  if (!tags.length) tf.append(h("span", { class: "hint", text: "タグはまだありません" }));
  for (const [t, n] of tags) {
    tf.append(h("button", { class: "chip", type: "button", "aria-pressed": S.tagSel.has(t) ? "true" : "false", onclick: () => { S.tagSel.has(t) ? S.tagSel.delete(t) : S.tagSel.add(t); S.limit = 150; renderLibrary(); } }, t, h("span", { class: "n", text: String(n) })));
  }
  $("#clear").hidden = !nAct;
  const active = !!(nAct || S.folder !== "all");
  const list = filtered();

  renderCrumbs(list.length);
  if (gridMode()) renderGrid(list);
  else { renderSelBar(); const fa = $("#factions"); const box = $("#folders-box .box-body"); if (fa && box && fa.parentElement !== box) box.append(fa); }
  const el = $("#list"); el.textContent = "";
  if (!S.games.size) {
    el.append(h("div", { class: "more hint", text: S.loaded ? "棋譜はまだありません" : (S.db ? "読み込み中…" : "保存機能に接続していません") }));
  } else if (!list.length) {
    el.append(h("div", { class: "more hint", text: "条件に合う棋譜はありません" }));
  }
  for (const g of list.slice(0, S.limit)) {
    const meta = h("div", { class: "m" }, h("span", { class: "res", text: resultLabel(g.result) }));
    if (g.date) meta.append(h("span", { text: g.date }));
    if (g.event) meta.append(h("span", { text: g.event }));
    if (g.eco || g.opening) meta.append(h("span", { text: [g.eco, g.opening].filter(Boolean).join(" ") }));
    meta.append(h("span", { text: `${Math.ceil((g.plies || 0) / 2)}手` + (g.fromPosition ? "・局面から" : "") }));
    const tg = h("div", { class: "tg" }, (g.tags || []).slice(0, 6).map(t => h("span", { class: "mini-tag", text: t })));
    if ((S.folder === "all" || S.folder === "fav") && g.folder && S.folders.has(g.folder)) tg.prepend(h("span", { class: "mini-tag", text: "▸ " + folderPath(g.folder) }));
    const hasPlayers = !!(g.white || g.black);
    const titleIsPlayers = hasPlayers && (!g.title || g.title === `${g.white || "?"} – ${g.black || "?"}`);
    const head = titleIsPlayers ? playersEl(g, "t players") : h("span", { class: "t", text: g.title || "無題の棋譜" });
    if (g.fav) head.prepend(h("span", { class: "fav-in", title: FAV_NAME }, "★", h("span", { class: "sr", text: FAV_NAME + "：" })));
    const itemBtn = h("button", { class: "item", type: "button", "aria-current": g.id === S.selId ? "true" : "false", onclick: () => selectGame(g.id) }, head, (!titleIsPlayers && hasPlayers) ? playersEl(g, "p players") : null, meta, tg);
    if (S.canWrite && S.db) { itemBtn.draggable = true; itemBtn.addEventListener("dragstart", e => { e.dataTransfer.setData("text/plain", "game:" + g.id); e.dataTransfer.effectAllowed = "move"; }); }
    el.append(itemBtn);
  }
  if (list.length > S.limit) el.append(h("div", { class: "more" }, h("button", { class: "btn", type: "button", onclick: () => { S.limit += 300; renderLibrary(); } }, `さらに表示（残り ${(list.length - S.limit).toLocaleString()} 局）`)));

  renderDetail();
}

function renderEmptyDetail(host) {
  host.append(h("div", { class: "empty-state" },
    h("h2", { text: S.loaded ? "書庫はまだ空です" : "棋譜を読み込んでいます" }),
    h("p", { text: "lichess や chess.com から書き出した PGN を取り込むか、本の局面を盤上で並べて記録してください。棋譜にはタグを付けて分類でき、盤上で一手ずつ再生できます。" }),
    h("div", { class: "row" },
      h("a", { class: "btn primary", href: "#import", text: "PGN を取り込む" }),
      h("a", { class: "btn", href: "#compose", text: "手入力で記録する" }))));
}

let replay = null;
const D = {};
function buildDetailShell(host) {
  host.textContent = ""; D.id = null; D.headSig = null; D.favBtn = null;
  host.append(h("button", { class: "btn back", type: "button", onclick: backToList }, "← 一覧へ戻る"));
  const grid = h("div", { class: "detail-grid" });
  const bcol = h("div", { class: "board-col" });
  replay = new Replay(bcol, {
    onMove: n => { if (D.id && replay && replay.gameId === D.id) rememberPly(D.id, n); },
    mine: () => (S.games.get(replay.gameId) || {}).mc || {},
    vars: () => (S.games.get(replay.gameId) || {}).vs || [],
    canEdit: () => !!(S.db && S.canWrite),
    onComment: (gid, all) => saveComments(gid, all),
    onVars: (gid, vs, mc) => saveVariations(gid, vs, mc),
    onFen: fen => renderCaps(fen),
  });
  D.head = h("div", { class: "match-head" });
  bcol.prepend(D.head);
  D.status = h("p", { class: "hint", "aria-live": "polite" });
  bcol.append(D.status);
  const info = D.info = h("div", { class: "info" });
  D.title = h("input", { class: "title-input", type: "text", id: "d-title", "aria-label": "題名" });
  D.title.addEventListener("change", () => saveField("title", D.title.value.trim() || "無題の棋譜"));
  D.facts = h("dl", { class: "facts" });
  D.tagbox = h("div", { class: "tagedit" });
  D.note = h("textarea", { id: "d-note", "aria-label": "メモ", placeholder: "この棋譜について気づいたこと、本の頁、要点など" });
  D.noteSave = h("button", { class: "btn", type: "button", disabled: true, onclick: () => saveField("note", D.note.value).then(ok => { if (ok) { D.noteDirty = false; D.noteSave.disabled = true; } }) }, "メモを保存");
  D.note.addEventListener("input", () => { D.noteDirty = true; D.noteSave.disabled = !S.canWrite; });
  D.del = h("button", { class: "btn danger", type: "button", onclick: () => armDelete() }, "削除");
  D.favBtn = h("button", { class: "fav-btn", type: "button", onclick: () => { const cur = S.games.get(S.selId); if (cur) setFav(S.selId, !cur.fav); } },
    h("span", { class: "st", "aria-hidden": "true" }), FAV_NAME);
  info.append(
    h("div", { class: "card" }, D.title, D.facts, h("div", { class: "row favrow" }, D.favBtn), D.folderBox = h("div", { class: "row" })),
    h("div", { class: "card" }, h("div", { class: "label", text: "タグ" }), D.tagbox),
    h("div", { class: "card" }, h("div", { class: "label", text: "メモ" }), D.note, h("div", { class: "row" }, D.noteSave)),
    D.mcBox = h("div", { class: "card mclist", hidden: true }),
    h("div", { class: "row" },
      h("button", { class: "btn", type: "button", onclick: copyPgn }, "PGN をコピー"),
      h("button", { class: "btn", type: "button", onclick: setThumbHere }, "この局面をサムネイルに"),
      h("button", { class: "btn", type: "button", onclick: setFolderCover }, "フォルダの表紙に"),
      h("button", { class: "btn", type: "button", onclick: () => { if (replay) startComposeFrom(replay.currentFen(), D.title.value); } }, "この局面から手入力"),
      D.del));
  grid.append(bcol, info);
  host.append(grid);
  D.built = true;
  if (window.ResizeObserver) { const ro = new ResizeObserver(queueFit); ro.observe(D.head); ro.observe(replay.varBar); ro.observe(host); }
}

/* Fit the board to the height of the screen: the board shrinks until the move buttons under it are on screen
   (long player names, the captured pieces, a larger text size or the variation bar can push them down). */
function fitBoard() {
  const col = replay && replay.host;
  if (!col || !col.isConnected) return;
  const nav = col.querySelector(".navbar");
  if (!nav || !nav.offsetParent) return;
  col.style.removeProperty("--bw");
  for (let k = 0; k < 4; k++) {
    const w = replay.wrap.getBoundingClientRect().width;
    const over = nav.getBoundingClientRect().bottom + window.scrollY - (window.innerHeight - 10);
    if (over <= 1) break;
    col.style.setProperty("--bw", Math.max(260, Math.floor(w - over)) + "px");
    fitNames();
  }
  fitNames(); placeCtl();
}
// Long names: make the letters smaller until the whole name fits on its line
// (both names get the same size, so that the two sides look alike)
function fitNames() {
  if (!D.head) return;
  const nms = [...D.head.querySelectorAll(".mside .nm")];
  for (const nm of nms) nm.style.fontSize = "";
  if (!nms.length) return;
  let size = Infinity;
  for (const nm of nms) {
    const full = nm.scrollWidth, room = nm.clientWidth;
    if (!room || full <= room + 0.5) continue;
    const base = parseFloat(getComputedStyle(nm).fontSize) || 18;
    size = Math.min(size, Math.max(base * 0.55, Math.floor(base * room / full * 0.98 * 10) / 10));
  }
  if (size !== Infinity) for (const nm of nms) nm.style.fontSize = size + "px";
}
// The panel of "マスの支配" goes where it takes nothing from the board: on top of the details when they stand beside
// the board, else in the free strip right of the board, else under the buttons.
function placeCtl() {
  if (!replay || !D.info || !replay.host.isConnected) return;
  const host = replay.host, p = replay.ctl.panel, wrap = replay.wrap;
  const beside = D.info.offsetLeft >= host.offsetLeft + host.offsetWidth - 1;
  const strip = !beside && !NARROW.matches && host.offsetWidth - wrap.offsetWidth >= 86;
  p.classList.toggle("strip", strip);
  if (beside) { if (p.parentElement !== D.info) D.info.prepend(p); }
  else if (p.parentElement !== host) host.insertBefore(p, replay.noteEl);
  p.style.left = strip ? wrap.offsetWidth + 8 + "px" : ""; p.style.top = strip ? wrap.offsetTop + "px" : "";
  p.style.width = strip ? Math.min(150, host.offsetWidth - wrap.offsetWidth - 8) + "px" : "";
}
// upright iPad: the panel is under the buttons, so scroll just enough to see its two rows of buttons together with the board
function showCtl() {
  const p = replay.ctl.panel; if (!NARROW.matches || p.parentElement !== replay.host) return;
  const rows = p.querySelectorAll(".ctl-row"), last = rows[rows.length - 1]; if (!last) return;
  const need = last.getBoundingClientRect().bottom + 8 - window.innerHeight;
  const room = replay.wrap.getBoundingClientRect().top - document.querySelector(".masthead").getBoundingClientRect().bottom - 4;
  const by = Math.min(need, room); if (by > 0) window.scrollBy({ top: by });
}
let fitQueued = false;
function queueFit() { if (fitQueued) return; fitQueued = true; requestAnimationFrame(() => { fitQueued = false; fitBoard(); }); }
window.addEventListener("resize", queueFit);
window.addEventListener("orientationchange", () => setTimeout(fitBoard, 300));
if (document.fonts && document.fonts.ready) document.fonts.ready.then(queueFit);
function renderDetail() {
  const host = $("#detail");
  $("#lib").classList.toggle("has-sel", !!S.selId);
  if (!S.selId) {
    if (!S.games.size) { host.textContent = ""; D.built = false; D.id = null; renderEmptyDetail(host); }
    else if (D.built && D.id) { /* keep */ } else { host.textContent = ""; D.built = false; }
    return;
  }
  if (!D.built) buildDetailShell(host);
  // the stored record has no id of its own; the buttons below (移す, tags) need it
  const raw = S.games.get(S.selId);
  if (!raw) return;
  const g = Object.assign({ id: S.selId }, raw);
  rememberOpen(S.selId);                                        // also when the same game is opened again from the list
  if (D.id !== S.selId) {
    D.id = S.selId; D.noteDirty = false; D.pgn = null; D.missing = null;
    D.note.value = g.note || ""; D.noteSave.disabled = true;
    loadGameBoard(S.selId);
  } else if (D.missing === D.id && !D.loading) {
    // the game was opened before its moves had arrived from GitHub: try again now that something changed
    loadGameBoard(S.selId);
  }
  if (document.activeElement !== D.title) D.title.value = g.title || "";
  if (!D.noteDirty && document.activeElement !== D.note) D.note.value = g.note || "";
  if (replay && replay.gameId === D.id && !replay.editing && !replay.entry) {
    if (stableStr(g.vs || []) !== stableStr(replay.own)) { replay.setOwn(g.vs, g.mc); renderCommentList(); }
    else if (stableStr(g.mc || {}) !== stableStr(replay.mine)) { replay.setMine(g.mc); renderCommentList(); }
  }
  renderMatchHead(g, S.selId);
  D.facts.textContent = "";
  const fact = (k, v) => { if (v) D.facts.append(h("dt", { text: k }), h("dd", null, v)); };
  fact("白", g.white && h("span", { class: "players" }, h("span", { class: "pl" }, h("span", { class: "side-dot w" }), g.white)));
  fact("黒", g.black && h("span", { class: "players" }, h("span", { class: "pl" }, h("span", { class: "side-dot b" }), g.black))); fact("結果", resultLabel(g.result)); fact("日付", g.date);
  fact("大会・出典", g.event); fact("オープニング", [g.eco, g.opening].filter(Boolean).join(" "));
  fact("手数", `${Math.ceil((g.plies || 0) / 2)}手` + (g.fromPosition ? "（途中局面から）" : ""));
  if (g.createdAt) fact("追加", new Date(g.createdAt).toLocaleDateString("ja-JP"));
  renderTagEditor(g);
  for (const el of [D.title, D.note]) el.readOnly = !S.canWrite;
  if (!(document.activeElement && document.activeElement.id === "d-folder")) {
    D.folderBox.textContent = "";
    D.folderBox.append(h("span", { class: "label", text: "フォルダ" }), h("span", { class: "where", text: g.folder && S.folders.has(g.folder) ? folderPath(g.folder) : "未分類" }),
      S.canWrite ? h("button", { class: "btn", type: "button", id: "d-folder", onclick: () => moveGames([g.id]) }, "移す") : null);
  }
}

function renderMatchHead(g, id) {
  const box = D.head; if (!box) return;
  // only the players, the result and the captured pieces over the board; the date, the event and the Favorite
  // button are in the facts beside / under it
  const sig = JSON.stringify([id, g.white, g.black, g.result, g.title, isMine(g.white), isMine(g.black)]);
  if (D.headSig !== sig) {
    D.headSig = sig;
    box.textContent = "";
    D.capBox = { w: h("div", { class: "caps" }), b: h("div", { class: "caps" }) };
    if (!g.white && !g.black) {
      box.append(h("div", { class: "one", text: g.title || "無題の棋譜" }),
        h("div", { class: "capline" }, h("span", { class: "side-dot w", title: "白" }), D.capBox.w, h("span", { class: "side-dot b", title: "黒" }), D.capBox.b));
    } else {
      // White on the left half, Black on the right half, each name centred in its half so the two sides mirror each other
      const side = (name, c) => {
        const nm = name ? h("span", { class: "nm", text: name, title: name }) : h("span", { class: "unk", text: "不明" });
        const sr = h("span", { class: "sr", text: c === "w" ? "白：" : "黒：" });
        return h("div", { class: "mside-wrap " + c }, h("div", { class: "mside " + c + (isMine(name) ? " mine" : "") }, sr, nm), D.capBox[c]);
      };
      const r = g.result && g.result !== "*" ? resultLabel(g.result) : "–";
      box.append(side(g.white, "w"), h("span", { class: "res", title: "結果", text: r }), side(g.black, "b"));
    }
    renderCaps();
  }
  fitNames();
  const on = !!g.fav, b = D.favBtn;
  b.hidden = !(S.canWrite && S.db) && !on;
  b.disabled = !(S.canWrite && S.db);
  b.classList.toggle("on", on);
  b.setAttribute("aria-pressed", String(on));
  b.title = on ? FAV_NAME + " から外す（S キー）" : FAV_NAME + " に入れる（S キー）";
  b.querySelector(".st").textContent = on ? "★" : "☆";
}

function renderTagEditor(g) {
  const box = D.tagbox; const keepFocus = document.activeElement && document.activeElement.id === "tag-add";
  const prev = keepFocus ? document.activeElement.value : "";
  box.textContent = "";
  for (const t of (g.tags || [])) {
    box.append(h("span", { class: "chip" }, t, S.canWrite ? h("button", { type: "button", "aria-label": `タグ「${t}」を外す`, onclick: () => setTags(g.id, (g.tags || []).filter(x => x !== t)) }, "×") : null));
  }
  if (S.canWrite) {
    const inp = h("input", { type: "text", id: "tag-add", placeholder: "タグを追加して Enter", list: "taglist" });
    inp.value = prev;
    inp.addEventListener("keydown", e => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        const add = parseTags(inp.value); if (!add.length) return;
        const cur = (S.games.get(g.id) || {}).tags || [];
        inp.value = "";
        setTags(g.id, Array.from(new Set([...cur, ...add])));
      }
    });
    box.append(inp);
    if (keepFocus) inp.focus();
  } else if (!(g.tags || []).length) box.append(h("span", { class: "hint", text: "なし" }));
}

/* ---------- resume: where each game was left, and which game was open (this device only) ---------- */
const RESUME_KEY = "eques-resume", RESUME_MAX = 500;
const RESUME = (() => {
  try { const r = JSON.parse(localStorage.getItem(RESUME_KEY) || "null"); if (r && typeof r === "object") return { open: r.open || null, plies: r.plies && typeof r.plies === "object" ? r.plies : {} }; } catch (e) { /* none */ }
  return { open: null, plies: {} };
})();
function saveResume() { try { localStorage.setItem(RESUME_KEY, JSON.stringify(RESUME)); } catch (e) { /* ignore */ } }
function rememberPly(id, ply) {
  if (!id || RESUME.plies[id] === ply) return;
  delete RESUME.plies[id]; RESUME.plies[id] = ply;            // newest last, so the oldest are dropped first
  const keys = Object.keys(RESUME.plies);
  if (keys.length > RESUME_MAX) for (const k of keys.slice(0, keys.length - RESUME_MAX)) delete RESUME.plies[k];
  saveResume();
}
function rememberOpen(id) { if (RESUME.open === (id || null)) return; RESUME.open = id || null; saveResume(); }
S.resumeId = RESUME.open;                                     // reopened once the games are loaded

async function loadGameBoard(id) {
  D.status.textContent = "棋譜を開いています…";
  D.loading = id; if (D.missing === id) D.missing = null;
  try {
    let parsed = S.parsedCache.get(id), pgn = null;
    if (!parsed) {
      const snap = await withRetry(() => S.db.doc("pgns/" + id).get());
      if (S.selId !== id) return;
      if (!snap.exists) { D.status.textContent = "棋譜本体が見つかりません。"; D.missing = id; return; }
      pgn = String(snap.data().pgn || "");
      parsed = parseGame(pgn);
      if (!parsed.ok) { D.status.textContent = "棋譜を解釈できませんでした：" + parsed.error; return; }
      parsed.pgn = pgn;
      S.parsedCache.set(id, parsed);
      if (S.parsedCache.size > 60) S.parsedCache.delete(S.parsedCache.keys().next().value);
    }
    if (S.selId !== id) return;
    D.pgn = parsed.pgn;
    replay.board.setFlip(autoFlipFor(S.games.get(id)));
    replay.gameId = id;
    replay.load(parsed, RESUME.plies[id] || 0);
    renderCommentList();
    D.status.textContent = COARSE ? (LOCAL.touchNav ? "盤の右半分を軽く叩くと進み、左半分で戻ります。左右のスワイプでも動かせます。" : "") : "← → キーやマウスホイールでも一手ずつ動かせます。F キーで盤を反転します。";
  } catch (e) {
    if (S.selId === id) D.status.textContent = "棋譜を読み込めませんでした。通信状況を確かめてください。";
  } finally { if (D.loading === id) D.loading = null; }
}

function selectGame(id, silent) {
  if (replay) replay.stop();
  const fromList = gridMode();
  S.selId = id;
  if (!silent) for (const b of document.querySelectorAll("#list .item")) b.setAttribute("aria-current", "false");
  renderLibrary();
  if (!silent && (fromList || NARROW.matches)) scrollPageTop();
  queueFit();
}

async function setThumbHere() {
  if (!S.db || !S.canWrite || !replay || !S.selId) return;
  try { await withRetry(() => S.db.doc("games/" + S.selId).update({ thumbFen: replay.currentFen(), updatedAt: Date.now() })); toast("この局面をサムネイルにしました"); }
  catch (e) { toast(errText(e)); }
}
async function setFolderCover() {
  const g = S.games.get(S.selId);
  if (!g || !g.folder || !S.folders.has(g.folder)) { toast("フォルダに入っている棋譜で使えます"); return; }
  try { await withRetry(() => S.db.doc("folders/" + g.folder).update({ cover: S.selId })); toast(`「${S.folders.get(g.folder).name}」の表紙にしました`); }
  catch (e) { toast(errText(e)); }
}
/* own comments of each move: games/<id>.mc = { "<ply>": "text" } (0 = the starting position) */
async function saveComments(id, all) {
  if (!S.db || !S.canWrite || !id) return;
  const g = S.games.get(id); const before = g ? g.mc : undefined;
  if (g) g.mc = all;
  if (id === D.id) renderCommentList();
  try { await withRetry(() => S.db.doc("games/" + id).update({ mc: all, updatedAt: Date.now() })); toast("コメントを保存しました"); }
  catch (e) { if (g) g.mc = before; if (replay && replay.gameId === id) replay.setMine(before); if (id === D.id) renderCommentList(); toast(errText(e)); }
}
async function saveVariations(id, vs, mc) {
  if (!S.db || !S.canWrite || !id) return;
  const g = S.games.get(id); const before = g ? { vs: g.vs, mc: g.mc } : null;
  if (g) { g.vs = vs; g.mc = mc; }
  if (id === D.id) renderCommentList();
  try { await withRetry(() => S.db.doc("games/" + id).update({ vs, mc, updatedAt: Date.now() })); toast("変化を保存しました"); }
  catch (e) {
    if (g) { g.vs = before.vs; g.mc = before.mc; }
    if (replay && replay.gameId === id) replay.setOwn(before && before.vs, before && before.mc);
    if (id === D.id) renderCommentList();
    toast(errText(e));
  }
}
// own comments in move order: main-line moves by ply; a variation's moves right after the move they branch from
function renderCommentList() {
  const box = D.mcBox; if (!box) return;
  box.textContent = "";
  const g = S.games.get(D.id) || {}, mc = g.mc || {};
  const items = [];
  if (replay) for (const k of Object.keys(mc)) {
    if (!mc[k]) continue;
    const p = replay.posOfKey(k); if (!p) continue;
    if (p.v ? p.i < 1 || p.i > replay.vars.get(p.v).verbose.length : p.i >= replay.fens.length) continue;
    const path = []; let q = p;
    while (q.v) { path.unshift(q.i); const x = replay.vars.get(q.v); path.unshift(x.at - 0.5); q = { v: x.par, i: x.at - 1 }; }
    path.unshift(q.v === null && p.v ? replay.rootPos(p).i + 0.5 : p.i);
    items.push({ k, p, path: p.v ? path : [p.i] });
  }
  items.sort((a, b) => { for (let i = 0; i < Math.max(a.path.length, b.path.length); i++) { const d = (a.path[i] ?? -1) - (b.path[i] ?? -1); if (d) return d; } return 0; });
  box.hidden = !items.length;
  if (!items.length) return;
  box.append(h("div", { class: "label", text: `1手ごとのコメント（${items.length}）` }),
    h("ol", { class: "mcl" }, items.map(it => h("li", null, h("button", { type: "button", onclick: () => { replay.stop(); replay.show(it.p); replay.wrap.scrollIntoView({ block: "nearest", behavior: "smooth" }); } },
      h("span", { class: "mv", text: (it.p.v ? "変化 " : "") + replay.moveLabel(it.p) }), h("span", { class: "tx", text: mc[it.k] }))))));
}
/* captured pieces under each name, and the material lead (+3 …); counted against a full set, as chess.com does */
const CAP_W = { p: "♙", n: "♘", b: "♗", r: "♖", q: "♕" }, CAP_B = { p: "♟", n: "♞", b: "♝", r: "♜", q: "♛" };
function capturedOf(fen) {
  const cnt = {}; for (const ch of String(fen).split(" ")[0]) if (/[pnbrqkPNBRQK]/.test(ch)) cnt[ch] = (cnt[ch] || 0) + 1;
  const FULL = { p: 8, n: 2, b: 2, r: 2, q: 1 }, VAL = { p: 1, n: 3, b: 3, r: 5, q: 9 };
  const lost = up => {
    const c = t => cnt[up ? t.toUpperCase() : t] || 0;
    let extra = 0; for (const t of ["n", "b", "r", "q"]) extra += Math.max(0, c(t) - FULL[t]);
    const out = [];
    for (let i = 0; i < Math.max(0, 8 - c("p") - extra); i++) out.push("p");
    for (const t of ["n", "b", "r", "q"]) for (let i = c(t); i < FULL[t]; i++) out.push(t);
    return out;
  };
  let mat = 0; for (const [ch, n] of Object.entries(cnt)) { const v = VAL[ch.toLowerCase()] || 0; mat += ch === ch.toUpperCase() ? v * n : -v * n; }
  return { byWhite: lost(false), byBlack: lost(true), lead: mat };
}
function capsRow(list, glyphs, lead, label) {
  const row = h("div", { class: "caps", "aria-label": label + (list.length ? "：" + list.length + "個" : "：なし") + (lead > 0 ? "、+" + lead : "") });
  let prev = null, grp = null;
  for (const t of list) { if (t !== prev) { grp = h("span", { class: "grp" }); row.append(grp); prev = t; } grp.append(h("span", { text: glyphs[t] + "\uFE0E" })); }
  if (lead > 0) row.append(h("span", { class: "adv", text: "+" + lead }));
  return row;
}
function renderCaps(fen) {
  if (fen) D.capFen = fen;
  if (!D.capFen || !D.capBox) return;
  const c = capturedOf(D.capFen);
  for (const [box, list, glyphs, lead, label] of [[D.capBox.w, c.byWhite, CAP_B, c.lead, "白が取った駒"], [D.capBox.b, c.byBlack, CAP_W, -c.lead, "黒が取った駒"]]) {
    if (!box) continue;
    box.textContent = ""; box.append(...capsRow(list, glyphs, lead, label).childNodes);
    box.setAttribute("aria-label", capsRow(list, glyphs, lead, label).getAttribute("aria-label"));
  }
}
async function saveField(field, value) {
  if (!S.db || !S.canWrite || !S.selId) return false;
  try { await withRetry(() => S.db.doc("games/" + S.selId).update({ [field]: value, updatedAt: Date.now() })); toast("保存しました"); return true; }
  catch (e) { toast(errText(e)); return false; }
}
async function setTags(id, tags) {
  if (!S.db || !S.canWrite) return;
  try { await withRetry(() => S.db.doc("games/" + id).update({ tags, updatedAt: Date.now() })); }
  catch (e) { toast(errText(e)); }
}
let delTimer = null;
async function armDelete() {
  const b = D.del;
  if (!S.canWrite) return;
  if (!b.classList.contains("armed")) {
    b.classList.add("armed"); b.textContent = "もう一度押すと削除";
    clearTimeout(delTimer); delTimer = setTimeout(() => { b.classList.remove("armed"); b.textContent = "削除"; }, 3500);
    return;
  }
  clearTimeout(delTimer); b.classList.remove("armed"); b.textContent = "削除";
  const id = S.selId;
  try {
    await withRetry(() => S.db.doc("games/" + id).delete());
    await withRetry(() => S.db.doc("pgns/" + id).delete());
    S.parsedCache.delete(id); S.selId = null; D.id = null;
    toast("削除しました");
  } catch (e) { toast(errText(e)); }
}
async function copyPgn() {
  const text = !D.pgn ? "" : replay && replay.gameId === D.id ? replay.exportPgn(D.pgn) : D.pgn;
  if (!text) return;
  try { await navigator.clipboard.writeText(text); toast("PGN をコピーしました"); }
  catch (e) {
    D.note.blur();
    const ta = h("textarea", { class: "pgn-input", readonly: true }); ta.value = text;
    D.status.textContent = "コピーできなかったため、下に表示しました。選択してコピーしてください。";
    D.status.after(ta); ta.select();
  }
}

/* ---------- saving new games ---------- */
async function saveNewGame(pgn, parsed, extra) {
  const ref = S.db.collection("games").doc();
  const index = indexFromParsed(parsed, extra);
  const now = Date.now();
  await withRetry(() => S.db.doc("pgns/" + ref.id).set({ pgn }));
  await withRetry(() => ref.set({ ...index, folder: (extra && extra.folder) || "", createdAt: now, updatedAt: now }));
  return ref.id;
}

/* ---------- import view ---------- */
const IMP = { items: [], stop: false, busy: false, files: [], parsing: false };
function existingKeys() { const s = new Set(); for (const d of S.games.values()) if (d.key) s.add(d.key); return s; }
function fmtSize(n) { return n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(0) + " KB" : (n / 1048576).toFixed(1) + " MB"; }
function renderFileList() {
  const ul = $("#filelist"); ul.textContent = "";
  for (const f of IMP.files) {
    const st = f.stat ? `新規 ${f.stat.ok}・重複 ${f.stat.dup}${f.stat.bad ? "・不可 " + f.stat.bad : ""}` : fmtSize(f.size);
    ul.append(h("li", null, h("span", { class: "fn", text: f.name }), h("span", { class: "st", text: st }),
      h("button", { type: "button", "aria-label": `${f.name} を外す`, disabled: IMP.busy || IMP.parsing, onclick: () => { IMP.files = IMP.files.filter(x => x !== f); renderFileList(); doParse(); } }, "×")));
  }
}
async function decodeFile(f) {
  const buf = new Uint8Array(await f.arrayBuffer());
  for (const enc of ["utf-8", "shift_jis", "euc-jp", "windows-1252"]) {
    try { return new TextDecoder(enc, { fatal: true }).decode(buf); } catch (e) { /* next */ }
  }
  return new TextDecoder("utf-8").decode(buf);
}
async function addFiles(list) {
  const files = Array.from(list || []).filter(f => /\.(pgn|txt)$/i.test(f.name) || /pgn|text/.test(f.type || ""));
  if (!files.length) { toast("PGN ファイルが見つかりません"); return; }
  for (const f of files) {
    if (IMP.files.some(x => x.name === f.name && x.size === f.size)) continue;
    try { IMP.files.push({ name: f.name, size: f.size, text: await decodeFile(f) }); } catch (e) { toast(`${f.name} を読めませんでした`); }
  }
  renderFileList();
  doParse();
}
async function doParse() {
  if (IMP.busy) return;
  const token = (IMP.parseToken = (IMP.parseToken || 0) + 1);
  IMP.parsing = true;
  const errs = $("#import-errors"); errs.textContent = "";
  const btn = $("#do-import"); btn.disabled = true;
  const sources = IMP.files.map(f => ({ f, name: f.name, text: f.text }));
  const pasted = $("#pgn-text").value;
  if (pasted.trim()) sources.push({ f: null, name: "貼り付けた PGN", text: pasted });
  const keys = existingKeys(); const seen = new Set();
  const items = []; let dup = 0, total = 0; const bad = [];
  const jobs = [];
  for (const src of sources) { const parts = splitPgn(src.text); total += parts.length; if (src.f) src.f.stat = { ok: 0, dup: 0, bad: 0 }; for (let i = 0; i < parts.length; i++) jobs.push([src, parts[i], i]); }
  for (let j = 0; j < jobs.length; j++) {
    if (j % 40 === 0) {
      $("#import-summary").textContent = `解析しています… ${j.toLocaleString()} / ${total.toLocaleString()} 局`;
      await sleep(0);
      if (token !== IMP.parseToken) return;
    }
    const [src, p, i] = jobs[j];
    const stat = src.f ? src.f.stat : null;
    const pgn = slimPgn(p);
    const parsed = parseGame(pgn);
    if (!parsed.ok || (!parsed.verbose.length && parsed.startFen === START_FEN)) {
      bad.push(`${src.name} の ${i + 1}局目：${parsed.ok ? "指し手がありません" : parsed.error}`); if (stat) stat.bad++; continue;
    }
    const k = indexFromParsed(parsed).key;
    if (keys.has(k) || seen.has(k)) { dup++; if (stat) stat.dup++; continue; }
    seen.add(k); items.push({ pgn, parsed, src: src.f ? src.f.name : "" }); if (stat) stat.ok++;
  }
  IMP.items = items; IMP.parsing = false;
  renderFileList();
  $("#import-summary").textContent = total
    ? `${sources.length > 1 ? sources.length + " 件の PGN から " : ""}${total.toLocaleString()} 局を読みました。新しく入れられるもの ${items.length.toLocaleString()} 局、重複 ${dup.toLocaleString()} 局、読めなかったもの ${bad.length.toLocaleString()} 局。`
    : (sources.length ? "PGN が見つかりません。" : "");
  if (bad.length) errs.append(h("li", { class: "errhead", text: `読めなかった局（${bad.length.toLocaleString()} 局）` }));
  for (const b of bad.slice(0, 2000)) errs.append(h("li", { text: b }));
  if (bad.length > 2000) errs.append(h("li", { text: `ほか ${bad.length - 2000} 件` }));
  const room = 100000;
  if (items.length > room) $("#import-summary").textContent += ` 保存の上限のため、入れられるのは ${room.toLocaleString()} 局までです。`;
  btn.disabled = !items.length || !S.db || !S.canWrite;
  btn.textContent = items.length ? `${Math.min(items.length, room).toLocaleString()} 局を書庫に入れる` : "書庫に入れる";
}
async function doImport() {
  if (IMP.busy || !IMP.items.length) return;
  const room = 100000;
  const items = IMP.items.slice(0, room);
  const tags = parseTags($("#import-tags").value);
  const folder = $("#import-folder").value || "";
  const perFile = $("#per-file-folder").checked;
  IMP.busy = true; IMP.stop = false;
  const fileFolder = new Map();
  if (perFile && S.db) {
    const names = Array.from(new Set(items.map(it => it.src).filter(Boolean)));
    for (const n of names) {
      const name = n.replace(/\.(pgn|txt)$/i, "").slice(0, 40) || "取り込み";
      const existing = folderChildren(folder).find(f => f.name === name);
      if (existing) { fileFolder.set(n, existing.id); continue; }
      try { const ref = S.db.collection("folders").doc(); await withRetry(() => ref.set({ name, parent: folder, createdAt: Date.now() })); fileFolder.set(n, ref.id); }
      catch (e) { toast(errText(e)); }
    }
  }
  $("#do-import").disabled = true; $("#parse").disabled = true; $("#stop-import").hidden = false;
  const bar = $("#import-progress"); bar.hidden = false; bar.firstElementChild.style.width = "0%";
  let failed = 0, firstErr = null;
  const done = await runPool(items, 3, async (it) => {
    try { await saveNewGame(it.pgn, it.parsed, { tags, folder: fileFolder.get(it.src) || folder }); }
    catch (e) { failed++; firstErr = firstErr || e; if (e && e.code === "quota_exceeded") IMP.stop = true; }
  }, (n) => {
    bar.firstElementChild.style.width = (n / items.length * 100).toFixed(1) + "%";
    $("#import-summary").textContent = `${n.toLocaleString()} / ${items.length.toLocaleString()} 局を保存中…`;
  }, () => IMP.stop);
  IMP.busy = false; IMP.items = [];
  $("#parse").disabled = false;
  if (done - failed) { IMP.files = []; renderFileList(); } $("#stop-import").hidden = true;
  $("#do-import").textContent = "書庫に入れる";
  const ok = done - failed;
  if (ok && typeof Sync !== "undefined") Sync.flushNow();
  $("#import-summary").textContent = `${ok.toLocaleString()} 局を書庫に入れました。` + (failed ? ` ${failed} 局は保存できませんでした（${errText(firstErr)}）` : "") + (IMP.stop && done < items.length ? " 途中で中止しました。" : "");
  if (ok) {
    $("#pgn-text").value = "";
    const sum = $("#import-summary");
    sum.append(" ", h("button", { class: "linkish", type: "button", onclick: () => { S.q = ""; $("#q").value = ""; S.tagSel = new Set(folder ? [] : tags.slice(0, 1)); S.folder = folder || "all"; S.player = ""; $("#player").value = ""; S.result = "any"; S.selId = null; location.hash = "#library"; } }, "書庫で見る"));
  }
}

/* ---------- compose view ---------- */
const C = { step: "start", setupMap: fenToMap(START_FEN), tool: "P", side: "w", game: null, startFen: START_FEN, sel: null, promo: null, board: null };
function composeBoard() {
  if (!C.board) {
    C.board = new Board($("#compose-board"), { onSquare: composeTap });
    const ctl = new ControlLayer(C.board, { canMove: true });
    $("#compose-board").after(h("div", { class: "ctl-compose" }, ctl.toggleBtn), ctl.panel);
  }
  return C.board;
}
$("#steps").addEventListener("click", e => {
  const st = e.target.closest("[data-step]"); if (!st) return;
  const s = st.dataset.step;
  if (s === "start") {
    if (C.step === "start") return;
    if (C.startFen !== START_FEN) { editPosition(C.startFen); return; }
    const n = C.game ? C.game.history().length : 0;
    if (n && !confirm(`並べた ${n} 手は消えます。開始局面を選び直しますか？`)) return;
    C.game = null; C.mode = null; C.sel = null; C.promo = null; setStep("start");
  }
  else if (C.game) setStep(s);
});
function setStep(s) {
  C.step = s;
  for (const el of document.querySelectorAll("#steps .step")) el.setAttribute("aria-current", el.dataset.step === s ? "step" : "false");
  renderCompose();
}
function startComposeFrom(fen, title) {
  C.startFen = fen; C.game = new Chess(fen); C.sel = null; C.promo = null;
  C.draft = { title: title ? title + "（変化）" : "" };
  location.hash = "#compose";
  setStep("play");
}
// Open the position editor with this position (the starting position, the position now on the board, or the
// last one made). Moves already played are dropped, so ask first when there are any.
function editPosition(fen) {
  const n = C.game ? C.game.history().length : 0;
  if (n && !confirm(`並べた ${n} 手は消えます。局面を作り直しますか？`)) return false;
  const f = fen || C.lastSetup || "";
  C.setupMap = f ? fenToMap(f) : {};
  C.side = f && f.split(" ")[1] === "b" ? "b" : "w";
  if (!f) C.tool = "K";
  C.mode = "setup"; C.game = null; C.sel = null; C.promo = null;
  setStep("start");
  return true;
}
function playFromSetup(fen) { C.lastSetup = fen; C.startFen = fen; C.game = new Chess(fen); C.sel = null; C.promo = null; setStep("play"); }
function inferCastling(map) {
  let s = "";
  if (map.e1 === "K") { if (map.h1 === "R") s += "K"; if (map.a1 === "R") s += "Q"; }
  if (map.e8 === "k") { if (map.h8 === "r") s += "k"; if (map.a8 === "r") s += "q"; }
  return s || "-";
}
function normalizeFen(t) {
  const f = String(t || "").trim().split(/\s+/);
  if (f.length < 4) return "";
  if (f.length === 4) f.push("0", "1");
  else if (f.length === 5) f.push("1");
  return f.slice(0, 6).join(" ");
}
function setupFen() { return `${mapToPlacement(C.setupMap)} ${C.side} ${inferCastling(C.setupMap)} - 0 1`; }
function checkFen(fen) {
  const v = new Chess().validate_fen(fen);
  if (!v.valid) return "局面が正しくありません：" + v.error;
  const place = fen.split(" ")[0];
  if ((place.match(/K/g) || []).length !== 1 || (place.match(/k/g) || []).length !== 1) return "白と黒の玉（キング）を一つずつ置いてください。";
  const rows = place.split("/");
  if (/[Pp]/.test(rows[0]) || /[Pp]/.test(rows[7])) return "1段目と8段目にポーンは置けません。";
  const g = new Chess(fen);
  const flipped = fen.replace(/ ([wb]) /, (m, s) => ` ${s === "w" ? "b" : "w"} `);
  if (new Chess(flipped).in_check()) return "手番でない側の玉に王手がかかっています。手番を確かめてください。";
  return g ? null : "局面を読み込めません。";
}
function composeTap(sq) {
  if (C.step === "start" && C.mode === "setup") {
    const cur = C.setupMap[sq];
    if (C.tool === "x" || cur === C.tool) delete C.setupMap[sq]; else C.setupMap[sq] = C.tool;
    renderCompose(); return;
  }
  if (C.step !== "play" || !C.game) return;
  const g = C.game;
  if (C.promo) return;
  const piece = g.get(sq);
  if (C.sel) {
    const legal = g.moves({ square: C.sel, verbose: true }).filter(m => m.to === sq);
    if (legal.length) {
      if (legal.some(m => m.promotion)) { C.promo = { from: C.sel, to: sq }; renderCompose(); return; }
      const before = g.fen();
      const mv = g.move({ from: C.sel, to: sq });
      C.sel = null; renderCompose(mv, before); return;
    }
  }
  C.sel = (piece && piece.color === g.turn() && C.sel !== sq) ? sq : null;
  renderCompose();
}
function renderCompose(lastMv) {
  const b = composeBoard();
  const under = $("#compose-under"); const side = $("#compose-side");
  under.textContent = ""; side.textContent = "";
  for (const el of document.querySelectorAll("#steps .step")) el.setAttribute("aria-current", el.dataset.step === C.step ? "step" : "false");

  if (C.step === "start") {
    if (C.mode === "setup") {
      b.draw(C.setupMap, {});
      const pal = h("div", { class: "palette", role: "toolbar", "aria-label": "置く駒" });
      const names = { K: "白キング", Q: "白クイーン", R: "白ルーク", B: "白ビショップ", N: "白ナイト", P: "白ポーン", k: "黒キング", q: "黒クイーン", r: "黒ルーク", b: "黒ビショップ", n: "黒ナイト", p: "黒ポーン" };
      for (const p of ["K", "Q", "R", "B", "N", "P", "x", "k", "q", "r", "b", "n", "p"]) {
        if (p === "x") { pal.append(h("button", { class: "erase", type: "button", "aria-pressed": C.tool === "x" ? "true" : "false", onclick: () => { C.tool = "x"; renderCompose(); } }, "消す")); continue; }
        pal.append(h("button", { class: p === p.toUpperCase() ? "w" : "b", type: "button", "aria-label": names[p], title: names[p], "aria-pressed": C.tool === p ? "true" : "false", onclick: () => { C.tool = p; renderCompose(); } }, pieceNode(p)));
      }
      const err = h("p", { class: "hint", "aria-live": "polite" });
      const go = () => { const fen = setupFen(); const m = checkFen(fen); if (m) { err.textContent = m; return; } playFromSetup(fen); };
      const sideBtn = (v, label) => h("button", { type: "button", class: "sidebtn " + v, "aria-pressed": C.side === v ? "true" : "false", onclick: () => { C.side = v; err.textContent = ""; renderCompose(); } }, h("span", { class: "dot" }), label);
      // the side to move and the start button: right under the pieces, or at the top of the panel beside the board on wide screens
      const sideRow = h("div", { class: "siderow" },
        h("div", { class: "seg2", role: "group", "aria-label": "手番" }, h("span", { class: "lab", text: "手番" }), sideBtn("w", "白"), sideBtn("b", "黒")),
        h("button", { class: "btn primary", type: "button", onclick: go }, "この局面から指す"));
      const wideNow = window.matchMedia("(min-width: 900px)").matches;
      under.append(pal);
      if (!wideNow) under.append(sideRow, err);
      side.append(h("div", { class: "card" },
        h("h2", { class: "sec", text: "局面を作る" }),
        wideNow ? sideRow : null, wideNow ? err : null,
        h("p", { class: "hint", text: "下の駒を選んでから、盤のマスを押して置きます。同じ駒のあるマスをもう一度押すと消えます。キャスリングの権利は、玉と飛車が初期位置にあれば自動で付けます。" }),
        h("div", { class: "row" },
          h("button", { class: "btn", type: "button", onclick: () => { C.setupMap = {}; renderCompose(); } }, "全部消す"),
          h("button", { class: "btn", type: "button", onclick: () => { C.setupMap = fenToMap(START_FEN); renderCompose(); } }, "初期配置に戻す")),
        h("div", { class: "row" },
          h("button", { class: "btn", type: "button", onclick: () => { C.mode = null; renderCompose(); } }, "戻る"))));
      return;
    }
    b.draw(fenToMap(START_FEN), {});
    const fenIn = h("input", { type: "text", id: "fen-in", placeholder: "FEN を貼り付け", style: "flex:1 1 240px" });
    const err = h("p", { class: "hint", "aria-live": "polite" });
    side.append(h("div", { class: "card" },
      h("h2", { class: "sec", text: "どこから記録しますか" }),
      h("p", { class: "hint", text: "対局を最初から並べるなら初期配置から。本の局面図や詰みの問題なら、盤上に駒を置いて局面を作ります。" }),
      h("div", { class: "row" },
        h("button", { class: "btn primary", type: "button", onclick: () => { C.startFen = START_FEN; C.game = new Chess(); C.sel = null; setStep("play"); } }, "初期配置から"),
        h("button", { class: "btn", type: "button", onclick: () => editPosition(C.lastSetup || "") }, C.lastSetup ? "局面を作る（前に作った局面から）" : "局面を作る")),
      h("div", { class: "label", text: "FEN がわかる場合" }),
      h("div", { class: "row" }, fenIn, h("button", { class: "btn", type: "button", onclick: () => {
        const fen = normalizeFen(fenIn.value);
        const m = fen ? checkFen(fen) : "FEN の形式が正しくありません。";
        if (m) { err.textContent = m; return; }
        playFromSetup(fen);
      } }, "読み込む")),
      err));
    return;
  }

  // play & save steps share the board
  const g = C.game;
  const hist = g.history({ verbose: true });
  const last = hist.length ? [hist[hist.length - 1].from, hist[hist.length - 1].to] : null;
  const targets = C.sel ? g.moves({ square: C.sel, verbose: true }).map(m => m.to) : [];
  let anim = null;
  if (lastMv) { anim = [{ from: lastMv.from, to: lastMv.to }, rookShift(lastMv)]; }
  b.draw(fenToMap(g.fen()), { last, sel: C.sel, targets }, anim);

  if (C.promo) {
    const color = g.turn();
    const pick = (p) => { const mv = g.move({ from: C.promo.from, to: C.promo.to, promotion: p }); C.promo = null; C.sel = null; renderCompose(mv); };
    under.append(h("div", { class: "promo" }, h("span", { class: "hint", text: "成る駒：" }),
      ...["q", "r", "b", "n"].map(p => h("button", { class: "btn", type: "button", onclick: () => pick(p), "aria-label": { q: "クイーン", r: "ルーク", b: "ビショップ", n: "ナイト" }[p] }, pieceNode(color === "w" ? p.toUpperCase() : p))),
      h("button", { class: "linkish", type: "button", onclick: () => { C.promo = null; C.sel = null; renderCompose(); } }, "やめる")));
  }
  // move list
  const mv = h("div", { class: "moves" });
  const parts = C.startFen.split(" ");
  let no = +(parts[5] || 1), black = parts[1] === "b";
  if (!hist.length) mv.append(h("div", { class: "empty", text: "駒を押して、行き先のマスを押すと指せます。" }));
  else {
    if (black) mv.append(h("span", { class: "no", text: no + "." }), h("span", { text: "…" }));
    for (const m of hist) {
      if (!black) mv.append(h("span", { class: "no", text: no + "." }));
      mv.append(h("span", { style: "padding:2px 6px", text: m.san }));
      if (black) no++;
      black = !black;
    }
  }
  under.append(h("div", { class: "controls" },
    h("button", { class: "btn", type: "button", disabled: !hist.length, onclick: () => { g.undo(); C.sel = null; C.promo = null; renderCompose(); } }, "1手戻す"),
    h("button", { class: "btn", type: "button", onclick: () => { C.board.setFlip(!C.board.flip); } }, "盤を反転"),
    h("button", { class: "btn", type: "button", onclick: () => { C.game = null; C.mode = null; C.sel = null; C.promo = null; setStep("start"); } }, "最初からやり直す"),
    h("span", { class: "ply", text: g.in_checkmate() ? "詰み" : g.in_check() ? "王手" : (g.turn() === "w" ? "白の手番" : "黒の手番") })), mv);
  if (lastMv) mv.scrollTop = mv.scrollHeight;

  if (C.step === "play") {
    side.append(h("div", { class: "card" },
      h("h2", { class: "sec", text: "指し手を並べる" }),
      h("p", { class: "hint", text: "本の手順どおりに駒を動かしてください。間違えたら「1手戻す」。並べ終えたら記録に進みます。指し手がなくても、局面だけを保存できます。" }),
      h("div", { class: "row" }, h("button", { class: "btn primary", type: "button", onclick: () => setStep("save") }, "記録に進む")),
      h("div", { class: "label", text: "局面を作り直す" }),
      h("div", { class: "row" },
        h("button", { class: "btn", type: "button", onclick: () => editPosition(C.startFen) }, "開始局面を直す"),
        h("button", { class: "btn", type: "button", disabled: !hist.length, onclick: () => editPosition(g.fen()) }, "今の局面から作る"))));
    return;
  }

  // save step
  C.draft = C.draft || {};
  const f = (id, label, val, attrs = {}) => { const inp = h("input", { type: "text", id, value: val || "", ...attrs }); inp.addEventListener("input", () => { C.draft[id] = inp.value; }); return h("label", { class: "field" + (attrs.wide ? " wide" : "") }, h("span", { text: label }), inp); };
  const resSel = h("select", { id: "c-result" }, ["*", "1-0", "0-1", "1/2-1/2"].map(r => h("option", { value: r, text: { "*": "未定・不明", "1-0": "白勝ち 1-0", "0-1": "黒勝ち 0-1", "1/2-1/2": "引き分け ½-½" }[r] })));
  resSel.value = C.draft.result || (g.in_checkmate() ? (g.turn() === "w" ? "0-1" : "1-0") : "*");
  resSel.addEventListener("change", () => { C.draft.result = resSel.value; });
  const note = h("textarea", { id: "c-note", placeholder: "本の頁、要点、覚えておきたい考え方など" }); note.value = C.draft.note || "";
  note.addEventListener("input", () => { C.draft.note = note.value; });
  const err = h("p", { class: "hint", "aria-live": "polite" });
  const saveBtn = h("button", { class: "btn primary", type: "button", disabled: !S.db || !S.canWrite }, "書庫に保存");
  saveBtn.addEventListener("click", async () => {
    saveBtn.disabled = true; err.textContent = "保存しています…";
    const d = C.draft;
    const headers = { Event: d.event || "?", Site: "?", Date: (d.date || "????.??.??").replace(/-/g, "."), White: d.white || "?", Black: d.black || "?", Result: resSel.value };
    const pgn = buildPgn(headers, C.startFen, g.history(), resSel.value);
    const parsed = parseGame(pgn);
    if (!parsed.ok) { err.textContent = "棋譜を作れませんでした：" + parsed.error; saveBtn.disabled = false; return; }
    const title = (d.title || "").trim() || [d.event, d.white && d.black ? `${d.white} – ${d.black}` : ""].filter(Boolean).join(" ") || (C.startFen === START_FEN ? "手入力の棋譜" : "局面の記録");
    try {
      const id = await saveNewGame(pgn, parsed, { title, tags: parseTags(d.tags), note: d.note || "", source: "manual", folder: d.folder || "" });
      toast("書庫に保存しました");
      C.game = null; C.mode = null; C.draft = null; C.sel = null; C.step = "start";
      S.selId = id; S.folder = d.folder || "all"; savePrefs(); location.hash = "#library";
    } catch (e) { err.textContent = errText(e); saveBtn.disabled = false; }
  });
  side.append(h("div", { class: "card" },
    h("h2", { class: "sec", text: "記録する" }),
    h("div", { class: "form" },
      f("title", "題名", C.draft.title, { wide: true, placeholder: "例：マイゼリス 第4章 ポーン終盤 例題3" }),
      f("white", "白", C.draft.white), f("black", "黒", C.draft.black),
      f("event", "大会・出典", C.draft.event, { placeholder: "例：The Soviet Chess Primer p.112" }),
      f("date", "日付", C.draft.date, { placeholder: "例：1852.06.21" }),
      h("label", { class: "field" }, h("span", { text: "結果" }), resSel),
      f("tags", "タグ（スペース区切り）", C.draft.tags, { list: "taglist", placeholder: "例：ポーン終盤 マイゼリス" }),
      (() => { const sel = folderSelect("c-folder", C.draft.folder != null ? C.draft.folder : (!isVirtual(S.folder) ? S.folder : ""), "未分類"); C.draft.folder = sel.value; sel.addEventListener("change", () => { C.draft.folder = sel.value; }); return h("label", { class: "field" }, h("span", { text: "フォルダ" }), sel); })(),
      h("label", { class: "field wide" }, h("span", { text: "メモ" }), note)),
    h("div", { class: "row" }, saveBtn, h("button", { class: "btn", type: "button", onclick: () => setStep("play") }, "指し手に戻る")),
    err));
}
function buildPgn(headers, startFen, sans, result) {
  const lines = [];
  for (const [k, v] of Object.entries(headers)) lines.push(`[${k} "${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`);
  if (startFen !== START_FEN) { lines.push('[SetUp "1"]'); lines.push(`[FEN "${startFen}"]`); }
  const parts = startFen.split(" ");
  let no = +(parts[5] || 1), black = parts[1] === "b";
  const toks = [];
  sans.forEach((san, i) => {
    if (!black) toks.push(no + ".");
    else if (i === 0) toks.push(no + "...");
    toks.push(san);
    if (black) no++;
    black = !black;
  });
  toks.push(result || "*");
  let body = "", line = "";
  for (const t of toks) { if ((line + " " + t).trim().length > 79) { body += line.trim() + "\n"; line = ""; } line += " " + t; }
  body += line.trim();
  return lines.join("\n") + "\n\n" + body + "\n";
}

/* ---------- routing ---------- */
function route() {
  let v = (location.hash || "#library").slice(1);
  if (!["library", "import", "compose"].includes(v)) v = "library";
  for (const p of document.querySelectorAll("[data-viewpanel]")) p.hidden = p.dataset.viewpanel !== v;
  for (const a of document.querySelectorAll(".tabs a")) a.setAttribute("aria-current", a.dataset.view === v ? "page" : "false");
  if (replay && v !== "library") replay.stop();
  showMastBack();
  if (v === "library") renderLibrary();
  if (v === "compose") renderCompose();
}

/* ---------- wiring ---------- */
$("#q").addEventListener("input", e => { S.q = e.target.value; S.limit = 150; renderLibrary(); });
$("#sort").addEventListener("change", e => { S.sort = e.target.value; savePrefs(); renderLibrary(); });
$("#clear").addEventListener("click", () => { S.q = ""; $("#q").value = ""; S.tagSel.clear(); S.player = ""; $("#player").value = ""; S.color = "any"; $("#color").value = "any"; S.result = "any"; renderLibrary(); });
$("#player").addEventListener("input", e => { S.player = e.target.value; S.limit = 150; renderLibrary(); });
$("#color").addEventListener("change", e => { S.color = e.target.value; renderLibrary(); });
$("#result").addEventListener("change", e => { S.result = e.target.value; renderLibrary(); });
function savePrefs() { try { localStorage.setItem("kifu-prefs", JSON.stringify({ sort2: S.sort, folder: S.folder })); } catch (e) { /* ignore */ } }
try { const pr = JSON.parse(localStorage.getItem("kifu-prefs") || "null"); if (pr) { if (pr.folder) S.folder = pr.folder; if (pr.sort2 && $(`#sort option[value="${pr.sort2}"]`)) S.sort = pr.sort2; } $("#sort").value = S.sort; } catch (e) { /* ignore */ }
if (cardMode()) S.folder = "all";
$("#pgn-file").addEventListener("change", async e => {
  const files = Array.from(e.target.files || []);
  e.target.value = "";
  if (files.length) await addFiles(files);
});
{
  const drop = $("#drop");
  ["dragenter", "dragover"].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); if (t === "dragleave" && drop.contains(e.relatedTarget)) return; drop.classList.remove("over"); }));
  drop.addEventListener("drop", e => { if (!IMP.busy) addFiles(e.dataTransfer && e.dataTransfer.files); });
  window.addEventListener("dragover", e => { if (location.hash === "#import") e.preventDefault(); });
  window.addEventListener("drop", e => { if (location.hash === "#import" && !drop.contains(e.target)) { e.preventDefault(); if (!IMP.busy) addFiles(e.dataTransfer && e.dataTransfer.files); } });
}
$("#pgn-text").addEventListener("input", () => { $("#do-import").disabled = true; });
$("#parse").addEventListener("click", doParse);
$("#do-import").addEventListener("click", doImport);
$("#stop-import").addEventListener("click", () => { IMP.stop = true; });
document.addEventListener("keydown", e => {
  if (!replay || location.hash.replace("#", "") !== "library" && location.hash) return;
  const tag = (e.target && e.target.tagName) || "";
  if (/INPUT|TEXTAREA|SELECT/.test(tag) || $("#settings-overlay") || $("#sheet-overlay")) return;
  if (replay.entry || !S.selId) return;                         // the list is showing, not the board
  if (e.key === "ArrowRight") { replay.step(1); e.preventDefault(); }
  else if (e.key === "ArrowLeft") { replay.step(-1); e.preventDefault(); }
  else if (e.key === "Home") { replay.go(0); e.preventDefault(); }
  else if (e.key === "End") { replay.go(replay.fens.length - 1); e.preventDefault(); }
  else if ((e.key === "f" || e.key === "F") && !e.metaKey && !e.ctrlKey && !e.altKey) { replay.flip(); e.preventDefault(); }
  else if ((e.key === "c" || e.key === "C") && !e.metaKey && !e.ctrlKey && !e.altKey) { replay.ctl.toggle(); e.preventDefault(); }
  else if ((e.key === "s" || e.key === "S") && !e.metaKey && !e.ctrlKey && !e.altKey && S.selId && S.games.has(S.selId)) { setFav(S.selId, !S.games.get(S.selId).fav); e.preventDefault(); }
});
window.addEventListener("hashchange", route);
/* settings open from the backup button (the masthead keeps only one button on the right) */
let renderPending = 0;
function scheduleRender() { if (renderPending) return; renderPending = requestAnimationFrame(() => { renderPending = 0; const v = (location.hash || "#library").slice(1); if (v === "library" || v === "") renderLibrary(); else { renderCount(); renderTagList(); } }); }
if (NARROW.addEventListener) NARROW.addEventListener("change", () => scheduleRender());
applyLocal();
document.addEventListener("keydown", e => { if (e.key !== "Escape") return; if ($("#sheet-overlay")) { e.preventDefault(); closeSheet(); } else if ($("#settings-overlay")) { e.preventDefault(); closeSettings(); } });
applySettings();

/* ---------- desktop app (Mac) ---------- */
function roundRect(ctx, x, y, w, hgt, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + hgt, r); ctx.arcTo(x + w, y + hgt, x, y + hgt, r); ctx.arcTo(x, y + hgt, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
const KNIGHT = {
  body: "M38 116 C38 106 44 98 54 92 C46 91 38 91 30 89 L24 88 C20 87 17 86 14 85 C9 84 7 80 7 76 L7 70 C7 66 9 63 13 61 C22 56 32 50 39 43 C43 38 45 30 47 22 L51 8 C57 14 61 20 65 25 C88 28 105 48 105 76 C105 96 99 108 95 116",
  mane: ["M67 34 C84 40 95 54 97 70", "M70 48 C83 55 89 67 90 81", "M72 63 C81 71 85 82 84 95", "M73 79 C78 87 79 96 77 106"],
  cheek: "M47 64 C53 71 56 80 54 89",
  eye: "M31 54 C35 49.5 42 49.5 46 53 C42 55.5 36 56.5 31 54 Z",
  nostril: "M12 70 C14 67.5 17 67.5 18.5 70",
  collar: "M30 116 L103 116 L103 127 L30 127 Z",
  base: "M24 127 L109 127 C111 127 112 129 112 131 L112 146 L21 146 L21 131 C21 129 22 127 24 127 Z",
  baseLine: "M27 137 L106 137",
};
function drawDefaultIcon() {
  const c = document.createElement("canvas"); c.width = c.height = 256;
  const x = c.getContext("2d");
  const m = 22, size = 256 - m * 2, r = 50;
  x.save(); roundRect(x, m, m, size, size, r); x.clip();
  const g = x.createLinearGradient(0, m, 0, m + size); g.addColorStop(0, "#26694f"); g.addColorStop(1, "#143a2b");
  x.fillStyle = g; x.fillRect(m, m, size, size);
  x.restore();
  x.strokeStyle = "rgba(235,229,205,0.45)"; x.lineWidth = 2.5; roundRect(x, m + 9, m + 9, size - 18, size - 18, r - 9); x.stroke();
  // knight
  x.save();
  const s = 1.12; x.translate(128 - 59.5 * s, 128 - 77 * s); x.scale(s, s);
  x.lineJoin = "round"; x.lineCap = "round"; x.strokeStyle = "#f6f0dc";
  // soft fill so the piece reads as a solid object on small sizes
  x.fillStyle = "rgba(246,240,220,0.10)";
  const body = new Path2D(KNIGHT.body + " Z"); x.fill(body);
  x.lineWidth = 7; x.stroke(new Path2D(KNIGHT.body));
  x.lineWidth = 4.8; for (const p of KNIGHT.mane) x.stroke(new Path2D(p));
  x.lineWidth = 4.5; x.stroke(new Path2D(KNIGHT.cheek)); { const e = new Path2D(KNIGHT.eye); x.fillStyle = "#f6f0dc"; x.lineWidth = 2; x.fill(e); x.stroke(e); x.lineWidth = 4.5; } x.stroke(new Path2D(KNIGHT.nostril));
  x.lineWidth = 6.5; x.fillStyle = "rgba(246,240,220,0.10)";
  for (const k of ["collar", "base"]) { const p = new Path2D(KNIGHT[k]); x.fill(p); x.stroke(p); }
  x.lineWidth = 4; x.stroke(new Path2D(KNIGHT.baseLine));
  x.restore();
  return c.toDataURL("image/png");
}
function iconFromImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file); const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas"); c.width = c.height = 256; const x = c.getContext("2d");
      const m = 22, size = 256 - m * 2;
      x.save(); roundRect(x, m, m, size, size, 50); x.clip();
      const sc = Math.max(size / img.width, size / img.height);
      const w = img.width * sc, hh = img.height * sc;
      x.drawImage(img, m + (size - w) / 2, m + (size - hh) / 2, w, hh); x.restore();
      URL.revokeObjectURL(url);
      let out = c.toDataURL("image/png");
      if (out.length > 340000) { const c2 = document.createElement("canvas"); c2.width = c2.height = 192; c2.getContext("2d").drawImage(c, 0, 0, 192, 192); out = c2.toDataURL("image/png"); }
      resolve(out);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("image")); };
    img.src = url;
  });
}
const APP = { d: null, inApp: false, icon: null };
async function applyDockIcon() {
  if (!APP.inApp) return;
  try { await APP.d.app.dock.setIcon(APP.icon || drawDefaultIcon()); } catch (e) { /* keep the current icon */ }
}
let setSaveTimer = null;
function saveSettings(patch) {
  SET = { ...SET, ...patch };
  applySettings();
  try { localStorage.setItem("kifu-settings", JSON.stringify(SET)); } catch (e) { /* ignore */ }
  if (S.db && S.canWrite) {
    clearTimeout(setSaveTimer);
    setSaveTimer = setTimeout(() => { withRetry(() => S.db.doc("settings/prefs").set({ ...SET, updatedAt: Date.now() })).catch(e => toast(errText(e))); }, 400);
  }
}
/* ---------- app versions: the previous version is kept, and the history is shown ---------- */
function versionInfo() {
  try { const v = JSON.parse($("#eques-versions").textContent); if (v && Array.isArray(v.history)) return v; } catch (e) { /* no info */ }
  return { current: APP_VERSION, previous: 0, history: [] };
}
function versionSection() {
  const V = versionInfo();
  const sec = h("section", { id: "version-sec" }, h("h3", { text: "アプリの版" }),
    h("div", { class: "setrow" }, h("span", { text: "使っている版" }), h("span", { class: "app-ver-now", text: `第${APP_VERSION}版` })));
  if (V.previous) {
    const area = h("div", { class: "ver-back" });
    const ask = () => {
      area.textContent = "";
      area.append(h("p", { class: "hint", text: `この端末だけ、第${V.previous}版で開き直します。棋譜と設定はそのままです。戻した後は、画面左下のボタンでいつでも第${APP_VERSION}版に戻せます。` }),
        h("div", { class: "row" },
          h("button", { class: "btn primary", type: "button", id: "ver-back-go", onclick: () => {
            try { localStorage.setItem("eques-use-prev", String(V.previous)); } catch (e) { /* ignore */ }
            location.replace("./index-prev.html");
          } }, `第${V.previous}版に戻す`),
          h("button", { class: "btn", type: "button", onclick: draw }, "やめる")));
    };
    const draw = () => { area.textContent = ""; area.append(h("button", { class: "btn", type: "button", id: "ver-back", onclick: ask }, `一つ前の版（第${V.previous}版）に戻す`)); };
    draw();
    sec.append(h("div", { class: "setrow" }, h("span", { text: "一つ前の版" }), area));
  }
  if (V.history.length) {
    const list = h("ol", { class: "ver-history", id: "ver-history" });
    for (const e of V.history) {
      const tag = e.v === APP_VERSION ? "（使用中）" : e.v === V.previous ? "（戻せる版）" : "";
      list.append(h("li", null, h("span", { class: "ver-h", text: `第${e.v}版${tag}` }), h("span", { class: "ver-d", text: e.date || "" }), h("p", { class: "ver-n", text: e.note || "" })));
    }
    sec.append(h("details", { class: "ver-log" }, h("summary", { text: `更新の履歴（${V.history.length} 件）` }), list));
  }
  return sec;
}
function closeSettings() { const o = $("#settings-overlay"); if (o) o.remove(); const b = $("#sync-chip"); if (b) b.focus(); }
function openSettings() {
  if ($("#settings-overlay")) { closeSettings(); return; }
  const sel = (id, value, opts, onchange) => { const el = h("select", { id }); for (const [v, t] of opts) el.append(h("option", { value: String(v), text: t })); el.value = String(value); el.addEventListener("change", () => onchange(el.value)); return el; };
  const check = (id, value, label, onchange) => { const el = h("input", { type: "checkbox", id }); el.checked = !!value; el.addEventListener("change", () => onchange(el.checked)); return h("label", { class: "check" }, el, h("span", { text: label })); };
  const setrow = (label, ctl, forId) => h("div", { class: "setrow" }, h("span", null, forId ? h("label", { for: forId, text: label }) : label), ctl);
  const rerender = () => { if (replay && D.id && S.games.get(D.id)) { /* keep current orientation unless asked */ } renderLibrary(); };

  // board colors
  const boards = [["linen", "白×薄茶", "#f4eee3", "#cdac86"], ["green", "トーナメント緑", "#ebe5cd", "#5a8463"], ["walnut", "木目", "#f0dcb4", "#b2865f"], ["slate", "青灰", "#dfe4e7", "#7f96a3"], ["ink", "墨", "#e8e6df", "#6c6a64"]];
  const sw = h("div", { class: "swatches", role: "group", "aria-label": "盤の色" });
  const drawSw = () => { sw.textContent = ""; for (const [k, label, l, d] of boards) { const box = h("span", { class: "sw" }); for (const c of [l, d, d, l]) { const i = h("i"); i.style.background = c; box.append(i); } sw.append(h("button", { class: "swatch", type: "button", "aria-pressed": SET.board === k ? "true" : "false", onclick: () => { saveSettings({ board: k }); drawSw(); } }, box, label)); } };
  drawSw();

  const names = h("input", { type: "text", id: "set-names", placeholder: "例：tetsu, tetsu_chess", value: SET.names || "" });
  names.addEventListener("change", () => { saveSettings({ names: names.value.trim() }); renderLibrary(); if (replay && D.id) replay.board.setFlip(autoFlipFor(S.games.get(D.id))); });

  // icon section (Mac app)
  const iconSec = h("section", null, h("h3", { text: "Mac アプリのアイコン" }));
  if (APP.inApp || APP.canInstall) {
    const prev = h("img", { alt: "今のアイコン", width: "88", height: "88", style: "width:88px;height:88px" });
    prev.src = APP.icon || drawDefaultIcon();
    const file = h("input", { type: "file", id: "icon-file", accept: "image/png,image/jpeg,image/webp,image/heic", class: "sr" });
    const msg = h("p", { class: "hint", "aria-live": "polite" });
    const saveIcon = async (dataUrl) => {
      APP.icon = dataUrl; prev.src = dataUrl || drawDefaultIcon();
      if (S.db && S.canWrite) {
        try { await withRetry(() => S.db.doc("settings/icon").set({ png: dataUrl || "", updatedAt: Date.now() })); } catch (e) { msg.textContent = errText(e); return; }
      }
      await applyDockIcon();
      msg.textContent = APP.inApp ? "Dock のアイコンを変えました。" : "保存しました。次にアプリを開いたときに反映されます。";
    };
    file.addEventListener("change", async () => {
      const f = file.files && file.files[0]; file.value = "";
      if (!f) return;
      try { await saveIcon(await iconFromImage(f)); } catch (e) { msg.textContent = "この画像は読み込めませんでした。PNG か JPEG をお試しください。"; }
    });
    iconSec.append(h("div", { class: "row" }, prev, h("div", { style: "display:grid;gap:8px;flex:1 1 220px" },
      h("p", { class: "hint", text: "正方形に近い画像を選ぶと、角を丸めて Dock のアイコンにします。" }),
      h("div", { class: "row" }, h("label", { class: "btn", for: "icon-file" }, "画像を選ぶ"), file,
        h("button", { class: "btn", type: "button", onclick: () => saveIcon(null) }, "標準のアイコンに戻す")))), msg);
  } else {
    iconSec.append(h("p", { class: "hint", text: "Mac の Claude アプリで開くと、ここで Dock のアイコンを変えられます。" }));
  }

  const dlg = h("div", { class: "dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": "set-title" },
    h("header", null, h("h2", { id: "set-title", text: "設定" }), h("button", { class: "btn", type: "button", onclick: closeSettings }, "閉じる")),
    h("section", null, h("h3", { text: "見た目" }),
      setrow("テーマの色", (() => {
        const box = h("div", { class: "swatches accents", role: "group", "aria-label": "テーマの色" });
        const draw = () => { box.textContent = ""; for (const [k, label, la, , da] of ACCENTS) {
          const dot = h("span", { class: "acc" }); dot.style.setProperty("--a-l", la); dot.style.setProperty("--a-d", da);
          box.append(h("button", { class: "swatch", type: "button", "aria-pressed": (SET.accent || "green") === k ? "true" : "false", onclick: () => { saveSettings({ accent: k }); draw(); } }, dot, label)); } };
        draw(); return box; })()),
      ),
    h("section", null, h("h3", { text: "盤面" }),
      setrow("盤の大きさ", sel("set-bsize", SET.bsize, [["standard", "標準"], ["large", "大きめ"], ["max", "画面いっぱい"]], v => saveSettings({ bsize: v })), "set-bsize"),
      setrow("盤の色", sw),
      setrow("駒のデザイン", (() => {
        const box = h("div", { class: "swatches", role: "group", "aria-label": "駒のデザイン" });
        const draw = () => { box.textContent = ""; for (const [id, label] of PIECE_SETS) {
          const pv = h("span", { class: "pieceset" }); for (const c of ["K", "n", "Q"]) pv.append(h("span", null, id === "glyph" ? h("span", { class: "g", text: GLYPH[c.toLowerCase()] + "\uFE0E" }) : h("img", { src: pieceUrl(c, id), alt: "" })));
          box.append(h("button", { class: "swatch", type: "button", "aria-pressed": pieceSetId() === id ? "true" : "false", onclick: () => { saveSettings({ pieces: id }); draw(); renderLibrary(); } }, pv, label)); } };
        draw(); return box; })()),
      setrow("座標", check("set-coords", SET.coords, "a〜h と 1〜8 を表示する", v => saveSettings({ coords: v }))),
      setrow("駒の動き", check("set-anim", SET.anim, "駒を滑らせて動かす", v => saveSettings({ anim: v })))),
    h("section", null, h("h3", { text: "向き" }),
      setrow("自分の名前", h("div", { style: "display:grid;gap:4px" }, names, h("span", { class: "hint", text: "lichess や chess.com の名前。複数あれば読点かカンマで区切ります。一覧では太字になります。" })), "set-names"),
      setrow("盤の向き", sel("set-orient", SET.orient, [["me", "自分が黒番の棋譜は黒を下にする"], ["white", "いつも白を下にする"]], v => { saveSettings({ orient: v }); if (replay && D.id) replay.board.setFlip(autoFlipFor(S.games.get(D.id))); }), "set-orient"),
      h("p", { class: "hint", text: "表示中の盤は「⇅ 盤を反転」ボタンか F キーでいつでも上下を入れ替えられます。" })),
    h("section", null, h("h3", { text: "この端末だけの設定" }),
      setrow("文字の大きさ", sel("set-text", LOCAL.text, [["standard", "標準"], ["large", "大きめ"], ["xlarge", "特大"]], v => saveLocal({ text: v })), "set-text"),
      setrow("縦長の画面の一覧", sel("set-view", LOCAL.view, [["cards", "フォルダとサムネイルで表示"], ["list", "リストで表示"]], v => { saveLocal({ view: v }); S.folder = "all"; S.cardAll = false; renderLibrary(); }), "set-view"),
      setrow("盤のタップ操作", check("set-touch", LOCAL.touchNav, "盤の右半分を叩くと進み、左半分で戻る（スワイプも可）", v => { saveLocal({ touchNav: v }); }))),
    h("section", null, h("h3", { text: "操作" }),
      setrow("ホイール操作", sel("set-wheel", SET.wheel, [["down", "下に回すと進む（lichess と同じ）"], ["up", "上に回すと進む"], ["off", "使わない"]], v => saveSettings({ wheel: v })), "set-wheel")),
    versionSection(),
    h("p", { class: "hint", text: "「この端末だけの設定」以外は書庫に保存され、iPad と Mac で共有されます。" }),
    h("p", { class: "credits", text: "駒のデザインの出典（lichess で公開されているもの）：" + PIECE_SETS.filter(x => x[2]).map(x => `${x[1]}＝${x[0]}（${x[2]}）`).join("、") + "。" }));
  const ov = h("div", { class: "overlay", id: "settings-overlay" }, dlg);
  ov.addEventListener("click", e => { if (e.target === ov) closeSettings(); });
  document.body.append(ov);
  dlg.querySelector("select, input, button").focus();
}




/* =====================================================================
   App shell: first-time setup, backup status, start-up
   ===================================================================== */
function fmtTime(t) {
  if (!t) return "";
  const d = new Date(t), now = new Date();
  const hm = d.getHours() + ":" + String(d.getMinutes()).padStart(2, "0");
  if (d.toDateString() === now.toDateString()) return hm;
  return (d.getMonth() + 1) + "/" + d.getDate() + " " + hm;
}
function renderSyncChip() {
  const b = $("#sync-chip"); if (!b) return;
  const n = Sync.pendingCount();
  let text, cls = "";
  switch (SYNC.state) {
    case "syncing": text = "送信中…"; break;
    case "pending": text = `未送信 ${n}`; cls = "warn"; break;
    case "offline": text = n ? `電波なし・未送信 ${n}` : "電波なし"; cls = n ? "warn" : ""; break;
    case "auth": text = "鍵を確認"; cls = "bad"; break;
    case "error": text = "失敗・再試行待ち"; cls = "bad"; break;
    default: text = SYNC.lastOk ? "保存 " + fmtTime(SYNC.lastOk) : (n ? `未送信 ${n}` : "未接続");
  }
  b.className = "btn sync-chip " + cls;
  b.textContent = "";
  b.append(h("span", { class: "dot", "aria-hidden": "true" }), h("span", { text }), h("span", { class: "gear", "aria-hidden": "true", text: "⚙" }));
  b.setAttribute("aria-label", "バックアップと設定（状態：" + text + "）");
}
function openSyncSheet() {
  const c = Sync.conn || loadConn() || {};
  const n = Sync.pendingCount();
  const stateText = {
    syncing: "GitHub とやり取りしています。",
    pending: `まだ GitHub に送っていない変更が ${n} 件あります。数秒後に自動で送ります。`,
    offline: "電波がないため送れていません。つながると自動で送ります。" + (n ? `（未送信 ${n} 件）` : ""),
    auth: SYNC.error || "GitHub の鍵（トークン）を確認してください。",
    error: SYNC.error || "バックアップに失敗しました。少し待ってから自動でやり直します。",
  }[SYNC.state] || "すべて GitHub に保存済みです。";
  const msg = h("p", { class: "hint", "aria-live": "polite" });
  const now = h("button", { class: "btn primary", type: "button", onclick: async () => {
    now.disabled = true; msg.textContent = "送っています…";
    await Sync.flushNow();
    now.disabled = false;
    msg.textContent = SYNC.state === "ok" ? "バックアップしました（" + fmtTime(SYNC.lastOk) + "）。" : (SYNC.error || "送れませんでした。");
  } }, "今すぐバックアップ");
  openSheet("バックアップと設定", h("div", { class: "sheet-body" },
    h("button", { class: "btn settings-open", type: "button", id: "settings-btn", onclick: () => { closeSheet(); openSettings(); } },
      h("span", { class: "gi", "aria-hidden": "true", text: "⚙" }), h("span", null, h("b", { text: "設定" }), h("small", { text: "盤の色・駒・文字の大きさ・アプリの版（一つ前に戻す）など" }))),
    h("div", { class: "label", text: "バックアップ" }),
    h("dl", { class: "facts" },
      h("dt", { text: "状態" }), h("dd", { class: SYNC.state === "auth" || SYNC.state === "error" ? "bad-text" : "", text: stateText }),
      h("dt", { text: "最後の保存" }), h("dd", { text: SYNC.lastOk ? new Date(SYNC.lastOk).toLocaleString("ja-JP") : "まだありません" }),
      h("dt", { text: "保存先" }), h("dd", { text: c.owner ? `${c.owner}/${c.repo}（非公開）` : "未設定" }),
      h("dt", { text: "この端末" }), h("dd", { text: deviceName() }),
      h("dt", { text: "アプリ" }), h("dd", { text: `第${APP_VERSION}版` })),
    h("div", { class: "row" }, now,
      h("button", { class: "btn", type: "button", onclick: () => { closeSheet(); showSetup({ again: true }); } }, "接続設定をやり直す")),
    msg,
    h("p", { class: "hint", text: "変更は先にこの端末へ保存され、数秒後に GitHub へ送られます。Mac と iPad の変更は棋譜ごと・項目ごとにまとめるので、片方の変更が消えることはありません。" })));
}

/* ---------- setup ---------- */
function showSetup(opts = {}) {
  const old = loadConn() || {};
  const host = $("#setup"); host.hidden = false; host.textContent = "";
  document.body.classList.add("in-setup");
  const owner = h("input", { type: "text", id: "su-owner", autocomplete: "username", autocapitalize: "none", spellcheck: "false", placeholder: "例：takahirosakaberu-gif", value: old.owner || "" });
  const repo = h("input", { type: "text", id: "su-repo", autocapitalize: "none", spellcheck: "false", value: old.repo || "eques-data" });
  const token = h("input", { type: "password", id: "su-token", autocomplete: "off", autocapitalize: "none", spellcheck: "false", placeholder: old.token ? "（入力済み。変えるときだけ貼り付け）" : "github_pat_ で始まる文字列" });
  const msg = h("p", { class: "hint", "aria-live": "polite" });
  const go = h("button", { class: "btn primary", type: "submit" }, "接続する");
  const form = h("form", { class: "setup-card" },
    h("h2", { text: "Eques をはじめる" }),
    h("p", { class: "hint", text: "棋譜は、この端末と GitHub の非公開リポジトリの両方に保存されます。Mac と iPad で同じ設定をすると、どちらからでも同じ書庫が使えます。" }),
    h("label", { class: "field" }, h("span", { text: "GitHub のユーザー名" }), owner),
    h("label", { class: "field" }, h("span", { text: "データ用のリポジトリ名（非公開）" }), repo),
    h("label", { class: "field" }, h("span", { text: "鍵（fine-grained personal access token）" }), token),
    h("p", { class: "hint", text: "鍵はこの端末の中にだけ保存され、GitHub 以外へは送りません。" }),
    h("div", { class: "row" }, go, opts.again ? h("button", { class: "btn", type: "button", onclick: () => { host.hidden = true; document.body.classList.remove("in-setup"); } }, "やめる") : null),
    msg,
    h("p", { class: "credits", text: `Eques 第${APP_VERSION}版` }));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const conn = { owner: owner.value.trim(), repo: repo.value.trim(), token: token.value.trim() || old.token || "", branch: "main" };
    if (!conn.owner || !conn.repo || !conn.token) { msg.textContent = "3 つとも入れてください。"; return; }
    go.disabled = true; msg.textContent = "GitHub に確かめています…";
    try {
      const info = await gh(conn, "GET", repoPath(conn));
      if (!info.private) { msg.textContent = "このリポジトリは公開になっています。棋譜を守るため、非公開（Private）のリポジトリを指定してください。"; go.disabled = false; return; }
      if (info.permissions && info.permissions.push === false) { msg.textContent = "この鍵には書き込みの権限がありません。トークンの Contents を「Read and write」にしてください。"; go.disabled = false; return; }
      conn.branch = info.default_branch || "main";
    } catch (err) {
      go.disabled = false;
      msg.textContent = err.status === 401 ? "鍵が正しくないか、期限が切れています。" : err.status === 404 ? "リポジトリが見つかりません。名前と、鍵の対象リポジトリを確かめてください。" : err.status === 0 ? "インターネットにつながっていません。" : "接続できませんでした（" + err.message + "）。";
      return;
    }
    const changedRepo = old.owner && (old.owner !== conn.owner || old.repo !== conn.repo);
    if (changedRepo) { SYNC.head = null; SYNC.files = {}; for (const k of MEM.keys()) markDirty(k); }
    saveConn(conn);
    msg.textContent = "書庫を読み込んでいます…";
    try { await startApp(conn, { firstPull: true }); }
    catch (err) { msg.textContent = "読み込めませんでした（" + (err.message || err) + "）。"; go.disabled = false; return; }
    if (liveCounts().games === 0) { showMigrate(); return; }
    host.hidden = true; document.body.classList.remove("in-setup");
    toast("接続しました");
  });
  host.append(form);
  (old.owner ? token : owner).focus();
}
function showMigrate() {
  const host = $("#setup"); host.textContent = "";
  const msg = h("p", { class: "hint", "aria-live": "polite" });
  const file = h("input", { type: "file", id: "mig-file", accept: ".json,application/json", class: "sr" });
  const result = h("div");
  const done = () => { host.hidden = true; document.body.classList.remove("in-setup"); renderLibrary(); };
  file.addEventListener("change", async () => {
    const f = file.files && file.files[0]; if (!f) return;
    msg.textContent = "読み込んでいます…";
    let json;
    try { json = JSON.parse(await f.text()); } catch (e) { msg.textContent = "このファイルは読めませんでした。"; return; }
    try {
      const n = await importMigration(json);
      msg.textContent = `${n} 局を入れました。GitHub へ送っています…`;
      await Sync.flushNow();
      const want = json.counts || {}, got = liveCounts();
      const rows = [["棋譜", "games"], ["フォルダ", "folders"], ["タグ", "tags"], ["対局者", "players"], ["Favorite", "favorites"]];
      const ok = rows.every(([, k]) => want[k] == null || want[k] === got[k]);
      result.textContent = "";
      result.append(h("table", { class: "mig" }, h("thead", null, h("tr", null, h("th", { text: "" }), h("th", { text: "移行元" }), h("th", { text: "このアプリ" }), h("th", { text: "" }))),
        h("tbody", null, rows.map(([label, k]) => h("tr", null, h("td", { text: label }), h("td", { text: String(want[k] ?? "—") }), h("td", { text: String(got[k]) }), h("td", { text: want[k] == null || want[k] === got[k] ? "一致" : "不一致" }))))));
      msg.textContent = (ok ? "件数はすべて一致しました。" : "一致しない項目があります。画面を閉じずに、この表を Claude に見せてください。") + (SYNC.state === "ok" ? " GitHub にも保存しました。" : " GitHub への保存はこのあと自動で行います。");
      $("#mig-done").hidden = false;
    } catch (e) { msg.textContent = (e && e.message) || "移せませんでした。"; }
  });
  host.append(h("div", { class: "setup-card" },
    h("h2", { text: "今までの棋譜を移す" }),
    h("p", { class: "hint", text: "GitHub の書庫はまだ空です。Claude からもらった移行用のファイル（eques-migration.json）を選ぶと、今までの棋譜・フォルダ・タグ・設定をそのまま移します。" }),
    h("div", { class: "row" }, h("label", { class: "btn primary", for: "mig-file" }, "移行用のファイルを選ぶ"), file,
      h("button", { class: "btn", type: "button", onclick: done }, "空のまま始める")),
    msg, result,
    h("button", { class: "btn primary", type: "button", id: "mig-done", hidden: true, onclick: done }, "書庫を開く")));
}

/* ---------- start ---------- */
let started = false;
function subscribeAll() {
  LDB.doc("settings/prefs").onSnapshot(snap => {
    if (!snap.exists) return;
    const d = snap.data() || {}; const next = { ...SET_DEFAULT };
    for (const k of Object.keys(SET_DEFAULT)) if (d[k] !== undefined) next[k] = d[k];
    const orientChanged = next.orient !== SET.orient || next.names !== SET.names;
    SET = next; applySettings();
    try { localStorage.setItem("kifu-settings", JSON.stringify(SET)); } catch (e) { /* ignore */ }
    if (orientChanged && replay && D.id) replay.board.setFlip(autoFlipFor(S.games.get(D.id)));
    const v = (location.hash || "#library").slice(1);
    if (v === "library" || v === "") renderLibrary();
  });
  LDB.collection("folders").onSnapshot(snap => {
    const m = new Map();
    for (const d of snap.docs) m.set(d.id, d.data());
    S.folders = m; S.foldersSeen = true;
    if (!isVirtual(S.folder) && !m.has(S.folder)) S.folder = "all";
    replaceSelect("import-folder", "未分類（フォルダに入れない）");
    const v = (location.hash || "#library").slice(1);
    if (v === "library" || v === "") renderLibrary();
  });
  LDB.collection("games").onSnapshot(snap => {
    const m = new Map();
    for (const d of snap.docs) m.set(d.id, d.data());
    S.games = m; S.loaded = true;
    if (S.resumeId) { if (S.games.has(S.resumeId) && !S.selId) S.selId = S.resumeId; S.resumeId = null; }
    if (S.selId && !S.games.has(S.selId) && D.id === S.selId) { S.selId = null; D.id = null; }
    scheduleRender();
  });
}
async function startApp(conn, opts = {}) {
  Sync.conn = conn;
  if (!started) { started = true; S.db = LDB; S.canWrite = true; subscribeAll(); }
  renderSyncChip();
  if (opts.firstPull) { Sync.setStatus("syncing"); await Sync.pull(); SYNC.lastOk = Date.now(); Sync.setStatus(SYNC.dirty.size ? "pending" : "ok"); if (SYNC.dirty.size) Sync.schedule(500); }
  else Sync.run();
}
SYNC.listeners.add(renderSyncChip);
$("#sync-chip").addEventListener("click", openSyncSheet);

(async function boot() {
  if (!window.Chess) { notice("盤の部品を読み込めませんでした。アプリを開き直してください。", true); return; }
  try { await openLocal(); }
  catch (e) { notice("この端末に保存できません（プライベートブラウズでは使えません）。", true); return; }
  route();
  const conn = loadConn();
  if (!conn || !conn.token) { renderSyncChip(); showSetup(); return; }
  await startApp(conn);
})();

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" }).then(reg => {
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); });
  }).catch(() => {});
}
