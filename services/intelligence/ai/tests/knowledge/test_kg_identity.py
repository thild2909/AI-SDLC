import pytest

from msn_ai.knowledge.identity import (
    IdentityError,
    compute_identity_key,
    dependency_prefix,
    normalize_http_path,
    normalize_repo,
    normalize_repo_path,
)


def test_api_endpoint_identity_collapses_framework_params() -> None:
    a = compute_identity_key("api_endpoint", {"service": "Payments", "method": "post", "path": "v1//charges/:id/"})
    b = compute_identity_key("api_endpoint", {"service": "payments ", "method": "POST", "path": "/v1/charges/{chargeId}?x=1"})
    c = compute_identity_key("api_endpoint", {"service": "payments", "method": "POST", "path": "/v1/charges/<int:id>"})
    assert a == "svc:payments|POST|/v1/charges/{}" and a == b == c
    assert compute_identity_key("api_endpoint", {"service": "s", "method": "all", "path": "/"}) == "svc:s|ANY|/"
    with pytest.raises(IdentityError):
        compute_identity_key("api_endpoint", {"service": "s", "method": "FETCH", "path": "/"})


def test_dependency_identity() -> None:
    assert compute_identity_key("dependency", {"ecosystem": "NPM", "name": "Express", "version": "4.18.2"}) == "npm:express@4.18.2"
    assert compute_identity_key("dependency", {"ecosystem": "pypi", "name": "Django_REST.framework", "version": "==3.1"}) \
        == "pypi:django-rest-framework@3.1"
    assert compute_identity_key("dependency", {"ecosystem": "go", "name": "github.com/Foo/bar", "version": "v1.2.3"}) \
        == "go:github.com/Foo/bar@v1.2.3"
    assert compute_identity_key("dependency", {"ecosystem": "npm", "name": "x"}) == "npm:x@*"
    assert dependency_prefix("npm", "Express") == "npm:express@"


def test_repo_and_module_identity() -> None:
    assert normalize_repo("https://github.com/Acme/App.git/") == "github.com/acme/app"
    assert normalize_repo("git@github.com:Acme/App.git") == "github.com/acme/app"
    assert normalize_repo_path("./src//auth/../auth/") == "src/auth"
    assert normalize_repo_path("") == "."
    assert compute_identity_key("module", {"repo": "Acme/App", "path": "/src/auth/"}) == "acme/app:src/auth"


@pytest.mark.parametrize(("kind", "attrs", "key"), [
    ("adr", {"id": "ADR-0007"}, "adr:7"),
    ("adr", {"id": "7"}, "adr:7"),
    ("table", {"datastore": "ds:postgres:main", "name": "Users"}, "ds:postgres:main|public.users"),
    ("code_change", {"repo": "acme/app", "sha": "ABC123"}, "acme/app@abc123"),
    ("release", {"name": "App", "version": "v1.2.0"}, "app@1.2.0"),
    ("glossary_term", {"term": "  Work   Item "}, "term:work item"),
    ("agent_run", {"ref": "ar_1"}, "agent_run:ar_1"),
    ("spec", {"specId": "S-1", "version": 3}, "spec:S-1@v3"),
    ("requirement", {"specId": "S-1", "acId": "AC-2"}, "req:S-1|AC-2"),
])
def test_other_kinds(kind: str, attrs: dict[str, object], key: str) -> None:
    assert compute_identity_key(kind, attrs) == key


def test_identity_errors() -> None:
    with pytest.raises(IdentityError):
        compute_identity_key("service", {"name": "  "})
    with pytest.raises(IdentityError):
        compute_identity_key("widget", {})
    assert normalize_http_path("/Users/[id]/posts/*") == "/Users/{}/posts/{}"
    assert normalize_http_path("/files/{path...}") == "/files/{}"
