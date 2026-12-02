// Settlement report contracts (HTTP: /v1 and /v2 /reports/settlements).
import { array, check, currency, integer, object, string, type Result } from './validate.ts';

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

/** v1: one total; only valid for merchants settling in a single currency in the period. */
export interface SettlementReportV1 {
  period: string;
  currency: string;
  gross_minor: number;
  refunds_minor: number;
  net_minor: number;
  charge_count: number;
}

export interface SettlementTotal {
  currency: string;
  gross_minor: number;
  refunds_minor: number;
  net_minor: number;
}

/** v2: one total per currency, sorted by currency code. */
export interface SettlementReportV2 {
  period: string;
  totals: SettlementTotal[];
}

export const settlementReportV1Schema = object<SettlementReportV1>({
  period: string({ pattern: PERIOD }),
  currency: currency(),
  gross_minor: integer({ min: 0 }),
  refunds_minor: integer({ min: 0 }),
  net_minor: integer(),
  charge_count: integer({ min: 1 }),
});

export const settlementTotalSchema = object<SettlementTotal>({
  currency: currency(),
  gross_minor: integer({ min: 0 }),
  refunds_minor: integer({ min: 0 }),
  net_minor: integer(),
});

export const settlementReportV2Schema = object<SettlementReportV2>({
  period: string({ pattern: PERIOD }),
  totals: array(settlementTotalSchema),
});

export function validateSettlementReportV1(value: unknown): Result<SettlementReportV1> {
  return check(settlementReportV1Schema, value);
}

export function validateSettlementReportV2(value: unknown): Result<SettlementReportV2> {
  return check(settlementReportV2Schema, value);
}
