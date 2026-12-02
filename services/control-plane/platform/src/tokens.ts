/** DI tokens for interface-typed providers (classes are their own tokens). */
export const PLATFORM_CONFIG = Symbol('PLATFORM_CONFIG');
export const CLOCK = Symbol('CLOCK');
export const GUARD_CLIENT = Symbol('GUARD_CLIENT');
export const ORCHESTRATOR_CLIENT = Symbol('ORCHESTRATOR_CLIENT');
export const BLOB_STORE = Symbol('BLOB_STORE');
export const OUTBOX_SINK = Symbol('OUTBOX_SINK');
export const JWKS_PROVIDER = Symbol('JWKS_PROVIDER');
export const LOGGER = Symbol('LOGGER');
/** msn.ai.v1.IntelligenceService client (AI proposals: incident RCA hypotheses, backlog decomposition); null when disabled. */
export const INTELLIGENCE_AI = Symbol('INTELLIGENCE_AI');
/** SourceChangeNotifier (msn.ai.v1.MemoryService.SourceChanged, memory revalidation trigger); no-op when no memory address. */
export const MEMORY_SOURCES = Symbol('MEMORY_SOURCES');
