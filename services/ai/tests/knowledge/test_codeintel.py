"""Tree-sitter indexer on fixture repos (TS / PHP / Python / Go)."""
from __future__ import annotations

from pathlib import Path

import pytest

from msn_ai.knowledge.codeintel import (
    CodeIndex,
    LocalFs,
    MemoryFs,
    generate_project_map,
    index_repository,
    ingest_index,
)
from msn_ai.knowledge.codeintel.ignore import IgnoreMatcher
from msn_ai.knowledge.codeintel.manifests import parse_go_mod, parse_package_lock, parse_toml_lock, pinned_version
from msn_ai.knowledge.codeintel.parsers import parse_source
from msn_ai.knowledge.graph import KnowledgeGraph
from msn_ai.knowledge.memory_store import InMemoryKgStore
from msn_ai.knowledge.vocabulary import NodeKind

FX = Path(__file__).parent / "fixtures"


def ts() -> tuple:  # type: ignore[type-arg]
    r = index_repository(LocalFs(FX / "ts-app"), "github.com/acme/ts-app")
    return r, CodeIndex(r)


class TestTypeScript:
    def test_ignore_rules(self) -> None:
        r, _ = ts()
        assert [f.path for f in r.files] == [
            ".gitignore", "keep.log", "package.json", "pnpm-lock.yaml", "src/auth/jwt.ts", "src/index.ts",
            "src/legacy.js", "src/routes/admin.controller.ts", "src/routes/users.ts"]

    def test_symbols_ignore_comment_string_template_regex_lookalikes(self) -> None:
        r, idx = ts()
        jwt = next(f for f in r.files if f.path == "src/auth/jwt.ts")
        assert [f"{s.kind}:{s.qualified_name}:{s.exported}" for s in jwt.symbols] == [
            "variable:TEMPLATE:False", "variable:RE:False", "interface:Claims:True", "type:Role:True",
            "function:signToken:True", "class:TokenService:True", "method:TokenService.verify:True",
            "method:TokenService.secret:False", "function:isAdmin:True", "enum:Scope:True"]
        for ghost in ("commentedOut", "AlsoCommented", "fakeInTemplate", "notReal"):
            assert not idx.symbol_exists(ghost)
        assert idx.symbol_exists("TokenService.verify")
        assert idx.symbol_exists("verify", kinds=["method"])
        assert not idx.symbol_exists("secret", exported_only=True)
        legacy = next(f for f in r.files if f.path == "src/legacy.js")
        assert {s.name for s in legacy.symbols if s.exported} == {"helper", "other"}

    def test_imports_resolution_and_module_graph(self) -> None:
        r, idx = ts()
        index = next(f for f in r.files if f.path == "src/index.ts")
        assert [(i.ref.specifier, i.target.kind, i.target.path or i.target.package or i.target.name)
                for i in index.imports] == [
            ("express", "external", "express"), ("./routes/users.js", "internal", "src/routes/users.ts"),
            ("./auth/jwt.js", "internal", "src/auth/jwt.ts"), ("node:path", "builtin", "path")]
        assert idx.module_graph()[1] == [("src", "src/auth", 1), ("src", "src/routes", 1), ("src/routes", "src/auth", 1)]
        assert idx.dependents_of_module("src/auth", 2) == [("src", 1), ("src/routes", 1)]
        assert next(m for m in r.modules if m.path == "src/auth").external_packages == ["npm:jsonwebtoken"]
        legacy = next(f for f in r.files if f.path == "src/legacy.js")
        assert [(i.ref.kind, i.target.kind) for i in legacy.imports] == [("require", "builtin"), ("require", "builtin")]

    def test_manifest_lockfile_versions(self) -> None:
        r, idx = ts()
        c = r.components[0]
        assert (c.dir, c.name, c.version, c.engines) == (".", "ts-app", "1.2.0", {"node": ">=22"})
        assert [f"{d.name}@{d.version}:{d.scope}" for d in c.dependencies] == [
            "express@4.18.2:prod", "jsonwebtoken@9.0.2:prod", "vitest@3.2.4:dev"]
        assert idx.lockfile_version("jsonwebtoken") == "9.0.2"
        assert idx.lockfile_version("vitest") == "3.2.4"
        assert idx.lockfile_version("left-pad") is None
        assert idx.package_declared("express") == (True, "4.18.2")

    def test_endpoints_express_and_nestjs(self) -> None:
        r, _ = ts()
        assert [f"{e.service} {e.route.method} {e.route.normalized_path} {e.file}:{e.route.line} {e.route.framework}"
                for e in r.endpoints] == [
            "ts-app POST /admin src/routes/admin.controller.ts:9 nestjs",
            "ts-app GET /admin/stats/{} src/routes/admin.controller.ts:6 nestjs",
            "ts-app GET /health src/index.ts:10 express",
            "ts-app POST /login src/index.ts:11 express",
            "ts-app POST /users src/routes/users.ts:9 express",
            "ts-app GET /users/{} src/routes/users.ts:8 express",
        ]
        assert next(e for e in r.endpoints if e.route.path == "/users/:id").route.handler == "getUser"

    def test_deterministic_and_incremental(self) -> None:
        r, _ = ts()
        again = index_repository(LocalFs(FX / "ts-app"), "github.com/acme/ts-app", previous=r)
        assert again.digest == r.digest
        assert (again.stats.parsed, again.stats.reused) == (0, 5)
        assert again.to_json() == r.to_json()

    def test_project_map(self) -> None:
        r, _ = ts()
        m = generate_project_map(r)
        assert m.startswith("# ts-app\n") and "## Modules" in m
        assert "- [src/auth](src/auth/): 1 files (typescript); exports Claims, Role, Scope, TokenService, isAdmin, signToken" in m
        assert "- [GET /users/:id](src/routes/users.ts#L8): express → getUser" in m
        assert "- npm:jsonwebtoken@9.0.2" in m
        assert generate_project_map(r) == m

    def test_symbol_snippets(self) -> None:
        r, idx = ts()
        snips = idx.snippets(LocalFs(FX / "ts-app"), symbols=["TokenService.verify"], paths=["src/auth/jwt.ts"],
                             whole_file_max_lines=10)
        assert (snips[0].path, snips[0].symbol, snips[0].start_line, snips[0].end_line) == (
            "src/auth/jwt.ts", "TokenService.verify", 23, 25)
        assert "jwt.verify(token, this.key)" in snips[0].text
        assert snips[1].symbol == "<outline>" and "export class TokenService {" in snips[1].text


class TestLaravel:
    def test_psr4_vendor_composer_lock(self) -> None:
        r = index_repository(LocalFs(FX / "php-app"), "acme/shop")
        idx = CodeIndex(r)
        assert not any(f.path.startswith("vendor/") for f in r.files)
        ctrl = next(f for f in r.files if f.path.endswith("UserController.php"))
        assert [(i.ref.specifier, i.target.kind) for i in ctrl.imports] == [
            ("App\\Models\\User", "internal"), ("Illuminate\\Http\\JsonResponse", "external"),
            ("Illuminate\\Http\\Request", "external")]
        assert idx.symbol_exists("App\\Models\\User::orders") and idx.symbol_exists("User")
        assert not idx.symbol_exists("NotAClass") and not idx.symbol_exists("fake")
        assert idx.symbol_exists("money_format_cents", kinds=["function"])
        assert idx.lockfile_version("laravel/framework") == "11.9.2"
        assert r.components[0].engines == {"php": "^8.2", "ext-json": "*"}
        assert [f"{d.name}@{d.version}" for d in r.components[0].dependencies] == [
            "guzzlehttp/guzzle@7.8.1", "laravel/framework@11.9.2", "phpunit/phpunit@11.2.0"]

    def test_routes_api_prefix_group_apiresource(self) -> None:
        r = index_repository(LocalFs(FX / "php-app"), "acme/shop")
        assert [f"{e.route.method} {e.route.path}" for e in r.endpoints] == [
            "POST /api/admin/users/{id}/ban",
            "GET /api/orders", "POST /api/orders", "DELETE /api/orders/{id}", "GET /api/orders/{id}",
            "PATCH /api/orders/{id}", "PUT /api/orders/{id}", "GET /api/users", "GET /api/users/{id}"]
        assert next(e for e in r.endpoints if e.route.path == "/api/users").route.handler == "UserController@index"
        assert all(e.service == "acme/shop" for e in r.endpoints)


class TestPython:
    def test_symbols_imports_pycache_skipped(self) -> None:
        r = index_repository(LocalFs(FX / "py-app"), "acme/py-app")
        idx = CodeIndex(r)
        assert not any("__pycache__" in f.path for f in r.files)
        assert idx.symbol_exists("ItemService.list") and not idx.symbol_exists("fake_in_docstring")
        gs = idx.find_symbols("get_session")[0].symbol
        assert (gs.line, gs.end_line) == (7, 11)
        assert idx.find_symbols("_Internal")[0].symbol.exported is False
        assert idx.module_graph()[1] == [("app", "app/db", 1), ("app", "app/routers", 1), ("app/routers", "app/db", 1)]
        session = next(f for f in r.files if f.path == "app/db/session.py")
        assert [(i.target.kind, i.target.name or i.target.package) for i in session.imports] == [
            ("builtin", "os"), ("builtin", "sys"), ("external", "sqlalchemy")]

    def test_pyproject_and_requirements_component(self) -> None:
        r = index_repository(LocalFs(FX / "py-app"), "acme/py-app")
        c = r.components[0]
        assert c.name == "py-app" and c.manifests == ["pyproject.toml", "requirements.txt"]
        assert [f"{d.name}:{d.range}:{d.version or '-'}" for d in c.dependencies] == [
            "fastapi:>=0.110:-", "fastapi:==0.111.0:0.111.0", "pydantic:>=2:-", "pytest:==8.2.0:8.2.0",
            "SQLAlchemy:==2.0.30:2.0.30", "uvicorn:==0.30.1:0.30.1"]
        assert CodeIndex(r).lockfile_version("SQLAlchemy", "pypi") == "2.0.30"

    def test_fastapi_routes(self) -> None:
        r = index_repository(LocalFs(FX / "py-app"), "acme/py-app")
        assert [f"{e.route.method} {e.route.normalized_path} {e.route.handler}" for e in r.endpoints] == [
            "GET /health health", "POST /items create_item", "GET /items/{} read_item"]


class TestGo:
    def test_go_module_symbols_routes(self) -> None:
        r = index_repository(LocalFs(FX / "go-app"), "example.com/svc")
        idx = CodeIndex(r)
        assert idx.symbol_exists("db.Open") and idx.symbol_exists("DB.Ping") and not idx.symbol_exists("Fake")
        assert idx.find_symbols("Ping")[0].symbol.parent == "DB"
        assert idx.module_graph()[1] == [(".", "api", 1), ("api", "internal/db", 1)]
        assert idx.lockfile_version("github.com/gin-gonic/gin", "go") == "v1.10.0"
        assert [f"{e.route.method} {e.route.path} {e.route.framework}" for e in r.endpoints] == [
            "ANY /healthz nethttp", "POST /items/{id} nethttp", "GET /v1/users/:id gin"]
        assert r.components[0].engines == {"go": "1.22"}


def test_java_spring_routes_and_symbols() -> None:
    src = b"""package com.acme;
import java.util.List;
@RestController
@RequestMapping("/api")
public class UserController {
  @GetMapping("/users/{id}") public User get(long id) { return null; }
  @RequestMapping(value = "/users", method = RequestMethod.POST) public void create() {}
  private void hidden() {}
}"""
    p = parse_source(src, "java", "UserController.java")
    assert [f"{r.method} {r.path}" for r in p.routes] == ["GET /api/users/{id}", "POST /api/users"]
    assert [(s.qualified_name, s.exported) for s in p.symbols] == [
        ("com.acme.UserController", True), ("com.acme.UserController.get", True),
        ("com.acme.UserController.create", True), ("com.acme.UserController.hidden", False)]


def test_js_route_variants() -> None:
    src = b"""
const fastify = require('fastify')();
fastify.route({ method: ['GET', 'HEAD'], url: '/items/:id', handler: getItem });
fastify.register(adminRoutes, { prefix: '/admin' });
adminRoutes.post('/ban', ban);
router.route('/books').get(list).post(create);
// app.get('/commented', x)
axios.get('/not-a-route');
const s = "app.get('/in-string', x)";
"""
    p = parse_source(src, "javascript")
    assert sorted(f"{r.method} {r.path}" for r in p.routes) == [
        "GET /books", "GET /items/:id", "HEAD /items/:id", "POST /admin/ban", "POST /books"]


def test_ingest_into_kg_idempotent_and_expires_removed() -> None:
    from datetime import UTC, datetime

    t = {"now": datetime(2026, 3, 1, tzinfo=UTC)}
    kg = KnowledgeGraph(InMemoryKgStore(), clock=lambda: t["now"])
    base = FX / "ts-app"
    files = {p: (base / p).read_text(encoding="utf-8") for p in
             ("package.json", "pnpm-lock.yaml", "src/index.ts", "src/routes/users.ts", "src/auth/jwt.ts")}
    r1 = index_repository(MemoryFs(files), "github.com/acme/ts-app")
    s1 = ingest_index(kg, "t1", r1, project_id="p1")
    assert s1.created == 1 + 1 + 4 + 3 + 4
    again = ingest_index(kg, "t1", r1, project_id="p1")
    assert again.created == 0 and again.expired_nodes + again.expired_edges == 0
    auth = s1.modules["src/auth"]
    assert {h.node.identity_key for h in kg.impact("t1", auth, kinds=[NodeKind.API_ENDPOINT])} == {
        "svc:ts-app|GET|/users/{}", "svc:ts-app|POST|/users", "svc:ts-app|GET|/health", "svc:ts-app|POST|/login"}
    up = kg.upgrade_impact("t1", "npm", "jsonwebtoken")
    assert [(v.dependency.identity_key, sorted(u.kind.value for u in v.users)) for v in up.versions] == [
        ("npm:jsonwebtoken@9.0.2", ["component", "module"])]

    from datetime import timedelta
    t0 = (t["now"] + timedelta(seconds=59)).isoformat()
    t["now"] = t["now"] + timedelta(seconds=60)
    files2 = dict(files)
    del files2["src/routes/users.ts"]
    files2["pnpm-lock.yaml"] = files["pnpm-lock.yaml"].replace("version: 9.0.2", "version: 9.1.0")
    files2["src/index.ts"] = files["src/index.ts"].replace("import usersRouter from './routes/users.js';", "")
    r2 = index_repository(MemoryFs(files2), "github.com/acme/ts-app", previous=r1)
    assert r2.stats.reused == 1
    s2 = ingest_index(kg, "t1", r2, project_id="p1")
    assert s2.expired_nodes == 3 and s2.expired_edges > 0
    now = kg.upgrade_impact("t1", "npm", "jsonwebtoken")
    assert [(v.dependency.identity_key, len(v.users)) for v in now.versions] == [
        ("npm:jsonwebtoken@9.0.2", 0), ("npm:jsonwebtoken@9.1.0", 2)]
    then = kg.upgrade_impact("t1", "npm", "jsonwebtoken", as_of=t0)
    assert [(v.dependency.identity_key, len(v.users)) for v in then.versions] == [("npm:jsonwebtoken@9.0.2", 2)]
    assert [n.identity_key for n in kg.find("t1", kinds=[NodeKind.API_ENDPOINT])] == [
        "svc:ts-app|GET|/health", "svc:ts-app|POST|/login"]


def test_gitignore_semantics() -> None:
    m = IgnoreMatcher(())
    m.add("", "*.log\n!keep.log\nbuild/\n/root.txt\ndocs/**/*.tmp\n")
    assert m.ignores("a/x.log", False) and not m.ignores("keep.log", False)
    assert m.ignores("build", True) and m.ignores("build/a.js", False) and not m.ignores("build", False)
    assert m.ignores("root.txt", False) and not m.ignores("sub/root.txt", False)
    assert m.ignores("docs/a/b/c.tmp", False) and not m.ignores("src/c.tmp", False)


def test_manifest_parsers_misc() -> None:
    assert pinned_version("==1.2.3") == "1.2.3" and pinned_version("^1.2") is None
    gm = parse_go_mod("go.mod", "module x.y/z\n\ngo 1.22\nrequire a.b/c v1.0.0\n")
    assert [(d.name, d.range) for d in gm.dependencies] == [("a.b/c", "v1.0.0")]
    pl = parse_package_lock("package-lock.json", '{"packages": {"": {"dependencies": {"a": "^1"}},'
                                                  ' "node_modules/a": {"version": "1.2.0"},'
                                                  ' "node_modules/b/node_modules/a": {"version": "0.9.0"}}}')
    assert pl is not None and pl.direct == {"a": "1.2.0"} and pl.packages["a"] == ["0.9.0", "1.2.0"]
    ul = parse_toml_lock("uv.lock", '[[package]]\nname = "httpx"\nversion = "0.28.1"\n', "uv.lock")
    assert ul is not None and ul.direct == {"httpx": "0.28.1"}


@pytest.mark.parametrize("lang", ["typescript", "python", "php", "go", "java", "javascript", "tsx"])
def test_grammars_available(lang: str) -> None:
    from msn_ai.knowledge.codeintel.parsers import ts_language
    assert ts_language(lang) is not None
