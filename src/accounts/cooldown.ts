/**
 * 限流与冷却策略。
 *
 * 冷却挂在**账号 + 模型**上：同一个号在某模型上撞了 429，不该顺带停掉别的模型；
 * 但账号级冷却（老版本或上游明确要求全停）优先。
 *
 * 退避是猜，上游给的恢复时刻是事实：有 resetAt 就按它，没有才退避。
 * 猜短了会连续撞限流，而生态里的 429 一旦给出重置时刻，等待可能是几小时。
 */

export const MAX_COOLDOWN_MS = 30 * 60 * 1000;
export const COOLDOWN_BASE_MS = 60 * 1000;
export const ALL_MODELS = '*';

export interface CooldownRecord {
  until: number;
  failures: number;
}

export type Cooldowns = Record<string, CooldownRecord>;

/** 只保留仍然有效的冷却；过期项直接丢弃。 */
export function normalizeCooldowns(raw: any, now = Date.now()): Cooldowns {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return Object.create(null) as Cooldowns;
  }
  const out = Object.create(null) as Cooldowns;
  for (const [model, value] of Object.entries(raw as Record<string, any>)) {
    if (!model) continue;
    const until = Number(value?.until ?? value);
    if (!Number.isFinite(until) || until <= now) continue;
    out[model] = {
      until,
      failures: Math.max(1, Number(value?.failures) || 1),
    };
  }
  return out;
}

/** 该条目上最晚的冷却到期时刻（0 表示没有）。 */
export function cooldownUntil(entry: any, now = Date.now()): number {
  const active = Object.values(entry?.cooldowns || {})
    .filter((value: any) => Number(value?.until) > now);
  return active.length
    ? Math.max(...active.map((value: any) => Number(value.until)))
    : 0;
}

/** 规范化冷却并把条目状态与它对齐（cooling ↔ ready）。 */
export function syncCooldownState(entry: any, now = Date.now()): number {
  entry.cooldowns = normalizeCooldowns(entry.cooldowns, now);
  entry.cooldownUntil = cooldownUntil(entry, now);
  if (entry.status !== 'unauthorized' && entry.status !== 'disabled') {
    if (entry.cooldownUntil > now) entry.status = 'cooling';
    else if (entry.status === 'cooling') entry.status = 'ready';
  }
  return entry.cooldownUntil;
}

/**
 * 打冷却。
 *
 * @param resetAt 上游给的恢复时刻（可选，优先于指数退避）
 * @returns 距离恢复的毫秒数
 */
export function applyCooldown(e: any, model: string | null | undefined, now = Date.now(), resetAt = 0): number {
  const key = String(model || ALL_MODELS);
  if (!e.cooldowns || typeof e.cooldowns !== 'object' || Array.isArray(e.cooldowns)) {
    e.cooldowns = Object.create(null);
  }
  const previous = e.cooldowns[key];
  const failures = Math.max(1, Number(previous?.failures) || 0) + 1;
  e.failures = (e.failures || 0) + 1;
  const backoff = Math.min(COOLDOWN_BASE_MS * 2 ** (failures - 1), MAX_COOLDOWN_MS);
  const until = Number(resetAt) > now ? Math.round(Number(resetAt)) : now + backoff;
  e.cooldowns[key] = {
    until,
    failures,
  };
  if (e.status !== 'unauthorized' && e.status !== 'disabled') e.status = 'cooling';
  syncCooldownState(e, now);
  return Math.max(0, until - now);
}

/** 账号能否接活；不能时给出可读原因，面板直接用这句话。 */
export function activeCooldownFor(
  entry: any,
  { model, now = Date.now() }: { model?: string | null; now?: number } = {},
): ({ model: string } & CooldownRecord) | null {
  const cooldowns = normalizeCooldowns(entry?.cooldowns, now);
  const allModels = cooldowns[ALL_MODELS];
  if (allModels) return { model: ALL_MODELS, ...allModels };
  if (model && cooldowns[model]) return { model, ...cooldowns[model] };
  if (!model) {
    const active = Object.entries(cooldowns)
      .sort((a, b) => Number(b[1].until) - Number(a[1].until));
    if (active.length) return { model: active[0][0], ...active[0][1] };
  }
  return null;
}

/** 上游错误是否属于「限流/额度」这一类，决定要不要打冷却。 */
export function isQuotaError(result: any): boolean {
  const s = `${result?.error || ''} ${result?.text || ''} ${result?.stderr || ''}`;
  return /rate.?limit|too many requests|\b429\b|quota|credit|额度|限流|频率|请求过多|上限/i.test(s);
}
