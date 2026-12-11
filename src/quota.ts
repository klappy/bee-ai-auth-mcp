import type { Env } from './types';
import type { AdmissionRecord } from './admission';

export type QuotaPolicy = { version: string; limit: number };
export function quotaPolicy(env: Pick<Env, 'SELF_SERVICE_ENABLED' | 'SELF_SERVICE_READ_LIMIT' | 'SELF_SERVICE_POLICY_VERSION'>): QuotaPolicy | null | 'invalid' {
  if (env.SELF_SERVICE_ENABLED !== 'true') return null;
  const value = env.SELF_SERVICE_READ_LIMIT ?? '', version = env.SELF_SERVICE_POLICY_VERSION ?? '';
  const limit = Number(value);
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(limit) && /^[A-Za-z0-9._-]{1,80}$/.test(version) ? { limit, version } : 'invalid';
}
export function eligible(record: AdmissionRecord | null, policy: ReturnType<typeof quotaPolicy>, epoch?: number): boolean {
  return !!record && policy !== 'invalid' && record.status !== 'denied' && (epoch === undefined || record.epoch === epoch) && (record.status === 'approved' || (!!policy && record.selfServiceEnrolled === true));
}
export type Reservation = { account: string; epoch: number; month: string; policy: string; limit: number; expires: number; status: 'reserved' | 'committed' | 'refunded' };
export type Period = { used: number; limit: number; policy: string; renewsAt: string };
type WeeklySupplement = {
  enabled: boolean;
  accountId: string;
  epoch: number;
  extraReads: number;
  expiresAt?: number;
};

export type QuotaState = {
  latestMonth?: string;
  periods: Record<string, Period>;
  reservations: Record<string, Reservation>;
  // Trusted account-local storage only. No request or default seeds this field.
  weeklySupplement?: WeeklySupplement;
};
export type QuotaInput = { email: string; epoch: number; reservation?: string };
export type QuotaResult = { ok: boolean; reason?: string; reservation?: string; used?: number; reserved?: number; limit?: number; remaining?: number; policy?: string; renewsAt?: string };
export type QuotaOperation = 'usage' | 'reserve' | 'commit' | 'refund';
// Operational request lease, not an allowance reset or a commercial period.
const LEASE_MS = 120_000;
// Allowance period: one UTC week starting Monday 00:00:00Z (owner ruling 2026-09-12: 700 reads per week).
// The period key is the ISO date of that Monday, so keys sort chronologically and need no ISO-year handling.
// Stored field names (`month`, `latestMonth`) are kept for state compatibility; they hold the week key.
const WEEK_MS = 7 * 86_400_000;
export function quotaWeek(now: number): { month: string; renewsAt: string } {
  const date = new Date(now);
  const dayStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const monday = dayStart - ((date.getUTCDay() + 6) % 7) * 86_400_000;
  return { month: new Date(monday).toISOString().slice(0, 10), renewsAt: new Date(monday + WEEK_MS).toISOString() };
}
/** @deprecated period is weekly; kept so older callers fail loudly at type level rather than silently. */
export const quotaMonth = quotaWeek;

const MAX_WEEKLY_SUPPLEMENT = 700;

function effectiveLimit(base: number, record: AdmissionRecord, supplement: WeeklySupplement | undefined, now: number): number {
  if (
    supplement?.enabled !== true ||
    supplement.accountId !== record.id ||
    supplement.epoch !== record.epoch ||
    !Number.isSafeInteger(supplement.extraReads) ||
    supplement.extraReads < 1 ||
    supplement.extraReads > MAX_WEEKLY_SUPPLEMENT ||
    (supplement.expiresAt !== undefined &&
      (!Number.isSafeInteger(supplement.expiresAt) || supplement.expiresAt <= now))
  ) {
    return base;
  }

  const combined = base + supplement.extraReads;
  return Number.isSafeInteger(combined) ? combined : base;
}
export function quotaTransition(state: QuotaState, record: AdmissionRecord | null, policy: ReturnType<typeof quotaPolicy>, op: QuotaOperation, input: QuotaInput, now = Date.now()): QuotaResult {
  for (const [id, r] of Object.entries(state.reservations)) if (r.expires <= now) delete state.reservations[id];
  // Only the newest period and periods with an unexpired settlement lease stay.
  // The durable high-water mark prevents a rolled-back clock recreating a bucket.
  for (const month of Object.keys(state.periods)) if (month !== state.latestMonth && !Object.values(state.reservations).some(r => r.month === month)) delete state.periods[month];
  const r = input.reservation ? state.reservations[input.reservation] : undefined;
  if (op === 'refund') {
    if (!r || r.account !== record?.id || r.epoch !== input.epoch || r.status === 'committed') return { ok: false, reason: 'invalid_reservation' };
    r.status = 'refunded'; return { ok: true };
  }
  if (!record || !policy || policy === 'invalid' || !eligible(record, policy, input.epoch)) return { ok: false, reason: 'unavailable' };
  if (op === 'commit') {
    const original = r && state.periods[r.month];
    if (!r || !original || r.account !== record.id || r.epoch !== input.epoch || r.policy !== original.policy || r.limit !== original.limit || r.status === 'refunded') return { ok: false, reason: 'invalid_reservation' };
    if (r.status === 'reserved') { r.status = 'committed'; original.used++; }
    return { ok: true };
  }
  const { month, renewsAt } = quotaWeek(now);
  if (state.latestMonth && month < state.latestMonth) return { ok: false, reason: 'clock_unavailable' };
  state.latestMonth = month;
  const period = state.periods[month] ??= { used: 0, limit: policy.limit, policy: policy.version, renewsAt };
  const active = Object.values(state.reservations).filter(r => r.month === month && r.status === 'reserved').length;
  // Keep period.limit and lease.limit identical so settlement survives expiry or revocation.
  const limit = effectiveLimit(period.limit, record, state.weeklySupplement, now);
  const usage = { used: period.used, reserved: active, limit, remaining: Math.max(0, limit - period.used - active), policy: period.policy, renewsAt: period.renewsAt };
  if (op === 'usage') return { ok: true, ...usage };
  if (op === 'reserve') {
    if (usage.remaining === 0) return { ok: false, reason: 'allowance_exhausted', ...usage };
    const id = crypto.randomUUID();
    state.reservations[id] = { account: record.id, epoch: input.epoch, month, policy: period.policy, limit: period.limit, expires: now + LEASE_MS, status: 'reserved' };
    return { ok: true, reservation: id };
  }
  return { ok: false, reason: 'invalid_operation' };
}
export interface QuotaRpc { quota(op: QuotaOperation, input: QuotaInput): Promise<QuotaResult> }
export function quotaStub(env: Env): QuotaRpc { return env.BEE_BRIDGE.get(env.BEE_BRIDGE.idFromName('cf-singleton-container')) as unknown as QuotaRpc; }
export async function ownUsage(env: Env, email: string, epoch: number): Promise<QuotaResult> {
  try { return await quotaStub(env).quota('usage', { email, epoch }); } catch { return { ok: false, reason: 'unavailable' }; }
}
export function quotaError(reason = 'unavailable', renewsAt?: string) {
  return { content: [{ type: 'text' as const, text: JSON.stringify({ error: reason, renewsAt, message: reason === 'allowance_exhausted' ? 'Your weekly read allowance is used up. Your connection remains saved; usage and reference information remain available.' : 'Read allowance could not be confirmed. No data was returned.' }) }], isError: true };
}
export async function meteredRead<T extends { ok: boolean }>(env: Env, email: string, epoch: number, read: () => Promise<T>): Promise<{ result: T } | { error: string; renewsAt?: string }> {
  const policy = quotaPolicy(env);
  if (!policy || !email.includes('@')) return { result: await read() };
  if (policy === 'invalid') return { error: 'unavailable' };
  const input: QuotaInput = { email, epoch };
  const stub = quotaStub(env);
  try {
    const reserved = await stub.quota('reserve', input);
    if (!reserved.ok || !reserved.reservation) return { error: reserved.reason ?? 'unavailable', renewsAt: reserved.renewsAt };
    input.reservation = reserved.reservation;
    const result = await read();
    const settled = await stub.quota(result.ok ? 'commit' : 'refund', input);
    if (!settled.ok) return { error: 'unavailable' };
    return { result };
  } catch {
    if (input.reservation) { try { await stub.quota('refund', input); } catch { /* Lease expires; never release uncertain data. */ } }
    return { error: 'unavailable' };
  }
}
