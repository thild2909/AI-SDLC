/** Proto ↔ domain conversions: google.protobuf.Struct/Value, enum prefixes (RISK_TIER_T2 ↔ T2), Error messages. */
import type { AgentRole, AutonomyLevel, DecidedBy, ErrorCode, ProofLevel, RiskTier, SideEffectClass } from '../common/contracts.js';
import { toPlatformError } from '../common/errors.js';

// ---------------------------------------------------------------- Struct
export interface ProtoValue {
  kind?: 'nullValue' | 'numberValue' | 'stringValue' | 'boolValue' | 'structValue' | 'listValue';
  nullValue?: unknown; numberValue?: number; stringValue?: string; boolValue?: boolean;
  structValue?: ProtoStruct; listValue?: { values?: ProtoValue[] };
}
export interface ProtoStruct { fields?: Record<string, ProtoValue> }

export function valueToJson(v: ProtoValue | undefined): unknown {
  if (!v) return null;
  const kind = v.kind ?? (v.structValue ? 'structValue' : v.listValue ? 'listValue' : v.stringValue !== undefined && v.stringValue !== '' ? 'stringValue'
    : v.boolValue !== undefined && v.boolValue !== false ? 'boolValue' : v.numberValue !== undefined && v.numberValue !== 0 ? 'numberValue' : 'nullValue');
  switch (kind) {
    case 'numberValue': return v.numberValue ?? 0;
    case 'stringValue': return v.stringValue ?? '';
    case 'boolValue': return v.boolValue ?? false;
    case 'structValue': return structToJson(v.structValue);
    case 'listValue': return (v.listValue?.values ?? []).map(valueToJson);
    default: return null;
  }
}
export function structToJson(s: ProtoStruct | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s?.fields ?? {})) out[k] = valueToJson(v);
  return out;
}
export function jsonToValue(v: unknown): ProtoValue {
  if (v === null || v === undefined) return { nullValue: 'NULL_VALUE', kind: 'nullValue' };
  if (typeof v === 'number') return { numberValue: v, kind: 'numberValue' };
  if (typeof v === 'bigint') return { numberValue: Number(v), kind: 'numberValue' };
  if (typeof v === 'string') return { stringValue: v, kind: 'stringValue' };
  if (typeof v === 'boolean') return { boolValue: v, kind: 'boolValue' };
  if (v instanceof Date) return { stringValue: v.toISOString(), kind: 'stringValue' };
  if (Array.isArray(v)) return { listValue: { values: v.map(jsonToValue) }, kind: 'listValue' };
  if (typeof v === 'object') return { structValue: jsonToStruct(v as Record<string, unknown>), kind: 'structValue' };
  return { stringValue: String(v), kind: 'stringValue' };
}
export function jsonToStruct(o: Record<string, unknown> | null | undefined): ProtoStruct {
  const fields: Record<string, ProtoValue> = {};
  for (const [k, v] of Object.entries(o ?? {})) if (v !== undefined) fields[k] = jsonToValue(v);
  return { fields };
}

// ---------------------------------------------------------------- enums
const strip = (prefix: string) => (v: unknown): string | undefined => {
  if (typeof v !== 'string' || !v || v.endsWith('_UNSPECIFIED')) return undefined;
  return v.startsWith(prefix) ? v.slice(prefix.length) : v;
};
export const riskTierFromProto = (v: unknown) => strip('RISK_TIER_')(v) as RiskTier | undefined;
export const autonomyFromProto = (v: unknown) => strip('AUTONOMY_LEVEL_')(v) as AutonomyLevel | undefined;
export const sideEffectFromProto = (v: unknown) => strip('SIDE_EFFECT_CLASS_')(v) as SideEffectClass | undefined;
export const proofFromProto = (v: unknown) => strip('PROOF_LEVEL_')(v) as ProofLevel | undefined;
export const roleFromProto = (v: unknown) => strip('AGENT_ROLE_')(v)?.toLowerCase() as AgentRole | undefined;

export const riskTierToProto = (v?: RiskTier) => (v ? `RISK_TIER_${v}` : 'RISK_TIER_UNSPECIFIED');
export const autonomyToProto = (v?: AutonomyLevel) => (v ? `AUTONOMY_LEVEL_${v}` : 'AUTONOMY_LEVEL_UNSPECIFIED');
export const sideEffectToProto = (v?: SideEffectClass) => (v ? `SIDE_EFFECT_CLASS_${v}` : 'SIDE_EFFECT_CLASS_UNSPECIFIED');
export const proofToProto = (v?: ProofLevel) => (v ? `PROOF_LEVEL_${v}` : 'PROOF_LEVEL_UNSPECIFIED');
export const decidedByToProto = (v?: DecidedBy) => (v ? `DECIDED_BY_${v.toUpperCase()}` : 'DECIDED_BY_UNSPECIFIED');
export const roleToProto = (v?: string) => (v ? `AGENT_ROLE_${v.toUpperCase()}` : 'AGENT_ROLE_UNSPECIFIED');

// ---------------------------------------------------------------- msn.common.v1.Error
export interface ProtoError { code: string; message: string; hint: string; retryable: boolean }
export const OK_ERROR: ProtoError = { code: 'ERROR_CODE_UNSPECIFIED', message: '', hint: '', retryable: false };
/** The proto has no CONFLICT; it maps to ERROR_CODE_CONFLICT (= 18). */
export function errorToProto(e: unknown): ProtoError {
  const pe = toPlatformError(e);
  return { code: `ERROR_CODE_${pe.code}`, message: pe.message, hint: pe.hint ?? pe.reason ?? '', retryable: pe.retryable };
}
export const errorCodeFromProto = (v: unknown) => strip('ERROR_CODE_')(v) as ErrorCode | undefined;
