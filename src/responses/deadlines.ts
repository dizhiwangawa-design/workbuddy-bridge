/**
 * 一次请求的定时器板：首字、空闲、总预算、finish grace、keepalive。
 *
 * 这部分以前散在 setupAttempt 的闭包里，靠 5 个 `let` 变量和「clear 之后必须置空」
 * 的口头约定维持。置空不是洁癖：`applyDocument` 用 `!finishGraceTimer` 判断
 * 「这一轮还没武装过 grace」，只 clearTimeout 不置空，续跑轮看到残留的 Timer 就
 * 永不武装，请求要挂到 idleTimeout 才收尾。把这条不变量关进模块，外部只能通过
 * 方法操作，不再有漏置空的可能。
 */

import { runtimeError } from './errors.ts';

export type DeadlineKind = 'first_byte_timeout' | 'idle_timeout' | 'total_timeout';

export interface DeadlineConfig {
  firstByteTimeoutMs?: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  finishGraceMs?: number;
}

export interface DeadlineTimers {
  armFirstByte(): void;
  /** 第一个字节到达：首字定时器功成身退。 */
  clearFirstByte(): void;
  /** 总预算到期时刻只取一次，续跑复用它，而不是给第二轮一份新预算。 */
  armTotal(): void;
  resetIdle(): void;
  /** 收到 finish_reason 后给上游一点收尾时间；已武装过则不再重复。 */
  armFinishGrace(onGrace: () => void): void;
  startKeepalive(everyMs: number, onPing: () => void): void;
  clear(): void;
}

export function createDeadlineTimers({
  config,
  now = Date.now,
  onTimeout,
}: {
  config: DeadlineConfig;
  now?: () => number;
  onTimeout: (kind: DeadlineKind, error: Error) => void;
}): DeadlineTimers {
  let firstByteTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let totalTimer: ReturnType<typeof setTimeout> | null = null;
  let finishGraceTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let totalDeadline = 0;

  const clearTimer = (timer: ReturnType<typeof setTimeout> | null): void => {
    if (timer) clearTimeout(timer);
  };

  return {
    armFirstByte() {
      if (!config.firstByteTimeoutMs) return;
      firstByteTimer = setTimeout(() => onTimeout(
        'first_byte_timeout',
        runtimeError('upstream first byte timed out', 'UPSTREAM_FIRST_BYTE_TIMEOUT', { status: 504 }),
      ), config.firstByteTimeoutMs);
      firstByteTimer.unref?.();
    },

    clearFirstByte() {
      clearTimer(firstByteTimer);
      firstByteTimer = null;
    },

    armTotal() {
      if (!config.totalTimeoutMs) return;
      clearTimer(totalTimer);
      totalTimer = null;
      totalDeadline ||= now() + config.totalTimeoutMs;
      const remaining = Math.max(0, totalDeadline - now());
      totalTimer = setTimeout(() => onTimeout(
        'total_timeout',
        runtimeError('upstream request exceeded its total timeout', 'UPSTREAM_TIMEOUT', { status: 504 }),
      ), remaining);
      totalTimer.unref?.();
    },

    resetIdle() {
      clearTimer(idleTimer);
      idleTimer = null;
      if (!config.idleTimeoutMs) return;
      idleTimer = setTimeout(() => onTimeout(
        'idle_timeout',
        runtimeError('upstream stream became idle', 'UPSTREAM_IDLE_TIMEOUT', { status: 504 }),
      ), config.idleTimeoutMs);
      idleTimer.unref?.();
    },

    armFinishGrace(onGrace) {
      if (finishGraceTimer) return;
      finishGraceTimer = setTimeout(onGrace, config.finishGraceMs || 0);
      finishGraceTimer.unref?.();
    },

    startKeepalive(everyMs, onPing) {
      pingTimer = setInterval(onPing, everyMs);
      pingTimer.unref?.();
    },

    clear() {
      clearTimer(firstByteTimer);
      clearTimer(idleTimer);
      clearTimer(totalTimer);
      clearTimer(finishGraceTimer);
      if (pingTimer) clearInterval(pingTimer);
      firstByteTimer = null;
      idleTimer = null;
      totalTimer = null;
      finishGraceTimer = null;
      pingTimer = null;
    },
  };
}
