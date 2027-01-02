/**
 * 积分轮询器：不直接依赖 DOM、core.ts 或全局定时器。
 *
 * 控制器注入请求函数、暂停判定、回调与定时器，方便在 Node 里直接验证
 * 30 秒固定刷新、重叠保护、手动强制刷新与过期响应丢弃。
 */
export const CREDITS_REFRESH_MS = 30000;

interface LoaderOptions {
  request: (path: string) => Promise<any>;
  isPaused?: () => boolean;
  onUpdate?: (snapshot: any, meta: { error: string | null; loading: boolean; started: boolean }) => void;
  intervalMs?: number;
  setInterval?: (fn: () => void, ms: number) => any;
  clearInterval?: (id: any) => void;
  now?: () => number;
}

function messageOf(error: any): string {
  return String((error && error.message) ? error.message : (error || '积分查询失败')).slice(0, 160);
}

export function createCreditsLoader(options: LoaderOptions) {
  const opts = options || ({} as LoaderOptions);
  const request = opts.request;
  if (typeof request !== 'function') throw new Error('credits loader requires request(path)');
  const isPaused = opts.isPaused || function() { return false; };
  const onUpdate = opts.onUpdate || function() { /* 默认无回调 */ };
  const intervalMs = Math.max(1, Number(opts.intervalMs) || CREDITS_REFRESH_MS);
  const setIntervalImpl = opts.setInterval || ((fn: () => void, ms: number) => setInterval(fn, ms));
  const clearIntervalImpl = opts.clearInterval || ((id: any) => clearInterval(id));
  const now = opts.now || (() => Date.now());

  let snapshot: any = null;
  let error: string | null = null;
  let loading = false;
  let started = false;
  let timer: any = null;
  let epoch = 0;
  let active: { task: Promise<any> | null } | null = null;
  let queued: { waiters: Array<(v: any) => void>; visible: boolean } | null = null;
  let beforeStart: { promise: Promise<any>; resolve: (v: any) => void } | null = null;

  function notify(): void {
    onUpdate(snapshot, { error, loading, started });
  }

  function failureSnapshot(errorValue: unknown) {
    // 刷新失败时旧余额已经不能代表当前值：覆盖为明确的失败态，
    // 而不是继续显示旧数字或把失败伪装成 0。
    return {
      ok: false,
      updatedAt: snapshot && snapshot.updatedAt ? snapshot.updatedAt : now(),
      total: null,
      complete: false,
      accounts: [],
      failedAccounts: [],
      autoDisableOnZero: snapshot ? !!snapshot.autoDisableOnZero : false,
      ttlMs: snapshot && snapshot.ttlMs ? snapshot.ttlMs : intervalMs,
      message: messageOf(errorValue),
    };
  }

  function launch(force: boolean): Promise<any> {
    // 首屏可能会在 start() 之前调用一次普通 load；不让它偷偷发积分请求，
    // 所有首个查询都由 start() 统一发起，避免一个请求结束后定时器仍按旧相位跳。
    if (!started) return Promise.resolve(snapshot);
    const requestEpoch = epoch;
    const token: { task: Promise<any> | null } = { task: null };
    active = token;
    loading = true;
    notify();

    token.task = Promise.resolve().then(function() {
      return request(force ? '/api/credits?refresh=1' : '/api/credits');
    }).then(function(value) {
      if (requestEpoch !== epoch || active !== token) return snapshot;
      snapshot = value;
      error = null;
      return snapshot;
    }, function(errorValue) {
      if (requestEpoch !== epoch || active !== token) return snapshot;
      snapshot = failureSnapshot(errorValue);
      error = messageOf(errorValue);
      return snapshot;
    }).then(function(value) {
      if (requestEpoch !== epoch || active !== token) return value;
      active = null;
      loading = false;
      const next = queued;
      queued = null;
      if (next && next.visible && started) {
        const forced = launch(true);
        forced.then(function(result) {
          next.waiters.forEach(function(resolve) { resolve(result); });
        });
      } else {
        notify();
      }
      return value;
    });
    return token.task as Promise<any>;
  }

  function run(force: boolean): Promise<any> {
    if (active && active.task) {
      if (!force) return active.task;
      if (!queued) queued = { waiters: [], visible: true };
      return new Promise(function(resolve) { (queued as NonNullable<typeof queued>).waiters.push(resolve); });
    }
    if (force && !started) {
      if (!beforeStart) {
        let resolveFn: (v: any) => void = function() {};
        const promise = new Promise(function(resolve) { resolveFn = resolve; });
        beforeStart = { promise, resolve: resolveFn };
      }
      return beforeStart.promise;
    }
    return launch(!!force);
  }

  function start(): void {
    if (started) return;
    started = true;
    // epoch 只增不减：stop/start 不能与旧请求共用代际号，否则迟到响应会回写。
    epoch += 1;
    void run(false);
    if (beforeStart) {
      const queuedBeforeStart = beforeStart;
      beforeStart = null;
      const promise = active && active.task ? active.task : Promise.resolve(snapshot);
      promise.then(function(result) { queuedBeforeStart.resolve(result); });
    }
    timer = setIntervalImpl(function() {
      if (!started || isPaused()) return;
      // 轮询必须显式穿透服务端的 30 秒 TTL；否则缓存相位可能把一次
      // 取数推迟到下一个周期，页面实际上变成约 60 秒才看到新值。
      void run(true);
    }, intervalMs);
  }

  function stop(): void {
    started = false;
    if (queued) queued.visible = false;
    if (beforeStart) {
      const pendingBeforeStart = beforeStart;
      beforeStart = null;
      pendingBeforeStart.resolve(snapshot);
    }
    if (timer !== null) {
      clearIntervalImpl(timer);
      timer = null;
    }
    epoch += 1;
    active = null;
    loading = false;
    if (queued) {
      const cancelled = queued;
      queued = null;
      cancelled.waiters.forEach(function(resolve) { resolve(snapshot); });
    }
  }

  function refresh(): Promise<any> {
    return run(true);
  }

  return {
    get snapshot() { return snapshot; },
    get error() { return error; },
    get loading() { return loading; },
    get started() { return started; },
    start,
    stop,
    refresh,
    get intervalMs() { return intervalMs; },
  };
}
