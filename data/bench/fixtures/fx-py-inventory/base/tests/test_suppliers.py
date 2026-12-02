from __future__ import annotations

from app.main import App


def test_supplier_crud(app: App, token: str) -> None:
    r = app.request("POST", "/suppliers", token=token,
                    body={"name": "Acme", "contact_name": "Ana Maria Silva", "email": "ana@acme.test"})
    assert r.status == 201
    sid = r.json()["id"]
    assert r.json() == {"id": sid, "name": "Acme", "contact_name": "Ana Maria Silva", "email": "ana@acme.test"}
    r = app.request("PATCH", f"/suppliers/{sid}", token=token, body={"contact_name": "Bob Lee"})
    assert r.status == 200 and r.json()["contact_name"] == "Bob Lee"
    assert [s["name"] for s in app.request("GET", "/suppliers", token=token).json()["items"]] == ["Acme"]
    assert app.request("GET", f"/suppliers/{sid + 1}", token=token).status == 404


def test_supplier_requires_contact(app: App, token: str) -> None:
    assert app.request("POST", "/suppliers", token=token, body={"name": "Acme", "contact_name": "  "}).status == 422
