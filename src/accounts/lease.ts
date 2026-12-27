/**
 * 租约：一次请求占用一个账号的完整生命周期。
 *
 * 旧接口是 `beginTask(name)` + `endTask(name, result)` 两个自由函数，配对完全靠
 * 调用方自觉。配对错了就是并发泄漏（少一次 end）或重复记账（多一次 end 或 end 两次）。
 * 租约把这两步绑在一个对象上：
 *
 *   const lease = beginLease(name);
 *   try { ... } finally { lease.release(result); }
 *
 *   release 幂等：重复调用只结算第一次。
 *   同一个请求里的救援采样复用原租约（不重新占位、不重复记账）。
 *   换号重试则显式结束旧租约、申请新租约。
 *
 * `beginTask` / `endTask` 保留为兼容入口，内部与租约走同一套结算。
 */

import { resolveAccountName } from '../accounts.js';
import {
  decrementInflight,
  entryFor,
  incrementInflight,
} from './account-state.ts';
import { loadPool, markPoolDirty, savePool } from './pool-store.ts';
import { pickAccount } from './scheduler.ts';
import { applyRequestUsage, recordUsageSample } from './usage.ts';

export interface TaskResult {
  ok?: boolean;
  code?: string;
  error?: string;
  durationMs?: number;
  meta?: any;
  [key: string]: any;
}

export interface AccountLease {
  readonly account: string;
  readonly model: string;
  readonly startedAt: number;
  readonly released: boolean;
  /** 结算一次；返回 false 表示这次调用没有真正结算（已经释放过）。 */
  release(result?: TaskResult): boolean;
}

/** 选号入参：形状与历史 acquire({...}) 调用逐字一致，新字段只能可选。 */
export interface AccountAcquireOptions {
  model?: string;
  exclude?: string[];
  strategy?: string;
  now?: number;
}

export interface AccountAcquireResult {
  lease: AccountLease | null;
  reason?: string;
  retryAt?: number;
  retryableNow?: boolean;
  strategy?: string;
}

/** 同账号再申请的入参：只有 model 会进租约（结算口径与第一轮一致）。 */
export interface AccountReacquireOptions {
  model?: string;
}

export interface AccountReacquireResult {
  lease: AccountLease | null;
  reason?: string;
}

/**
 * 选号器：既能当普通函数调用，又能为指定账号再申请一份租约。
 *
 * 函数形态是兼容面：历史调用方（含 options.acquire 纯函数注入）直接调用它。
 * forAccount 存在的唯一理由是记账来源必须与第一轮相同 —— 自定义运行时注入
 * pick/begin/end 或自建 acquire 时，第二次请求若直接走默认 beginLease，就会绕过
 * 注入的 begin/end，把默认号池额外记一次账。
 */
export interface AccountAcquirer {
  (opts?: AccountAcquireOptions): AccountAcquireResult;
  forAccount(account: string, opts?: AccountReacquireOptions): AccountReacquireResult;
}

const MISSING_RESULT: TaskResult = {
  ok: false,
  code: 'DISPATCH_ERROR',
  error: '任务在执行前或执行中抛出异常',
  durationMs: 0,
};

/** 把一次请求的结果折进号池（并发、用量、冷却、统计、落盘）。 */
function settle(key: string, result: TaskResult = MISSING_RESULT): any {
  decrementInflight(key);
  const pool = loadPool();
  const e = entryFor(pool, key);
  const at = Date.now();

  // 只有「会让这个号立刻停派」的变化才同步落盘：统计丢了只是少一个计数，
  // 冷却丢了会立刻再撞一次 429。
  const urgent = applyRequestUsage(e, result, at);
  recordUsageSample(pool, key, e, result, at);

  if (urgent) savePool(pool);
  else markPoolDirty();
  return e;
}

/** 兼容入口：占一个并发槽位。返回占用后的 inflight。 */
export function beginTask(name: string): number {
  const key = resolveAccountName(name);
  const next = incrementInflight(key);

  const pool = loadPool();
  const e = entryFor(pool, key);
  e.lastUsedAt = Date.now();
  // 峰值并发是判断槽位够不够的唯一凭据，跟着统计一起落盘
  if (next > (e.today.peakInflight || 0)) e.today.peakInflight = next;
  markPoolDirty();
  return next;
}

/** 兼容入口：释放并结算。与租约的 release 是同一套结算逻辑。 */
export function endTask(name: string, result: TaskResult): any {
  const key = resolveAccountName(name);
  return settle(key, result);
}

/** 开一个租约：占槽位、记 lastUsed、更新峰值。 */
export function beginLease(name: string, { model = '' }: { model?: string } = {}): AccountLease {
  const key = resolveAccountName(name);
  beginTask(key);
  let released = false;
  return {
    account: key,
    model,
    startedAt: Date.now(),
    get released() {
      return released;
    },
    release(result?: TaskResult) {
      if (released) return false;
      released = true;
      settle(key, result ?? MISSING_RESULT);
      return true;
    },
  };
}

/**
 * 选号并占位，一步完成。
 *
 * 返回 `{ lease: null, reason, retryAt }` 表示当前没有可用账号；调用方据此给用户
 * 可读的原因，而不是自己再拼一遍 pickAccount 的返回形状。
 */
function acquirePicked({
  model,
  exclude = [],
  strategy,
  now,
}: AccountAcquireOptions = {}): AccountAcquireResult {
  const picked = pickAccount({ exclude, strategy, model, now });
  if (!picked.name) {
    return {
      lease: null,
      reason: picked.reason,
      retryAt: picked.retryAt,
      retryableNow: picked.retryableNow,
    };
  }
  return {
    lease: beginLease(picked.name, { model: model || '' }),
    strategy: picked.strategy,
    reason: '',
    retryAt: 0,
  };
}

/**
 * 默认选号器。
 *
 * `forAccount` 不是「再选一次号」，而是「就用这个号再占一次位」：它不经过
 * pickAccount，所以第二个请求不会被并发/冷却换成别的账号。
 */
/**
 * 并发满时排队等待，而不是立刻 503。
 *
 * 只有「还有账号只是并发满」时才值得等：冷却和未登录不会因为多等几秒而变好。
 * 等待上限来自 apiCompat.queueWaitMs，0 或缺失时保持旧行为。
 *
 * 调用方先同步取一次，只在拿到 retryableNow 时才 await 本函数；有号的常规路径
 * 因此一次微任务都不多让，不会改变「请求刚发出就被 abort」这类时序（中断监听是
 * 在进入执行阶段后才注册的，多一次 await 就会漏掉它）。
 *
 * 每轮都重跑 acquirer（内部会 syncPool 读盘），因此用指数退避：
 * 150 → 300 → 600 → 800（封顶），5 秒内约 6 次，不会变成同步 I/O 风暴。
 * timer unref 让调用方退出时不被这里拖住。
 */
export async function waitForBusyAccount(
  acquirer: (opts: AccountAcquireOptions) => AccountAcquireResult,
  options: AccountAcquireOptions,
  {
  initial,
  queueWaitMs = 0,
  firstPollMs = 150,
  maxPollMs = 800,
}: {
  initial?: AccountAcquireResult;
  queueWaitMs?: number;
  firstPollMs?: number;
  maxPollMs?: number;
} = {}): Promise<AccountAcquireResult> {
  const budget = Math.max(0, Number(queueWaitMs) || 0);
  if (!budget) return initial || acquirer(options);
  const deadline = Date.now() + budget;
  let wait = Math.min(firstPollMs, budget);
  while (Date.now() < deadline) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, wait);
      timer.unref?.();
    });
    const acquired = acquirer(options);
    if (acquired.lease || !acquired.retryableNow) return acquired;
    wait = Math.min(wait * 2, maxPollMs);
  }
  return acquirer(options);
}

export const acquire: AccountAcquirer = Object.assign(acquirePicked, {
  forAccount(
    account: string,
    { model = '' }: AccountReacquireOptions = {},
  ): AccountReacquireResult {
    return { lease: beginLease(account, { model }) };
  },
});

/**
 * 把旧的 pick/begin/end 三件套包成 acquire：运行时可以立即改用租约，
 * 同时保留测试注入旧接口的兼容性（注入的 begin/end 仍会被调用，且只调用一次）。
 */
export function createLeaseAcquirer({
  pick,
  begin,
  end,
}: {
  pick: (opts: { exclude?: string[]; model?: string; strategy?: string }) => any;
  begin: (name: string) => any;
  end: (name: string, result: TaskResult) => any;
}): AccountAcquirer {
  // 占位/结算只走注入的 begin/end：这正是「记账来源只有一份」的落脚点。
  function leaseFor(name: string, model: string): AccountLease {
    begin(name);
    let released = false;
    return {
      account: name,
      model,
      startedAt: Date.now(),
      get released() {
        return released;
      },
      release(result?: TaskResult) {
        if (released) return false;
        released = true;
        end(name, result ?? MISSING_RESULT);
        return true;
      },
    };
  }

  return Object.assign(
    ({ model, exclude = [], strategy }: AccountAcquireOptions = {}): AccountAcquireResult => {
      const picked = pick({ exclude, model, strategy });
      if (!picked?.name) {
        return {
          lease: null,
          reason: picked?.reason,
          retryAt: picked?.retryAt,
          retryableNow: picked?.retryableNow,
        };
      }
      return { lease: leaseFor(picked.name, model || ''), strategy: picked.strategy };
    },
    {
      forAccount(
        account: string,
        { model = '' }: AccountReacquireOptions = {},
      ): AccountReacquireResult {
        return { lease: leaseFor(account, model) };
      },
    },
  );
}

/** 兼容入口：占位 → 执行 → 结算，异常也保证释放。 */
export async function withAccountLease<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
  const lease = beginLease(name);
  let result: TaskResult | undefined;
  try {
    const value = await fn();
    result = value as TaskResult;
    return value;
  } finally {
    lease.release(result || MISSING_RESULT);
  }
}
