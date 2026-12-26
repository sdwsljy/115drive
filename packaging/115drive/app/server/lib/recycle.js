'use strict';

/**
 * 2.5.0 回收站后端核心。
 *
 * 方案见 docs/design/recycle-and-folder-strm.md §3：
 *   - 115 回收站接口在 api115.js（recycleList / recycleRevert / recycleClean /
 *     recycleEmpty / recycleSecurityStatus）；本模块只做校验、分批、密钥规则、
 *     状态判定、错误映射与路由注册。
 *   - 安全密钥只作为本次请求的参数传给 115：不持久化、不写日志/state、不出现在
 *     任何响应或失败明细里（错误文案统一脱敏）。
 *   - 本模块的 handler 自己用 sendJson 回复（错误也由 safe() 统一回复），不依赖
 *     routes.js 外层 wrap / sendError，因此 needKey 等字段不会被丢掉。
 *
 * 导出：
 *   registerRecycleRoutes({ ctx, add, sendJson, readJson, broadcastFiles? })
 *   路由（方法 + 精确路径）：
 *     GET  /api/recycle/list      ?offset=&limit=
 *     GET  /api/recycle/security  ?refresh=1
 *     POST /api/recycle/restore   { items: [{ id, cid }] }
 *     POST /api/recycle/clean     { items: [{ id }], password?, confirm: true }
 *     POST /api/recycle/empty     { password?, confirm: true }
 *
 * 错误响应统一为 { error, code, needKey?, needLogin? }；成功响应统一带 ok:true。
 */
const { toFlagValue } = require('./api115');
const { isThrottleError } = require('./ratelimit');

const RECYCLE_BATCH_SIZE = 20;
// 单次 restore/clean 的请求上限：设计文档 §3.4 写 1–100，Lead 的接线消息要求 restore ≤200；
// 这里统一取 200 以兼容两种前端分批策略（web 端若按 100 分批同样可用），分批仍为 20/批。
const RECYCLE_MAX_ITEMS = 200;
const RECYCLE_MAX_LOAD = 2000;
const RECYCLE_PAGE_LIMIT_MAX = 115;
const RECYCLE_PAGE_LIMIT_DEFAULT = 50;
const RECYCLE_SECURITY_TTL_MS = 60 * 1000;
const RECYCLE_DEFAULT_PASSWORD = '000000';
const RECYCLE_LINKS = Object.freeze({
  setup: 'https://115.com/?nav=safe&child=user&mode=my_set&type=superpwd',
  reset: 'https://115.com/?nav=safe&mode=my_set&open=forgot_superpwd',
});
const RECYCLE_STATES = Object.freeze({
  NOT_REQUIRED: 'not_required',
  READY: 'ready',
  NEEDS_SETUP: 'needs_setup',
  NEEDS_RESET: 'needs_reset',
  UNKNOWN: 'unknown',
});

const SECRET_KEYWORDS = '安全密钥|安全密码|密钥|安全码|super[_-]?pwd|password|passwd|pwd|密码';
const KEY_ERROR_PATTERN = new RegExp(SECRET_KEYWORDS, 'i');
// 安全密钥专属词：优先于「账号/用户名 + 密码」的登录判定，避免「账号安全密码错误」被误判为 401。
const SECURITY_KEY_PATTERN = /安全密钥|安全密码|安全码|super[_-]?pwd/i;
// 115 的错误文案里出现这些词就当作「登录态失效」，让上层提示重新登录。
// 注意 990001 在社区里既被用于「登录超时」也被用于密钥错误，所以文案优先。
const AUTH_MESSAGE_PATTERN = /登录|登陆|重新登|未登录|会话|token|cookie|扫码/i;
const ACCOUNT_PASSWORD_PATTERN = /(账号|帐号|用户名|手机号).{0,12}(密码|登录)/;
const NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ECONNABORTED',
  'ESOCKETTIMEDOUT',
  'ERR_SOCKET_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ERR_STREAM_PREMATURE_CLOSE',
]);
const NETWORK_MESSAGE_PATTERN = /timeout|timed out|socket hang up|network|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|连接超时|网络错误|网络异常|aborted/i;

/** 带 HTTP 状态/业务码/附加字段的模块错误；路由 safe() 会原样转成 JSON 响应。 */
class RecycleError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'RecycleError';
    this.status = status;
    this.code = code;
    this.extra = extra && typeof extra === 'object' ? { ...extra } : {};
    Object.assign(this, this.extra);
  }
}

function chunk(list, size = RECYCLE_BATCH_SIZE) {
  const out = [];
  const step = Math.max(1, Number(size) || RECYCLE_BATCH_SIZE);
  for (let i = 0; i < list.length; i += step) out.push(list.slice(i, i + step));
  return out;
}

// ------------------------------------------------------------------ 错误映射

/**
 * 对错误文案做脱敏：去掉已知密码原值、`password=xxx` 形式的回显、控制字符，并限长。
 * 一切要回给前端或写进 failed[].message 的 115 原文都必须先过这里。
 */
function sanitizeErrorMessage(message, secrets = []) {
  let text = message === undefined || message === null ? '' : String(message);
  const list = Array.isArray(secrets) ? secrets : [secrets];
  for (const secret of list) {
    const value = secret === undefined || secret === null ? '' : String(secret);
    if (value.length >= 3) text = text.split(value).join('***');
  }
  text = text.replace(new RegExp(`(${SECRET_KEYWORDS})\\s*[=:：]\\s*[^\\s,;&"'}]+`, 'gi'), '$1=***');
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length > 300) text = `${text.slice(0, 300)}…`;
  return text;
}

function isNetworkError(err) {
  if (!err) return false;
  const rawCode = err.code !== undefined && err.code !== null ? String(err.code) : '';
  if (NETWORK_CODES.has(rawCode.toUpperCase())) return true;
  return NETWORK_MESSAGE_PATTERN.test(String(err.message || ''));
}

/**
 * 归类 115 / 网络错误，返回：
 * 'auth' | 'needKey' | 'throttle' | 'network' | 'space' | 'vip' | 'unknown'
 *
 * 判定顺序（顺序本身是逻辑的一部分）：
 *   1. 明确的登录信号（needLogin、HTTP 401）→ auth
 *   2. 安全密钥专属词（安全密钥/安全密码/安全码/super_pwd）→ needKey
 *   3. 账号 + 密码/登录文案 → auth（如「账号或密码错误」）
 *   4. 其它密钥/密码文案 → needKey
 *   5. 990001 或登录类文案 → auth
 *   6. 限流 → throttle；网络/超时/5xx → network
 *   7. 300001 → space（115 空间不足）；4500032 → vip（非 VIP）
 */
function classifyRecycleError(err) {
  if (!err) return 'unknown';
  const status = Number(err.status !== undefined ? err.status : err.statusCode) || 0;
  const code = Number(err.code) || 0;
  const message = String(err.message || '');
  if (err.needLogin === true || status === 401 || /HTTP 401\b/i.test(message)) return 'auth';
  if (SECURITY_KEY_PATTERN.test(message)) return 'needKey';
  if (ACCOUNT_PASSWORD_PATTERN.test(message)) return 'auth';
  if (KEY_ERROR_PATTERN.test(message)) return 'needKey';
  if (code === 990001 || AUTH_MESSAGE_PATTERN.test(message)) return 'auth';
  if (status === 429 || status === 503 || isThrottleError(err)) return 'throttle';
  if (status >= 500 || isNetworkError(err)) return 'network';
  if (code === 300001) return 'space';
  if (code === 4500032) return 'vip';
  return 'unknown';
}

function isRecycleAuthError(err) {
  return classifyRecycleError(err) === 'auth';
}

function isRecycleKeyError(err) {
  return classifyRecycleError(err) === 'needKey';
}

function normalizeErrorCode(err) {
  const raw = err && err.code !== undefined && err.code !== null ? err.code : 0;
  if (raw === '' || raw === 0 || raw === '0') return 0;
  const num = Number(raw);
  return Number.isFinite(num) ? num : raw;
}

function authErrorMessage(err, secrets = []) {
  const raw = sanitizeErrorMessage(err && err.message, secrets);
  if (/[\u4e00-\u9fff]/.test(raw) && /(登录|登陆|重新登|未登录|会话)/.test(raw)) return raw;
  return '登录已失效，请重新登录';
}

/**
 * 把任意错误映射成稳定的业务信息，供响应与 failed[].message 共用。
 * 返回 { kind, status, code, message, needKey, needLogin }。
 * `password` 仅用于从文案中抹掉密钥，不会以任何形式出现在结果里。
 */
function describeRecycleError(err, { password = '' } = {}) {
  const kind = classifyRecycleError(err);
  const secrets = password ? [password] : [];
  const code = normalizeErrorCode(err);
  switch (kind) {
    case 'auth':
      return { kind, status: 401, code: code || 401, message: authErrorMessage(err, secrets), needKey: false, needLogin: true };
    case 'needKey':
      return { kind, status: 400, code: code || 'NEED_KEY', message: '安全密钥不正确，请重试', needKey: true, needLogin: false };
    case 'throttle':
      return { kind, status: 429, code: code || 'RATE_LIMITED', message: '操作过于频繁，请稍后重试', needKey: false, needLogin: false };
    case 'network':
      return { kind, status: 400, code: code || 'NETWORK_ERROR', message: '操作失败，请稍后重试', needKey: false, needLogin: false };
    case 'space':
      return { kind, status: 400, code: 300001, message: '115 空间不足，无法还原', needKey: false, needLogin: false };
    case 'vip':
      return { kind, status: 400, code: 4500032, message: '需要 115 VIP 才能还原', needKey: false, needLogin: false };
    default: {
      const message = sanitizeErrorMessage(err && err.message, secrets) || '操作失败，请稍后重试';
      return { kind: 'unknown', status: 400, code, message, needKey: false, needLogin: false };
    }
  }
}

/** 把任意错误转成 RecycleError（已是 RecycleError 则原样返回）。 */
function toRecycleError(err, options = {}) {
  if (err instanceof RecycleError) return err;
  const info = describeRecycleError(err, options);
  const extra = {};
  if (info.needKey) extra.needKey = true;
  if (info.needLogin) extra.needLogin = true;
  return new RecycleError(info.status, info.code, info.message, extra);
}

// ------------------------------------------------------------- 安全密钥状态

/**
 * 状态判定（以 passportapi 的 security_key_status 为准，rb_pass 只作辅助）：
 *   is_new=1                            → ready（新密钥已开启，输入 6 位密钥）
 *   is_new=0 且（is_set=1 或 rb_pass=1）→ needs_reset（旧版密钥/历史配置需升级或重置）
 *   is_new=0 且 is_set=0 且 rb_pass=0   → not_required（完全未开启，115 默认密钥 000000）
 *   其它（状态接口失败、字段缺失）       → unknown
 *
 * 注意：不能再以 rb_pass=0 单方面判为 not_required。回收站列表里的 rb_pass 是历史
 * 快照，已开启新版密钥（is_new=1）的账号也可能返回 0；否则会误报「未开启安全密钥」。
 */
function resolveSecurityState({ rbPass, isNew, isSet } = {}) {
  const pass = toFlagValue(rbPass);
  const set = toFlagValue(isSet);
  const nw = toFlagValue(isNew);
  // 新密钥标记最权威：is_new=1 时直接进入密钥输入（即使 rb_pass=0 或 is_set=0）。
  if (nw === 1) return RECYCLE_STATES.READY;
  if (nw === 0) {
    if (set === 1 || pass === 1) return RECYCLE_STATES.NEEDS_RESET;
    if (set === 0 && pass === 0) return RECYCLE_STATES.NOT_REQUIRED;
    return RECYCLE_STATES.UNKNOWN;
  }
  return RECYCLE_STATES.UNKNOWN;
}

function toBoolOrNull(value) {
  const flag = toFlagValue(value);
  return flag === null ? null : flag === 1;
}

// 安全密钥状态短缓存（60s，仅缓存成功且非 unknown 的结果）。不包含任何密码。
// 缓存按 api 实例 + 当前登录账号（cookie UID/CID）隔离：多账号切换或同一实例换号后，
// 不能把上一个账号的 rb_pass 状态套到另一个账号上。
function securityAccountKey(api) {
  const cookie = api && api.cookie;
  if (!cookie || typeof cookie !== 'object') return '';
  const uid = cookie.UID !== undefined ? cookie.UID : cookie.uid;
  const cid = cookie.CID !== undefined ? cookie.CID : cookie.cid;
  return `${uid === undefined || uid === null ? '' : uid}:${cid === undefined || cid === null ? '' : cid}`;
}

const securityCache = { api: null, key: '', value: null, at: 0 };
let securityInflight = null; // { api, key, task }

function clearSecurityCache() {
  securityCache.api = null;
  securityCache.key = '';
  securityCache.value = null;
  securityCache.at = 0;
  securityInflight = null;
}

async function loadSecurityStatus(api, now) {
  // 记录发起时的账号与缓存世代：请求跨 await 期间可能换号或被写操作失效。
  // 完成时若账号/世代已变化，丢弃这次结果且不写缓存，避免把旧账号状态写到新账号名下。
  const startKey = securityAccountKey(api);
  const startEpoch = api && typeof api.cacheEpoch === 'number' ? api.cacheEpoch : 0;
  const currentEpoch = () => (api && typeof api.cacheEpoch === 'number' ? api.cacheEpoch : 0);
  const changed = () => securityAccountKey(api) !== startKey || currentEpoch() !== startEpoch;
  const unknownResult = () => ({
    rbPass: null,
    state: RECYCLE_STATES.UNKNOWN,
    isNew: null,
    isSet: null,
    links: RECYCLE_LINKS,
  });
  // 第一步：用 limit=1 的最小列表请求拿 rb_pass（不额外拉全量列表）。
  let page;
  try {
    page = await api.recycleList({ offset: 0, limit: 1 });
  } catch (err) {
    // 列表失败：登录失效直接上抛 401，其它错误映射成 400 让前端展示。
    throw toRecycleError(err);
  }
  if (changed()) return unknownResult();
  const rbPass = toFlagValue(page && page.rbPass);
  let isNew = null;
  let isSet = null;
  let state;
  // 第二步：无论 rb_pass 是 0 还是 1 都查 passportapi 的 security_key_status。
  // 这是新密钥（is_new）与旧密钥（is_set）的权威来源；rb_pass 在这个接口面前不可靠。
  // 状态接口非登录类失败不影响 rb_pass 的结论，退化为 unknown（前端会提示重试/输入）。
  try {
    const status = await api.recycleSecurityStatus();
    isNew = status && status.isNew !== undefined ? toFlagValue(status.isNew) : null;
    isSet = status && status.isSet !== undefined ? toFlagValue(status.isSet) : null;
  } catch (err) {
    if (isRecycleAuthError(err)) throw toRecycleError(err);
  }
  if (changed()) return unknownResult();
  state = resolveSecurityState({ rbPass, isNew, isSet });
  const result = {
    rbPass: rbPass === null ? null : rbPass,
    state,
    isNew: toBoolOrNull(isNew),
    isSet: toBoolOrNull(isSet),
    links: RECYCLE_LINKS,
  };
  if (state !== RECYCLE_STATES.UNKNOWN && !changed()) {
    securityCache.api = api;
    securityCache.key = startKey;
    securityCache.value = result;
    securityCache.at = now();
  }
  return result;
}

/**
 * 读取安全密钥状态：GET /api/recycle/security 的数据来源。
 * 默认 60s 缓存；refresh=true 强制绕过缓存。并发请求共享同一个 inflight。
 * 失败语义：列表失败抛 RecycleError（登录失效 401）；状态接口非登录类失败 → state=unknown。
 */
async function readSecurityStatus({ api, refresh = false, now = Date.now } = {}) {
  const key = securityAccountKey(api);
  if (!refresh) {
    if (securityCache.value && securityCache.api === api && securityCache.key === key && now() - securityCache.at < RECYCLE_SECURITY_TTL_MS) return securityCache.value;
    if (securityInflight && securityInflight.api === api && securityInflight.key === key) return securityInflight.task;
  }
  const task = loadSecurityStatus(api, now);
  if (!refresh) {
    const entry = { api, key, task };
    securityInflight = entry;
    const clear = () => { if (securityInflight === entry) securityInflight = null; };
    task.then(clear, clear);
  }
  return task;
}

// ------------------------------------------------------------------ 校验

function parseListQuery(input) {
  let raw = {};
  if (input && typeof input === 'object' && input.searchParams && typeof input.searchParams.get === 'function') {
    raw = { offset: input.searchParams.get('offset'), limit: input.searchParams.get('limit') };
  } else if (input && typeof input === 'object') {
    raw = input;
  }
  let offset = 0;
  if (raw.offset !== undefined && raw.offset !== null && raw.offset !== '') {
    const text = String(raw.offset).trim();
    if (!/^\d+$/.test(text)) throw new RecycleError(400, 'INVALID_OFFSET', 'offset 参数不合法');
    offset = Number(text);
  }
  let limit = RECYCLE_PAGE_LIMIT_DEFAULT;
  if (raw.limit !== undefined && raw.limit !== null && raw.limit !== '') {
    const text = String(raw.limit).trim();
    if (!/^\d+$/.test(text) || Number(text) < 1) throw new RecycleError(400, 'INVALID_LIMIT', 'limit 参数不合法');
    limit = Math.min(RECYCLE_PAGE_LIMIT_MAX, Number(text));
  }
  if (offset >= RECYCLE_MAX_LOAD) {
    throw new RecycleError(400, 'RECYCLE_TOO_LARGE', `回收站条目较多，请先在 115 网页端清理（单次最多加载 ${RECYCLE_MAX_LOAD} 条）`);
  }
  return { offset, limit: Math.min(limit, RECYCLE_MAX_LOAD - offset) };
}

function itemsFromBody(input) {
  if (Array.isArray(input)) return input;
  if (!input || typeof input !== 'object') return null;
  if (input.items !== undefined) return input.items;
  // 宽容处理：个别调用方会直接传 ids 数组。
  if (input.ids !== undefined) return input.ids;
  return null;
}

function parseItemId(entry) {
  const raw = entry && typeof entry === 'object' ? entry.id : entry;
  const id = raw === undefined || raw === null ? '' : String(raw).trim();
  if (!/^\d+$/.test(id)) throw new RecycleError(400, 'INVALID_ID', '条目 id 不合法');
  return id;
}

/** 还原请求体 → [{id, cid}]（去重；cid 非法/缺失记为 ''，后续进入 refreshPending）。 */
function validateRestoreItems(input) {
  const items = itemsFromBody(input);
  if (!Array.isArray(items) || items.length === 0) throw new RecycleError(400, 'INVALID_ITEMS', '请选择要还原的条目');
  if (items.length > RECYCLE_MAX_ITEMS) throw new RecycleError(400, 'TOO_MANY_ITEMS', `单次最多还原 ${RECYCLE_MAX_ITEMS} 项`);
  const seen = new Set();
  const out = [];
  for (const entry of items) {
    const id = parseItemId(entry);
    if (seen.has(id)) continue;
    seen.add(id);
    const rawCid = entry && typeof entry === 'object' ? entry.cid : undefined;
    const cidText = rawCid === undefined || rawCid === null ? '' : String(rawCid).trim();
    out.push({ id, cid: /^\d+$/.test(cidText) ? cidText : '' });
  }
  if (!out.length) throw new RecycleError(400, 'INVALID_ITEMS', '请选择要还原的条目');
  return out;
}

/** 彻底删除请求体 → [{id}]（去重）。 */
function validateCleanItems(input) {
  const items = itemsFromBody(input);
  if (!Array.isArray(items) || items.length === 0) throw new RecycleError(400, 'INVALID_ITEMS', '请选择要彻底删除的条目');
  if (items.length > RECYCLE_MAX_ITEMS) throw new RecycleError(400, 'TOO_MANY_ITEMS', `单次最多彻底删除 ${RECYCLE_MAX_ITEMS} 项`);
  const seen = new Set();
  const out = [];
  for (const entry of items) {
    const id = parseItemId(entry);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id });
  }
  if (!out.length) throw new RecycleError(400, 'INVALID_ITEMS', '请选择要彻底删除的条目');
  return out;
}

/** 可选密码字段：未提供返回 ''；提供了就必须是 6 位数字字符串。 */
function normalizeOperationPassword(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || !/^\d{6}$/.test(value)) {
    throw new RecycleError(400, 'INVALID_PASSWORD', '安全密钥应为 6 位数字');
  }
  return value;
}

/**
 * 决定本次删除/清空操作使用哪个密钥：
 *   - 已带密码：直接用（不额外请求状态）；
 *   - 未带密码：刷新读取一次安全密钥状态（security_key_status + rb_pass）；
 *     not_required（完全未开启）→ 115 默认密钥 '000000'；
 *     其它（ready / needs_reset / unknown / 读取失败）→ 400 NEED_KEY（needKey:true），
 *     由前端弹密钥输入框，不误用默认密钥。
 * 登录失效 → 401；其它读取错误按「未知」处理成 NEED_KEY。
 */
async function resolveCleanPassword({ api, password = '' } = {}) {
  if (password) return password;
  let info;
  try {
    // 必须绕过 60s 缓存：用户可能刚在 115 开启/重置密钥后回来操作。
    info = await readSecurityStatus({ api, refresh: true });
  } catch (err) {
    if (isRecycleAuthError(err)) throw toRecycleError(err);
    info = { state: RECYCLE_STATES.UNKNOWN };
  }
  if (info && info.state === RECYCLE_STATES.NOT_REQUIRED) return RECYCLE_DEFAULT_PASSWORD;
  throw new RecycleError(400, 'NEED_KEY', '需要安全密钥', { needKey: true });
}

// ------------------------------------------------------------------ 批量执行

/**
 * 批量还原：每批 20 条串行调用 /rb/revert；单批失败只影响该批条目，不丢已完成结果。
 * 错误归因：115 对一批只回一个 state，因此失败批逐条记为 failed。
 * 遇到登录失效/限流：停止后续批次，剩余条目按同一原因记 failed（不继续打 115）。
 * 每批成功后刷新受影响 cid 的本地索引；刷新失败/无 cid/根目录 → 进 refreshPending，不阻塞。
 *
 * @returns {{restored:string[], failed:{id:string,message:string,code:any}[], refreshPending:string[]}}
 */
async function restoreRecycleItems({ api, items, index, broadcast, batchSize = RECYCLE_BATCH_SIZE } = {}) {
  const restored = [];
  const restoredItems = [];
  const failed = [];
  const batches = chunk(Array.isArray(items) ? items : [], batchSize);
  let authError = null;
  for (let i = 0; i < batches.length; i += 1) {
    const batch = batches[i];
    try {
      await api.recycleRevert(batch.map((it) => it.id));
      for (const it of batch) {
        restored.push(it.id);
        restoredItems.push(it);
      }
    } catch (err) {
      const info = describeRecycleError(err);
      if (info.kind === 'auth' && !authError) authError = err;
      for (const it of batch) failed.push({ id: it.id, message: info.message, code: info.code });
      if (info.kind === 'auth' || info.kind === 'throttle') {
        const msg = info.message;
        const code = info.code;
        for (const rest of batches.slice(i + 1)) {
          for (const it of rest) failed.push({ id: it.id, message: msg, code });
        }
        break;
      }
    }
  }

  // 一个都没成功、且原因是登录失效 → 让整个请求 401（前端统一跳登录/提示）。
  if (restored.length === 0 && authError) throw toRecycleError(authError);

  const cids = [];
  for (const it of restoredItems) {
    const cid = it.cid === undefined || it.cid === null ? '' : String(it.cid).trim();
    if (!cids.includes(cid)) cids.push(cid);
  }
  const refreshPending = [];
  for (const cid of cids) {
    if (!cid || cid === '0' || !index || typeof index.refreshDir !== 'function') {
      refreshPending.push(cid);
      continue;
    }
    try {
      const ok = await index.refreshDir(cid);
      if (ok === false) refreshPending.push(cid);
    } catch {
      refreshPending.push(cid);
    }
  }
  if (typeof broadcast === 'function') {
    try {
      broadcast({ action: 'restore', cids: cids.filter((cid) => cid && cid !== '0'), ids: restored.slice() });
    } catch {
      /* SSE 广播失败不影响还原结果 */
    }
  }
  return { restored, failed, refreshPending };
}

/**
 * 批量彻底删除：每批 20 条串行调用 /rb/clean（带密码）。
 * 单批失败 → 该批 ids 记为一条 failed（可带 needKey:true）；其余批次继续，
 * 但登录失效/密钥错误/限流出现后不再继续请求，剩余批次按同一原因记 failed。
 * 全部失败且原因为登录失效 → 抛 RecycleError（401）。
 *
 * @returns {{cleaned:string[], failed:{ids:string[],message:string,code:any,needKey?:boolean}[]}}
 */
async function cleanRecycleItems({ api, items, password = '', batchSize = RECYCLE_BATCH_SIZE } = {}) {
  const cleaned = [];
  const failed = [];
  const batches = chunk(Array.isArray(items) ? items : [], batchSize);
  let authError = null;
  for (let i = 0; i < batches.length; i += 1) {
    const batch = batches[i];
    const ids = batch.map((it) => it.id);
    try {
      await api.recycleClean(ids, password);
      cleaned.push(...ids);
    } catch (err) {
      const info = describeRecycleError(err, { password });
      if (info.kind === 'auth' && !authError) authError = err;
      const addFailure = (batchIds) => {
        const entry = { ids: batchIds, message: info.message, code: info.code };
        if (info.needKey) entry.needKey = true;
        failed.push(entry);
      };
      addFailure(ids);
      if (info.kind === 'auth' || info.kind === 'needKey' || info.kind === 'throttle') {
        for (const rest of batches.slice(i + 1)) addFailure(rest.map((it) => it.id));
        break;
      }
    }
  }
  if (cleaned.length === 0 && authError) throw toRecycleError(authError, { password });
  return { cleaned, failed };
}

// ------------------------------------------------------------------ 路由

function fallbackReadJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (buf) => {
      raw += buf;
      if (raw.length > 5 * 1024 * 1024) {
        const err = new Error('请求体过大');
        err.status = 413;
        reject(err);
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('请求体不是合法 JSON');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function fallbackSendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * 注册回收站路由。
 *
 * @param {object} opts
 * @param {object} opts.ctx            routes.js 的 ctx（用到 ctx.getApi、ctx.index）
 * @param {Function} opts.add          makeRouter 的 add(method, pattern, handler)
 * @param {Function} opts.sendJson     routes.js 的 sendJson(res, status, payload)
 * @param {Function} opts.readJson     routes.js 的 readJson(req)（异步，返回已解析的 JSON 或抛错）
 * @param {Function} [opts.broadcastFiles] 可选：makeRouter 内的 broadcastFiles，用于还原后推送 SSE
 * @returns {string[]} 已注册的方法+路径列表（便于测试/排查）
 */
function registerRecycleRoutes({ ctx, add, sendJson, readJson, broadcastFiles } = {}) {
  if (typeof add !== 'function') throw new TypeError('registerRecycleRoutes: add(method, pattern, handler) is required');
  const respond = typeof sendJson === 'function' ? sendJson : fallbackSendJson;
  const readBody = typeof readJson === 'function' ? readJson : fallbackReadJson;
  const context = ctx && typeof ctx === 'object' ? ctx : {};

  function apiOrThrow() {
    let api;
    try {
      api = typeof context.getApi === 'function' ? context.getApi() : null;
    } catch (err) {
      if (err instanceof RecycleError) throw err;
      const info = describeRecycleError(err);
      if (info.kind === 'auth') throw new RecycleError(401, info.code || 'AUTH_REQUIRED', info.message, { needLogin: true });
      throw new RecycleError(400, info.code, info.message);
    }
    if (!api || api.loggedIn === false) {
      throw new RecycleError(401, 'AUTH_REQUIRED', '登录已失效，请重新登录', { needLogin: true });
    }
    return api;
  }

  async function parseBody(req) {
    try {
      const body = await readBody(req);
      return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    } catch (err) {
      if (err instanceof RecycleError) throw err;
      const status = Number(err && err.status) === 413 ? 413 : 400;
      throw new RecycleError(status, status === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST', (err && err.message) || '请求体格式错误');
    }
  }

  function errorResponse(err) {
    if (err instanceof RecycleError) {
      const status = Number(err.status) || 400;
      const payload = { error: err.message || '操作失败', code: err.code === undefined ? 0 : err.code };
      const extra = { ...(err.extra || {}) };
      if (err.needKey) extra.needKey = true;
      if (err.needLogin) extra.needLogin = true;
      return { status, payload: { ...payload, ...extra } };
    }
    const info = describeRecycleError(err);
    const payload = { error: info.message, code: info.code };
    if (info.needKey) payload.needKey = true;
    if (info.needLogin) payload.needLogin = true;
    return { status: info.status, payload };
  }

  /**
   * 回收站写接口的 CSRF 防线：只接受应用内 fetch 发出的 X-Requested-With: 115drive。
   * 同站/无 Origin 场景全局 CSRF 判据会放行，清空回收站这类不可逆操作必须单独校验
   * （review P1-3：避免同站页面/表单直接触发 empty/clean）。
   */
  function assertAppRequest(req) {
    const value = String((req && req.headers && req.headers['x-requested-with']) || '').trim().toLowerCase();
    if (value !== '115drive') {
      throw new RecycleError(403, 'APP_REQUEST_REQUIRED', '请从 115 网盘助手应用内发起操作');
    }
  }

  // 所有 handler 自己回复（成功与失败都走 sendJson），不把异常抛给 routes.js 外层 wrap。
  function safe(handler) {
    return async (req, res, url, match) => {
      try {
        await handler(req, res, url, match);
      } catch (err) {
        const { status, payload } = errorResponse(err);
        try {
          respond(res, status, payload);
        } catch {
          /* 响应已结束/断开：不再抛出，避免 unhandled rejection */
        }
      }
    };
  }

  async function handleList(req, res, url) {
    const api = apiOrThrow();
    let query;
    try {
      query = parseListQuery(url);
    } catch (err) {
      throw toRecycleError(err);
    }
    let page;
    try {
      page = await api.recycleList({ offset: query.offset, limit: query.limit });
    } catch (err) {
      throw toRecycleError(err);
    }
    page = page && typeof page === 'object' ? page : {};
    const items = Array.isArray(page.items) ? page.items : [];
    const total = Math.max(0, Number(page.total) || items.length);
    const reachedLoadLimit = query.offset + items.length >= RECYCLE_MAX_LOAD;
    const hasMore = reachedLoadLimit || items.length === 0
      ? false
      : page.hasMore !== undefined
        ? Boolean(page.hasMore)
        : query.offset + items.length < total;
    const rbPass = toFlagValue(page.rbPass);
    respond(res, 200, { ok: true, total, offset: query.offset, limit: query.limit, hasMore, rbPass, items });
  }

  async function handleSecurity(req, res, url) {
    const api = apiOrThrow();
    const refresh = Boolean(url && url.searchParams && url.searchParams.get('refresh') === '1');
    let info;
    try {
      info = await readSecurityStatus({ api, refresh });
    } catch (err) {
      throw toRecycleError(err);
    }
    respond(res, 200, {
      ok: true,
      rbPass: info.rbPass,
      state: info.state,
      isNew: info.isNew,
      isSet: info.isSet,
      links: info.links,
    });
  }

  async function handleRestore(req, res, url, body) {
    const api = apiOrThrow();
    const items = validateRestoreItems(body);
    const broadcast = typeof broadcastFiles === 'function'
      ? broadcastFiles
      : typeof context.broadcastFiles === 'function'
        ? context.broadcastFiles
        : null;
    let result;
    try {
      result = await restoreRecycleItems({ api, items, index: context.index, broadcast });
    } catch (err) {
      throw toRecycleError(err);
    }
    respond(res, 200, { ok: true, restored: result.restored, failed: result.failed, refreshPending: result.refreshPending });
  }

  async function handleClean(req, res, url, body) {
    const api = apiOrThrow();
    if (!body || body.confirm !== true) throw new RecycleError(400, 'CONFIRM_REQUIRED', '请确认彻底删除');
    const items = validateCleanItems(body);
    const provided = normalizeOperationPassword(body.password);
    const password = provided || (await resolveCleanPassword({ api, password: provided }));
    let result;
    try {
      result = await cleanRecycleItems({ api, items, password });
    } catch (err) {
      throw toRecycleError(err, { password });
    }
    respond(res, 200, { ok: true, cleaned: result.cleaned, failed: result.failed });
  }

  async function handleEmpty(req, res, url, body) {
    const api = apiOrThrow();
    if (!body || body.confirm !== true) throw new RecycleError(400, 'CONFIRM_REQUIRED', '请确认清空回收站');
    const provided = normalizeOperationPassword(body && body.password);
    const password = provided || (await resolveCleanPassword({ api, password: provided }));
    try {
      // 115「清空回收站」= 不带 rid 的 /rb/clean（整清）；不逐页拉取后按 rid 删除。
      await api.recycleEmpty(password);
    } catch (err) {
      throw toRecycleError(err, { password });
    }
    respond(res, 200, { ok: true, emptied: true });
  }

  const routes = [
    ['GET', /^\/api\/recycle\/list$/, safe(handleList)],
    ['GET', /^\/api\/recycle\/security$/, safe(handleSecurity)],
    ['POST', /^\/api\/recycle\/restore$/, safe(async (req, res, url) => {
      assertAppRequest(req);
      return handleRestore(req, res, url, await parseBody(req));
    })],
    ['POST', /^\/api\/recycle\/clean$/, safe(async (req, res, url) => {
      assertAppRequest(req);
      return handleClean(req, res, url, await parseBody(req));
    })],
    ['POST', /^\/api\/recycle\/empty$/, safe(async (req, res, url) => {
      assertAppRequest(req);
      return handleEmpty(req, res, url, await parseBody(req));
    })],
  ];
  for (const [method, pattern, handler] of routes) add(method, pattern, handler);
  return routes.map(([method, pattern]) => `${method} ${pattern.source}`);
}

module.exports = {
  // 常量
  RECYCLE_BATCH_SIZE,
  RECYCLE_MAX_ITEMS,
  RECYCLE_MAX_LOAD,
  RECYCLE_PAGE_LIMIT_MAX,
  RECYCLE_PAGE_LIMIT_DEFAULT,
  RECYCLE_SECURITY_TTL_MS,
  RECYCLE_DEFAULT_PASSWORD,
  RECYCLE_LINKS,
  RECYCLE_STATES,
  // 错误
  RecycleError,
  classifyRecycleError,
  isRecycleAuthError,
  isRecycleKeyError,
  describeRecycleError,
  sanitizeErrorMessage,
  toRecycleError,
  // 状态
  resolveSecurityState,
  readSecurityStatus,
  clearSecurityCache,
  // 校验 / 工具
  parseListQuery,
  validateRestoreItems,
  validateCleanItems,
  normalizeOperationPassword,
  resolveCleanPassword,
  chunk,
  // 批量
  restoreRecycleItems,
  cleanRecycleItems,
  // 路由
  registerRecycleRoutes,
};
