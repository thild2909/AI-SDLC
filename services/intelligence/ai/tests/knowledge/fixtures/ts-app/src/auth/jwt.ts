// @ts-nocheck
import jwt from 'jsonwebtoken';

/* export function commentedOut() {} */
// export class AlsoCommented {}
const TEMPLATE = `function fakeInTemplate() { ${'{'} }`;
const RE = /function notReal\(\)/g;

export interface Claims {
  sub: string;
  role: Role;
}

export type Role = 'admin' | 'user';

export function signToken(claims: Claims): string {
  return jwt.sign(claims, 'secret');
}

export class TokenService {
  private readonly key = 'k';

  verify(token: string): Claims {
    return jwt.verify(token, this.key) as Claims;
  }

  private secret(): string {
    return this.key + TEMPLATE + String(RE);
  }
}

export const isAdmin = (c: Claims) => c.role === 'admin';

export enum Scope { Read, Write }
