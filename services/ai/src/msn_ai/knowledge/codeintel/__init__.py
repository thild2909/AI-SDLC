"""Code intelligence (docs/04 §10) on tree-sitter: symbols, imports, module graph, manifests/lockfiles, routes,
incremental indexing by content hash, `symbol_exists` / `lockfile_version`, llms.txt project map, KG ingestion."""
from .fs import LocalFs, MemoryFs, RepoFs
from .indexer import IndexResult, index_repository
from .ingest import IngestSummary, ingest_index
from .llms import generate_project_map
from .parsers import ParserUnavailable, parse_source
from .query import CodeIndex, CodeSnippet, SymbolHit

__all__ = ["CodeIndex", "CodeSnippet", "IndexResult", "IngestSummary", "LocalFs", "MemoryFs", "ParserUnavailable",
           "RepoFs", "SymbolHit", "generate_project_map", "index_repository", "ingest_index", "parse_source"]
