export interface Clock { now(): Date }
export const systemClock: Clock = { now: () => new Date() };
export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise<void>((r) => setTimeout(r, ms));
