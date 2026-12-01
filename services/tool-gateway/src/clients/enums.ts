/** Mapping between internal vocabulary and msn.common.v1 enum names (proto style: TYPE_PREFIX_VALUE). */
import { isErrorCode, type ErrorCode } from '../core/errors.js';
import type { SideEffectClass, TrustLevel } from '../core/types.js';

export const errorCodeToProto = (c: ErrorCode): string => `ERROR_CODE_${c}`;
export const errorCodeFromProto = (s: string | undefined): ErrorCode | undefined => {
  const v = (s ?? '').replace(/^ERROR_CODE_/, '');
  return isErrorCode(v) ? v : undefined;
};
export const sideEffectToProto = (c: SideEffectClass): string => `SIDE_EFFECT_CLASS_${c}`;
export const trustToProto = (t: TrustLevel): string => `TRUST_LEVEL_${t.toUpperCase()}`;
/** AGENT_ROLE_DEVELOPER → developer */
export const roleFromProto = (s: string | undefined): string | undefined => {
  if (!s || s === 'AGENT_ROLE_UNSPECIFIED') return undefined;
  return s.replace(/^AGENT_ROLE_/, '').toLowerCase();
};
export const roleToProto = (r: string | undefined): string => (r ? `AGENT_ROLE_${r.toUpperCase()}` : 'AGENT_ROLE_UNSPECIFIED');
