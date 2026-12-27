/**
 * 号池落盘与缓存。
 *
 * 一次请求要碰两次号池（占位 / 结算），而 pool.json 有近 100 KB，其中约六成是
 * 面板的时序数据。每次都全量解析 + 全量重写，12 并发时每波就是 24 次 100 KB 的
 * 同步 I/O。这里做两件事：
 *
 *   1. 读走内存缓存：只有磁盘签名（ino + mtime + size）变了才重新解析；
 *   2. 写分两类：配置类同步落盘，统计类合并 —— 空闲 500 ms 后写，
 *      持续有流量时最多 2 s 一次。
 *
 * 别的进程（wb pool、另一个 bridge）改了文件时按「配置以磁盘为准、统计以内存
 * 为准」合并：既不会把对方刚改的配置改回去，也不会丢掉还没落盘的计数。
 * 已知代价：对方写入时若把尚未落盘的冷却带走了，该号会再撞一次 429 才重新进冷却。
 */

import fs from 'node:fs';
import { POOL_FILE, ensureBridgeDirs, writeJson } from '../paths.js';
import { warn } from '../log.js';
import { normalizeSeries } from '../stats.js';
import {
  STRATEGIES,
  emptyPool,
  inflightOf,
  normalizeEntry,
  refreshEntries,
} from './account-state.ts';
import { syncCooldownState } from './cooldown.ts';

const FLUSH_DELAY_MS = 500;
const FLUSH_MAX_DELAY_MS = 2000;

/** cache.pool 是「磁盘 + 未落盘统计」的唯一内存副本，调用方直接改它。 */
let cache: { pool: any; sig: any } | null = null;
let dirty = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let firstDirtyAt = 0;
let exitHooksInstalled = false;

function fileSignature(): any {
  try {
    const s = fs.statSync(POOL_FILE);
    return { ino: s.ino, mtimeMs: s.mtimeMs, size: s.size };
  } catch {
    return null;
  }
}

function sameSignature(a: any, b: any): boolean {
  if (!a || !b) return !a && !b;
  return a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

/** 只从磁盘读一次并规范化；调用方是缓存层，其他代码一律走 readPool()。 */
function loadPoolFromDisk(): { pool: any; sig: any } {
  let raw = null;
  let sig = null;
  try {
    sig = fileSignature();
    raw = JSON.parse(fs.readFileSync(POOL_FILE, 'utf8'));
  } catch {
    raw = null; // 文件不存在或内容损坏：按空池起步，不阻断请求
  }
  const pool = { ...emptyPool(), ...(raw || {}) };
  if (!pool.accounts || typeof pool.accounts !== 'object') pool.accounts = {};
  if (!STRATEGIES[pool.strategy]) pool.strategy = 'balanced';
  pool.series = normalizeSeries(pool.series);

  // inflight 是进程内状态；磁盘只保存统计，运行时值从内存覆盖回来。
  for (const [name, e] of Object.entries(pool.accounts)) {
    pool.accounts[name] = normalizeEntry(name, e);
  }
  return { pool, sig };
}

/** 别的进程能改的字段：配置、启停、冷却。其余（统计、时序）归本进程所有。 */
const CONFIG_FIELDS = ['enabled', 'weight', 'maxConcurrency', 'budgetTokens'];

/**
 * 合并「刚读到的磁盘快照」与「内存里还没落盘的池」。
 *   配置 / 冷却 / 启停 ← 磁盘（用户刚改的要立刻生效）
 *   统计 / 时序 / 最近使用 ← 内存（还没落盘的计数不能丢）
 */
function mergeDiskConfig(disk: any, mine: any): any {
  const out = { ...disk, series: mine.series };
  out.accounts = { ...disk.accounts };
  for (const [name, m] of Object.entries(mine.accounts || {})) {
    const d = out.accounts[name];
    if (!d) {
      out.accounts[name] = m;
      continue;
    }
    const e = { ...(m as any), inflight: inflightOf(name) };
    for (const k of CONFIG_FIELDS) e[k] = d[k];
    e.cooldowns = d.cooldowns;
    e.cooldownUntil = d.cooldownUntil;
    e.failures = d.failures;
    e.status = d.status;
    // 跨天时「今日」不是同一天，磁盘那份才是今天
    if (d.day !== (m as any).day) {
      e.day = d.day;
      e.today = d.today;
      e.days = d.days;
    }
    syncCooldownState(e, Date.now());
    out.accounts[name] = e;
  }
  return out;
}

/**
 * 有缓存就复用，没有或磁盘变了才重新解析。
 *
 * 磁盘变化来自别的进程（wb pool、另一个 bridge）。此时统计以内存为准：
 * 本进程还没落盘的计数不能被一份更旧的磁盘快照覆盖，否则请求结束就白记了。
 * 配置、冷却、series 以磁盘为准 —— 用户刚在面板上改的东西要立刻生效。
 */
function readPool(): any {
  const sig = fileSignature();
  if (!cache) {
    cache = loadPoolFromDisk();
    installExitHooks();
  } else if (!sameSignature(sig, cache.sig) && !(dirty && !sig)) {
    // 签名变了（含文件被删）就以磁盘重来；只有「文件不见但还有没落盘的统计」例外 ——
    // 那份统计是仅存的数据，不能被一次删除抹掉。
    const fresh = loadPoolFromDisk();
    // 没有待落盘的统计时直接以磁盘为准；有则合并，两边都不丢。
    cache.pool = dirty ? mergeDiskConfig(fresh.pool, cache.pool) : fresh.pool;
    cache.sig = fresh.sig;
  }
  // 每次读都要重算：inflight 是本进程的实时值，冷却会随时间自然过期，
  // 跨天要归档 —— 这些都不能停在「上一次解析那一刻」的状态。
  refreshEntries(cache.pool);
  return cache.pool;
}

/** 兼容旧调用名：从缓存读，不每次都碰磁盘。 */
export function loadPool(): any {
  return readPool();
}

/**
 * 真正落盘。写失败只记 warn 并保留脏标记，下一次再试 ——
 * 一次磁盘错误不能让请求失败。
 */
export function flushPool(): boolean {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  if (!cache || !dirty) return false;
  try {
    ensureBridgeDirs();
    writeJson(POOL_FILE, cache.pool);
    cache.sig = fileSignature();
    dirty = false;
    firstDirtyAt = 0;
    return true;
  } catch (err: any) {
    warn(`pool 落盘失败，保留脏标记：${err.message}`);
    return false;
  }
}

/**
 * 统计类写：合并后再落盘。空闲 500 ms 后写；持续有流量时最多 2 s 一次。
 * 显式落盘的配置写不走这里，直接 savePool()。
 */
export function markPoolDirty(): void {
  dirty = true;
  const now = Date.now();
  if (!firstDirtyAt) firstDirtyAt = now;
  if (now - firstDirtyAt >= FLUSH_MAX_DELAY_MS) {
    flushPool();
    return;
  }
  if (flushTimer) clearTimeout(flushTimer);
  const wait = Math.max(0, Math.min(FLUSH_DELAY_MS, firstDirtyAt + FLUSH_MAX_DELAY_MS - now));
  flushTimer = setTimeout(flushPool, wait);
  // 不能因为一个待落盘的统计把进程钉在事件循环里
  flushTimer.unref?.();
}

const EXIT_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * 退出前把合并窗口里的统计写完。
 *
 * 'exit' 钩子只在正常退出时跑；被 SIGINT/SIGTERM 打断时进程直接结束，钩子不会执行。
 * 所以信号也要接，但只在没有别的处理者时才由我们 exit —— 否则 Ctrl+C 会被这里
 * 抢先吞掉（安装顺序在我们之后的其他处理者就再也不会执行）。判据是 once 包装器
 * 在调用前已被移除：此时 listenerCount 为 0 说明确实只剩我们。
 */
function installExitHooks(): void {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  process.once('exit', () => {
    try {
      flushPool();
    } catch {
      /* 退出路径上不能再抛 */
    }
  });
  for (const signal of EXIT_SIGNALS) {
    process.once(signal, () => {
      try {
        flushPool();
      } catch {
        /* 退出路径上不能再抛 */
      }
      if (process.listenerCount(signal) === 0) process.exit(0);
    });
  }
}

/** 配置类写：先更新缓存再把整份文件同步写下去，保证别的进程立刻看到。 */
export function savePool(pool: any): any {
  // 没读过就写：先建缓存，否则 flushPool 会因为「没有缓存」直接跳过这次落盘
  if (!cache) {
    cache = { pool, sig: null };
    installExitHooks();
  } else if (pool !== cache.pool) {
    cache.pool = pool;
  }
  dirty = true;
  flushPool();
  return pool;
}
