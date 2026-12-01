from google.protobuf import struct_pb2 as _struct_pb2
from msn.common.v1 import common_pb2 as _common_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class ArchitectureDiagram(_message.Message):
    __slots__ = ("key", "kind", "title", "model", "mermaid", "sources")
    KEY_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    MODEL_FIELD_NUMBER: _ClassVar[int]
    MERMAID_FIELD_NUMBER: _ClassVar[int]
    SOURCES_FIELD_NUMBER: _ClassVar[int]
    key: str
    kind: str
    title: str
    model: _struct_pb2.Struct
    mermaid: str
    sources: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, key: _Optional[str] = ..., kind: _Optional[str] = ..., title: _Optional[str] = ..., model: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., mermaid: _Optional[str] = ..., sources: _Optional[_Iterable[str]] = ...) -> None: ...

class ComponentCodeLink(_message.Message):
    __slots__ = ("component_key", "repo", "paths", "owners", "source")
    COMPONENT_KEY_FIELD_NUMBER: _ClassVar[int]
    REPO_FIELD_NUMBER: _ClassVar[int]
    PATHS_FIELD_NUMBER: _ClassVar[int]
    OWNERS_FIELD_NUMBER: _ClassVar[int]
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    component_key: str
    repo: str
    paths: _containers.RepeatedScalarFieldContainer[str]
    owners: _containers.RepeatedScalarFieldContainer[str]
    source: str
    def __init__(self, component_key: _Optional[str] = ..., repo: _Optional[str] = ..., paths: _Optional[_Iterable[str]] = ..., owners: _Optional[_Iterable[str]] = ..., source: _Optional[str] = ...) -> None: ...

class AdrOption(_message.Message):
    __slots__ = ("title", "pros", "cons")
    TITLE_FIELD_NUMBER: _ClassVar[int]
    PROS_FIELD_NUMBER: _ClassVar[int]
    CONS_FIELD_NUMBER: _ClassVar[int]
    title: str
    pros: _containers.RepeatedScalarFieldContainer[str]
    cons: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, title: _Optional[str] = ..., pros: _Optional[_Iterable[str]] = ..., cons: _Optional[_Iterable[str]] = ...) -> None: ...

class AdrDraft(_message.Message):
    __slots__ = ("title", "context", "options", "decision", "consequences", "work_item_ids")
    TITLE_FIELD_NUMBER: _ClassVar[int]
    CONTEXT_FIELD_NUMBER: _ClassVar[int]
    OPTIONS_FIELD_NUMBER: _ClassVar[int]
    DECISION_FIELD_NUMBER: _ClassVar[int]
    CONSEQUENCES_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_IDS_FIELD_NUMBER: _ClassVar[int]
    title: str
    context: str
    options: _containers.RepeatedCompositeFieldContainer[AdrOption]
    decision: str
    consequences: str
    work_item_ids: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, title: _Optional[str] = ..., context: _Optional[str] = ..., options: _Optional[_Iterable[_Union[AdrOption, _Mapping]]] = ..., decision: _Optional[str] = ..., consequences: _Optional[str] = ..., work_item_ids: _Optional[_Iterable[str]] = ...) -> None: ...

class ArchitectureDraft(_message.Message):
    __slots__ = ("diagrams", "links", "adrs", "summary", "warnings", "generator", "source_digest")
    DIAGRAMS_FIELD_NUMBER: _ClassVar[int]
    LINKS_FIELD_NUMBER: _ClassVar[int]
    ADRS_FIELD_NUMBER: _ClassVar[int]
    SUMMARY_FIELD_NUMBER: _ClassVar[int]
    WARNINGS_FIELD_NUMBER: _ClassVar[int]
    GENERATOR_FIELD_NUMBER: _ClassVar[int]
    SOURCE_DIGEST_FIELD_NUMBER: _ClassVar[int]
    diagrams: _containers.RepeatedCompositeFieldContainer[ArchitectureDiagram]
    links: _containers.RepeatedCompositeFieldContainer[ComponentCodeLink]
    adrs: _containers.RepeatedCompositeFieldContainer[AdrDraft]
    summary: str
    warnings: _containers.RepeatedScalarFieldContainer[str]
    generator: str
    source_digest: str
    def __init__(self, diagrams: _Optional[_Iterable[_Union[ArchitectureDiagram, _Mapping]]] = ..., links: _Optional[_Iterable[_Union[ComponentCodeLink, _Mapping]]] = ..., adrs: _Optional[_Iterable[_Union[AdrDraft, _Mapping]]] = ..., summary: _Optional[str] = ..., warnings: _Optional[_Iterable[str]] = ..., generator: _Optional[str] = ..., source_digest: _Optional[str] = ...) -> None: ...

class GenerateFromRepoRequest(_message.Message):
    __slots__ = ("scope", "repo", "kinds", "use_knowledge_graph")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    REPO_FIELD_NUMBER: _ClassVar[int]
    KINDS_FIELD_NUMBER: _ClassVar[int]
    USE_KNOWLEDGE_GRAPH_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    repo: str
    kinds: _containers.RepeatedScalarFieldContainer[str]
    use_knowledge_graph: bool
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., repo: _Optional[str] = ..., kinds: _Optional[_Iterable[str]] = ..., use_knowledge_graph: _Optional[bool] = ...) -> None: ...

class DraftFromSpecRequest(_message.Message):
    __slots__ = ("scope", "title", "spec_text", "work_item_id", "kinds", "context", "include_adrs")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    SPEC_TEXT_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    KINDS_FIELD_NUMBER: _ClassVar[int]
    CONTEXT_FIELD_NUMBER: _ClassVar[int]
    INCLUDE_ADRS_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    title: str
    spec_text: str
    work_item_id: str
    kinds: _containers.RepeatedScalarFieldContainer[str]
    context: _struct_pb2.Struct
    include_adrs: bool
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., title: _Optional[str] = ..., spec_text: _Optional[str] = ..., work_item_id: _Optional[str] = ..., kinds: _Optional[_Iterable[str]] = ..., context: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., include_adrs: _Optional[bool] = ...) -> None: ...
