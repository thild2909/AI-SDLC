"""Document ingestion into the knowledge plane (docs/modules/knowledge.md; knowledge.sources + knowledge.chunks).

Pipeline: bytes → extract (no extra dependencies) → heading-aware chunks (~400–600 tokens, ~60 overlap, heading path
kept) → safety scan (flagged chunks are KEPT: they are data, never instructions; retrieval frames them untrusted) →
embed (memory-plane `Embedder`, dimension 256 = vector(256)) → persist source + chunks (pgvector + `simple` tsvector
over the shared memory tokenizer stream, so lexical matching behaves like the memory store).

Extractors: text / markdown / csv / html (tags stripped, headings kept) / json (flattened `path: value` lines) / docx
(zipfile + word/document.xml, headings from pStyle) / pdf (`pypdf` when importable, else the stdlib "pdf-basic"
fallback: FlateDecode streams inflated with zlib, text from Tj / TJ / ' / " operators). An extraction that yields no
text marks the source `failed` with an error — never an empty "indexed" source.

The platform owns the S3 blob upload; this module only records the original bytes' sha256 (`blob_sha256`, also the
`content_hash`). Re-ingesting identical bytes for the same source is a no-op; new bytes → version + 1 and the old
chunks are replaced atomically.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import logging
import re
import threading
import zipfile
import zlib
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from html.parser import HTMLParser
from typing import Any, Literal, Protocol
from xml.etree import ElementTree as ET

from pydantic import BaseModel, ConfigDict, Field

from msn_ai.core.safety import scan
from msn_ai.memory.text import tokenize

from .domains import KnowledgeBase, SdlcDomain
from .items import KnowledgeError, PgStore

log = logging.getLogger(__name__)

MAX_BYTES = 10 * 1024 * 1024
TARGET_TOKENS = 500
MAX_TOKENS = 600
MIN_TOKENS = 120
OVERLAP_TOKENS = 60
EMBED_DIM = 256
_MAX_XML = 50 * 1024 * 1024
SourceKind = Literal["document", "attachment", "url", "note"]
SourceStatus = Literal["pending", "extracted", "indexed", "failed", "retired"]


def estimate_tokens(text: str) -> int:
    """chars/4 (context.tokens.HeuristicEstimator default) — deterministic, no tokenizer download."""
    from msn_ai.context.tokens import DEFAULT_HEURISTIC

    return DEFAULT_HEURISTIC.estimate(text)


# ================================================================ extraction
@dataclass
class Section:
    heading_path: tuple[str, ...]
    text: str


@dataclass
class Extracted:
    extractor: str
    sections: list[Section] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    @property
    def text(self) -> str:
        return "\n\n".join(s.text for s in self.sections if s.text.strip())


def _decode(data: bytes) -> str:
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16", "replace")
    return data.decode("utf-8-sig", "replace")


def _norm_ws(s: str) -> str:
    s = s.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    s = re.sub(r"[ \t\f\v]+", " ", s)
    return re.sub(r"\n{3,}", "\n\n", s).strip()


def _headed(lines: Iterable[tuple[int | None, str]]) -> list[Section]:
    """(heading level or None, text) lines → sections keyed by the heading path."""
    path: list[tuple[int, str]] = []
    out: list[Section] = []
    buf: list[str] = []

    def flush() -> None:
        body = _norm_ws("\n".join(buf))
        if body:
            out.append(Section(tuple(h for _, h in path), body))
        buf.clear()

    for level, text in lines:
        if level is None:
            buf.append(text)
            continue
        flush()
        while path and path[-1][0] >= level:
            path.pop()
        path.append((level, text.strip()[:200]))
    flush()
    if not out and path:  # headings only
        out.append(Section(tuple(h for _, h in path), " / ".join(h for _, h in path)))
    return out


_MD_HEAD = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")


def extract_markdown(data: bytes) -> Extracted:
    lines: list[tuple[int | None, str]] = []
    fence = False
    for ln in _decode(data).splitlines():
        if ln.lstrip().startswith(("```", "~~~")):
            fence = not fence
        m = None if fence else _MD_HEAD.match(ln)
        lines.append((len(m.group(1)), m.group(2)) if m else (None, ln))
    return Extracted("markdown", _headed(lines))


def extract_text(data: bytes) -> Extracted:
    t = _norm_ws(_decode(data))
    return Extracted("text", [Section((), t)] if t else [])


def extract_csv(data: bytes) -> Extracted:
    text = _decode(data)
    try:
        dialect: Any = csv.Sniffer().sniff(text[:4096], delimiters=",;\t|")
    except csv.Error:
        dialect = csv.excel
    rows = list(csv.reader(io.StringIO(text), dialect))
    if not rows:
        return Extracted("csv")
    header, body = rows[0], rows[1:]
    lines = [" | ".join(header)]
    for r in body:
        cells = [f"{h}: {v}" for h, v in zip(header, r, strict=False) if v.strip()] if header else r
        lines.append("; ".join(cells))
    t = _norm_ws("\n".join(lines))
    return Extracted("csv", [Section((), t)] if t else [])


class _Html(HTMLParser):
    _SKIP = frozenset({"script", "style", "noscript", "template", "svg", "head"})
    _BLOCK = frozenset({"p", "div", "li", "tr", "br", "section", "article", "table", "ul", "ol", "pre", "blockquote",
                        "dd", "dt", "header", "footer", "nav", "main"})

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.lines: list[tuple[int | None, str]] = []
        self._buf: list[str] = []
        self._skip = 0
        self._heading: int | None = None

    def _flush(self) -> None:
        t = re.sub(r"\s+", " ", "".join(self._buf)).strip()
        self._buf.clear()
        if t:
            self.lines.append((self._heading, t))

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in self._SKIP:
            self._skip += 1
        elif re.fullmatch(r"h[1-6]", tag):
            self._flush()
            self._heading = int(tag[1])
        elif tag in self._BLOCK:
            self._flush()
        elif tag in ("td", "th"):
            self._buf.append(" | ")

    def handle_endtag(self, tag: str) -> None:
        if tag in self._SKIP:
            self._skip = max(0, self._skip - 1)
        elif re.fullmatch(r"h[1-6]", tag):
            self._flush()
            self._heading = None
        elif tag in self._BLOCK:
            self._flush()

    def handle_data(self, data: str) -> None:
        if not self._skip:
            self._buf.append(data)

    def close(self) -> None:
        super().close()
        self._flush()


def extract_html(data: bytes) -> Extracted:
    p = _Html()
    p.feed(_decode(data))
    p.close()
    return Extracted("html", _headed(p.lines))


def _flatten(v: Any, path: str, out: list[str], limit: int = 50_000) -> None:
    if len(out) >= limit:
        return
    if isinstance(v, dict):
        for k, x in v.items():
            _flatten(x, f"{path}.{k}" if path else str(k), out, limit)
    elif isinstance(v, list):
        for i, x in enumerate(v):
            _flatten(x, f"{path}[{i}]", out, limit)
    elif v is not None and v != "":
        out.append(f"{path or '$'}: {v}")


def extract_json(data: bytes) -> Extracted:
    try:
        doc = json.loads(_decode(data))
    except ValueError as exc:
        ex = extract_text(data)
        ex.extractor = "json-as-text"
        ex.warnings.append(f"invalid JSON ({exc}); indexed as text")
        return ex
    lines: list[str] = []
    _flatten(doc, "", lines)
    t = "\n".join(lines).strip()
    return Extracted("json", [Section((), t)] if t else [])


_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def _docx_level(p: ET.Element) -> int | None:
    st = p.find(f"{_W}pPr/{_W}pStyle")
    val = (st.get(f"{_W}val") or "") if st is not None else ""
    if val.lower() == "title":
        return 1
    m = re.fullmatch(r"(?i)heading\s*([1-9])", val)
    if m:
        return int(m.group(1))
    lvl = p.find(f"{_W}pPr/{_W}outlineLvl")
    if lvl is not None and (lvl.get(f"{_W}val") or "").isdigit():
        return int(lvl.get(f"{_W}val") or "0") + 1
    return None


def _docx_text(el: ET.Element) -> str:
    parts: list[str] = []
    for n in el.iter():
        if n.tag == f"{_W}t" and n.text:
            parts.append(n.text)
        elif n.tag == f"{_W}tab":
            parts.append("\t")
        elif n.tag in (f"{_W}br", f"{_W}cr"):
            parts.append("\n")
    return "".join(parts)


def extract_docx(data: bytes) -> Extracted:
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
        info = zf.getinfo("word/document.xml")
    except (zipfile.BadZipFile, KeyError) as exc:
        raise ValueError(f"not a DOCX file: {exc}") from None
    if info.file_size > _MAX_XML:
        raise ValueError("word/document.xml is too large")
    xml = zf.read(info)
    if b"<!DOCTYPE" in xml[:4096] or b"<!ENTITY" in xml:
        raise ValueError("DOCX document.xml with a DTD/entities is rejected")
    root = ET.fromstring(xml)
    body = root.find(f"{_W}body")
    lines: list[tuple[int | None, str]] = []
    for el in list(body) if body is not None else []:
        if el.tag == f"{_W}p":
            t = _docx_text(el)
            if t.strip():
                lines.append((_docx_level(el), t))
        elif el.tag == f"{_W}tbl":
            for tr in el.iter(f"{_W}tr"):
                cells = [_docx_text(tc).strip() for tc in tr.iter(f"{_W}tc")]
                if any(cells):
                    lines.append((None, " | ".join(cells)))
    return Extracted("docx", _headed(lines))


# ---- PDF
_PDF_STREAM = re.compile(rb"<<(.{0,2000}?)>>\s*stream\r?\n", re.DOTALL)
_PDF_ESC = {"n": "\n", "r": "\r", "t": "\t", "b": "\b", "f": "\f", "(": "(", ")": ")", "\\": "\\"}
_PDF_TOKEN = re.compile(
    rb"\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\)"   # literal string (one level of nested parens)
    rb"|<[0-9A-Fa-f\s]*>"                          # hex string
    rb"|\[|\]"
    rb"|-?\d*\.?\d+"
    rb"|/[^\s/\[\]()<>]+"
    rb"|[A-Za-z'\"*]+", re.DOTALL)


def _pdf_literal(raw: bytes) -> str:
    s = raw[1:-1].decode("latin-1")
    out: list[str] = []
    i = 0
    while i < len(s):
        c = s[i]
        if c != "\\":
            out.append(c)
            i += 1
            continue
        i += 1
        if i >= len(s):
            break
        n = s[i]
        if n in _PDF_ESC:
            out.append(_PDF_ESC[n])
            i += 1
        elif n in "01234567":
            j = i
            while j < len(s) and j - i < 3 and s[j] in "01234567":
                j += 1
            out.append(chr(int(s[i:j], 8) & 0xFF))
            i = j
        elif n in "\r\n":  # line continuation
            i += 2 if s[i:i + 2] == "\r\n" else 1
        else:
            out.append(n)
            i += 1
    return "".join(out)


def _pdf_hex(raw: bytes) -> str:
    h = re.sub(rb"\s", b"", raw[1:-1])
    if len(h) % 2:
        h += b"0"
    try:
        b = bytes.fromhex(h.decode("ascii"))
    except ValueError:
        return ""
    if b.startswith(b"\xfe\xff"):
        return b[2:].decode("utf-16-be", "replace")
    if len(b) >= 2 and all(b[k] == 0 for k in range(0, len(b) - 1, 2)):  # 2-byte CIDs of a Latin font
        return b.decode("utf-16-be", "replace")
    return b.decode("latin-1")


def _pdf_content_text(stream: bytes) -> str:
    out: list[str] = []
    stack: list[Any] = []
    in_array: list[Any] | None = None
    for m in _PDF_TOKEN.finditer(stream):
        tok = m.group(0)
        if tok == b"[":
            in_array = []
            continue
        if tok == b"]":
            stack.append(in_array or [])
            in_array = None
            continue
        if tok.startswith(b"("):
            val: Any = _pdf_literal(tok)
        elif tok.startswith(b"<"):
            val = _pdf_hex(tok)
        elif re.fullmatch(rb"-?\d*\.?\d+", tok):
            val = float(tok)
        elif tok.startswith(b"/"):
            val = None
        else:  # operator
            op = tok.decode("latin-1")
            if op == "Tj" and stack and isinstance(stack[-1], str):
                out.append(stack[-1])
            elif op == "TJ" and stack and isinstance(stack[-1], list):
                for x in stack[-1]:
                    if isinstance(x, str):
                        out.append(x)
                    elif isinstance(x, float) and x < -200:
                        out.append(" ")
            elif op in ("'", '"') and stack and isinstance(stack[-1], str):
                out.append("\n" + stack[-1])
            elif op in ("Td", "TD", "T*", "ET", "Tm"):
                out.append("\n")
            stack.clear()
            continue
        if in_array is not None:
            in_array.append(val)
        else:
            stack.append(val)
    return "".join(out)


def extract_pdf_basic(data: bytes) -> Extracted:
    texts: list[str] = []
    for m in _PDF_STREAM.finditer(data):
        start = m.end()
        end = data.find(b"endstream", start)
        if end < 0:
            continue
        raw = data[start:end].rstrip(b"\r\n")
        d = m.group(1)
        if b"/Subtype" in d and (b"/Image" in d or b"/XML" in d):
            continue
        if b"FlateDecode" in d:
            try:
                raw = zlib.decompressobj().decompress(raw, 64 * 1024 * 1024)
            except zlib.error:
                continue
        elif b"/Filter" in d:
            continue  # other filters (DCT, LZW, ASCII85 …) are not supported by the basic extractor
        if b"BT" not in raw:
            continue
        t = _pdf_content_text(raw)
        if t.strip():
            texts.append(t)
    full = _norm_ws("\n".join(texts))
    paras = [p for p in re.split(r"\n\s*\n", full) if p.strip()]
    return Extracted("pdf-basic", [Section((), "\n\n".join(paras))] if paras else [],
                     ["basic PDF extraction (pypdf not installed): layout, encodings and fonts may be lossy"])


def extract_pdf(data: bytes) -> Extracted:
    try:
        import pypdf
    except ImportError:
        return extract_pdf_basic(data)
    reader = pypdf.PdfReader(io.BytesIO(data))
    pages = [_norm_ws(p.extract_text() or "") for p in reader.pages]
    t = "\n\n".join(p for p in pages if p)
    return Extracted("pypdf", [Section((), t)] if t else [])


_EXT = {"md": "markdown", "markdown": "markdown", "txt": "text", "text": "text", "log": "text", "csv": "csv",
        "tsv": "csv", "html": "html", "htm": "html", "json": "json", "docx": "docx", "pdf": "pdf"}
_MIME = {"text/markdown": "markdown", "text/x-markdown": "markdown", "text/plain": "text", "text/csv": "csv",
         "text/tab-separated-values": "csv", "text/html": "html", "application/xhtml+xml": "html",
         "application/json": "json", "application/pdf": "pdf",
         "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx"}
EXTRACTORS: dict[str, Callable[[bytes], Extracted]] = {
    "markdown": extract_markdown, "text": extract_text, "csv": extract_csv, "html": extract_html, "json": extract_json,
    "docx": extract_docx, "pdf": extract_pdf}


def detect_format(data: bytes, content_type: str | None, filename: str | None = None) -> str | None:
    if data.startswith(b"%PDF"):
        return "pdf"
    if data.startswith(b"PK\x03\x04") and b"word/" in data[:65536]:
        return "docx"
    ct = (content_type or "").split(";")[0].strip().lower()
    if ct in _MIME:
        return _MIME[ct]
    if filename and "." in filename:
        ext = filename.rsplit(".", 1)[1].lower()
        if ext in _EXT:
            return _EXT[ext]
    if ct.startswith("text/"):
        return "text"
    if not data.startswith(b"PK") and b"\x00" not in data[:4096]:
        return "text"
    return None


def extract(data: bytes, content_type: str | None, filename: str | None = None) -> Extracted:
    fmt = detect_format(data, content_type, filename)
    if fmt is None:
        raise ValueError(f"unsupported content type {content_type or 'unknown'}")
    return EXTRACTORS[fmt](data)


# ================================================================ chunking
@dataclass(frozen=True)
class DocChunk:
    ord: int
    heading: str | None
    text: str
    tokens: int


def _split_long(text: str, max_tokens: int) -> list[str]:
    """Split a block longer than max_tokens on sentence boundaries, then on words."""
    if estimate_tokens(text) <= max_tokens:
        return [text]
    sentences = re.split(r"(?<=[.!?。])\s+|\n", text)
    out: list[str] = []
    cur: list[str] = []
    for s in sentences:
        if not s.strip():
            continue
        if estimate_tokens(s) > max_tokens:
            words = s.split(" ")
            piece: list[str] = []
            for w in words:
                piece.append(w)
                if estimate_tokens(" ".join(piece)) >= max_tokens:
                    out.append(" ".join(piece))
                    piece = []
            if piece:
                cur.append(" ".join(piece))
            continue
        if cur and estimate_tokens(" ".join([*cur, s])) > max_tokens:
            out.append(" ".join(cur))
            cur = []
        cur.append(s)
    if cur:
        out.append(" ".join(cur))
    return out


def _tail(text: str, tokens: int) -> str:
    words = text.split()
    acc: list[str] = []
    for w in reversed(words):
        acc.append(w)
        if estimate_tokens(" ".join(acc)) >= tokens:
            break
    return " ".join(reversed(acc))


def chunk_sections(sections: Sequence[Section], *, target_tokens: int = TARGET_TOKENS, max_tokens: int = MAX_TOKENS,
                   min_tokens: int = MIN_TOKENS, overlap_tokens: int = OVERLAP_TOKENS) -> list[DocChunk]:
    """Heading-aware chunks: blocks (paragraphs) accumulate until ~target tokens; a new heading starts a new chunk once
    the current one has ≥ min tokens; within a section consecutive chunks overlap by ~overlap tokens. Each chunk
    starts with its heading breadcrumb so the text is self-describing."""
    blocks: list[tuple[tuple[str, ...], str]] = []
    for s in sections:
        for para in re.split(r"\n\s*\n", s.text):
            para = para.strip()
            if para:
                blocks.extend((s.heading_path, p) for p in _split_long(para, max_tokens - 40))
    chunks: list[DocChunk] = []
    cur: list[str] = []
    cur_path: tuple[str, ...] | None = None
    inline_path: tuple[str, ...] | None = None

    def crumb(path: tuple[str, ...]) -> str:
        return " > ".join(path)

    def flush(next_same_section: bool) -> None:
        nonlocal cur
        if not cur or cur_path is None:
            return
        body = "\n\n".join(cur)
        head = crumb(cur_path)
        text = f"{head}\n\n{body}" if head else body
        chunks.append(DocChunk(len(chunks), head or None, text, estimate_tokens(text)))
        cur = [_tail(body, overlap_tokens)] if next_same_section and overlap_tokens > 0 else []

    for path, para in blocks:
        cur_tokens = estimate_tokens("\n\n".join(cur)) if cur else 0
        if cur_path is not None and path != cur_path and cur_tokens >= min_tokens:
            flush(False)
            cur_path = path
        elif cur_path is not None and cur and cur_tokens + estimate_tokens(para) > target_tokens:
            same = path == cur_path
            flush(same)
            if not same:
                cur_path = path
        if cur_path is None:
            cur_path = path
        if path != cur_path and cur and path != inline_path:  # merged small section: its heading inline, once
            para = f"{crumb(path)}\n{para}" if path else para
            inline_path = path
        cur.append(para)
    flush(False)
    return chunks


# ================================================================ sources
class KnowledgeSource(BaseModel):
    model_config = ConfigDict(extra="forbid")

    tenant_id: str
    source_id: str
    project_id: str | None = None
    kb: KnowledgeBase
    sdlc_domain: SdlcDomain
    item_id: str | None = None
    kind: SourceKind = "document"
    title: str
    uri: str | None = None
    blob_sha256: str | None = None
    content_type: str | None = None
    bytes: int = 0
    content_hash: str
    version: int = 1
    status: SourceStatus = "pending"
    extractor: str | None = None
    chunk_count: int = 0
    access_roles: list[str] = Field(default_factory=list)
    error: str | None = None
    created_by: str
    created_at: str = ""
    indexed_at: str | None = None


@dataclass(frozen=True)
class StoredChunk:
    tenant_id: str
    chunk_id: str
    source_id: str
    project_id: str | None
    kb: str
    sdlc_domain: str
    ord: int
    heading: str | None
    text: str
    tokens: int
    access_roles: tuple[str, ...]
    embedding: tuple[float, ...] | None


class IngestRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", arbitrary_types_allowed=True)

    tenant_id: str = Field(min_length=1)
    title: str = Field(min_length=1, max_length=300)
    data: bytes
    content_type: str | None = None
    filename: str | None = None
    kb: KnowledgeBase | None = None
    sdlc_domain: SdlcDomain
    project_id: str | None = None
    item_id: str | None = None
    kind: SourceKind = "document"
    uri: str | None = None
    access_roles: list[str] = Field(default_factory=list)
    created_by: str = Field(min_length=1)
    #: re-ingest target; default = deterministic id from (project, kb, domain, title, uri)
    source_id: str | None = None


class IngestResult(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source: KnowledgeSource
    unchanged: bool = False
    #: ords of chunks that matched prompt-injection / jailbreak patterns (kept as data; retrieved as untrusted)
    flagged_chunks: list[int] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


class SourceStore(Protocol):
    def get_source(self, tenant_id: str, source_id: str) -> KnowledgeSource | None: ...

    def save(self, source: KnowledgeSource, chunks: Sequence[StoredChunk]) -> KnowledgeSource: ...

    def list_sources(self, tenant_id: str, *, project_id: str | None = None, kb: str | None = None,
                     sdlc_domain: str | None = None, limit: int = 200) -> list[KnowledgeSource]: ...

    def chunks(self, tenant_id: str, source_id: str) -> list[StoredChunk]: ...


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class InMemorySourceStore:
    def __init__(self) -> None:
        self._sources: dict[tuple[str, str], KnowledgeSource] = {}
        self._chunks: dict[tuple[str, str], list[StoredChunk]] = {}
        self._lock = threading.Lock()

    def get_source(self, tenant_id: str, source_id: str) -> KnowledgeSource | None:
        s = self._sources.get((tenant_id, source_id))
        return s.model_copy() if s else None

    def save(self, source: KnowledgeSource, chunks: Sequence[StoredChunk]) -> KnowledgeSource:
        with self._lock:
            key = (source.tenant_id, source.source_id)
            prev = self._sources.get(key)
            s = source.model_copy(update={"created_at": prev.created_at if prev else (source.created_at or _now())})
            self._sources[key] = s
            self._chunks[key] = list(chunks)
            return s.model_copy()

    def list_sources(self, tenant_id: str, *, project_id: str | None = None, kb: str | None = None,
                     sdlc_domain: str | None = None, limit: int = 200) -> list[KnowledgeSource]:
        out = [s.model_copy() for s in self._sources.values() if s.tenant_id == tenant_id
               and (project_id is None or s.project_id in (project_id, None))
               and (kb is None or s.kb == kb) and (sdlc_domain is None or s.sdlc_domain == sdlc_domain)]
        out.sort(key=lambda s: (s.indexed_at or s.created_at, s.source_id), reverse=True)
        return out[:limit]

    def chunks(self, tenant_id: str, source_id: str) -> list[StoredChunk]:
        return list(self._chunks.get((tenant_id, source_id), []))

    def all_chunks(self, tenant_id: str) -> list[tuple[KnowledgeSource, StoredChunk]]:
        return [(self._sources[k], c) for k, cs in self._chunks.items() if k[0] == tenant_id for c in cs]


def _vec(v: Sequence[float]) -> str:
    return "[" + ",".join(repr(float(x)) for x in v) + "]"


def parse_vector(v: Any) -> tuple[float, ...] | None:
    if v is None:
        return None
    if isinstance(v, str):
        return tuple(float(x) for x in json.loads(v))
    return tuple(float(x) for x in v)


_SRC_COLS = ("tenant_id, source_id, project_id, kb, sdlc_domain, item_id, kind, title, uri, blob_sha256, content_type, "
             "bytes, content_hash, version, status, extractor, chunk_count, access_roles, error, created_by, created_at, "
             "indexed_at")


def _iso(v: Any) -> str | None:
    if v is None:
        return None
    return v.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z") if isinstance(v, datetime) \
        else str(v)


def _to_source(r: dict[str, Any]) -> KnowledgeSource:
    return KnowledgeSource(**{**r, "access_roles": list(r["access_roles"] or []), "bytes": int(r["bytes"]),
                              "created_at": _iso(r["created_at"]) or "", "indexed_at": _iso(r["indexed_at"])})


class PgSourceStore(PgStore):
    def get_source(self, tenant_id: str, source_id: str) -> KnowledgeSource | None:
        rows = self._read(tenant_id, f"SELECT {_SRC_COLS} FROM knowledge.sources WHERE tenant_id = %s "
                                     "AND source_id = %s", (tenant_id, source_id))
        return _to_source(rows[0]) if rows else None

    def save(self, source: KnowledgeSource, chunks: Sequence[StoredChunk]) -> KnowledgeSource:
        s = source
        with self._tx(s.tenant_id) as conn:
            rows = self._q(conn, f"""INSERT INTO knowledge.sources ({_SRC_COLS})
                VALUES (%(tenant_id)s, %(source_id)s, %(project_id)s, %(kb)s, %(sdlc_domain)s, %(item_id)s, %(kind)s,
                        %(title)s, %(uri)s, %(blob_sha256)s, %(content_type)s, %(bytes)s, %(content_hash)s,
                        %(version)s, %(status)s, %(extractor)s, %(chunk_count)s, %(access_roles)s, %(error)s,
                        %(created_by)s, now(), CASE WHEN %(status)s = 'indexed' THEN now() END)
                ON CONFLICT (tenant_id, source_id) DO UPDATE SET project_id = EXCLUDED.project_id, kb = EXCLUDED.kb,
                  sdlc_domain = EXCLUDED.sdlc_domain, item_id = EXCLUDED.item_id, kind = EXCLUDED.kind,
                  title = EXCLUDED.title, uri = EXCLUDED.uri, blob_sha256 = EXCLUDED.blob_sha256,
                  content_type = EXCLUDED.content_type, bytes = EXCLUDED.bytes, content_hash = EXCLUDED.content_hash,
                  version = EXCLUDED.version, status = EXCLUDED.status, extractor = EXCLUDED.extractor,
                  chunk_count = EXCLUDED.chunk_count, access_roles = EXCLUDED.access_roles, error = EXCLUDED.error,
                  indexed_at = EXCLUDED.indexed_at
                RETURNING {_SRC_COLS}""", {**s.model_dump(mode="json"), "kb": s.kb.value,
                                           "sdlc_domain": s.sdlc_domain.value})
            self._q(conn, "DELETE FROM knowledge.chunks WHERE tenant_id = %s AND source_id = %s",
                    (s.tenant_id, s.source_id))
            with conn.cursor() as cur:
                cur.executemany("""INSERT INTO knowledge.chunks (tenant_id, chunk_id, source_id, project_id, kb,
                    sdlc_domain, ord, heading, text, tokens, access_roles, embedding, tsv)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::vector, to_tsvector('simple', %s))""",
                                [(c.tenant_id, c.chunk_id, c.source_id, c.project_id, c.kb, c.sdlc_domain, c.ord,
                                  c.heading, c.text, c.tokens, list(c.access_roles),
                                  _vec(c.embedding) if c.embedding else None,
                                  " ".join(tokenize(f"{c.heading or ''} {c.text}"))) for c in chunks])
        return _to_source(rows[0])

    def list_sources(self, tenant_id: str, *, project_id: str | None = None, kb: str | None = None,
                     sdlc_domain: str | None = None, limit: int = 200) -> list[KnowledgeSource]:
        where = ["tenant_id = %(tenant)s"]
        p: dict[str, Any] = {"tenant": tenant_id, "limit": max(1, min(int(limit), 1000))}
        if project_id is not None:
            where.append("(project_id = %(project)s OR project_id IS NULL)")
            p["project"] = project_id
        if kb is not None:
            where.append("kb = %(kb)s")
            p["kb"] = kb
        if sdlc_domain is not None:
            where.append("sdlc_domain = %(domain)s")
            p["domain"] = sdlc_domain
        rows = self._read(tenant_id, f"SELECT {_SRC_COLS} FROM knowledge.sources WHERE {' AND '.join(where)} "
                                     "ORDER BY COALESCE(indexed_at, created_at) DESC, source_id LIMIT %(limit)s", p)
        return [_to_source(r) for r in rows]

    def chunks(self, tenant_id: str, source_id: str) -> list[StoredChunk]:
        rows = self._read(tenant_id, """SELECT tenant_id, chunk_id, source_id, project_id, kb, sdlc_domain, ord,
            heading, text, tokens, access_roles, embedding::text AS embedding FROM knowledge.chunks
            WHERE tenant_id = %s AND source_id = %s ORDER BY ord""", (tenant_id, source_id))
        return [StoredChunk(r["tenant_id"], r["chunk_id"], r["source_id"], r["project_id"], r["kb"], r["sdlc_domain"],
                            int(r["ord"]), r["heading"], r["text"], int(r["tokens"]), tuple(r["access_roles"] or ()),
                            parse_vector(r["embedding"])) for r in rows]


# ================================================================ ingestor
def source_id_for(project_id: str | None, kb: str, sdlc_domain: str, title: str, uri: str | None) -> str:
    key = "\x00".join([project_id or "", kb, sdlc_domain, title.strip().lower(), uri or ""])
    return "ks_" + hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]


def default_embedder() -> Any:
    """Memory-plane embedder by configuration (same selection as server_main `_embedders`: MSN_EMBEDDING_MODE, else
    hashing when MSN_LLM_MODE=fake, gateway otherwise)."""
    import os

    from msn_ai.core.settings import get_settings
    from msn_ai.memory.embedding import GatewayEmbedder, HashingEmbedder

    s = get_settings()
    mode = (os.environ.get("MSN_EMBEDDING_MODE") or ("hashing" if s.llm_mode == "fake" else "gateway")).lower()
    return HashingEmbedder(s.embedding_dim) if mode == "hashing" else GatewayEmbedder(s)


class DocumentIngestor:
    def __init__(self, store: SourceStore, embedder: Any = None, *, max_bytes: int = MAX_BYTES,
                 batch: int = 64) -> None:
        from msn_ai.memory.embedding import HashingEmbedder

        self.store = store
        self.embedder = embedder or HashingEmbedder(EMBED_DIM)
        dim = int(getattr(self.embedder, "dimension", getattr(self.embedder, "dim", EMBED_DIM)))
        if dim != EMBED_DIM:
            raise ValueError(f"knowledge embeddings must have dimension {EMBED_DIM} (vector(256)), got {dim}")
        self.max_bytes = max_bytes
        self.batch = max(1, batch)

    def _embed(self, texts: Sequence[str]) -> list[tuple[float, ...]]:
        out: list[tuple[float, ...]] = []
        for i in range(0, len(texts), self.batch):
            for v in self.embedder.embed(list(texts[i:i + self.batch])):
                if len(v) != EMBED_DIM:
                    raise ValueError(f"embedding dimension {len(v)} != {EMBED_DIM}")
                out.append(tuple(float(x) for x in v))
        return out

    def ingest(self, req: IngestRequest) -> IngestResult:
        if len(req.data) > self.max_bytes:
            raise KnowledgeError("INVALID", f"document exceeds {self.max_bytes} bytes")
        kb = req.kb or (KnowledgeBase.ORGANIZATION if req.project_id is None else KnowledgeBase.PROJECT)
        if (kb is KnowledgeBase.ORGANIZATION) != (req.project_id is None):
            raise KnowledgeError("INVALID", "kb 'organization' requires no project_id; every other kb requires one")
        sha = hashlib.sha256(req.data).hexdigest()
        sid = req.source_id or source_id_for(req.project_id, kb.value, req.sdlc_domain.value, req.title, req.uri)
        prev = self.store.get_source(req.tenant_id, sid)
        if prev is not None and prev.content_hash == sha and prev.status in ("indexed", "failed"):
            return IngestResult(source=prev, unchanged=True)
        version = prev.version + 1 if prev is not None else 1
        base = KnowledgeSource(
            tenant_id=req.tenant_id, source_id=sid, project_id=req.project_id, kb=kb, sdlc_domain=req.sdlc_domain,
            item_id=req.item_id, kind=req.kind, title=req.title, uri=req.uri, blob_sha256=sha,
            content_type=req.content_type, bytes=len(req.data), content_hash=sha, version=version,
            access_roles=list(req.access_roles), created_by=req.created_by)
        try:
            ex = extract(req.data, req.content_type, req.filename)
        except Exception as exc:  # noqa: BLE001 - any extractor failure is recorded on the source, never raised
            failed = base.model_copy(update={"status": "failed", "error": f"extraction failed: {exc}"[:1000]})
            return IngestResult(source=self.store.save(failed, []))
        pieces = chunk_sections(ex.sections)
        if not pieces:
            failed = base.model_copy(update={
                "status": "failed", "extractor": ex.extractor,
                "error": (f"no text could be extracted ({ex.extractor}); scanned/image-only documents need OCR")})
            return IngestResult(source=self.store.save(failed, []), warnings=ex.warnings)
        flagged = [c.ord for c in pieces if scan(c.text).flagged()]
        vectors = self._embed([c.text for c in pieces])
        stored = [StoredChunk(req.tenant_id, f"{sid}#{c.ord}", sid, req.project_id, kb.value, req.sdlc_domain.value,
                              c.ord, c.heading, c.text, c.tokens, tuple(req.access_roles), v)
                  for c, v in zip(pieces, vectors, strict=True)]
        done = base.model_copy(update={"status": "indexed", "extractor": ex.extractor, "chunk_count": len(stored),
                                       "indexed_at": _now()})
        if flagged:
            log.warning("knowledge source %s: %d chunk(s) matched injection patterns (kept as untrusted data)", sid,
                        len(flagged))
        return IngestResult(source=self.store.save(done, stored), flagged_chunks=flagged, warnings=ex.warnings)


__all__ = [
    "EXTRACTORS",
    "MAX_BYTES",
    "DocChunk",
    "DocumentIngestor",
    "Extracted",
    "InMemorySourceStore",
    "IngestRequest",
    "IngestResult",
    "KnowledgeSource",
    "PgSourceStore",
    "Section",
    "SourceStore",
    "StoredChunk",
    "chunk_sections",
    "default_embedder",
    "detect_format",
    "estimate_tokens",
    "extract",
    "extract_docx",
    "extract_pdf",
    "extract_pdf_basic",
    "parse_vector",
    "source_id_for",
]
