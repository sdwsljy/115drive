'use strict';

/**
 * 115 web API client (cookie authenticated).
 *
 * All endpoints mirror the behaviour of SheltonZhu/115driver, which is known to
 * work against the current 115 web endpoints. Field names/shape are documented
 * in backend/docs/api-notes.md.
 */
const crypto = require('node:crypto');
const { request } = require('./http');
const m115 = require('./crypto-m115');
const { RateLimiter, TtlCache, backoffDelay, isThrottleError, sleep, abortError } = require('./ratelimit');

const BASE = {
  web: 'https://webapi.115.com',
  pro: 'https://proapi.115.com',
  my: 'https://my.115.com',
  passport: 'https://passportapi.115.com',
  qrcode: 'https://qrcodeapi.115.com',
  lixian: 'https://lixian.115.com',
  share: 'https://115cdn.com/webapi/share',
  upload: 'https://uplb.115.com',
};

const UA = {
  browser: 'Mozilla/5.0 115Browser/27.0.5.7',
  disk: 'Mozilla/5.0 115disk/30.1.0',
  // 115 会按 UA 区分「网页端 / 客户端」，并校验版本号：
  //   * `115Desktop/2.0.3.6` 这类旧桌面 UA 打取链接口会直接 405（实测）
  //   * `115Browser/<版本>` 才是取链 + 下载的唯一门票，版本过低会 50029
  // 因此这里用可刷新的客户端 UA，见 refreshClientVersion()。
  desktop: 'Mozilla/5.0 115Browser/36.0.1',
  android: 'Mozilla/5.0 115wangpan_android_35.6.0_115wangpan_android_35.6.0',
};

/**
 * 下载专用客户端 UA 的版本号兜底值。
 *
 * alist 默认的 `27.0.5.7` 早就被 115 判为过低（取链 50029），这里跟 YunX 一样
 * 以 `36.0.1` 为兜底，并用 refreshClientVersion() 从官方版本接口刷新。
 */
const CLIENT_UA_VERSION_FALLBACK = '36.0.1';

/** 免登录可用的客户端版本接口，`data.win.version_code` 即当前 Windows 版 115 浏览器版本。 */
const APP_VERSION_URL = 'https://appversion.115.com/1/web/1.0/api/chrome';

let clientVersion = CLIENT_UA_VERSION_FALLBACK;
let clientVersionCheckedAt = 0;
const CLIENT_VERSION_TTL = 6 * 60 * 60 * 1000;

function clientUa(version) {
  return `Mozilla/5.0 115Browser/${version}`;
}

/**
 * 从版本接口响应里取客户端版本号；非法值（空、非数字、过长）返回空串。
 * 版本接口偶尔会返回错误结构，这里只做宽松解析，失败就让调用方保留旧值。
 */
function parseClientVersion(json) {
  const win = json && json.data && json.data.win;
  const value = win ? String(win.version_code || '').trim() : '';
  if (!value || value.length > 16) return '';
  if (!/^\d+(\.\d+)*$/.test(value)) return '';
  return value;
}

/** 当前使用的客户端 UA（下载直链、CDN 请求必须与取链时的 UA 一致）。 */
function getClientUA() {
  return clientUa(clientVersion);
}

/**
 * 播放器 UA 只用于换链，不能信任客户端任意长/带控制字符的字符串。
 * 115 的 CDN 会把取链时的 UA 签进直链（f=1），302 后播放器用自己的 UA
 * 请求必须能对上，所以这里保留原值，只做换行/NUL 清理和长度截断。
 */
const PLAYER_UA_MAX = 512;

function sanitizeUserAgent(value) {
  const cleaned = String(value || '')
    .replace(/[\r\n\0]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // 超长 UA 不截断：截断后的 UA 与播放器真正发出去的不一致，
  // 拿它换链再 302 依然会被 CDN 判 403。直接当没有 UA，让调用方回退服务端 UA/代理。
  if (!cleaned || cleaned.length > PLAYER_UA_MAX) return '';
  return cleaned;
}

/** 直链缓存按「取链 UA」隔离：不同播放器 UA 拿到的签名不能混用。 */
function uaCacheKey(ua) {
  return crypto.createHash('sha1').update(String(ua || '')).digest('hex').slice(0, 16);
}

/**
 * 取链 / 下载请求的公共请求头。
 *
 * 115 的取链接口除了 UA/Cookie 还会检查 `X-Requested-With` 与 `Accept`，
 * Content-Type 也需要带 `charset=utf-8`（与网页端抓包一致）。
 */
function downloadHeaders({ cookie = '', ua = '', method = 'POST' } = {}) {
  const headers = {
    'User-Agent': ua || getClientUA(),
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    Referer: 'https://115.com/',
  };
  if (cookie) headers.Cookie = cookie;
  if (method === 'POST') headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=utf-8';
  return headers;
}

/**
 * 从官方版本接口刷新客户端 UA 版本号（进程级缓存 6 小时）。
 *
 * 版本号过低时 115 会把请求判成老客户端（取链 50029 / 直接拒发），
 * 所以取链前尽量刷新一次；刷新失败保留旧值，不阻塞下载。
 */
async function refreshClientVersion(force = false) {
  if (!force && Date.now() - clientVersionCheckedAt < CLIENT_VERSION_TTL) return clientVersion;
  clientVersionCheckedAt = Date.now();
  try {
    const json = await request(APP_VERSION_URL, {
      headers: { 'User-Agent': getClientUA(), Accept: 'application/json, text/plain, */*' },
      timeout: 10000,
    });
    const version = parseClientVersion(json.json);
    if (version && version !== clientVersion) clientVersion = version;
  } catch {
    /* 版本接口偶发失败不影响下载，保留旧版本号 */
  }
  return clientVersion;
}

const COOKIE_KEYS = ['UID', 'CID', 'SEID', 'KID'];

class ApiError extends Error {
  constructor(message, { code = 0, url = '', body = '', status = 0 } = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.url = url;
    this.body = body;
    this.status = status;
  }
}

function toNumber(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toBool(value) {
  return value === true || value === 1 || value === '1';
}

/**
 * 把 115 常见布尔标志（true/false、1/0、"1"/"0"、"true"/"false"）归一化为 1/0。
 * 无法识别（空、null、其它字符串）返回 null，让调用方能把「未知」和「否」区分开。
 */
function toFlagValue(value) {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === '1' || text === 'true') return 1;
    if (text === '0' || text === 'false') return 0;
  }
  return null;
}

/** 回收站保留天数（与 115 网页端一致）：用于从删除时间推算过期时间。 */
const RECYCLE_RETENTION_SECONDS = 30 * 24 * 60 * 60;

/**
 * 归一化回收站单条记录。
 * 115 的 /rb 列表把数字都放在字符串里，且空回收站时完全不返回 data。
 */
function normalizeRecycleItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawId = raw.id !== undefined ? raw.id : raw.file_id;
  if (rawId === undefined || rawId === null || String(rawId).trim() === '') return null;
  const rawCid = raw.cid !== undefined ? raw.cid : raw.parent_id;
  const cid = rawCid !== undefined && rawCid !== null && String(rawCid).trim() !== '' ? String(rawCid).trim() : '';
  // 115 的 type：1=文件，2=文件夹（与 /files 列表一致）。
  const type = String(raw.type) === '2' ? 'folder' : 'file';
  const size = type === 'folder' ? 0 : Math.max(0, toNumber(raw.file_size !== undefined ? raw.file_size : raw.size, 0));
  const dtime = Math.max(0, toNumber(raw.dtime !== undefined ? raw.dtime : raw.delete_time, 0));
  const status = String(raw.status) === '-1' ? 'restoring' : 'normal';
  const parentName = raw.parent_name !== undefined && raw.parent_name !== null ? String(raw.parent_name) : '';
  return {
    id: String(rawId),
    name: String(raw.file_name !== undefined ? raw.file_name : raw.name !== undefined ? raw.name : rawId),
    type,
    size,
    deletedAt: dtime > 0 ? dtime : null,
    expireAt: dtime > 0 ? dtime + RECYCLE_RETENTION_SECONDS : null,
    cid,
    parentName,
    status,
  };
}

/** 归一化 GET /rb 的响应；空回收站可能没有 data 字段。 */
function normalizeRecycleList(json, offset = 0, limit = 50) {
  const root = json && typeof json === 'object' ? json : {};
  const rawItems = Array.isArray(root.data) ? root.data : (Array.isArray(root.items) ? root.items : []);
  const items = rawItems.map(normalizeRecycleItem).filter(Boolean);
  const total = Math.max(0, toNumber(root.count !== undefined ? root.count : root.total, items.length));
  const rbPass = toFlagValue(root.rb_pass !== undefined ? root.rb_pass : root.rbPass);
  return {
    items,
    total,
    // data 缺失/为空（空回收站或 offset 越界）时不置 hasMore，避免前端空页死循环。
    hasMore: items.length > 0 && offset + items.length < total,
    rbPass,
    offset: Math.max(0, toNumber(offset, 0)),
    limit: Math.max(0, toNumber(limit, 50)),
  };
}

/**
 * 归一化「安全密钥状态」：passportapi 的响应把 is_new/is_set 放在 data 里，
 * 历史版本也出现过 0/1、bool、字符串混用，这里统一成 1/0/null。
 */
function normalizeSecurityKeyStatus(json) {
  const root = json && typeof json === 'object' ? json : {};
  const data = root.data && typeof root.data === 'object' ? root.data : {};
  const pick = (snake, camel) => {
    if (data[snake] !== undefined) return data[snake];
    if (data[camel] !== undefined) return data[camel];
    if (root[snake] !== undefined) return root[snake];
    if (root[camel] !== undefined) return root[camel];
    return undefined;
  };
  return {
    isNew: toFlagValue(pick('is_new', 'isNew')),
    isSet: toFlagValue(pick('is_set', 'isSet')),
  };
}

function parseCookie(input) {
  const out = {};
  if (!input) return out;
  if (typeof input === 'object') {
    for (const key of COOKIE_KEYS) {
      if (input[key]) out[key] = String(input[key]).trim();
    }
    return out;
  }
  for (const part of String(input).split(/;\s*/)) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (COOKIE_KEYS.includes(key)) out[key] = part.slice(idx + 1).trim();
  }
  return out;
}

/**
 * 从换链响应的 `Set-Cookie` 里提取 CDN Cookie。
 *
 * 115 换链时会下发一个 900 秒、path 绑定到该文件的下载 Cookie；下载直链时必须
 * 「登录 Cookie + 这个 CDN Cookie」一起带上，否则 CDN 回 403 `no cookie value`。
 */
function cookiesFromHeaders(headers) {
  if (!headers) return '';
  const raw = headers['set-cookie'];
  if (!raw) return '';
  const list = Array.isArray(raw) ? raw : [raw];
  const pairs = [];
  for (const line of list) {
    const match = /^([^=;\s]+)=([^;]*)/.exec(String(line).trim());
    if (match) pairs.push(`${match[1]}=${match[2]}`);
  }
  return [...new Set(pairs)].join('; ');
}

/** 把登录 Cookie 与换链下发的 CDN Cookie 合并（同名以后者为准）。 */
function mergeCookies(loginCookie, extraCookie) {
  const pairs = new Map();
  for (const chunk of String(loginCookie || '').split(';')) {
    const idx = chunk.indexOf('=');
    if (idx > 0) pairs.set(chunk.slice(0, idx).trim(), chunk.slice(idx + 1).trim());
  }
  for (const chunk of String(extraCookie || '').split(';')) {
    const idx = chunk.indexOf('=');
    if (idx > 0) pairs.set(chunk.slice(0, idx).trim(), chunk.slice(idx + 1).trim());
  }
  return [...pairs].map(([k, v]) => `${k}=${v}`).join('; ');
}

/**
 * 换链响应在不同接口里长得不一样：web 接口的 data 可能是对象、也可能是 JSON
 * 字符串，url 可能是字符串、也可能是 {url, client}；app 接口用 file_name/
 * file_size，分享接口用 fn/fs。统一成内部结构，缺 url 时报清楚。
 */
/**
 * 解析离线下载配额响应（结构不固定，宽松取值）。
 * @param {any} json
 * @returns {{total:number, used:number, remain:number, packages:Array<{name:string,total:number,used:number,remain:number}>}}
 */
function normalizeQuota(json) {
  const data = (json && json.data) || json || {};
  const pick = (source, ...keys) => {
    for (const key of keys) {
      const value = source[key];
      if (value !== undefined && value !== null && value !== '') return toNumber(value, 0);
    }
    return 0;
  };
  const packages = Array.isArray(data.package)
    ? data.package.map((item) => {
        // expire_info[] 里按套餐到期时间分档，剩余量常放在 surplus 上
        const expire = Array.isArray(item.expire_info) ? item.expire_info : [];
        const expireRemain = expire.reduce((sum, e) => sum + toNumber(e && (e.surplus ?? e.count), 0), 0);
        return {
          name: item.name || '',
          total: toNumber(item.count, 0),
          used: toNumber(item.used, 0),
          remain: item.surplus !== undefined && item.surplus !== null ? toNumber(item.surplus, 0) : expireRemain,
        };
      })
    : [];

  // 顶层字段优先；150 是 115 常见的「按套餐发放」形式，顶层经常只有 0。
  let total = pick(data, 'count', 'total', 'total_count');
  let used = pick(data, 'used', 'used_count');
  let remain = pick(data, 'surplus', 'remain', 'surplus_count');

  if ((!total || (!used && !remain)) && packages.length) {
    const sumTotal = packages.reduce((sum, item) => sum + item.total, 0);
    const sumUsed = packages.reduce((sum, item) => sum + item.used, 0);
    const sumRemain = packages.reduce((sum, item) => sum + item.remain, 0);
    if (!total) total = sumTotal;
    if (!used && !remain) {
      used = sumUsed;
      remain = sumRemain;
    }
  }

  // total 已知但 used/remain 都是 0，说明这个字段组合拿不到真实用量
  // （典型：顶级 count=0、package 只给了总额），这时宁可标成不可用，也不要显示 0/3000。
  const consistent = total > 0 && (used + remain === total || (used > 0 && remain > 0));
  if (!consistent && !used) used = 0;
  if (!total) total = used + remain;
  return { total, used, remain, consistent, packages };
}

function normalizeDownload(payload, pickCode, ua) {
  let data = payload;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      throw new ApiError('下载接口返回了无法解析的内容', { body: String(payload).slice(0, 200) });
    }
  }
  if (!data || typeof data !== 'object') {
    throw new ApiError('下载接口没有返回下载信息', { body: String(payload).slice(0, 200) });
  }
  const urlField = data.url;
  const direct = typeof urlField === 'string' ? urlField : urlField && urlField.url;
  if (!direct) {
    throw new ApiError('下载接口没有返回下载地址', { body: JSON.stringify(data).slice(0, 200) });
  }
  return {
    fileName: String(data.file_name || data.fileName || data.fn || ''),
    size: toNumber(data.file_size ?? data.fileSize ?? data.fs ?? data.size, 0),
    pickCode: String(data.pick_code || data.pickCode || pickCode || ''),
    url: String(direct),
    client: urlField && urlField.client,
    ua: ua || '',
  };
}

/**
 * 对直链做一次轻量探测：Range 取前 1KB，拿到状态码、关键响应头、失败时的正文片段。
 * 只用于诊断，不下载完整文件。
 */
function probeLink(url, { cookie = '', ua = '', timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      resolve({ status: 0, headers: {}, snippet: '', error: '直链不是合法 URL' });
      return;
    }
    const lib = parsed.protocol === 'http:' ? require('node:http') : require('node:https');
    const req = lib.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          'User-Agent': ua || UA.browser,
          Cookie: cookie || '',
          Referer: 'https://115.com/',
          Range: 'bytes=0-1023',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const keepHeaders = {};
        for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'server', 'location']) {
          if (res.headers[key]) keepHeaders[key] = res.headers[key];
        }
        let snippet = '';
        res.on('data', (chunk) => {
          if (snippet.length < 300 && (res.statusCode || 0) >= 400) {
            snippet += chunk.toString('utf8');
          }
        });
        res.on('end', () => {
          resolve({ status: res.statusCode || 0, headers: keepHeaders, snippet: snippet.slice(0, 300) });
        });
        res.on('error', (err) => {
          resolve({ status: res.statusCode || 0, headers: keepHeaders, snippet, error: err.message });
        });
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({ status: 0, headers: {}, snippet: '', error: err.message }));
    req.end();
  });
}

function normalizeFile(raw) {
  if (!raw) return null;
  const ico = raw.ico ?? raw.type ?? '';
  // 115 的判定规则（见 115driver pkg/driver/file.go:44-61）：
  //   文件：fid 有值，cid 是父目录；文件夹：fid 为空/0，自身 id 在 cid 里。
  // 不能只看 ico / fc —— 列表里的 ico 不保证恒为 "folder"。
  const fid = raw.fid ?? raw.file_id ?? '';
  const cid = raw.cid ?? raw.category_id ?? '';
  const isDir = !fid
    || String(fid) === '0'
    || ico === 'folder'
    || Number(raw.fc) === 0
    || raw.file_category === 0;
  const id = isDir ? (cid || fid) : fid;
  return {
    id: String(id ?? ''),
    parentId: String(raw.pid ?? raw.parent_id ?? ''),
    name: raw.n ?? raw.file_name ?? '',
    isDir,
    size: isDir ? 0 : toNumber(raw.s ?? raw.file_size),
    sha1: isDir ? '' : (raw.sha ?? raw.sha1 ?? ''),
    // 文件夹没有文件流，带上 pick_code 会被误当可下载目标。
    pickCode: isDir ? '' : (raw.pc ?? raw.pick_code ?? ''),
    starred: toNumber(raw.m) === 1,
    type: ico,
    createdAt: toNumber(raw.tp ?? raw.create_time),
    // `t` 在列表响应里不是时间戳（缩略图标记），不要拿它兜底。
    updatedAt: toNumber(raw.te ?? raw.user_utime ?? raw.update_time),
    thumb: isDir ? '' : (raw.u ?? raw.thumb ?? ''),
  };
}

class Api115 {
  /**
   * @param {object} options
   * @param {object|string} options.cookie UID/CID/SEID/KID map or raw cookie string
   * @param {string} [options.userAgent]
   * @param {object} [options.limits] { concurrency, minIntervalMs, maxPerMinute }
   */
  constructor({ cookie, userAgent = UA.browser, limits } = {}) {
    this.cookie = parseCookie(cookie);
    this.userAgent = userAgent;
    this.userId = 0;
    this.userKey = '';
    this.limiter = new RateLimiter(limits || {});
    this.cache = new TtlCache(400);
    this.inflight = new Map();
  }

  get loggedIn() {
    return Boolean(this.cookie.UID && this.cookie.SEID);
  }

  get cookieHeader() {
    return COOKIE_KEYS.filter((k) => this.cookie[k])
      .map((k) => `${k}=${this.cookie[k]}`)
      .join('; ');
  }

  /** 诊断用：只回「哪些 cookie 键有值」与脱敏 UID，绝不下发 cookie 本身。 */
  cookieInfo() {
    const uid = String(this.cookie.UID || '');
    return {
      uid: Boolean(uid),
      cid: Boolean(this.cookie.CID),
      seid: Boolean(this.cookie.SEID),
      kid: Boolean(this.cookie.KID),
      uidMasked: uid ? `${uid.slice(0, 3)}***${uid.slice(-2)}` : '',
      keys: COOKIE_KEYS.filter((k) => this.cookie[k]),
    };
  }

  setCookie(cookie) {
    this.cookie = parseCookie(cookie);
    // uid/userkey 属于上一个账号，必须一起清掉，否则换号后离线任务会用旧 uid。
    this.userId = 0;
    this.userKey = '';
    this.cache.clear();
    this.inflight.clear();
    this.cacheEpoch = (this.cacheEpoch || 0) + 1;
    return this;
  }

  headers(extra = {}) {
    const headers = { 'User-Agent': this.userAgent, ...extra };
    if (this.cookieHeader) headers.Cookie = this.cookieHeader;
    return headers;
  }

  /**
   * 所有 115 请求的统一入口：排队限流 → 执行 → 识别限流错误后指数退避重试。
   *
   * @param {object} [opts]
   * @param {boolean} [opts.serial] 写操作：独占执行，避免并发写引发风控
   * @param {number} [opts.ttl] 只读请求的缓存时长（毫秒），配合 `cacheKey`
   * @param {string} [opts.cacheKey]
   * @param {boolean} [opts.retry] 是否在限流时自动重试；删除/还原等破坏性写操作必须传 false
   */
  async call(url, opts = {}) {
    const { serial = false, ttl = 0, cacheKey, signal, retry = true, ...rest } = opts;
    const runOnce = () => this.limiter.run(() => this.send(url, rest), { serial, signal });
    const invoke = () => (retry === false ? runOnce() : this.withRetry(runOnce, signal));
    if (ttl > 0 && cacheKey) return this.cached(cacheKey, ttl, invoke);
    return invoke();
  }

  async withRetry(runOnce, signal) {
    let attempt = 0;
    for (;;) {
      if (signal && signal.aborted) throw abortError(signal);
      try {
        return await runOnce();
      } catch (err) {
        if (!isThrottleError(err) || attempt >= 3) throw err;
        attempt += 1;
        this.limiter.stats.retries += 1;
        await sleep(this.limiter.penalize(backoffDelay(attempt), err.message), signal);
      }
    }
  }

  /** 短时缓存 + 单飞：同一 key 的并发请求只打一次接口。 */
  async cached(key, ttlMs, fn) {
    const hit = this.cache.get(key);
    if (hit !== undefined) {
      this.limiter.stats.cacheHits += 1;
      return hit;
    }
    const pending = this.inflight.get(key);
    if (pending) return pending;
    // 记住发起时的 epoch：期间若有写操作 invalidate，返回后不能再把旧值写回缓存。
    const epoch = this.cacheEpoch || 0;
    const promise = fn()
      .then((value) => {
        if ((this.cacheEpoch || 0) === epoch) this.cache.set(key, value, ttlMs);
        return value;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }

  /** 写操作后让相关缓存失效（默认全清，列表/空间/直链都会变）。 */
  invalidate(prefixes = ['files:', 'dir:', 'file:', 'search:', 'space:', 'offline:', 'share:', 'link:']) {
    this.cacheEpoch = (this.cacheEpoch || 0) + 1;
    for (const prefix of prefixes) this.cache.deletePrefix(prefix);
  }

  configureLimits(limits) {
    return this.limiter.configure(limits);
  }

  /** 底层单次请求：把 `state: false` 转成 ApiError。
   *
   * `wantHeaders: true` 时返回 `{ json, headers }`——换链接口会通过 `Set-Cookie`
   * 下发一个 900 秒、绑定该文件的 CDN Cookie，漏掉它 CDN 会回 403 `no cookie value`。
   */
  async send(url, opts = {}) {
    const { wantHeaders = false, ...rest } = opts;
    let res;
    try {
      res = await request(url, { ...rest, headers: this.headers(rest.headers) });
    } catch (err) {
      if (err && err.status) {
        throw new ApiError(err.message, { status: err.status, url, body: err.body || '' });
      }
      throw err;
    }
    let json = res.json;
    if (!json) {
      // Some endpoints answer text/plain; try once more before failing.
      try {
        json = JSON.parse(res.text);
      } catch {
        throw new ApiError(`unexpected response from ${new URL(url).pathname}`, {
          url,
          status: res.statusCode,
          body: res.text.slice(0, 200),
        });
      }
    }
    if (json.state === false || json.state === 0) {
      const code = toNumber(json.errno ?? json.errNo ?? json.code);
      const msg = json.message || json.error || json.msg || `request failed (${code || 'unknown'})`;
      throw new ApiError(msg, { code, url, status: res.statusCode, body: res.text.slice(0, 300) });
    }
    return wantHeaders ? { json, headers: res.headers } : json;
  }

  // ---------------------------------------------------------------- account

  async checkLogin() {
    try {
      const json = await this.call(`${BASE.my}/?ct=guide&ac=status`, {
        query: { _: Date.now() },
      });
      return Boolean(json.state);
    } catch (err) {
      // 未登录时 115 直接回 state:false，send() 会把它抛成 ApiError；这里统一视为未登录。
      // 限流/网络错误仍然向上抛，避免把“被限流”误报成“没登录”。
      if (err instanceof ApiError && !isThrottleError(err)) return false;
      throw err;
    }
  }

  async getUser(opts = {}) {
    const json = await this.call(`${BASE.my}/?ct=ajax&ac=nav`, {
      query: { _: Date.now() },
      ttl: 60000,
    cacheKey: 'user',
    timeout: opts.timeout,
    signal: opts.signal,
    });
    const data = json.data || {};
    this.userId = toNumber(data.user_id);
    return {
      userId: this.userId,
      userName: data.user_name || '',
      face: data.face || '',
      vip: toNumber(data.vip),
    };
  }

  async getSpace(opts = {}) {
    const json = await this.call(`${BASE.web}/files/index_info`, {
      query: { _: Date.now() },
      ttl: 30000,
    cacheKey: 'space',
    timeout: opts.timeout,
    signal: opts.signal,
    });
    const space = (json.data && json.data.space_info) || {};
    const num = (v) => toNumber(v && v.size);
    return {
      total: num(space.all_total),
      remain: num(space.all_remain),
      used: num(space.all_use),
      totalText: (space.all_total && space.all_total.size_format) || '',
      remainText: (space.all_remain && space.all_remain.size_format) || '',
      usedText: (space.all_use && space.all_use.size_format) || '',
    };
  }

  /**
   * 离线下载配额：`GET /lixian/?ct=lixian&ac=get_quota_info`
   *
   * 115 这个接口不同版本返回的结构不完全一致（顶层 / data 下 / package 数组），
   * 这里做宽松解析，拿不到就返回 0，让首页状态栏显示「—」而不是整块报错。
   */
  /**
   * 离线下载配额。
   *
   * 两个数据源：
   * - `/lixian/?ct=lixian&ac=get_quota_info`：115 的套餐配额，字段在不同版本/账号下不一致；
   * - `/lixian/?ct=lixian&ac=task_lists`：返回的 `quota` 是「还能再加几个任务」，最可靠。
   *
   * 优先用 quota_info 里自洽的数据；拿不到自洽结果时用任务列表的 quota 作为剩余量，
   * 并标记 consistent=false，让前端只显示能确定的部分（避免出现 0/3000 这种误导）。
   */
  async getOfflineQuota(opts = {}) {
    // deadline 是整次 overview 的绝对截止时间：两个串行请求共享剩余预算，
    // 避免 quota_info 耗尽超时后 task_lists 又拿一整份 timeout。
    const deadline = Number(opts.deadline) || 0;
    const maxTimeout = opts.timeout;
    const remaining = () => (deadline ? Math.max(0, deadline - Date.now()) : null);
    const callOptions = () => {
      const rem = remaining();
      let timeout = maxTimeout;
      if (rem !== null) timeout = timeout == null ? rem : Math.min(Number(timeout), rem);
      if (timeout != null) timeout = Math.max(1, Number(timeout) || 1);
      return { timeout, signal: opts.signal };
    };
    let info = null;
    let raw = null;
    let quotaInfoFailed = false;
    let taskListFailed = false;
    try {
      raw = await this.call(`${BASE.lixian}/lixian/?ct=lixian&ac=get_quota_info`, {
        query: { _: Date.now() },
        ttl: 60000,
        cacheKey: 'offline:quota',
        ...callOptions(),
      });
      info = normalizeQuota(raw);
    } catch (err) {
      if (!(err instanceof ApiError) || isThrottleError(err)) throw err;
      quotaInfoFailed = true;
    }

    let tasks = null;
    if (deadline && remaining() <= 0) {
      // 预算已用尽，不再发起第二个请求，直接以部分数据返回。
      taskListFailed = true;
    } else {
      try {
        tasks = await this.listOffline(1, callOptions());
      } catch (err) {
        if (!(err instanceof ApiError) || isThrottleError(err)) throw err;
        taskListFailed = true;
      }
    }

    const taskQuota = tasks ? toNumber(tasks.quota, 0) : 0;
    const taskQuotaTotal = tasks ? toNumber(tasks.quotaTotal, 0) : 0;
    const total = (info && info.total) || taskQuotaTotal;
    const remain = info && info.consistent ? info.remain : taskQuota;
    // 已知总量与剩余时，已用可以直接反推（115 的 get_quota_info 常常只给 0）
    const derivedUsed = total > 0 && remain >= 0 && remain <= total ? total - remain : 0;
    const used = info && info.consistent ? info.used : derivedUsed;
    const consistent = total > 0 && used + remain === total;

    return {
      total,
      used,
      remain,
      consistent,
      taskRemain: taskQuota,
      taskCount: tasks ? toNumber(tasks.count, 0) : 0,
      packages: (info && info.packages) || [],
      unavailable: !info && !tasks ? '配额接口不可用' : '',
      partial: Boolean(quotaInfoFailed || taskListFailed),
      raw: null,
    };
  }


  /**
   * 调试用：把离线配额相关接口的原始返回原样吐出来。
   * 115 的配额结构在不同账号/版本下差异很大，遇到显示不准时先看这里。
   */
  async debugOfflineQuota() {
    const out = { quotaInfo: null, quotaInfoError: '', taskList: null, taskListError: '', parsed: null };
    try {
      out.quotaInfo = await this.call(`${BASE.lixian}/lixian/?ct=lixian&ac=get_quota_info`, {
        query: { _: Date.now() },
      });
    } catch (err) {
      out.quotaInfoError = err.message;
    }
    try {
      out.taskList = await this.call(`${BASE.lixian}/lixian/?ct=lixian&ac=task_lists`, {
        query: { page: 1, _: Date.now() },
      });
    } catch (err) {
      out.taskListError = err.message;
    }
    try {
      out.parsed = await this.getOfflineQuota();
    } catch (err) {
      out.parsedError = err.message;
    }
    return out;
  }

  // ------------------------------------------------------------------ files

  /**
   * @param {string} cid folder id ("0" for root)
   * @param {object} [opts]
   */
  async listDir(cid = '0', opts = {}) {
    const limit = Math.min(opts.limit || 100, 1150);
    const order = opts.order || 'user_ptime';
    const offset = opts.offset || 0;
    const key = `files:${cid}:${order}:${opts.asc ? 1 : 0}:${offset}:${limit}`;
    // 秒传/新建目录之后要立刻看到变化，不能吃 5 秒缓存。
    if (opts.refresh) this.cache.delete(key);
    return this.cached(key, 5000, async () => {
      const json = await this.call(`${BASE.web}/files`, {
        query: {
          aid: 1,
          cid,
          o: order,
          asc: opts.asc ? 1 : 0,
          offset,
          limit,
          show_dir: 1,
          snap: 0,
          natsort: 0,
          record_open_time: 1,
          format: 'json',
          fc_mix: 0,
          _: Date.now(),
        },
      });
      const files = (json.data || []).map(normalizeFile).filter(Boolean);
      return {
        cid: String(json.cid ?? cid),
        total: toNumber(json.count, files.length),
        offset: toNumber(json.offset),
        limit: toNumber(json.limit, files.length),
        files,
      };
    });
  }

  async listAll(cid = '0', opts = {}) {
    const out = [];
    let offset = 0;
    const limit = 1150;
    for (;;) {
      const page = await this.listDir(cid, { ...opts, offset, limit });
      out.push(...page.files);
      offset += page.files.length;
      if (page.files.length === 0 || offset >= page.total) break;
    }
    return out;
  }

  async getDirInfo(cid) {
    return this.cached(`dir:${cid}`, 30000, async () => {
      const json = await this.call(`${BASE.web}/category/get`, { query: { cid, _: Date.now() } });
      return {
        id: String(json.cid ?? cid),
        name: json.file_name || '',
        size: toNumber(json.size),
        count: toNumber(json.count),
        pickCode: json.pick_code || '',
        sha1: json.sha1 || '',
        isDir: toNumber(json.file_category) === 0,
        paths: Array.isArray(json.paths)
          ? json.paths.map((p) => ({ id: String(p.file_id), name: p.file_name }))
          : [],
      };
    });
  }

  async getFileInfo(fileId) {
    return this.cached(`file:${fileId}`, 15000, async () => {
      const json = await this.call(`${BASE.web}/files/get_info`, {
        query: { file_id: fileId, _: Date.now() },
      });
      const list = Array.isArray(json.data) ? json.data : [];
      return list
        .map((raw) => {
          const file = normalizeFile(raw);
          if (!file) return null;
          // 父目录链（根 -> 直接父级）：快速转存要按原路径在辅助账号里建同样的目录。
          file.paths = Array.isArray(raw.paths)
            ? raw.paths.map((p) => ({ id: String(p.file_id), name: p.file_name }))
            : [];
          return file;
        })
        .filter(Boolean);
    });
  }

  /**
   * 按文件 id 换下载地址（STRM 播放用）。
   *
   * 换链接口只认 pickCode，所以先查一次文件详情拿 pickCode，再走 downloadUrl
   * （它会带上电脑端 UA 与 CDN Cookie）。文件详情有 15s 缓存，同一个视频被
   * 播放器反复请求时不至于每次都打 115。
   */
  async downloadUrlByFileId(fileId, { ua = '' } = {}) {
    const list = await this.getFileInfo(fileId);
    const file = Array.isArray(list) ? list[0] : null;
    if (!file) throw new ApiError('文件不存在或已删除', { code: 404, status: 404 });
    if (file.isDir) throw new ApiError('这是文件夹，不能播放', { code: 400, status: 400 });
    if (!file.pickCode) throw new ApiError('该文件缺少下载码，请刷新目录后重试', { code: 409, status: 409 });
    const info = await this.downloadUrl(file.pickCode, { ua });
    return {
      ...info,
      fileId: String(file.id || fileId),
      fileName: file.name || info.fileName,
      size: Number(file.size) || Number(info.size) || 0,
    };
  }

  /**
   * 逐接口尝试换链，并把每一步的错误留着。
   *
   * 115 对同一个文件不同接口的判定不一样（电脑端可能 403「文件已删除或封禁」，
   * 网页端对大文件 50028），所以播放失败时要把三条路径的结果都摊开，
   * 才能判断是文件真没了、还是接口挑错了。
   */
  async explainLink(fileId, { ua = '' } = {}) {
    const list = await this.getFileInfo(fileId);
    const file = Array.isArray(list) ? list[0] : null;
    if (!file) return { ok: false, attempts: [], error: '文件不存在或已删除' };
    if (file.isDir) return { ok: false, attempts: [], error: '这是文件夹，不能播放' };
    if (!file.pickCode) return { ok: false, attempts: [], error: '该文件缺少下载码，请刷新目录后重试' };

    const pick = file.pickCode;
    // 302 场景必须用播放器 UA 取链，否则 CDN 签名对不上（f=1）。
    const linkUa = sanitizeUserAgent(ua) || getClientUA();
    const attempts = [];
    const runOne = async (name, fn) => {
      try {
        const info = await fn();
        attempts.push({ name, ok: true, ua: info.ua || '', url: info.url });
        return info;
      } catch (err) {
        attempts.push({
          name,
          ok: false,
          status: (err && err.status) || 0,
          message: (err && err.message) || String(err),
        });
        return null;
      }
    };

    let info = await runOne('电脑端', () => this.appDownloadUrl(pick, linkUa));
    if (!info) {
      await refreshClientVersion(true);
      info = await runOne('电脑端(刷新版本)', () => this.appDownloadUrl(pick, linkUa));
    }
    if (!info) info = await runOne('网页端', () => this.webDownloadUrl(pick, linkUa));

    const base = { file: { id: String(file.id || fileId), name: file.name, size: Number(file.size) || 0, pickCode: pick } };
    if (!info) return { ok: false, ...base, attempts };
    return {
      ok: true,
      ...base,
      info: {
        ...info,
        ua: info.ua || linkUa,
        cookie: mergeCookies(this.cookieHeader, info.cdnCookie || ''),
      },
      attempts,
    };
  }

  async search(keyword, opts = {}) {
    const limit = Math.min(opts.limit || 100, 1150);
    const offset = opts.offset || 0;
    const key = `search:${keyword}:${opts.cid || 0}:${offset}:${limit}`;
    return this.cached(key, 5000, async () => {
      const json = await this.call(`${BASE.web}/files/search`, {
        query: {
          aid: 1,
          cid: opts.cid || 0,
          search_value: keyword,
          offset,
          limit,
          type: opts.type || '',
          suffix: opts.suffix || '',
          gte_day: opts.gteDay || '',
          lte_day: opts.lteDay || '',
          _: Date.now(),
        },
      });
      const files = (json.data || []).map(normalizeFile).filter(Boolean);
      return { total: toNumber(json.count, files.length), files };
    });
  }

  async mkdir(parentId, name) {
    const json = await this.call(`${BASE.web}/files/add`, {
      form: { pid: parentId, cname: name },
      serial: true,
    });
    this.invalidate();
    return { id: String(json.cid ?? json.file_id ?? ''), name: json.cname ?? json.file_name ?? name };
  }

  async rename(fileId, name) {
    await this.call(`${BASE.web}/files/batch_rename`, {
      form: {
        fid: fileId,
        file_name: name,
        [`files_new_name[${fileId}]`]: name,
      },
      serial: true,
    });
    this.invalidate();
  }

  async remove(fileIds) {
    const form = {};
    fileIds.forEach((id, i) => {
      form[`fid[${i}]`] = id;
    });
    await this.call(`${BASE.web}/rb/delete`, { form, serial: true });
    this.invalidate();
  }

  async move(fileIds, parentId) {
    const form = { pid: parentId };
    fileIds.forEach((id, i) => {
      form[`fid[${i}]`] = id;
    });
    await this.call(`${BASE.web}/files/move`, { form, serial: true });
    this.invalidate();
  }

  async copy(fileIds, parentId) {
    const form = { pid: parentId };
    fileIds.forEach((id, i) => {
      form[`fid[${i}]`] = id;
    });
    await this.call(`${BASE.web}/files/copy`, { form, serial: true });
    this.invalidate();
  }

  async setStar(fileId, starred) {
    await this.call(`${BASE.web}/files/star`, {
      form: { file_id: fileId, star: starred ? 1 : 0 },
      serial: true,
    });
    this.invalidate(['files:', 'file:', 'space:']);
  }

  // ---------------------------------------------------------------- recycle
  //
  // 2.5.0 回收站。接口来自 115 网页端（webapi.115.com/rb、/rb/revert、/rb/clean）
  // 与 passportapi 的安全密钥状态；细节见 docs/design/recycle-and-folder-strm.md §3.1。
  // 这里只负责「单次请求 + 响应归一化」，分批、密钥规则、错误映射都在 recycle.js。

  /**
   * 回收站列表：GET https://webapi.115.com/rb?aid=7&cid=&offset=&limit=&source=。
   * rb_pass：0=未开启安全密钥，1=已开启；无法识别时为 null。
   */
  async recycleList({ offset = 0, limit = 50, cid = '', source = '' } = {}) {
    const safeOffset = Math.max(0, toNumber(offset, 0));
    const safeLimit = Math.max(1, toNumber(limit, 50));
    const query = {
      aid: 7,
      cid: cid === undefined || cid === null || cid === '' ? '0' : cid,
      offset: safeOffset,
      limit: safeLimit,
      source: source === undefined || source === null ? '' : source,
      format: 'json',
      _: Date.now(),
    };
    const json = await this.call(`${BASE.web}/rb`, { query });
    return normalizeRecycleList(json, safeOffset, safeLimit);
  }

  /**
   * 还原回收站条目：POST /rb/revert，rid[i]=<id>。
   * 115 对一批只返回一个 state，因此单条失败会让整批失败——调用方需要分批并逐条归因。
   */
  async recycleRevert(ids) {
    const list = (Array.isArray(ids) ? ids : [ids]).map((id) => String(id)).filter((id) => id !== '');
    if (!list.length) throw new Error('recycleRevert requires at least one id');
    const form = {};
    list.forEach((id, i) => {
      form[`rid[${i}]`] = id;
    });
    // 还原已不可回滚：限流时不能自动重复提交同一批 rid。
    await this.call(`${BASE.web}/rb/revert`, { form, serial: true, retry: false });
    // 还原会把条目放回原目录：让目录/搜索/空间缓存失效。
    this.invalidate();
    return { reverted: list };
  }

  /**
   * 彻底删除回收站条目：POST /rb/clean，rid[i]=<id> + password。
   * 注意：rid 为空时 115 会清空整个回收站，所以这里拒绝空 ids；
   * 清空请显式调用 recycleEmpty()。
   */
  async recycleClean(ids, password = '') {
    const list = (Array.isArray(ids) ? ids : [ids]).map((id) => String(id)).filter((id) => id !== '');
    if (!list.length) throw new Error('recycleClean requires at least one id; use recycleEmpty() to clear the recycle bin');
    const form = {};
    list.forEach((id, i) => {
      form[`rid[${i}]`] = id;
    });
    if (password !== undefined && password !== null && password !== '') form.password = String(password);
    // 彻底删除不可自动重试，避免限流/超时后重复提交同一批 rid。
    await this.call(`${BASE.web}/rb/clean`, { form, serial: true, retry: false });
    this.invalidate();
    return { cleaned: list.slice() };
  }

  /**
   * 清空回收站：POST /rb/clean，不带任何 rid 参数（只带 password）。
   * 与文档、社区实现一致：无 rid 即清空全部；不要再逐页拉取后按 rid 删除。
   */
  async recycleEmpty(password = '') {
    const form = {};
    if (password !== undefined && password !== null && password !== '') form.password = String(password);
    // 清空是不可逆操作：即使 115 报限流也绝不自动重试（否则可能重复清空或放大风控）。
    await this.call(`${BASE.web}/rb/clean`, { form, serial: true, retry: false });
    this.invalidate();
  }

  /**
   * 安全密钥状态：GET passportapi .../web/8.2/user/security_key_status。
   * 返回 { isNew, isSet }（1/0/null）；接口失败按 call() 的错误抛出，由上层区分。
   */
  async recycleSecurityStatus() {
    const json = await this.call(`${BASE.passport}/app/1.0/web/8.2/user/security_key_status`, {
      query: { _: Date.now() },
    });
    return normalizeSecurityKeyStatus(json);
  }

  // --------------------------------------------------------------- download

  /**
   * Resolve a pick_code into a direct download url.
   *
   * 顺序很重要：**电脑端接口优先**。网页端 `files/download` 对超过约 1GB 的文件
   * 会回 `50028 文件大小超出限制，请使用115电脑端下载`（换 UA 也没用），只有
   * `proapi/app/chrome/downurl`（m115 加密）能拿到大文件直链；小文件两者都行，
   * 所以先试电脑端、失败再退回网页端。
   *
   * 两个接口都会在 `Set-Cookie` 里下发 900 秒的 CDN Cookie，必须并进下载请求的
   * Cookie，否则 CDN 回 403 `no cookie value`。
   */
  async downloadUrl(pickCode, { ua = '' } = {}) {
    // 302 给播放器时，直链必须用播放器自己的 UA 取；代理则用服务端 UA。
    const linkUa = sanitizeUserAgent(ua) || getClientUA();
    return this.cached(`link:${pickCode}:${uaCacheKey(linkUa)}`, 120000, async () => {
      const attempts = [
        ['电脑端', () => this.appDownloadUrl(pickCode, linkUa)],
        [
          '电脑端(刷新版本)',
          async () => {
            await refreshClientVersion(true);
            return this.appDownloadUrl(pickCode, linkUa);
          },
        ],
        ['网页端', () => this.webDownloadUrl(pickCode, linkUa)],
      ];
      const errors = [];
      let lastStatus = 0;
      for (const [label, attempt] of attempts) {
        try {
          const info = await attempt();
          return {
            ...info,
            ua: info.ua || linkUa,
            cookie: mergeCookies(this.cookieHeader, info.cdnCookie || ''),
          };
        } catch (err) {
          lastStatus = (err && err.status) || 0;
          errors.push(`${label}：${(err && err.message) || String(err)}`);
          // 未登录时换哪个接口都一样，直接抛。
          if (err && (err.status === 401 || err.code === 401)) throw err;
        }
      }
      const loginExpired = errors.length > 0 && errors.every((item) => /请重新登录|登录超时|登录已失效|未登录/.test(item));
      if (loginExpired) {
        throw new ApiError(
          '115 登录状态已失效（换链接口要求重新登录）。到「设置 → 账号」退出登录后重新扫码/粘 Cookie，' +
            '已中断的任务点「继续」即可；若刚登录还是这样，请把 /api/diag/login 的返回发给开发者。' +
            `（${errors.join('；')}）`,
          { status: 401, code: 'LOGIN_EXPIRED' },
        );
      }
      throw new ApiError(`无法获取下载地址（${errors.join('；')}）`, {
        status: lastStatus === 403 ? 403 : 502,
        code: 'LINK_FAILED',
      });
    });
  }

  /** 网页端换链：GET webapi/files/download?pickcode=…，返回 data 里带 url。 */
  async webDownloadUrl(pickCode, ua = getClientUA()) {
    await refreshClientVersion();
    const linkUa = sanitizeUserAgent(ua) || getClientUA();
    const { json, headers } = await this.call(
      `${BASE.web}/files/download?pickcode=${encodeURIComponent(pickCode)}`,
      {
        headers: downloadHeaders({ ua: linkUa, method: 'GET' }),
        timeout: 30000,
        wantHeaders: true,
      }
    );
    const info = normalizeDownload(json.data, pickCode, linkUa);
    return { ...info, cdnCookie: cookiesFromHeaders(headers) };
  }

  /** 旧 app 客户端换链（m115 加密）：大文件只能走它。 */
  async appDownloadUrl(pickCode, ua = getClientUA()) {
    await refreshClientVersion();
    const linkUa = sanitizeUserAgent(ua) || getClientUA();
    const key = m115.generateKey();
    const payload = JSON.stringify({ pickcode: pickCode });
    const encoded = m115.encode(Buffer.from(payload, 'utf8'), key);
    const { json, headers } = await this.call(
      `${BASE.pro}/app/chrome/downurl?t=${Math.floor(Date.now() / 1000)}`,
      {
        form: { data: encoded },
        headers: downloadHeaders({ ua: linkUa }),
        timeout: 60000,
        wantHeaders: true,
      }
    );
    const decoded = m115.decode(String(json.data || ''), key).toString('utf8');
    let parsed;
    try {
      parsed = JSON.parse(decoded);
    } catch {
      throw new ApiError('cannot decode download url payload', { body: decoded.slice(0, 200) });
    }
    const info = normalizeDownload(parsed[pickCode] || Object.values(parsed)[0], pickCode, linkUa);
    return { ...info, cdnCookie: cookiesFromHeaders(headers) };
  }

  // ---------------------------------------------------------------- offline

  async listOffline(page = 1, opts = {}) {
    return this.cached(`offline:${page}`, 4000, async () => {
      const json = await this.call(`${BASE.lixian}/lixian/?ct=lixian&ac=task_lists`, {
        query: { page },
      form: {},
      timeout: opts.timeout,
      signal: opts.signal,
    });
      const tasks = (json.tasks || []).map((t) => ({
        infoHash: t.info_hash,
        name: t.name || '',
        size: toNumber(t.size),
        url: t.url || '',
        createdAt: toNumber(t.add_time),
        status: toNumber(t.status),
        percent: toNumber(t.percentDone),
        rate: toNumber(t.rateDownload),
        peers: toNumber(t.peers),
        fileId: String(t.file_id || ''),
        dirId: String(t.wp_path_id || ''),
      }));
      // 注意 115 的字段语义：task_lists 里的 total 是「本月离线配额总量」（如 3000），
      // 不是任务数；count 才是任务数，quota 是「还能再加多少个任务」。
      const quotaTotal = toNumber(json.total, 0);
      const count = toNumber(json.count, tasks.length);
      return {
        total: count,
        count,
        quotaTotal,
        page: toNumber(json.page, page),
        pageCount: toNumber(json.page_count, 1),
        quota: toNumber(json.quota),
        tasks,
      };
    });
  }

  /**
   * @param {string[]} urls http / magnet / ed2k
   * @param {string} dirId target folder id
   */
  async addOfflineUrls(urls, dirId = '0') {
    const key = m115.generateKey();
    if (!this.userId) await this.getUser();
    const payload = {
      ac: 'add_task_urls',
      wp_path_id: String(dirId),
      app_ver: '27.0.5.7',
      uid: String(this.userId),
    };
    urls.forEach((url, i) => {
      payload[`url[${i}]`] = url;
    });
    const encoded = m115.encode(Buffer.from(JSON.stringify(payload), 'utf8'), key);
    const json = await this.call(`${BASE.lixian}/lixianssp/?ac=add_task_urls&t=${Math.floor(Date.now() / 1000)}`, {
      form: { data: encoded },
      serial: true,
    });
    this.invalidate(['offline:', 'files:', 'dir:']);
    const decoded = m115.decode(String(json.data || ''), key).toString('utf8');
    let parsed = {};
    try {
      parsed = JSON.parse(decoded);
    } catch {
      /* tolerate */
    }
    const result = Array.isArray(parsed.result) ? parsed.result : [];
    if (parsed.state === false) {
      throw new ApiError(parsed.error || parsed.message || 'offline task rejected');
    }
    return result.map((r) => ({ infoHash: r.info_hash || '', url: r.url || '' }));
  }

  async deleteOffline(hashes, deleteFiles = false) {
    const form = { flag: deleteFiles ? 1 : 0 };
    hashes.forEach((h) => {
      if (!form.hash) form.hash = [];
      form.hash.push(h);
    });
    await this.call(`${BASE.lixian}/lixian/?ct=lixian&ac=task_del`, { form, serial: true });
    this.invalidate(['offline:', 'files:', 'dir:']);
  }

  async clearOffline(flag) {
    await this.call(`${BASE.lixian}/lixian/?ct=lixian&ac=task_clear`, { form: { flag }, serial: true });
    this.invalidate(['offline:', 'files:', 'dir:']);
  }

  // ------------------------------------------------------------------ share

  async shareSnap({ shareCode, receiveCode = '', cid = '', offset = 0, limit = 100 }) {
    const cacheKey = `share:${shareCode}:${receiveCode}:${cid}:${offset}:${limit}`;
    return this.cached(cacheKey, 10000, async () => {
      const query = {
        share_code: shareCode,
        receive_code: receiveCode,
        cid,
        limit,
        asc: 0,
        offset,
        format: 'json',
      };
      const referer = `https://115cdn.com/s/${shareCode}${receiveCode ? `?password=${receiveCode}&` : '?'}`;
      const json = await this.call(`${BASE.share}/snap`, {
        query,
        headers: { Referer: referer, 'User-Agent': UA.browser },
      });
      const data = json.data || {};
      const files = (data.list || []).map(normalizeFile).filter(Boolean);
      return {
        userinfo: data.userinfo || {},
        shareinfo: data.shareinfo || {},
        files,
      };
    });
  }

  /**
   * 建分享（辅助账号功能的转存通道）。
   *
   * `POST /share/send`，表单 `file_ids` 用逗号拼；返回 `data.share_code`。
   * 115 对疑似违规的内容会拒建分享，这时 `send()` 会把 `state:false` 抛成 ApiError。
   */
  async shareSend(fileIds) {
    const ids = (Array.isArray(fileIds) ? fileIds : [fileIds]).map((v) => String(v || '')).filter(Boolean);
    if (!ids.length) throw Object.assign(new Error('没有可分享的文件'), { status: 400 });
    const json = await this.call(`${BASE.web}/share/send`, {
      method: 'POST',
      form: { file_ids: ids.join(','), is_asc: 1, order: 'file_name', ignore_warn: 1 },
      serial: true,
    });
    const data = json.data || {};
    const shareCode = String(data.share_code || data.shareCode || '');
    if (!shareCode) {
      throw Object.assign(new Error(`建分享失败：${json.error || json.msg || '没有返回分享码'}`), {
        code: 'SHARE_CREATE_FAILED',
      });
    }
    this.invalidate(['share:']);
    return { shareCode, shareTitle: String(data.share_title || '') };
  }

  /**
   * 转存分享到自己网盘的某个目录。
   *
   * 注意：**115 这个接口不返回新文件 id**，只回接收结果；调用方必须轮询目标目录、
   * 按「文件名 + 大小」认领新文件（同名会变成 `xxx(1).ext`）。
   */
  async shareReceive({ shareCode, receiveCode = '', fileIds, cid = '0' }) {
    const ids = (Array.isArray(fileIds) ? fileIds : [fileIds]).map((v) => String(v || '')).filter(Boolean);
    if (!shareCode || !ids.length) {
      throw Object.assign(new Error('转存参数不完整（share_code / file_id）'), { status: 400 });
    }
    const json = await this.call(`${BASE.web}/share/receive`, {
      method: 'POST',
      form: {
        share_code: String(shareCode),
        receive_code: String(receiveCode || ''),
        file_id: ids.join(','),
        cid: String(cid || '0'),
      },
      serial: true,
    });
    this.invalidate(['files:', 'dir:']);
    return json.data || {};
  }

  /** 取消自己建的分享（转存完就撤掉，别留在分享列表里）。 */
  async shareCancel(shareCode) {
    if (!shareCode) return false;
    await this.call(`${BASE.web}/share/updateshare`, {
      method: 'POST',
      form: { share_code: String(shareCode), action: 'cancel' },
      serial: true,
    });
    this.invalidate(['share:']);
    return true;
  }

  /**
   * 诊断用：换一次直链，再对直链做一次 1KB 的 Range 探测。
   * 返回结构直接给界面显示，帮助判断是「换链失败」还是「CDN 拒绝」。
   */
  async probeDownload(pickCode) {
    const result = {
      pickCode,
      linkOk: false,
      via: '',
      linkError: '',
      appLinkError: '',
      status: 0,
      headers: {},
      snippet: '',
    };

    let info = null;
    try {
      info = await this.webDownloadUrl(pickCode);
      result.linkOk = true;
      result.via = 'webapi';
    } catch (err) {
      result.linkError = (err && err.message) || String(err);
    }
    if (!info) {
      try {
        info = await this.appDownloadUrl(pickCode);
        result.linkOk = true;
        result.via = 'proapi';
      } catch (err) {
        result.appLinkError = (err && err.message) || String(err);
      }
    }
    if (!info) return result;

    // 直链可能很长，只保留域名和路径，界面上够看了。
    try {
      const u = new URL(info.url);
      result.host = u.host;
      result.path = u.pathname;
    } catch {
      result.host = 'invalid-url';
    }
    result.ua = info.ua || '';

    const probe = await probeLink(info.url, { cookie: this.cookieHeader, ua: info.ua || getClientUA() });
    return { ...result, ...probe };
  }

  async shareDownloadUrl({ shareCode, receiveCode = '', fileId }) {
    const key = m115.generateKey();
    const payload = JSON.stringify({
      share_code: shareCode,
      receive_code: receiveCode,
      file_id: String(fileId),
    });
    const encoded = m115.encode(Buffer.from(payload, 'utf8'), key);
    try {
      const { json, headers } = await this.call(
        `${BASE.pro}/app/share/downurl?t=${Math.floor(Date.now() / 1000)}`,
        {
          form: { data: encoded },
          headers: downloadHeaders({ ua: getClientUA() }),
          timeout: 60000,
          wantHeaders: true,
        }
      );
      const decoded = m115.decode(String(json.data || ''), key).toString('utf8');
      const parsed = JSON.parse(decoded);
      const info = normalizeDownload(parsed, String(fileId), getClientUA());
      return {
        ...info,
        sha1: parsed.sha1 || '',
        cookie: mergeCookies(this.cookieHeader, cookiesFromHeaders(headers)),
      };
    } catch (err) {
      // 旧网页接口：GET webapi/share/downurl?share_code=&receive_code=&file_id=
      const { json, headers } = await this.call(
        `${BASE.web}/share/downurl?share_code=${encodeURIComponent(shareCode)}&receive_code=${encodeURIComponent(
          receiveCode
        )}&file_id=${encodeURIComponent(String(fileId))}`,
        {
          headers: downloadHeaders({ ua: getClientUA(), method: 'GET' }),
          timeout: 30000,
          wantHeaders: true,
        }
      );
      const data = json.data || {};
      const info = normalizeDownload(data, String(fileId), getClientUA());
      return {
        ...info,
        sha1: data.sha1 || '',
        cookie: mergeCookies(this.cookieHeader, cookiesFromHeaders(headers)),
      };
    }
  }
}

module.exports = {
  Api115,
  ApiError,
  parseCookie,
  normalizeFile,
  normalizeDownload,
  normalizeQuota,
  normalizeRecycleItem,
  normalizeRecycleList,
  normalizeSecurityKeyStatus,
  cookiesFromHeaders,
  mergeCookies,
  probeLink,
  UA,
  BASE,
  COOKIE_KEYS,
  toNumber,
  toFlagValue,
  RECYCLE_RETENTION_SECONDS,
  clientUa,
  getClientUA,
  sanitizeUserAgent,
  parseClientVersion,
  downloadHeaders,
  refreshClientVersion,
};
