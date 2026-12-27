import { runTask } from './runner.js';
import {
  acquire,
  beginLease,
  isQuotaError,
  resetCooldown,
  syncPool,
} from './pool.js';
import { debug } from './log.js';

/**
 * 一次任务 = 选号 → 执行 → 记账，失败时换号重试。
 *
 * 只有「还没产出任何内容」的失败才会换号：
 * 已经写了文件、或已经吐出半截答案的任务重跑，可能造成重复副作用，
 * 这种宁可把错误原样抛回去，也不要偷偷再执行一遍。
 */

const RETRYABLE = new Set(['AUTH_REQUIRED', 'COOLDOWN', 'QUOTA_EXCEEDED']);

/**
 * 租约内执行：成功、失败、抛异常都在 finally 里结算一次。
 * release 幂等，救援采样复用同一个租约时不会被记两次账。
 */
async function runOnLease(lease, options) {
  let result;
  try {
    result = await runTask({ ...options, account: lease.account });
    return result;
  } finally {
    lease.release(result || {
      ok: false,
      code: 'DISPATCH_ERROR',
      error: '任务在执行前或执行中抛出异常',
      durationMs: 0,
    });
  }
}

async function runMeteredTask(account, options) {
  return runOnLease(beginLease(account), options);
}

export async function dispatchTask(options = {}) {
  const { account, ...rest } = options;

  // 显式指定账号：不参与调度，也不换号（用户点名要用这个号）
  if (account && account !== 'auto') {
    const res = await runMeteredTask(account, rest);
    return { ...res, attempts: [{ account, code: res.code, ok: res.ok }] };
  }

  const pool = syncPool();
  const maxAttempts = Math.max(1, Math.min(Number(pool.maxAttempts) || 3, 5));
  const tried = [];
  const attempts = [];
  let last = null;

  for (let i = 0; i < maxAttempts; i++) {
    const { lease, reason, retryAt } = acquire({ exclude: tried });

    if (!lease) {
      if (!attempts.length) {
        return {
          ok: false,
          code: 'POOL_EMPTY',
          text: '',
          error: `号池里没有可用账号（${reason}）`,
          hint: retryAt
            ? `最早 ${Math.ceil((retryAt - Date.now()) / 1000)} 秒后有账号结束冷却`
            : '执行 wb login 扫码添加账号，或在 wb admin 里启用/重置账号',
          attempts,
          retryAt,
        };
      }
      break;
    }

    tried.push(lease.account);
    debug(`dispatch → ${lease.account}（第 ${i + 1} 次）`);

    const res = await runOnLease(lease, rest);

    attempts.push({ account: lease.account, code: res.code, ok: res.ok, durationMs: res.durationMs });
    last = { ...res, account: lease.account };

    if (res.ok) return { ...last, attempts };

    // 已产出内容就不重试，避免重复副作用。
    // 但「未登录 / 被限流」时 CLI 也会回一句错误文本，那不算产出，该换号就换号。
    const infraFailure = res.code === 'AUTH_REQUIRED' || res.code === 'RATE_LIMITED';
    const hasOutput = !infraFailure && Boolean((res.text || '').trim());
    if (!RETRYABLE.has(res.code) || hasOutput || res.code === 'ABORTED') break;
    if (res.code === 'TIMEOUT') break;

    debug(`${lease.account} 失败（${res.code}），换下一个号`);
  }

  if (!last) {
    return {
      ok: false,
      code: 'POOL_EMPTY',
      text: '',
      error: '号池里没有可用账号',
      attempts,
    };
  }

  const hint = attempts.length > 1 ? `已尝试 ${attempts.map((a) => a.account).join(' → ')}` : undefined;
  return { ...last, attempts, hint: last.hint || hint };
}

/** 面板上的「测试」按钮：用最短的提示词确认账号真的能出话。 */
export async function probeAccount(name) {
  const started = Date.now();
  const res = await runMeteredTask(name, {
    prompt: 'reply with the single word: ok',
    timeoutMs: 60000,
    extraArgs: ['--max-turns', '1'],
  });
  if (res.code === 'AUTH_REQUIRED') resetCooldown(name);
  return {
    ok: res.ok,
    code: res.code,
    error: res.error,
    text: (res.text || '').slice(0, 120),
    durationMs: Date.now() - started,
    quotaError: isQuotaError(res),
  };
}
