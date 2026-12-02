'use strict';

/**
 * 多账号池：主账号 + 若干辅助账号。
 *
 * 背景：115 对单账号每天有下载额度（社区反馈约 500GB–1TB），超了之后会被限速到
 * 20MB/s 左右，而且恢复不一定是次日 0 点。这个模块只负责「选谁来下」：
 *
 *   - 主账号额度没用完 → 用主账号；
 *   - 主账号额度用完 / 被限速 → 挑一个可用的辅助账号，调用方再走转存（transfer.js）；
 *   - 辅助账号按添加顺序使用，都不可用就回退主账号（慢速也比下不了强）。
 *
 * 状态分两层：
 *   - policy：用户配置（模式、每日上限、限速阈值、冷却时长…），存在 store 里；
 *   - runtime：每账号今日已用字节 + 限速状态，同样持久化（重启后不会把「限速中」忘了）。
 *
 * 所有 cookie 只留在后端，snapshot() 给前端的数据里绝不出现 cookie。
 */

const { Api115, parseCookie } = require('./api115');

const MAIN_ID = 'main';
const GB = 1024 * 1024 * 1024;

const DEFAULT_POLICY = Object.freeze({
  // always：每个新下载都先转存到辅助账号，再用辅助账号下载（转存加速，不等检测）；
  // auto：主账号被检测到限速后才转存；manual：只在手动点「转存」时用辅助账号；
  // off：只用主账号；wait：主账号限速时排队等，不转存。
  mode: 'always',
  // 每日上限只作为「用量参考」展示，不再当硬门槛：是否换账号由速度决定（见 startThrottleWatch）。
  dailyLimitGB: 600,
  // 速度低于这个值（MB/s）持续约 2 分钟就判定限速，换辅助账号。
  throttleMBps: 10,
  // 判定限速后冷却多久再试（115 的限速可能持续一两天，默认保守 6 小时）。
  cooldownHours: 6,
  deleteAfterDownload: true,
  transferRoot: '115drive转存',
  // 秒传未命中（115 池子里没有这份内容）时，用「主账号建分享 → 辅助账号转存」兜底。
  // 也是云端复制、不产生下载流量，代价是会留下一次分享记录（转存完立即撤销）。
  shareFallback: true,
});

const DEFAULT_RUNTIME = Object.freeze({
  day: '',
  bytes: 0,
  state: 'normal', // normal | throttled
  until: 0,
  reason: '',
  lowSamples: 0,
  markedAt: 0,
});

/** 北京时间（UTC+8）的日期键：115 的额度按北京时间算。 */
function dayKey(now = new Date()) {
  const t = new Date(now.getTime() + 8 * 3600 * 1000);
  const y = t.getUTCFullYear();
  const m = String(t.getUTCMonth() + 1).padStart(2, '0');
  const d = String(t.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function toNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function maskUid(uid) {
  const text = String(uid || '');
  if (text.length <= 4) return text ? `${text[0]}***` : '';
  return `${text.slice(0, 3)}***${text.slice(-2)}`;
}

class AccountPool {
  /**
   * @param {object} opts
   * @param {object} [opts.store]   持久化存储（save/load 由外部负责）
   * @param {() => object} opts.getMainApi 主账号的 Api115 实例（server 里那一个）
   * @param {(cookie: object) => object} [opts.makeApi] 创建辅助账号客户端（测试可注入假实现）
   * @param {(err: Error) => void} [opts.onError]
   * @param {(entry: object) => void} [opts.onLog]
   */
  constructor({ store, getMainApi, makeApi, onError, onLog } = {}) {
    this.store = store || null;
    this.getMainApi = getMainApi || (() => null);
    this.makeApi =
      makeApi || ((cookie) => new Api115({ cookie, limits: (store && store.get('limits')) || undefined }));
    this.onError =
      onError || ((err) => console.error('[115drive] accounts:', (err && err.message) || err));
    this.onLog = onLog || null;

    /** @type {Map<string, {id:string,name:string,cookie:object,enabled:boolean,isMain:boolean,api:object,user:object,space:object,refreshedAt:number,lastError:string}>} */
    this.entries = new Map();
    this.policy = { ...DEFAULT_POLICY, ...((store && store.get('accountPolicy')) || {}) };
    this.runtime = { ...((store && store.get('accountRuntime')) || {}) };
    this.loaded = false;
  }

  // ------------------------------------------------------------------ 生命周期

  load() {
    if (this.loaded) return this;
    this.loaded = true;
    const mainCookie = (this.store && this.store.get('cookie')) || {};
    this.entries.set(MAIN_ID, {
      id: MAIN_ID,
      name: '主账号',
      cookie: mainCookie,
      enabled: true,
      isMain: true,
      api: null,
      user: null,
      space: null,
      refreshedAt: 0,
      lastError: '',
    });
    const saved = (this.store && this.store.get('accounts')) || [];
    for (const item of Array.isArray(saved) ? saved : []) {
      if (!item || !item.id || item.id === MAIN_ID) continue;
      const cookie = item.cookie || {};
      if (!cookie.UID) continue;
      this.entries.set(String(item.id), {
        id: String(item.id),
        name: String(item.name || `辅助账号 ${this.entries.size}`),
        cookie,
        enabled: item.enabled !== false,
        isMain: false,
        api: null,
        user: null,
        space: null,
        refreshedAt: 0,
        lastError: '',
      });
    }
    this.syncMainCookie();
    this.rollover();
    return this;
  }

  /** 主账号 cookie 变了（登录/换号）时，把主条目同步过去。 */
  syncMainCookie() {
    const main = this.entries.get(MAIN_ID);
    if (!main || !this.store) return;
    const cookie = this.store.get('cookie') || {};
    if (cookie.UID !== main.cookie.UID || cookie.SEID !== main.cookie.SEID) {
      main.cookie = cookie;
      main.user = null;
      main.space = null;
      main.refreshedAt = 0;
    }
  }

  /** 客户端实例：主账号用 server 注入的那一个，辅助账号按需创建。 */
  api(id) {
    const entry = this.entries.get(String(id || MAIN_ID));
    if (!entry) return this.getMainApi();
    if (entry.isMain) return this.getMainApi();
    if (!entry.api) entry.api = this.makeApi(entry.cookie);
    return entry.api;
  }

  // ------------------------------------------------------------------ 账号管理

  /** 辅助账号列表（不含主账号）。 */
  auxList() {
    return [...this.entries.values()].filter((entry) => !entry.isMain);
  }

  async add(rawCookie, name) {
    const cookie = parseCookie(rawCookie);
    if (!cookie.UID || !cookie.SEID) {
      throw Object.assign(new Error('Cookie 缺少 UID/SEID，请从 115 网页端完整复制'), { status: 400 });
    }
    const main = this.entries.get(MAIN_ID);
    if (main && String(main.cookie.UID) === String(cookie.UID)) {
      throw Object.assign(new Error('这就是主账号，不能添加为辅助账号'), { status: 400 });
    }
    const existing = this.auxList().find((entry) => String(entry.cookie.UID) === String(cookie.UID));
    if (existing) {
      existing.cookie = cookie;
      existing.api = null;
      existing.refreshedAt = 0;
      existing.lastError = '';
      await this.persist();
      return this.snapshotEntry(existing);
    }

    const api = this.makeApi(cookie);
    let user;
    try {
      const ok = await api.checkLogin();
      if (!ok) throw new Error('Cookie 无效或已过期');
      user = await api.getUser();
    } catch (err) {
      throw Object.assign(new Error(`辅助账号登录失败：${(err && err.message) || err}`), {
        status: 400,
        code: 'AUX_LOGIN_FAILED',
      });
    }

    const id = `a${user.userId || cookie.UID}`;
    const entry = {
      id,
      name: String(name || user.userName || `辅助账号 ${this.auxList().length + 1}`),
      cookie,
      enabled: true,
      isMain: false,
      api,
      user,
      space: null,
      refreshedAt: Date.now(),
      lastError: '',
    };
    this.entries.set(id, entry);
    this.runtime[id] = { ...DEFAULT_RUNTIME, day: dayKey() };
    await this.persist();
    this.log(`已添加辅助账号：${entry.name}（UID ${maskUid(entry.cookie.UID)}）`);
    return this.snapshotEntry(entry);
  }

  async update(id, patch = {}) {
    const entry = this.entries.get(String(id));
    if (!entry) throw Object.assign(new Error('账号不存在'), { status: 404 });
    if (typeof patch.name === 'string' && patch.name.trim()) entry.name = patch.name.trim().slice(0, 40);
    if (patch.enabled !== undefined) entry.enabled = Boolean(patch.enabled);
    await this.persist();
    return this.snapshotEntry(entry);
  }

  async remove(id) {
    const key = String(id || '');
    if (key === MAIN_ID) throw Object.assign(new Error('主账号不能删除'), { status: 400 });
    const entry = this.entries.get(key);
    if (!entry) throw Object.assign(new Error('账号不存在'), { status: 404 });
    this.entries.delete(key);
    delete this.runtime[key];
    await this.persist();
    this.log(`已删除辅助账号：${entry.name}`);
    return true;
  }

  /** 手动把账号从「限速中」恢复（换绑/充值后想立刻再试）。 */
  async reset(id) {
    const key = String(id || MAIN_ID);
    const state = this.runtime[key] || (this.runtime[key] = { ...DEFAULT_RUNTIME, day: dayKey() });
    state.state = 'normal';
    state.until = 0;
    state.reason = '';
    state.lowSamples = 0;
    state.markedAt = Date.now();
    await this.persist();
    return this.stateOf(key);
  }

  /** 用当前 cookie 重新验证一次，顺便刷新昵称/空间。 */
  async test(id) {
    const entry = this.entries.get(String(id));
    if (!entry) throw Object.assign(new Error('账号不存在'), { status: 404 });
    const api = this.api(entry.id);
    const ok = await api.checkLogin();
    if (!ok) {
      entry.lastError = 'Cookie 无效或已过期';
      throw Object.assign(new Error(entry.lastError), { status: 400, code: 'AUX_LOGIN_FAILED' });
    }
    await this.refresh(entry.id, { force: true });
    return this.snapshotEntry(entry);
  }

  /** 拉取昵称 / VIP / 空间（UI 用，缓存 5 分钟）。 */
  async refresh(id, { force = false } = {}) {
    const entry = this.entries.get(String(id));
    if (!entry) return null;
    if (!force && Date.now() - entry.refreshedAt < 5 * 60 * 1000) return entry;
    const api = this.api(entry.id);
    if (!api || !api.loggedIn) return entry;
    try {
      entry.user = await api.getUser();
      entry.space = await api.getSpace().catch(() => null);
      entry.refreshedAt = Date.now();
      entry.lastError = '';
    } catch (err) {
      entry.lastError = (err && err.message) || String(err);
    }
    return entry;
  }

  async refreshAll(opts) {
    await Promise.all([...this.entries.keys()].map((id) => this.refresh(id, opts)));
  }

  // ------------------------------------------------------------------ 用量与状态

  rollover() {
    const today = dayKey();
    for (const [id, state] of Object.entries(this.runtime)) {
      if (!state || typeof state !== 'object') this.runtime[id] = { ...DEFAULT_RUNTIME, day: today };
      else if (state.day !== today) {
        state.day = today;
        state.bytes = 0;
        // 「限速中」跨天保留：115 的限速可能持续到第二天。
      }
    }
    return today;
  }

  stateOf(id) {
    this.rollover();
    const key = String(id || MAIN_ID);
    if (!this.runtime[key]) this.runtime[key] = { ...DEFAULT_RUNTIME, day: dayKey() };
    return this.runtime[key];
  }

  usage(id) {
    return toNumber(this.stateOf(id).bytes);
  }

  /** 记录某账号今天实际下载的字节数（由下载器回调）。 */
  record(id, bytes) {
    const size = Math.round(toNumber(bytes));
    if (size <= 0) return;
    const state = this.stateOf(id);
    state.bytes += size;
    this.scheduleSave();
  }

  /** 额度上限（字节）；0 表示不记录。只用于展示，不再当硬门槛。 */
  limitBytes() {
    const gb = toNumber(this.policy.dailyLimitGB);
    return gb > 0 ? gb * GB : 0;
  }

  /** 今日用量是否已经超过参考值：只影响展示/选账号排序，不阻止继续用这个账号。 */
  quotaExceeded(id) {
    const limit = this.limitBytes();
    return limit > 0 && this.usage(id) >= limit;
  }

  throttled(id) {
    const state = this.stateOf(id);
    if (state.state !== 'throttled') return false;
    if (state.until && Date.now() >= state.until) return false; // 冷却到期，可以再试
    return true;
  }

  /** 这个账号现在能不能接新任务（启用 + 未限速 + 有空间）。 */
  usable(id, size = 0) {
    const entry = this.entries.get(String(id));
    if (!entry || !entry.enabled) return false;
    if (this.throttled(entry.id)) return false;
    // 空间不够就别往这个账号转（转存会失败）——只看剩余空间，不看当日用量。
    const remain = toNumber(entry.space && entry.space.remain);
    if (toNumber(size) > 0 && remain > 0 && toNumber(size) > remain) return false;
    return true;
  }

  async markThrottled(id, reason) {
    const key = String(id || MAIN_ID);
    const state = this.stateOf(key);
    state.state = 'throttled';
    state.reason = String(reason || '下载速度被限制');
    state.until = Date.now() + clamp(toNumber(this.policy.cooldownHours, 6), 1, 48) * 3600 * 1000;
    state.markedAt = Date.now();
    state.lowSamples = 0;
    await this.persist();
    const entry = this.entries.get(key);
    this.log(`${entry ? entry.name : key} 标记为限速：${state.reason}（${this.policy.cooldownHours} 小时后自动重试）`);
    return this.stateOf(key);
  }

  async markOk(id) {
    const key = String(id || MAIN_ID);
    const state = this.stateOf(key);
    const changed = state.state !== 'normal';
    state.state = 'normal';
    state.until = 0;
    state.reason = '';
    state.lowSamples = 0;
    if (changed) await this.persist();
    return this.stateOf(key);
  }

  /**
   * 速度采样：由 server 每 30 秒调用一次。
   *
   * 只有「该账号有任务在跑、且已经下了 >200MB」才判定，避免刚起速/小文件误判；
   * 连续 2 次低于阈值才算限速（约 1 分钟）。
   */
  observeSpeed(id, bytesPerSecond) {
    const state = this.stateOf(id);
    if (state.state === 'throttled') return state;
    const threshold = toNumber(this.policy.throttleMBps, 10) * 1024 * 1024;
    if (!(threshold > 0)) return state;
    const speaking = toNumber(bytesPerSecond) > 0 || state.lowSamples > 0;
    if (!speaking) return state;
    if (toNumber(bytesPerSecond) < threshold) {
      state.lowSamples = toNumber(state.lowSamples) + 1;
      if (state.lowSamples >= 2) {
        this.markThrottled(id, `速度只有 ${(bytesPerSecond / 1024 / 1024).toFixed(1)}MB/s，低于 ${this.policy.throttleMBps}MB/s`).catch(
          (err) => this.onError(err)
        );
      }
    } else {
      state.lowSamples = 0;
    }
    return state;
  }

  // ------------------------------------------------------------------ 选账号

  /**
   * 给一个新任务选账号。
   *
   * @param {{size?: number}} opts
   * @returns {{accountId: string, viaTransfer: boolean, reason: string, wait?: boolean}}
   */
  route({ size = 0 } = {}) {
    const mode = String(this.policy.mode || 'always');
    if (mode === 'off' || mode === 'manual') {
      return { accountId: MAIN_ID, viaTransfer: false, reason: 'policy-off' };
    }
    // always：不等速度检测，新任务一律先转存到辅助账号再用辅助账号下。
    if (mode === 'always') {
      const auto = this.auxList()
        .filter((entry) => this.usable(entry.id, size))
        .sort((a, b) => this.usage(a.id) - this.usage(b.id))[0];
      if (auto) return { accountId: auto.id, viaTransfer: true, reason: 'always' };
      return { accountId: MAIN_ID, viaTransfer: false, reason: 'no-aux' };
    }
    if (this.usable(MAIN_ID, size)) {
      return { accountId: MAIN_ID, viaTransfer: false, reason: 'main-ok' };
    }
    if (mode === 'wait') {
      return { accountId: MAIN_ID, viaTransfer: false, reason: 'wait' };
    }
    const aux = this.auxList()
      .filter((entry) => this.usable(entry.id, size))
      .sort((a, b) => this.usage(a.id) - this.usage(b.id))[0];
    if (!aux) {
      return { accountId: MAIN_ID, viaTransfer: false, reason: 'no-aux' };
    }
    return { accountId: aux.id, viaTransfer: true, reason: 'aux' };
  }

  /** 手动指定账号是否可用（前端「用这个账号下载」）。 */
  canUse(id) {
    return this.usable(id);
  }

  // ------------------------------------------------------------------ 序列化

  statusOf(id) {
    const state = this.stateOf(id);
    const throttled = this.throttled(id);
    const limit = this.limitBytes();
    const used = this.usage(id);
    return {
      state: throttled ? 'throttled' : 'normal',
      throttled,
      reason: throttled ? state.reason : '',
      until: throttled ? state.until : 0,
      usedToday: used,
      limitBytes: limit,
      remainingBytes: limit > 0 ? Math.max(0, limit - used) : -1,
    };
  }

  snapshotEntry(entry) {
    const status = this.statusOf(entry.id);
    return {
      id: entry.id,
      name: entry.name,
      isMain: Boolean(entry.isMain),
      enabled: Boolean(entry.enabled),
      uid: maskUid(entry.cookie && entry.cookie.UID),
      userName: (entry.user && entry.user.userName) || '',
      vip: entry.user ? entry.user.vip : 0,
      space: entry.space || null,
      usage: { today: status.usedToday, limit: status.limitBytes, remaining: status.remainingBytes },
      quotaExceeded: this.quotaExceeded(entry.id),
      status: { state: status.state, reason: status.reason, until: status.until },
      lastError: entry.lastError || '',
    };
  }

  snapshot() {
    this.rollover();
    const main = this.entries.get(MAIN_ID);
    return {
      policy: { ...this.policy },
      main: main ? this.snapshotEntry(main) : null,
      accounts: this.auxList().map((entry) => this.snapshotEntry(entry)),
      day: dayKey(),
    };
  }

  setPolicy(patch = {}) {
    const next = { ...this.policy };
    if (patch.mode !== undefined) {
      const mode = String(patch.mode);
      if (['always', 'auto', 'manual', 'off', 'wait'].includes(mode)) next.mode = mode;
    }
    if (patch.dailyLimitGB !== undefined) {
      next.dailyLimitGB = clamp(Math.round(toNumber(patch.dailyLimitGB, 600)), 0, 10000);
    }
    if (patch.throttleMBps !== undefined) {
      next.throttleMBps = clamp(Math.round(toNumber(patch.throttleMBps, 10)), 1, 1000);
    }
    if (patch.cooldownHours !== undefined) {
      next.cooldownHours = clamp(Math.round(toNumber(patch.cooldownHours, 6)), 1, 48);
    }
    if (patch.deleteAfterDownload !== undefined) next.deleteAfterDownload = Boolean(patch.deleteAfterDownload);
    if (patch.shareFallback !== undefined) next.shareFallback = Boolean(patch.shareFallback);
    if (typeof patch.transferRoot === 'string' && patch.transferRoot.trim()) {
      next.transferRoot = patch.transferRoot.trim().replace(/^\/+|\/+$/g, '').slice(0, 60) || DEFAULT_POLICY.transferRoot;
    }
    this.policy = next;
    this.persist().catch((err) => this.onError(err));
    return { ...this.policy };
  }

  persist() {
    if (!this.store) return Promise.resolve();
    const accounts = this.auxList().map((entry) => ({
      id: entry.id,
      name: entry.name,
      cookie: entry.cookie,
      enabled: entry.enabled,
      createdAt: entry.createdAt || 0,
    }));
    return this.store.set({ accounts, accountPolicy: { ...this.policy }, accountRuntime: { ...this.runtime } });
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.persist().catch((err) => this.onError(err));
    }, 1500);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  log(message) {
    if (this.onLog) this.onLog(message);
    else console.log(`[115drive] accounts: ${message}`);
  }
}

module.exports = { AccountPool, MAIN_ID, DEFAULT_POLICY, dayKey, maskUid };
