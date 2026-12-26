'use strict';

/**
 * 风控保护层。
 *
 * 115 对同一账号的接口调用频率非常敏感：短时间并发过高、或一分钟内请求过百，
 * 会返回“请求过于频繁”（errno 911 之类）甚至短时封控。这里提供三件套：
 *
 *  1. RateLimiter —— 全局并发上限 + 相邻请求最小间隔 + 每分钟预算 + 冷却期，
 *     并识别限流错误后指数退避；写操作可标记为串行（weight 语义见 run()）。
 *  2. TtlCache —— 目录/空间/直链的短时缓存，翻页返回时不再重复打接口。
 *  3. Semaphore —— 限制同时进行的下载代理数量（NAS 出口带宽 + CDN 侧限流）。
 */

function abortError(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error) {
    try { reason.aborted = true; } catch { /* 忽略不可扩展的 reason */ }
    return reason;
  }
  const err = new Error('请求已取消');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.aborted = true;
  return err;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError(signal));
      return;
    }
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(abortError(signal));
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, Number(ms) || 0));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

const DEFAULTS = {
  concurrency: 2,
  minIntervalMs: 400,
  maxPerMinute: 60,
  cooldownMs: 30000,
};

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

class RateLimiter {
  constructor(options = {}) {
    this.stats = { requests: 0, retries: 0, throttled: 0, errors: 0, cacheHits: 0 };
    this.queue = [];
    this.running = 0;
    this.lastStart = 0;
    this.windowStart = Date.now();
    this.windowCount = 0;
    this.cooldownUntil = 0;
    this.timer = null;
    this.configure(options);
  }

  configure(options = {}) {
    this.options = {
      concurrency: clampInt(options.concurrency, 1, 8, DEFAULTS.concurrency),
      minIntervalMs: clampInt(options.minIntervalMs, 0, 10000, DEFAULTS.minIntervalMs),
      maxPerMinute: clampInt(options.maxPerMinute, 6, 3000, DEFAULTS.maxPerMinute),
      cooldownMs: clampInt(options.cooldownMs, 1000, 600000, DEFAULTS.cooldownMs),
    };
    if (this.running === 0) this.pump();
    return this.options;
  }

  get pending() {
    return this.queue.length;
  }

  /** 触发一次冷却：被 115 判定限流后暂停派发。 */
  penalize(ms, reason = '') {
    const wait = Math.max(ms, 0);
    this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + wait);
    this.stats.throttled += 1;
    if (reason) this.stats.lastThrottle = reason.slice(0, 120);
    return wait;
  }

  snapshot() {
    return {
      options: { ...this.options },
      stats: { ...this.stats },
      pending: this.queue.length,
      running: this.running,
      cooldownMs: Math.max(0, this.cooldownUntil - Date.now()),
      windowCount: this.windowCount,
    };
  }

  /**
   * 排队执行一次请求。
   * @param {() => Promise<any>} fn
   * @param {{serial?: boolean, signal?: AbortSignal}} [opts] serial=true 时等待所有在途请求结束再执行（写操作）
   */
  run(fn, opts = {}) {
    return new Promise((resolve, reject) => {
      const signal = opts.signal || null;
      if (signal && signal.aborted) {
        reject(abortError(signal));
        return;
      }
      const job = { fn, resolve, reject, serial: Boolean(opts.serial), signal, onAbort: null };
      if (signal) {
        job.onAbort = () => {
          const index = this.queue.indexOf(job);
          if (index !== -1) this.queue.splice(index, 1);
          signal.removeEventListener('abort', job.onAbort);
          reject(abortError(signal));
          this.pump();
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      this.queue.push(job);
      this.pump();
    });
  }

  /**
   * 取消所有排队中的任务（进程退出、测试清理用）。在途请求不受影响。
   * @param {Error} [err]
   */
  abortAll(err) {
    const reason = err || new Error('limiter aborted');
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const pending = this.queue.splice(0);
    for (const job of pending) {
      if (job.signal && job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
      job.reject(reason);
    }
    return pending.length;
  }

  pump() {
    if (this.timer || (!this.queue.length && this.running === 0)) return;

    const now = Date.now();
    if (this.running >= this.options.concurrency) return;

    // 冷却期：整体暂停派发
    if (now < this.cooldownUntil) {
      this.schedule(this.cooldownUntil - now);
      return;
    }

    // 每分钟预算：窗口到期后重置
    if (now - this.windowStart >= 60000) {
      this.windowStart = now;
      this.windowCount = 0;
    }
    if (this.windowCount >= this.options.maxPerMinute) {
      this.schedule(60000 - (now - this.windowStart) + 50);
      return;
    }

    const job = this.queue[0];
    if (!job) return;

    // 写操作需要独占：等在途请求全部结束
    if (job.serial && this.running > 0) return;

    const wait = this.lastStart ? Math.max(0, this.options.minIntervalMs - (now - this.lastStart)) : 0;
    if (wait > 0) {
      this.schedule(wait);
      return;
    }

    this.queue.shift();
    if (job.signal && job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
    this.running += 1;
    this.windowCount += 1;
    this.stats.requests += 1;
    this.lastStart = now;

    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, (err) => {
        this.stats.errors += 1;
        job.reject(err);
      })
      .finally(() => {
        this.running -= 1;
        this.pump();
      });

    if (this.queue.length) this.pump();
  }

  schedule(delay) {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pump();
    }, Math.max(10, Math.min(delay, 60000)));
  }
}

class TtlCache {
  constructor(max = 300) {
    this.max = max;
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expires <= Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    // 触碰一次，LRU 淘汰时保留热数据
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value, ttlMs) {
    if (!(ttlMs > 0)) return value;
    if (this.map.size >= this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, { value, expires: Date.now() + ttlMs });
    return value;
  }

  deletePrefix(prefix) {
    for (const key of [...this.map.keys()]) {
      if (key.startsWith(prefix)) this.map.delete(key);
    }
  }

  /** 精确删一个 key（秒传/建目录后要立刻看到变化时用）。 */
  delete(key) {
    this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

class Semaphore {
  constructor(limit = 2) {
    this.limit = limit;
    this.active = 0;
    this.waiters = [];
  }

  setLimit(limit) {
    this.limit = Math.max(1, Math.round(limit) || 1);
    while (this.active < this.limit && this.waiters.length) {
      this.active += 1;
      this.waiters.shift()();
    }
  }

  async acquire() {
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise((resolve) => this.waiters.push(resolve));
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) {
      this.active += 1;
      next();
    }
  }

  async run(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

/** 指数退避（带抖动），用于限流后重试。 */
function backoffDelay(attempt, baseMs = 1200) {
  const base = baseMs * Math.pow(2, Math.max(0, attempt - 1));
  return Math.min(60000, Math.round(base * (1 + Math.random() * 0.4)));
}

/** 判断错误是否属于“被限流/可重试”。 */
const THROTTLE_CODES = new Set([911, 990013, 990023, 990030, 429]);
const THROTTLE_PATTERN = /频繁|过于频繁|稍后|稍候|限流|rate limit|too many|try again/i;

function isThrottleError(err) {
  if (!err) return false;
  if (err.status === 429 || err.status === 503) return true;
  if (THROTTLE_CODES.has(Number(err.code))) return true;
  return THROTTLE_PATTERN.test(String(err.message || ''));
}

module.exports = {
  RateLimiter,
  TtlCache,
  Semaphore,
  backoffDelay,
  isThrottleError,
  sleep,
  abortError,
  DEFAULTS,
};
