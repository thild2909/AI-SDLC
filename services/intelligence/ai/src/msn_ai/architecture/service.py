"""Architect Agent service: repository extraction (deterministic) and spec drafting (LLM, validated)."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from ..core.llm import LLMClient
from . import mermaid
from .codelinks import CodeOwners, extractor_links, kg_links
from .drafting import draft_from_spec
from .extractors.layout import extract_containers
from .extractors.proto import load_protos, package_model
from .extractors.reader import RepoReader
from .extractors.sql import extract_erd
from .model import REPO_KINDS, ArchitectureDraft, Diagram
from .settings import ArchitectureSettings, get_arch_settings

GENERATOR_REPO = "repo-extractors@1"


class ArchitectureError(ValueError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code  # BAD_INPUT | NOT_FOUND


@dataclass
class ArchitectService:
    settings: ArchitectureSettings = field(default_factory=get_arch_settings)
    knowledge: Any = None              # msn_ai.knowledge.service.KnowledgeService (optional)
    llm: LLMClient | None = None

    def repo_root(self, repo: str) -> str:
        if not repo:
            raise ArchitectureError("BAD_INPUT", "repo is required")
        root = self.settings.repos.get(repo)
        if not root:
            raise ArchitectureError("NOT_FOUND", f"repository {repo!r} is not configured (known: {sorted(self.settings.repos)})")
        return root

    def generate_from_repo(self, *, tenant_id: str, repo: str, kinds: list[str] | None = None,
                           use_knowledge_graph: bool = True) -> ArchitectureDraft:
        if not tenant_id:
            raise ArchitectureError("BAD_INPUT", "tenant_id is required")
        want = list(dict.fromkeys(kinds or REPO_KINDS))
        bad = [k for k in want if k not in REPO_KINDS]
        if bad:
            raise ArchitectureError("BAD_INPUT", f"unsupported repo kinds {bad}; expected a subset of {list(REPO_KINDS)}")
        reader = RepoReader(self.repo_root(repo))
        diagrams: list[Diagram] = []
        warnings: list[str] = []
        summary: list[str] = []
        if "erd" in want:
            model, schema, files = extract_erd(reader)
            warnings += schema.warnings
            diagrams.append(Diagram(key="erd", kind="erd", title="Database schema (PostgreSQL migrations)", model=model,
                                    mermaid=mermaid.render("erd", model), sources=files))
            summary.append(f"{len(model.nodes)} tables, {len(model.edges)} foreign keys from {len(files)} migrations")
        protos = load_protos(reader) if ("api" in want or "c4_container" in want) else None
        if "api" in want and protos is not None:
            for pkg in protos.packages:
                model = package_model(protos, pkg)
                diagrams.append(Diagram(key=f"api-{pkg}", kind="api", title=f"API {pkg}", model=model,
                                        mermaid=mermaid.render("api", model), sources=list(model.attributes["files"])))
            summary.append(f"{len(protos.services)} gRPC services, {len(protos.messages)} messages in "
                           f"{len(protos.packages)} proto packages")
        if "c4_container" in want and protos is not None:
            model, containers = extract_containers(reader, protos)
            srcs = sorted({f"{c.path}/{m}" for c in containers for m in ("package.json", "go.mod", "Cargo.toml",
                                                                        "pyproject.toml") if reader.exists(f"{c.path}/{m}")})
            diagrams.append(Diagram(key="c4-container", kind="c4_container", title="Containers (services and apps)",
                                    model=model, mermaid=mermaid.render("c4_container", model), sources=srcs))
            summary.append(f"{len(containers)} containers, {len(model.edges)} relationships")
        owners = CodeOwners.load(reader)
        links = extractor_links(diagrams, repo, owners)
        if use_knowledge_graph:
            links += kg_links(diagrams, repo, self.knowledge, tenant_id, owners, warnings)
        return ArchitectureDraft(diagrams=diagrams, links=links, summary="; ".join(summary), warnings=warnings,
                                 generator=GENERATOR_REPO, source_digest=reader.digest())

    def draft_from_spec(self, *, tenant_id: str, title: str, spec_text: str, kinds: list[str] | None = None,
                        context: dict[str, Any] | None = None, include_adrs: bool = True,
                        work_item_id: str = "") -> ArchitectureDraft:
        if not tenant_id:
            raise ArchitectureError("BAD_INPUT", "tenant_id is required")
        if not spec_text.strip():
            raise ArchitectureError("BAD_INPUT", "spec_text is required")
        if len(spec_text) > self.settings.max_spec_chars:
            raise ArchitectureError("BAD_INPUT", f"spec_text longer than {self.settings.max_spec_chars} characters")
        try:
            return draft_from_spec(self.llm, tenant_id=tenant_id, title=title, spec_text=spec_text, kinds=kinds,
                                   context=context, include_adrs=include_adrs, work_item_id=work_item_id)
        except ValueError as exc:
            raise ArchitectureError("BAD_INPUT", str(exc)) from exc
