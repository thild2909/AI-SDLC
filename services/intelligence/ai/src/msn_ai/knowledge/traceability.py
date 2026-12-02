"""End-to-end traceability: platform projection + the requirement → feedback chain query (docs/modules/traceability.md).

Two parts:

* `apply_projection` — records a batch PROJECTED from platform domain events (the platform's traceability projector,
  RecordExecution with `mode: "projection"`). Unlike agent execution reports, the platform is an authoritative source:
  edges default to provenance `derived`, the backlog hierarchy may use CONTAINS (project → epic → feature → story),
  and a small set of engineering kinds may be created (typed BR/FR/NFR and AC requirements, environments). State
  changes follow the closed state machines; an illegal transition keeps the node's state (the raw platform status is
  always kept in props). `retain` expires edges that no longer hold (a changed parent, a removed dependency or release
  item). Everything is an identity upsert, so replaying an event is a no-op.

* `end_to_end` — one chain for a project / epic / feature / story: requirements → stories → design → tasks → agent
  runs → commits / PRs → tests / results → releases → incidents → feedback items, with gaps flagged.
"""
from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from typing import Any

from .graph import EdgeObservation, KnowledgeGraph, NodeObservation
from .model import KgError, KgNode
from .vocabulary import AnchorRelation, EdgeRel, EdgeSource, NodeKind

#: Engineering kinds a projection may create (authoritative platform records); everything else must be evidence.
PROJECTION_ENGINEERING_KINDS = frozenset({NodeKind.REQUIREMENT, NodeKind.ENVIRONMENT})
#: Typed requirement kinds (SDLC stage 1); a requirement node without one of these is an acceptance criterion.
TYPED_REQUIREMENTS = ("business", "functional", "non_functional")
#: Risk tiers from which a story is expected to have a design artifact before it is built.
DESIGN_TIERS = frozenset({"T2", "T3", "T4"})
#: Platform work-item statuses after planning (a story there is expected to have tasks).
STARTED_STATUSES = frozenset({"in_progress", "verifying", "awaiting_approval", "releasing", "done"})


def _key(ref: Mapping[str, Any]) -> tuple[NodeKind, dict[str, Any]]:
    try:
        kind = NodeKind(str(ref.get("kind")))
    except ValueError as exc:
        raise KgError("BAD_INPUT", f"unknown node kind '{ref.get('kind')}' (closed vocabulary)") from exc
    return kind, dict(ref.get("identity") or {})


def apply_projection(kg: KnowledgeGraph, tenant_id: str, payload: Mapping[str, Any]) -> dict[str, int]:
    """Apply one projected batch: {project_id?, nodes, edges, anchors, retain}. Returns counts."""
    project = payload.get("project_id") or None
    counts = {"nodes": 0, "edges": 0, "anchors": 0, "expired": 0, "stale_states": 0}

    def allowed(kind: NodeKind) -> None:
        if kind.value not in _EVIDENCE and kind not in PROJECTION_ENGINEERING_KINDS:
            raise KgError("BAD_INPUT", f"a projection may not create {kind.value} nodes")

    def observe(kind: NodeKind, ident: Mapping[str, Any], props: Mapping[str, Any] | None = None,
                state: str | None = None) -> KgNode:
        allowed(kind)
        try:
            return kg.observe(tenant_id, NodeObservation(kind, ident, project, props, state)).node
        except KgError as exc:
            if state is None or exc.code != "BAD_INPUT" or "transition" not in str(exc):
                raise
            counts["stale_states"] += 1  # the graph keeps its state machine; the raw status stays in props
            return kg.observe(tenant_id, NodeObservation(kind, ident, project, props)).node

    def ref_node(ref: Mapping[str, Any]) -> KgNode:
        kind, ident = _key(ref)
        if "identity_key" in ref:
            n = kg.find_by_key(tenant_id, kind, str(ref["identity_key"]))
            if n is None:
                raise KgError("NOT_FOUND", f"{kind.value} {ref['identity_key']} not found")
            return n
        return kg.resolve(tenant_id, kind, ident) or observe(kind, ident)

    for nd in payload.get("nodes") or []:
        kind, ident = _key(nd)
        observe(kind, ident, dict(nd.get("props") or {}), nd.get("state") or None)
        counts["nodes"] += 1

    seen: set[tuple[str, str, str]] = set()
    for ed in payload.get("edges") or []:
        a, b = ref_node(ed["from"]), ref_node(ed["to"])
        rel = EdgeRel(str(ed["rel"]))
        kg.relate(tenant_id, EdgeObservation(a.node_id, b.node_id, rel, EdgeSource(str(ed.get("source") or "derived"))))
        seen.add((a.node_id, b.node_id, rel.value))
        counts["edges"] += 1

    for an in payload.get("anchors") or []:
        ev, kn = ref_node(an["evidence"]), ref_node(an["knowledge"])
        kg.anchor(tenant_id, ev.node_id, kn.node_id, AnchorRelation(str(an["relation"])))
        counts["anchors"] += 1

    for rt in payload.get("retain") or []:
        kind, ident = _key(rt["node"])
        n = kg.resolve(tenant_id, kind, ident)
        if n is None:
            continue
        rel = EdgeRel(str(rt["rel"]))
        out = str(rt.get("direction") or "out") == "out"
        edges = kg.edges(tenant_id, from_ids=[n.node_id] if out else None, to_ids=None if out else [n.node_id],
                         rels=[rel])
        for e in edges:
            if (e.from_id, e.to_id, e.rel.value) in seen:
                continue
            try:
                kg.unrelate(tenant_id, e.from_id, e.to_id, e.rel)
                counts["expired"] += 1
            except KgError:
                pass  # observed in this very instant: nothing to expire yet
    return counts


_EVIDENCE = frozenset({"work_item", "spec", "task", "plan", "agent_run", "tool_call", "code_change", "test_run",
                       "evidence", "finding", "unknown", "hypothesis", "approval", "release", "incident", "failure",
                       "recovery", "project", "design"})


# ====================================================================== end-to-end query
def _ref(n: KgNode) -> str:
    return str(n.props.get("ref") or n.identity_key.split(":", 1)[-1])


class _Walk:
    def __init__(self, kg: KnowledgeGraph, tenant_id: str) -> None:
        self.kg, self.t = kg, tenant_id
        self._nodes: dict[str, KgNode] = {}

    def nodes(self, ids_in: Iterable[str]) -> list[KgNode]:
        ids = list(dict.fromkeys(ids_in))
        want = [i for i in ids if i not in self._nodes]
        if want:
            for n in self.kg.store.get_nodes(self.t, want):
                self._nodes[n.node_id] = n
        return [self._nodes[i] for i in ids if i in self._nodes]

    def out(self, ids: Sequence[str], rel: EdgeRel, kind: NodeKind | None = None) -> dict[str, list[KgNode]]:
        res: dict[str, list[KgNode]] = {i: [] for i in ids}
        if not ids:
            return res
        edges = self.kg.edges(self.t, from_ids=list(ids), rels=[rel])
        targets = {n.node_id: n for n in self.nodes(e.to_id for e in edges)}
        for e in edges:
            n = targets.get(e.to_id)
            if n is not None and (kind is None or n.kind is kind) and n.valid_until is None:
                res[e.from_id].append(n)
        return res

    def into(self, ids: Sequence[str], rel: EdgeRel, kind: NodeKind | None = None) -> dict[str, list[KgNode]]:
        res: dict[str, list[KgNode]] = {i: [] for i in ids}
        if not ids:
            return res
        edges = self.kg.edges(self.t, to_ids=list(ids), rels=[rel])
        sources = {n.node_id: n for n in self.nodes(e.from_id for e in edges)}
        for e in edges:
            n = sources.get(e.from_id)
            if n is not None and (kind is None or n.kind is kind) and n.valid_until is None:
                res[e.to_id].append(n)
        return res


def _gap(code: str, severity: str, message: str, kind: str, ref: str, work_item: str | None) -> dict[str, Any]:
    g = {"code": code, "severity": severity, "message": message, "nodeKind": kind, "ref": ref}
    if work_item:
        g["workItemId"] = work_item
    return g


def end_to_end(kg: KnowledgeGraph, tenant_id: str, kind: str, identity_key: str) -> dict[str, Any]:
    """The traceability chain under a project or work item (any backlog level)."""
    root = kg.find_by_key(tenant_id, kind, identity_key)
    if root is None:
        raise KgError("NOT_FOUND", f"{kind} {identity_key} not found")
    if root.kind not in (NodeKind.PROJECT, NodeKind.WORK_ITEM):
        raise KgError("BAD_INPUT", "end-to-end traceability starts at a project or a work item")
    w = _Walk(kg, tenant_id)
    # ---- backlog hierarchy (CONTAINS, bounded: project → epic → feature → story)
    hits = kg.neighborhood(tenant_id, [root.node_id], [EdgeRel.CONTAINS], "out", 4, [NodeKind.WORK_ITEM])
    items = ([root] if root.kind is NodeKind.WORK_ITEM else []) + [h.node for h in hits]
    items = list({n.node_id: n for n in items}.values())
    ids = [n.node_id for n in items]
    parents = w.into(ids, EdgeRel.CONTAINS)
    deps = w.out(ids, EdgeRel.DEPENDS_ON, NodeKind.WORK_ITEM)
    specs = w.into(ids, EdgeRel.DERIVED_FROM, NodeKind.SPEC)
    designs = w.into(ids, EdgeRel.DERIVED_FROM, NodeKind.DESIGN)
    tasks = w.out(ids, EdgeRel.SPAWNS, NodeKind.TASK)
    item_changes = w.out(ids, EdgeRel.YIELDS, NodeKind.CODE_CHANGE)
    releases = w.out(ids, EdgeRel.SHIPPED_IN, NodeKind.RELEASE)

    task_ids = [t.node_id for ts in tasks.values() for t in ts]
    runs = w.out(task_ids, EdgeRel.SPAWNS, NodeKind.AGENT_RUN)
    task_yields = w.out(task_ids, EdgeRel.YIELDS)
    run_ids = [r.node_id for rs in runs.values() for r in rs]
    run_yields = w.out(run_ids, EdgeRel.YIELDS)
    run_failures = w.out(run_ids, EdgeRel.CAUSED, NodeKind.FAILURE)

    rel_ids = list(dict.fromkeys(r.node_id for rs in releases.values() for r in rs))
    incidents = w.into(rel_ids, EdgeRel.AFFECTS, NodeKind.INCIDENT)
    inc_ids = list(dict.fromkeys(i.node_id for xs in incidents.values() for i in xs))
    feedback = w.into(inc_ids, EdgeRel.DERIVED_FROM, NodeKind.WORK_ITEM)

    # ---- requirements: anchored to the work item (projection) or to its tasks (harness execution recorder)
    anchors = kg.store.list_anchors(tenant_id, evidence_node_ids=ids + task_ids) if ids else []
    req_nodes = {n.node_id: n for n in w.nodes(a.knowledge_node_id for a in anchors)
                 if n.kind is NodeKind.REQUIREMENT}
    req_of_item: dict[str, list[str]] = {i: [] for i in ids}
    task_owner = {t.node_id: wi for wi, ts in tasks.items() for t in ts}
    for a in anchors:
        if a.knowledge_node_id not in req_nodes:
            continue
        owner = a.evidence_node_id if a.evidence_node_id in req_of_item else task_owner.get(a.evidence_node_id)
        if owner and a.knowledge_node_id not in req_of_item[owner]:
            req_of_item[owner].append(a.knowledge_node_id)
    typed_ids = [i for i, n in req_nodes.items() if n.props.get("type") in TYPED_REQUIREMENTS]
    satisfies = w.into(typed_ids, EdgeRel.SATISFIES, NodeKind.REQUIREMENT)
    for xs in satisfies.values():
        for n in xs:
            req_nodes.setdefault(n.node_id, n)
    req_anchors = kg.store.list_anchors(tenant_id, knowledge_node_ids=list(req_nodes)) if req_nodes else []
    ev_nodes = {n.node_id: n for n in w.nodes(a.evidence_node_id for a in req_anchors)}
    tests_of: dict[str, list[dict[str, Any]]] = {i: [] for i in req_nodes}
    impl_of: dict[str, list[str]] = {i: [] for i in req_nodes}
    for a in req_anchors:
        ev = ev_nodes.get(a.evidence_node_id)
        if ev is None:
            continue
        if a.relation is AnchorRelation.TESTS:
            tests_of[a.knowledge_node_id].append({"kind": ev.kind.value, "ref": _ref(ev), "state": ev.state,
                                                  "method": ev.props.get("method")})
        elif a.relation is AnchorRelation.IMPLEMENTS and ev.kind is NodeKind.TASK:
            impl_of[a.knowledge_node_id].append(_ref(ev))

    def ac_tested(nid: str) -> bool:
        n = req_nodes[nid]
        return n.state == "satisfied" or any(t["state"] in ("passed", "completed") for t in tests_of.get(nid, []))

    gaps: list[dict[str, Any]] = []
    out_items: list[dict[str, Any]] = []
    totals = {"workItems": len(items), "stories": 0, "requirements": 0, "requirementsTested": 0, "designs": 0,
              "tasks": 0, "agentRuns": 0, "codeChanges": 0, "testRuns": 0, "testsFailed": 0, "releases": len(rel_ids),
              "incidents": len(inc_ids), "feedbackItems": 0}
    for it in items:
        wid = _ref(it)
        level = str(it.props.get("level") or "story")
        status = str(it.props.get("status") or "")
        tier = str(it.props.get("riskTier") or "")
        is_story = level == "story"
        totals["stories"] += int(is_story)
        my_gaps: list[dict[str, Any]] = []

        def flag(code: str, sev: str, msg: str, kind: str, ref: str, _wid: str = wid, _g: list[dict[str, Any]] = my_gaps) -> None:
            _g.append(_gap(code, sev, msg, kind, ref, _wid))

        # requirements (typed first, then acceptance criteria)
        reqs_out: list[dict[str, Any]] = []
        mine = [req_nodes[r] for r in req_of_item.get(it.node_id, [])]
        typed = [n for n in mine if n.props.get("type") in TYPED_REQUIREMENTS]
        acs = {n.node_id: n for n in mine if n.props.get("type") not in TYPED_REQUIREMENTS}
        for n in typed:
            for ac in satisfies.get(n.node_id, []):
                acs.setdefault(ac.node_id, ac)
        for n in typed + list(acs.values()):
            is_typed = n.props.get("type") in TYPED_REQUIREMENTS
            linked = [ac.node_id for ac in satisfies.get(n.node_id, [])] if is_typed else []
            tested = (n.state == "satisfied" or any(ac_tested(a) for a in linked)) if is_typed else ac_tested(n.node_id)
            req_id = str(n.props.get("reqId") or n.props.get("acId") or n.identity_key.rsplit("|", 1)[-1])
            reqs_out.append({
                "nodeId": n.node_id, "reqId": req_id, "specId": n.props.get("specId"),
                "type": n.props.get("type") if is_typed else "acceptance",
                "text": n.props.get("text") or n.props.get("statement") or "", "priority": n.props.get("priority"),
                "state": n.state, "acceptance": [str(req_nodes[a].props.get("acId") or "") for a in linked],
                "tests": tests_of.get(n.node_id, []), "implementedBy": sorted(set(impl_of.get(n.node_id, []))),
                "tested": tested,
            })
            totals["requirements"] += 1
            totals["requirementsTested"] += int(tested)
            if not tested:
                flag("requirement_without_test", "warning", f"requirement {req_id} has no passing test or verification",
                     "requirement", req_id)
            if is_typed and n.props.get("type") != "business" and not linked and not n.props.get("acceptanceRefs"):
                flag("requirement_without_acceptance", "info", f"requirement {req_id} is not covered by any acceptance "
                     "criterion", "requirement", req_id)
        if is_story and not reqs_out:
            flag("story_without_requirements", "warning", "story has no requirements or acceptance criteria",
                 "work_item", wid)

        # design
        des_out = [{"ref": _ref(d), "schema": d.props.get("schema"), "role": d.props.get("role"),
                    "taskId": d.props.get("taskId"), "evidenceId": d.props.get("evidenceId"),
                    "summary": d.props.get("summary"), "acceptanceRefs": d.props.get("acceptanceRefs") or []}
                   for d in designs.get(it.node_id, [])]
        totals["designs"] += len(des_out)
        if is_story and tier in DESIGN_TIERS and not des_out:
            flag("story_without_design", "warning", f"{tier} story has no design artifact (architect / designer / "
                 "database)", "work_item", wid)

        # tasks → agent runs → code / tests
        tasks_out: list[dict[str, Any]] = []
        for t in tasks.get(it.node_id, []):
            t_runs = runs.get(t.node_id, [])
            produced = task_yields.get(t.node_id, []) + [x for r in t_runs for x in run_yields.get(r.node_id, [])]
            changes = {c.node_id: c for c in produced if c.kind is NodeKind.CODE_CHANGE}
            test_runs = {x.node_id: x for x in produced if x.kind is NodeKind.TEST_RUN}
            fails = sum(len(run_failures.get(r.node_id, [])) for r in t_runs)
            role = str(t.props.get("role") or "")
            tasks_out.append({
                "taskId": _ref(t), "title": t.props.get("title") or "", "role": role, "state": t.state,
                "status": t.props.get("status"),
                "agentRuns": [{"ref": _ref(r), "state": r.state, "outcome": r.props.get("outcome")} for r in t_runs],
                "codeChanges": [{"repo": c.props.get("repo"), "sha": c.props.get("sha"), "prUrl": c.props.get("prUrl")}
                                for c in changes.values()],
                "testRuns": [{"ref": _ref(x), "method": x.props.get("method"), "state": x.state}
                             for x in test_runs.values()],
                "failures": fails,
            })
            totals["tasks"] += 1
            totals["agentRuns"] += len(t_runs)
            totals["codeChanges"] += len(changes)
            totals["testRuns"] += len(test_runs)
            for x in test_runs.values():
                if x.state == "failed":
                    totals["testsFailed"] += 1
                    flag("failing_test", "error", f"test {x.props.get('method') or ''} of task {_ref(t)} failed",
                         "test_run", _ref(x))
            if role == "developer" and t.state == "completed" and not changes:
                flag("task_without_code_change", "warning", f"developer task {_ref(t)} completed without a recorded "
                     "commit", "task", _ref(t))
        if is_story and status in STARTED_STATUSES and not tasks_out:
            flag("story_without_tasks", "warning", f"story is {status} but no task is recorded", "work_item", wid)
        merged = [{"repo": c.props.get("repo"), "sha": c.props.get("sha"), "prUrl": c.props.get("prUrl"),
                   "prNumber": c.props.get("prNumber"), "state": c.state} for c in item_changes.get(it.node_id, [])]
        totals["codeChanges"] += len(merged)

        # releases → incidents → feedback
        rel_out: list[dict[str, Any]] = []
        for r in releases.get(it.node_id, []):
            incs = []
            for inc in incidents.get(r.node_id, []):
                fb = [{"workItemId": _ref(f), "title": f.props.get("title") or "", "status": f.props.get("status"),
                       "state": f.state} for f in feedback.get(inc.node_id, [])]
                incs.append({"incidentId": _ref(inc), "title": inc.props.get("title") or "",
                             "severity": inc.props.get("severity"), "state": inc.state,
                             "status": inc.props.get("status"), "environment": inc.props.get("environment"),
                             "feedback": fb})
                if inc.state != "resolved" and not fb:
                    flag("incident_without_feedback", "warning", f"incident {_ref(inc)} is unresolved and has no "
                         "follow-up work item", "incident", _ref(inc))
            rel_out.append({"releaseId": r.props.get("releaseId") or _ref(r), "version": r.props.get("version"),
                            "title": r.props.get("title") or "", "state": r.state, "status": r.props.get("status"),
                            "environment": r.props.get("environment"), "nodeId": r.node_id, "incidents": incs})
        if is_story and status == "done" and not rel_out:
            flag("done_without_release", "info", "story is done but not shipped in any release", "work_item", wid)
        if level in ("epic", "feature") and not w.out([it.node_id], EdgeRel.CONTAINS, NodeKind.WORK_ITEM)[it.node_id]:
            flag("container_without_children", "info", f"{level} has no child items", "work_item", wid)

        par = [p for p in parents.get(it.node_id, []) if p.kind is NodeKind.WORK_ITEM]
        out_items.append({
            "workItemId": wid, "nodeId": it.node_id, "title": it.props.get("title") or "", "level": level,
            "kind": it.props.get("kind"), "status": status, "state": it.state, "riskTier": tier or None,
            "parentId": _ref(par[0]) if par else None, "dependsOn": [_ref(d) for d in deps.get(it.node_id, [])],
            "requirements": reqs_out, "specs": [{"specId": s.props.get("specId"), "version": s.props.get("version")}
                                                for s in specs.get(it.node_id, [])],
            "designs": des_out, "tasks": tasks_out, "codeChanges": merged, "releases": rel_out, "gaps": my_gaps,
        })
        gaps.extend(my_gaps)
    totals["feedbackItems"] = len({f.node_id for xs in feedback.values() for f in xs})
    order = {"epic": 0, "feature": 1, "story": 2}
    out_items.sort(key=lambda x: (order.get(x["level"], 3), x["title"], x["workItemId"]))
    return {
        "root": {"kind": root.kind.value, "ref": _ref(root), "nodeId": root.node_id,
                 "title": root.props.get("title") or root.props.get("name") or "",
                 "level": root.props.get("level") if root.kind is NodeKind.WORK_ITEM else None},
        "projectId": root.project_id, "items": out_items, "gaps": gaps,
        "summary": {**totals, "gaps": len(gaps),
                    "gapsBySeverity": {s: sum(1 for g in gaps if g["severity"] == s) for s in ("error", "warning", "info")},
                    "requirementCoverage": (round(totals["requirementsTested"] / totals["requirements"], 3)
                                            if totals["requirements"] else None)},
    }


def is_projection(payload: Mapping[str, Any]) -> bool:
    return str(payload.get("mode") or "") == "projection"


__all__ = ["DESIGN_TIERS", "PROJECTION_ENGINEERING_KINDS", "TYPED_REQUIREMENTS", "apply_projection", "end_to_end",
           "is_projection"]
