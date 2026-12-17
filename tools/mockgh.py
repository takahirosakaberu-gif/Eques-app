"""A small in-memory imitation of the GitHub REST API parts Eques uses."""
import base64, hashlib, json, re, threading, http.server, functools, socketserver


def blob_sha(data: bytes) -> str:
    return hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest()


class MockRepo:
    def __init__(self, owner="takahirosakaberu-gif", repo="eques-data", token="github_pat_TEST", with_readme=True, private=True):
        self.owner, self.repo, self.token, self.private = owner, repo, token, private
        self.blobs, self.trees, self.commits = {}, {}, {}
        self.ref = None
        self.log = []          # (method, path, status)
        self.lock = threading.Lock()
        self.fail_next_patch = 0
        if with_readme:
            sha = self._commit({"README.md": self._blob(b"# eques-data\n")}, [], "Initial commit")
            self.ref = sha

    def _blob(self, data):
        s = blob_sha(data); self.blobs[s] = data; return s

    def _tree(self, entries):
        s = hashlib.sha1(json.dumps(sorted(entries.items())).encode()).hexdigest()
        self.trees[s] = dict(entries); return s

    def _commit(self, entries, parents, msg):
        t = self._tree(entries)
        s = hashlib.sha1((t + "".join(parents) + msg + str(len(self.commits))).encode()).hexdigest()
        self.commits[s] = {"tree": t, "parents": parents, "message": msg}
        return s

    # helpers for tests
    def files(self):
        if not self.ref: return {}
        t = self.trees[self.commits[self.ref]["tree"]]
        return {p: self.blobs[s] for p, s in t.items()}

    def json_file(self, path):
        return json.loads(self.files()[path].decode())

    def history(self):
        out, c = [], self.ref
        while c:
            out.append(self.commits[c]["message"]); ps = self.commits[c]["parents"]; c = ps[0] if ps else None
        return out

    def handle(self, method, url, headers, body):
        m = re.match(r"https://api\.github\.com(/[^?]*)(\?.*)?$", url)
        path = m.group(1)
        with self.lock:
            st, data = self._handle(method, path, headers, body)
            self.log.append((method, path, st))
            return st, data

    def _handle(self, method, path, headers, body):
        auth = headers.get("authorization", "")
        if auth != "Bearer " + self.token:
            return 401, {"message": "Bad credentials"}
        base = f"/repos/{self.owner}/{self.repo}"
        if not path.startswith(base):
            return 404, {"message": "Not Found"}
        rest = path[len(base):]
        if rest == "" and method == "GET":
            return 200, {"name": self.repo, "private": self.private, "default_branch": "main", "permissions": {"admin": True, "push": True, "pull": True}}
        if rest == "/git/ref/heads/main" and method == "GET":
            if not self.ref: return 409, {"message": "Git Repository is empty."}
            return 200, {"ref": "refs/heads/main", "object": {"sha": self.ref, "type": "commit"}}
        m = re.match(r"^/git/commits/([0-9a-f]+)$", rest)
        if m and method == "GET":
            c = self.commits.get(m.group(1))
            if not c: return 404, {"message": "Not Found"}
            return 200, {"sha": m.group(1), "tree": {"sha": c["tree"]}, "parents": [{"sha": p} for p in c["parents"]], "message": c["message"]}
        m = re.match(r"^/git/trees/([0-9a-f]+)$", rest)
        if m and method == "GET":
            t = self.trees.get(m.group(1))
            if t is None: return 404, {"message": "Not Found"}
            return 200, {"sha": m.group(1), "tree": [{"path": p, "type": "blob", "mode": "100644", "sha": s} for p, s in sorted(t.items())], "truncated": False}
        m = re.match(r"^/git/blobs/([0-9a-f]+)$", rest)
        if m and method == "GET":
            d = self.blobs.get(m.group(1))
            if d is None: return 404, {"message": "Not Found"}
            return 200, {"sha": m.group(1), "content": base64.encodebytes(d).decode(), "encoding": "base64", "size": len(d)}
        if rest == "/git/trees" and method == "POST":
            if not self.ref: return 409, {"message": "Git Repository is empty."}
            b = json.loads(body)
            entries = dict(self.trees[b["base_tree"]]) if b.get("base_tree") else {}
            for e in b["tree"]:
                entries[e["path"]] = self._blob(e["content"].encode())
            return 201, {"sha": self._tree(entries)}
        if rest == "/git/commits" and method == "POST":
            b = json.loads(body)
            t = b["tree"]; s = hashlib.sha1((t + "".join(b["parents"]) + b["message"] + str(len(self.commits))).encode()).hexdigest()
            self.commits[s] = {"tree": t, "parents": b["parents"], "message": b["message"]}
            return 201, {"sha": s}
        if rest == "/git/refs/heads/main" and method == "PATCH":
            b = json.loads(body)
            if self.fail_next_patch:
                self.fail_next_patch -= 1
                return 422, {"message": "Update is not a fast forward"}
            c = self.commits.get(b["sha"])
            if not c: return 422, {"message": "Object does not exist"}
            if not b.get("force") and self.ref not in c["parents"]:
                return 422, {"message": "Update is not a fast forward"}
            self.ref = b["sha"]
            return 200, {"ref": "refs/heads/main", "object": {"sha": self.ref}}
        m = re.match(r"^/contents/(.+)$", rest)
        if m and method == "PUT":
            b = json.loads(body)
            entries = dict(self.trees[self.commits[self.ref]["tree"]]) if self.ref else {}
            if m.group(1) in entries and "sha" not in b:
                return 422, {"message": "sha wasn't supplied"}
            entries[m.group(1)] = self._blob(base64.b64decode(b["content"]))
            self.ref = self._commit(entries, [self.ref] if self.ref else [], b["message"])
            return 201, {"commit": {"sha": self.ref}}
        return 404, {"message": "Not Found: " + method + " " + rest}


def attach(context, repo, offline_flag=None):
    """Route api.github.com requests of a Playwright (sync) context to the mock."""
    def handler(route, request):
        if offline_flag is not None and offline_flag.get("off"):
            return route.abort("internetdisconnected")
        if request.method == "OPTIONS":
            return route.fulfill(status=204, headers=cors())
        st, data = repo.handle(request.method, request.url, {k.lower(): v for k, v in request.headers.items()}, request.post_data or "")
        route.fulfill(status=st, headers={**cors(), "content-type": "application/json"}, body=json.dumps(data) if data is not None else "")
    context.route("https://api.github.com/**", handler)


def cors():
    return {"access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, accept, x-github-api-version", "access-control-allow-methods": "GET, POST, PATCH, PUT, DELETE"}


def serve(directory, port):
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
        def end_headers(self):
            self.send_header("Cache-Control", "no-cache")
            super().end_headers()
    Handler = functools.partial(Quiet, directory=directory)
    socketserver.ThreadingTCPServer.allow_reuse_address = True
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd
