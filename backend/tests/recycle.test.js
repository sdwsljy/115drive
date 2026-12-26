'use strict';

/**
 * 回收站后端核心测试（2.5.0）。
 *
 * 不访问真实 115：api115 的方法用 stub 替换 `api.call`，路由用 fake ctx/index。
 * 运行：cd backend; node --test --test-force-exit tests/recycle.test.js
 */
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  Api115,
  toFlagValue,
  normalizeRecycleItem,
  normalizeRecycleList,
  normalizeSecurityKeyStatus,
  RECYCLE_RETENTION_SECONDS,
} = require('../lib/api115');
const recycle = require('../lib/recycle');
const {
  RecycleError,
  RECYCLE_STATES,
  RECYCLE_LINKS,
  RECYCLE_DEFAULT_PASSWORD,
  RECYCLE_BATCH_SIZE,
  RECYCLE_MAX_ITEMS,
  RECYCLE_MAX_LOAD,
  RECYCLE_PAGE_LIMIT_MAX,
  RECYCLE_SECURITY_TTL_MS,
  resolveSecurityState,
  classifyRecycleError,
  describeRecycleError,
  sanitizeErrorMessage,
  isRecycleAuthError,
  isRecycleKeyError,
  toRecycleError,
  parseListQuery,
  validateRestoreItems,
  validateCleanItems,
  normalizeOperationPassword,
  resolveCleanPassword,
  readSecurityStatus,
  clearSecurityCache,
  restoreRecycleItems,
  cleanRecycleItems,
  registerRecycleRoutes,
  chunk,
} = recycle;

beforeEach(() => {
  clearSecurityCache();
});

// ---------------------------------------------------------------- helpers

function makeItems(count, { start = 1, cid = '10' } = {}) {
  return Array.from({ length: count }, (_, i) => ({ id: String(start + i), cid }));
}

function makeApi(overrides = {}) {
  const calls = { list: [], revert: [], clean: [], empty: [], security: 0 };
  return {
    loggedIn: true,
    calls,
    async recycleList(opts) {
      calls.list.push({ ...opts });
      if (overrides.list) return overrides.list(opts);
      return { items: [], total: 0, hasMore: false, rbPass: 0 };
    },
    async recycleRevert(ids) {
      calls.revert.push(ids.slice());
      if (overrides.revert) return overrides.revert(ids);
      return { reverted: ids.slice() };
    },
    async recycleClean(ids, password) {
      calls.clean.push({ ids: ids.slice(), password });
      if (overrides.clean) return overrides.clean(ids, password);
      return { cleaned: ids.slice() };
    },
    async recycleEmpty(password) {
      calls.empty.push({ password });
      if (overrides.empty) return overrides.empty(password);
      return undefined;
    },
    async recycleSecurityStatus() {
      calls.security += 1;
      if (overrides.security) return overrides.security();
      return { isNew: 0, isSet: 0 };
    },
  };
}

function makeHarness({ api, index, broadcastFiles, getApi, readJson: readJsonOverride } = {}) {
  const routes = [];
  const add = (method, pattern, handler) => routes.push({ method, pattern, handler });
  const readJson = async (req) => (req && req.body !== undefined ? req.body : {});
  const sendJson = (res, status, payload) => {
    res.status = status;
    res.body = payload;
    res.responded = true;
  };
  const ctx = { getApi: getApi || (() => api), index };
  registerRecycleRoutes({
    ctx,
    add,
    sendJson,
    readJson: readJsonOverride || readJson,
    broadcastFiles,
  });
  async function request(method, path, body, options = {}) {
    const url = new URL(`http://test${path}`);
    const route = routes.find((r) => r.method === method && r.pattern.test(url.pathname));
    assert.ok(route, `missing route ${method} ${path}`);
    let payload = body;
    // empty 现在要求 confirm:true；旧用例默认补上，专门测缺 confirm 的用例传 noAutoConfirm。
    if (method === 'POST' && path === '/api/recycle/empty' && !options.noAutoConfirm && payload && payload.confirm === undefined) {
      payload = { ...payload, confirm: true };
    }
    const headers = { 'x-requested-with': '115drive', ...(options.headers || {}) };
    const req = { method, body: payload, headers, url: path };
    const res = { status: 0, body: null, responded: false };
    await route.handler(req, res, url, route.pattern.exec(url.pathname));
    return res;
  }
  return { request, routes };
}

function captureConsole() {
  const original = {};
  const lines = [];
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
    original[name] = console[name];
    console[name] = (...args) => {
      lines.push(args.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(' '));
    };
  }
  return {
    lines,
    restore() {
      for (const name of Object.keys(original)) console[name] = original[name];
    },
  };
}

function expectRecycleError(fn, status, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RecycleError, 'expected RecycleError');
    assert.equal(err.status, status);
    if (code !== undefined) assert.equal(err.code, code);
    return true;
  });
}

// ================================================================ api115 新增方法

test('api115.recycleList 请求 GET /rb 并归一化字段（含过期时间、状态、rb_pass）', async () => {
  const api = new Api115({ cookie: { UID: '1', CID: '2', SEID: '3' } });
  const calls = [];
  api.call = async (url, opts) => {
    calls.push({ url, opts });
    return {
      state: true,
      error: '',
      count: '42',
      offset: '10',
      page_size: 115,
      rb_pass: '0',
      data: [
        { id: '301', file_name: 'a.txt', type: '1', file_size: '1048576', dtime: '1704067200', status: '0', cid: 0, parent_name: '根目录' },
        { id: 302, file_name: '资料', type: '2', file_size: '0', dtime: '1704067200', status: '-1', cid: '12' },
      ],
    };
  };

  const page = await api.recycleList({ offset: 10, limit: 20 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://webapi.115.com/rb');
  const q = calls[0].opts.query;
  assert.equal(q.aid, 7);
  assert.equal(q.cid, '0');
  assert.equal(q.offset, 10);
  assert.equal(q.limit, 20);
  assert.equal(q.format, 'json');
  assert.ok('source' in q);
  assert.equal(page.total, 42);
  assert.equal(page.offset, 10);
  assert.equal(page.limit, 20);
  assert.equal(page.hasMore, true);
  assert.equal(page.rbPass, 0);
  assert.equal(page.items.length, 2);
  assert.deepEqual(page.items[0], {
    id: '301',
    name: 'a.txt',
    type: 'file',
    size: 1048576,
    deletedAt: 1704067200,
    expireAt: 1704067200 + RECYCLE_RETENTION_SECONDS,
    cid: '0',
    parentName: '根目录',
    status: 'normal',
  });
  assert.equal(page.items[1].id, '302');
  assert.equal(page.items[1].type, 'folder');
  assert.equal(page.items[1].size, 0);
  assert.equal(page.items[1].cid, '12');
  assert.equal(page.items[1].parentName, '');
  assert.equal(page.items[1].status, 'restoring');
});

test('api115.recycleList：data 缺失按空列表处理，空页 hasMore=false，offset 越界不死循环', async () => {
  const api = new Api115({ cookie: { UID: '1', CID: '2', SEID: '3' } });
  api.call = async () => ({ state: true, error: '', count: '0', rb_pass: 0 });
  const empty = await api.recycleList({ offset: 0, limit: 50 });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.total, 0);
  assert.equal(empty.hasMore, false);
  assert.equal(empty.rbPass, 0);

  api.call = async () => ({ state: true, count: '5', rb_pass: '1' });
  const missingData = await api.recycleList({ offset: 10, limit: 50 });
  assert.deepEqual(missingData.items, []);
  assert.equal(missingData.total, 5);
  assert.equal(missingData.hasMore, false);
  assert.equal(missingData.rbPass, 1);

  api.call = async () => ({ state: true, count: '5', rb_pass: 1, data: [] });
  const emptyData = await api.recycleList({ offset: 0, limit: 50 });
  assert.equal(emptyData.hasMore, false);
  assert.equal(emptyData.rbPass, 1);
});

test('api115.recycleRevert：POST /rb/revert，rid[i] 形式，空数组拒绝', async () => {
  const api = new Api115({ cookie: { UID: '1', CID: '2', SEID: '3' } });
  const calls = [];
  api.call = async (url, opts) => {
    calls.push({ url, opts });
    return { state: true };
  };
  const result = await api.recycleRevert(['11', '22', '33']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://webapi.115.com/rb/revert');
  assert.deepEqual(calls[0].opts.form, { 'rid[0]': '11', 'rid[1]': '22', 'rid[2]': '33' });
  assert.equal(calls[0].opts.serial, true);
  assert.deepEqual(result.reverted, ['11', '22', '33']);

  await assert.rejects(() => api.recycleRevert([]), /at least one id/);
  assert.equal(calls.length, 1, '空数组不应发出请求');
});

test('api115.recycleClean：POST /rb/clean，rid[i] + password；拒绝空 ids（防止误清空）', async () => {
  const api = new Api115({ cookie: { UID: '1', CID: '2', SEID: '3' } });
  const calls = [];
  api.call = async (url, opts) => {
    calls.push({ url, opts });
    return { state: true };
  };
  await api.recycleClean(['7', '8'], '123456');
  assert.equal(calls[0].url, 'https://webapi.115.com/rb/clean');
  assert.deepEqual(calls[0].opts.form, { 'rid[0]': '7', 'rid[1]': '8', password: '123456' });
  assert.equal(calls[0].opts.serial, true);

  await assert.rejects(() => api.recycleClean([], '123456'), /recycleEmpty/);
  assert.equal(calls.length, 1, '空 ids 调 recycleClean 绝不能发出无 rid 的清空请求');

  await api.recycleClean(['7']);
  assert.deepEqual(calls[1].opts.form, { 'rid[0]': '7' }, '未给密码时不带 password 字段');
});

test('api115.recycleEmpty：POST /rb/clean 不带任何 rid；recycleClean 不作通道', async () => {
  const api = new Api115({ cookie: { UID: '1', CID: '2', SEID: '3' } });
  const calls = [];
  api.call = async (url, opts) => {
    calls.push({ url, opts });
    return { state: true };
  };
  await api.recycleEmpty('000000');
  assert.equal(calls[0].url, 'https://webapi.115.com/rb/clean');
  assert.deepEqual(calls[0].opts.form, { password: '000000' });
  assert.equal(calls[0].opts.serial, true);
  assert.equal(Object.keys(calls[0].opts.form).filter((k) => /^rid/i.test(k)).length, 0);

  await api.recycleEmpty();
  assert.deepEqual(calls[1].opts.form, {});
  assert.equal(Object.keys(calls[1].opts.form).length, 0);
});

test('api115.recycleSecurityStatus：passportapi URL，is_new/is_set 兼容 0/1、bool、字符串', async () => {
  const api = new Api115({ cookie: { UID: '1', CID: '2', SEID: '3' } });
  const calls = [];
  const responses = [
    { state: true, data: { is_new: 0, is_set: 1 } },
    { state: true, data: { is_new: true, is_set: '0' } },
    { state: true, data: { is_new: '1', is_set: false } },
    { state: true, data: {} },
  ];
  api.call = async (url, opts) => {
    calls.push({ url, opts });
    return responses.shift();
  };
  const first = await api.recycleSecurityStatus();
  assert.equal(calls[0].url, 'https://passportapi.115.com/app/1.0/web/8.2/user/security_key_status');
  assert.deepEqual(first, { isNew: 0, isSet: 1 });
  assert.deepEqual(await api.recycleSecurityStatus(), { isNew: 1, isSet: 0 });
  assert.deepEqual(await api.recycleSecurityStatus(), { isNew: 1, isSet: 0 });
  assert.deepEqual(await api.recycleSecurityStatus(), { isNew: null, isSet: null });

  api.call = async () => {
    throw Object.assign(new Error('登录超时，请重新登录'), { code: 990001 });
  };
  await assert.rejects(() => api.recycleSecurityStatus(), /登录超时/);
});

test('api115 归一化辅助：toFlagValue / normalizeSecurityKeyStatus 根字段回退 / 非法条目过滤', () => {
  assert.equal(toFlagValue(true), 1);
  assert.equal(toFlagValue(1), 1);
  assert.equal(toFlagValue('1'), 1);
  assert.equal(toFlagValue('true'), 1);
  assert.equal(toFlagValue(' TRUE '), 1);
  assert.equal(toFlagValue(false), 0);
  assert.equal(toFlagValue(0), 0);
  assert.equal(toFlagValue('0'), 0);
  assert.equal(toFlagValue('false'), 0);
  for (const value of [null, undefined, '', 'yes', '2', {}, []]) assert.equal(toFlagValue(value), null, `value=${JSON.stringify(value)}`);

  assert.deepEqual(normalizeSecurityKeyStatus({ is_new: 1, is_set: 0 }), { isNew: 1, isSet: 0 }, '字段在根层也能读');
  assert.deepEqual(normalizeSecurityKeyStatus({ data: { isNew: true, isSet: false } }), { isNew: 1, isSet: 0 });
  assert.deepEqual(normalizeSecurityKeyStatus(null), { isNew: null, isSet: null });

  assert.equal(normalizeRecycleItem(null), null);
  assert.equal(normalizeRecycleItem({}), null);
  assert.equal(normalizeRecycleItem({ id: '' }), null);
  assert.equal(normalizeRecycleItem({ file_id: '9', name: 'n', type: '1', size: '3' }).id, '9');
  const noTime = normalizeRecycleItem({ id: '9', file_name: 'n', type: '1' });
  assert.equal(noTime.deletedAt, null);
  assert.equal(noTime.expireAt, null);
  assert.equal(noTime.cid, '');
  assert.equal(noTime.name, 'n');
});

// ================================================================ 状态判定

test('resolveSecurityState：以 is_new/is_set 为准，rb_pass=0 不再误判未开启', () => {
  // 新密钥已开启：is_new=1 最权威，即使 rb_pass=0 / is_set=0。
  assert.equal(resolveSecurityState({ rbPass: 0, isNew: 1, isSet: 0 }), RECYCLE_STATES.READY);
  assert.equal(resolveSecurityState({ rbPass: '0', isNew: '1', isSet: '0' }), RECYCLE_STATES.READY);
  assert.equal(resolveSecurityState({ rbPass: 0, isNew: true, isSet: false }), RECYCLE_STATES.READY);
  assert.equal(resolveSecurityState({ rbPass: 0, isNew: 1, isSet: 1 }), RECYCLE_STATES.READY);
  assert.equal(resolveSecurityState({ rbPass: 1, isNew: 1, isSet: 0 }), RECYCLE_STATES.READY);
  assert.equal(resolveSecurityState({ rbPass: 1, isNew: 1, isSet: null }), RECYCLE_STATES.READY);
  assert.equal(resolveSecurityState({ rbPass: null, isNew: 1, isSet: 0 }), RECYCLE_STATES.READY);

  // 旧版密钥/历史 rb_pass 已配置：需要升级或重置，不能直接输入。
  assert.equal(resolveSecurityState({ rbPass: 1, isNew: 0, isSet: 1 }), RECYCLE_STATES.NEEDS_RESET);
  assert.equal(resolveSecurityState({ rbPass: '1', isNew: '0', isSet: true }), RECYCLE_STATES.NEEDS_RESET);
  assert.equal(resolveSecurityState({ rbPass: 1, isNew: 0, isSet: 0 }), RECYCLE_STATES.NEEDS_RESET);
  assert.equal(resolveSecurityState({ rbPass: 0, isNew: 0, isSet: 1 }), RECYCLE_STATES.NEEDS_RESET);
  assert.equal(resolveSecurityState({ rbPass: null, isNew: 0, isSet: 1 }), RECYCLE_STATES.NEEDS_RESET);
  assert.equal(resolveSecurityState({ rbPass: 1, isNew: 0, isSet: null }), RECYCLE_STATES.NEEDS_RESET);

  // 完全未开启：is_new=0 且 is_set=0 且 rb_pass=0。
  assert.equal(resolveSecurityState({ rbPass: 0, isNew: 0, isSet: 0 }), RECYCLE_STATES.NOT_REQUIRED);
  assert.equal(resolveSecurityState({ rbPass: '0', isNew: '0', isSet: '0' }), RECYCLE_STATES.NOT_REQUIRED);
  assert.equal(resolveSecurityState({ rbPass: false, isNew: false, isSet: false }), RECYCLE_STATES.NOT_REQUIRED);

  // 状态缺失/接口失败：unknown（不可误用 000000）。
  assert.equal(resolveSecurityState({ rbPass: null, isNew: 0, isSet: 0 }), RECYCLE_STATES.UNKNOWN);
  assert.equal(resolveSecurityState({ rbPass: 0, isNew: 0, isSet: null }), RECYCLE_STATES.UNKNOWN);
  assert.equal(resolveSecurityState({ rbPass: 1 }), RECYCLE_STATES.UNKNOWN);
  assert.equal(resolveSecurityState({ rbPass: 1, isNew: null, isSet: 0 }), RECYCLE_STATES.UNKNOWN);
  assert.equal(resolveSecurityState({ rbPass: 0 }), RECYCLE_STATES.UNKNOWN);
  assert.equal(resolveSecurityState({ rbPass: null }), RECYCLE_STATES.UNKNOWN);
  assert.equal(resolveSecurityState({}), RECYCLE_STATES.UNKNOWN);
  assert.equal(resolveSecurityState(), RECYCLE_STATES.UNKNOWN);
});

// ================================================================ 错误映射

test('classifyRecycleError：空间不足 / 非 VIP / 密钥错误 / 登录失效 / 限流 / 网络 / 未知', () => {
  assert.equal(classifyRecycleError({ code: 300001, message: '空间不足' }), 'space');
  assert.equal(classifyRecycleError({ code: 4500032, message: '需要VIP' }), 'vip');
  assert.equal(classifyRecycleError({ code: 990001, message: '安全密钥错误' }), 'needKey');
  assert.equal(classifyRecycleError({ code: 0, message: '密钥错误' }), 'needKey');
  assert.equal(classifyRecycleError({ message: 'password error' }), 'needKey');
  assert.equal(classifyRecycleError({ message: '安全密钥不正确，请重试' }), 'needKey');
  assert.equal(classifyRecycleError({ code: 990001, message: '登录超时，请重新登录' }), 'auth');
  assert.equal(classifyRecycleError({ message: '登录已失效，请重新登录' }), 'auth');
  assert.equal(classifyRecycleError({ message: '请先登录' }), 'auth');
  assert.equal(classifyRecycleError({ message: 'invalid token' }), 'auth');
  assert.equal(classifyRecycleError({ message: '账号或密码错误' }), 'auth', '账号密码错误属于登录问题，不是安全密钥');
  assert.equal(classifyRecycleError({ status: 401, message: 'HTTP 401' }), 'auth');
  assert.equal(classifyRecycleError({ needLogin: true }), 'auth');
  assert.equal(classifyRecycleError({ code: 911, message: '请求过于频繁，请稍后再试' }), 'throttle');
  assert.equal(classifyRecycleError({ code: 990013, message: '操作过于频繁' }), 'throttle');
  assert.equal(classifyRecycleError({ status: 429, message: 'Too Many Requests' }), 'throttle');
  assert.equal(classifyRecycleError({ status: 503, message: 'Service Unavailable' }), 'throttle');
  assert.equal(classifyRecycleError({ message: 'timeout after 30000ms: /rb/clean' }), 'network');
  assert.equal(classifyRecycleError({ code: 'ETIMEDOUT', message: 'socket hang up' }), 'network');
  assert.equal(classifyRecycleError({ code: 'ECONNRESET' }), 'network');
  assert.equal(classifyRecycleError({ status: 502, message: 'HTTP 502 for /rb' }), 'network');
  assert.equal(classifyRecycleError({ code: 8888, message: '一些未知错误' }), 'unknown');
  assert.equal(classifyRecycleError(null), 'unknown');
});

test('describeRecycleError：文案/状态码/needKey/needLogin 符合 §3', () => {
  const space = describeRecycleError({ code: 300001, message: '空间不足' });
  assert.deepEqual(space, { kind: 'space', status: 400, code: 300001, message: '115 空间不足，无法还原', needKey: false, needLogin: false });

  const vip = describeRecycleError({ code: 4500032, message: 'not vip' });
  assert.deepEqual(vip, { kind: 'vip', status: 400, code: 4500032, message: '需要 115 VIP 才能还原', needKey: false, needLogin: false });

  const key = describeRecycleError({ code: 990001, message: '安全密钥错误' });
  assert.equal(key.kind, 'needKey');
  assert.equal(key.status, 400);
  assert.equal(key.code, 990001);
  assert.equal(key.message, '安全密钥不正确，请重试');
  assert.equal(key.needKey, true);
  assert.equal(key.needLogin, false);
  assert.equal(isRecycleKeyError({ code: 990001, message: '安全密钥错误' }), true);

  const keyNoCode = describeRecycleError(new Error('安全密钥错误'));
  assert.equal(keyNoCode.code, 'NEED_KEY');
  assert.equal(keyNoCode.needKey, true);

  const auth = describeRecycleError({ code: 990001, message: '登录超时，请重新登录' });
  assert.equal(auth.kind, 'auth');
  assert.equal(auth.status, 401);
  assert.equal(auth.code, 990001);
  assert.equal(auth.message, '登录超时，请重新登录');
  assert.equal(auth.needKey, false);
  assert.equal(auth.needLogin, true);
  assert.equal(isRecycleAuthError({ code: 990001, message: '登录超时，请重新登录' }), true);

  const authNoCode = describeRecycleError(new Error('HTTP 401 for /rb'));
  assert.equal(authNoCode.status, 401);
  assert.equal(authNoCode.code, 401);
  assert.equal(authNoCode.message, '登录已失效，请重新登录');

  const throttle = describeRecycleError({ code: 911, message: '请求过于频繁，请稍后再试' });
  assert.deepEqual(throttle, { kind: 'throttle', status: 429, code: 911, message: '操作过于频繁，请稍后重试', needKey: false, needLogin: false });

  const network = describeRecycleError(Object.assign(new Error('timeout after 30000ms: /rb/revert'), { code: 'ETIMEDOUT' }));
  assert.equal(network.kind, 'network');
  assert.equal(network.status, 400);
  assert.equal(network.message, '操作失败，请稍后重试');

  const unknown = describeRecycleError({ code: 777, message: '未知的远端错误' });
  assert.deepEqual(unknown, { kind: 'unknown', status: 400, code: 777, message: '未知的远端错误', needKey: false, needLogin: false });

  const empty = describeRecycleError(undefined);
  assert.equal(empty.status, 400);
  assert.equal(empty.message, '操作失败，请稍后重试');
});

test('sanitizeErrorMessage：密码原值 / password=xxx / 控制字符 / 超长截断', () => {
  assert.equal(sanitizeErrorMessage('安全密钥 654321 不正确', ['654321']), '安全密钥 *** 不正确');
  assert.equal(sanitizeErrorMessage('request failed: password=123456&rid[0]=1', ['123456']), 'request failed: password=***&rid[0]=1');
  assert.equal(sanitizeErrorMessage('password: 999999 is wrong'), 'password=*** is wrong');
  assert.equal(sanitizeErrorMessage('安全密钥：888888 错误'), '安全密钥=*** 错误');
  assert.equal(sanitizeErrorMessage('a\u0000b\nc\u001fd'), 'a b c d');
  assert.equal(sanitizeErrorMessage('x'.repeat(500)).length, 301);
  assert.equal(sanitizeErrorMessage('正常错误'), '正常错误');
  assert.equal(sanitizeErrorMessage(null), '');
  // 空/过短密码不做全文替换，避免误伤数字
  assert.equal(sanitizeErrorMessage('编号 12 出错', ['12']), '编号 12 出错');
});

test('describeRecycleError 带 password：安全密钥错误与未知回显都不泄露密码', () => {
  const key = describeRecycleError({ message: '安全密钥 654321 错误' }, { password: '654321' });
  assert.equal(key.needKey, true);
  assert.equal(key.message, '安全密钥不正确，请重试');
  assert.ok(!key.message.includes('654321'));

  const unknown = describeRecycleError({ code: 777, message: '操作 654321 失败' }, { password: '654321' });
  assert.equal(unknown.kind, 'unknown');
  assert.ok(!unknown.message.includes('654321'), '密码原值必须被抹掉');
  assert.ok(unknown.message.includes('***'));

  const auth = describeRecycleError({ message: '登录超时 654321' }, { password: '654321' });
  assert.ok(!auth.message.includes('654321'));

  const wrapped = toRecycleError({ code: 300001, message: '空间不足' });
  assert.ok(wrapped instanceof RecycleError);
  assert.equal(wrapped.status, 400);
  assert.equal(wrapped.code, 300001);
  assert.equal(wrapped.message, '115 空间不足，无法还原');
  assert.equal(toRecycleError(wrapped), wrapped);
});

// ================================================================ 校验 / 工具

test('parseListQuery：默认值、夹取、边界与非法参数', () => {
  assert.deepEqual(parseListQuery(new URL('http://x/api/recycle/list')), { offset: 0, limit: 50 });
  assert.deepEqual(parseListQuery(new URL('http://x/api/recycle/list?offset=10&limit=20')), { offset: 10, limit: 20 });
  assert.deepEqual(parseListQuery(new URL('http://x/api/recycle/list?limit=999')), { offset: 0, limit: 115 });
  expectRecycleError(() => parseListQuery(new URL('http://x/api/recycle/list?limit=0')), 400, 'INVALID_LIMIT');
  assert.deepEqual(parseListQuery(new URL('http://x/api/recycle/list?offset=1990&limit=50')), { offset: 1990, limit: 10 });
  expectRecycleError(() => parseListQuery(new URL('http://x/?offset=2000')), 400, 'RECYCLE_TOO_LARGE');
  expectRecycleError(() => parseListQuery(new URL('http://x/?offset=-1')), 400, 'INVALID_OFFSET');
  expectRecycleError(() => parseListQuery(new URL('http://x/?offset=abc')), 400, 'INVALID_OFFSET');
  expectRecycleError(() => parseListQuery(new URL('http://x/?offset=1.5')), 400, 'INVALID_OFFSET');
  expectRecycleError(() => parseListQuery({ limit: 'x' }), 400, 'INVALID_LIMIT');
  expectRecycleError(() => parseListQuery({ limit: '-3' }), 400, 'INVALID_LIMIT');
});

test('validateRestoreItems：格式、上限 200、去重、cid 容错', () => {
  expectRecycleError(() => validateRestoreItems({}), 400, 'INVALID_ITEMS');
  expectRecycleError(() => validateRestoreItems({ items: [] }), 400, 'INVALID_ITEMS');
  expectRecycleError(() => validateRestoreItems({ items: [{ id: 'abc' }] }), 400, 'INVALID_ID');
  expectRecycleError(() => validateRestoreItems({ items: [{ id: '' }] }), 400, 'INVALID_ID');

  const out = validateRestoreItems({
    items: [
      { id: '10', cid: '7' },
      { id: 10, cid: '8' },
      { id: ' 11 ', cid: 'x' },
      { id: '12' },
      '13',
    ],
  });
  assert.deepEqual(out, [
    { id: '10', cid: '7' },
    { id: '11', cid: '' },
    { id: '12', cid: '' },
    { id: '13', cid: '' },
  ]);

  assert.equal(validateRestoreItems({ items: makeItems(RECYCLE_MAX_ITEMS) }).length, RECYCLE_MAX_ITEMS);
  expectRecycleError(() => validateRestoreItems({ items: makeItems(RECYCLE_MAX_ITEMS + 1) }), 400, 'TOO_MANY_ITEMS');
  assert.equal(validateRestoreItems(makeItems(3)).length, 3, '直接传数组也接受');
});

test('validateCleanItems：格式、上限、去重、容忍 ids 字段', () => {
  expectRecycleError(() => validateCleanItems({}), 400, 'INVALID_ITEMS');
  expectRecycleError(() => validateCleanItems({ items: [] }), 400, 'INVALID_ITEMS');
  expectRecycleError(() => validateCleanItems({ items: [{ id: '1;drop' }] }), 400, 'INVALID_ID');
  assert.deepEqual(validateCleanItems({ items: [{ id: '5' }, '5', { id: 6 }] }), [{ id: '5' }, { id: '6' }]);
  assert.deepEqual(validateCleanItems({ ids: ['7', '8'] }), [{ id: '7' }, { id: '8' }]);
  assert.equal(validateCleanItems({ items: makeItems(RECYCLE_MAX_ITEMS) }).length, RECYCLE_MAX_ITEMS);
  expectRecycleError(() => validateCleanItems({ items: makeItems(RECYCLE_MAX_ITEMS + 1) }), 400, 'TOO_MANY_ITEMS');
});

test('normalizeOperationPassword：未提供返回空串；必须是 6 位数字字符串', () => {
  assert.equal(normalizeOperationPassword(undefined), '');
  assert.equal(normalizeOperationPassword(null), '');
  assert.equal(normalizeOperationPassword(''), '');
  assert.equal(normalizeOperationPassword('123456'), '123456');
  assert.equal(normalizeOperationPassword('000000'), '000000');
  for (const bad of ['12345', '1234567', 'abcdef', '12345a', ' 123456', '123456 ', 123456, true, {}, []]) {
    expectRecycleError(() => normalizeOperationPassword(bad), 400, 'INVALID_PASSWORD');
  }
});

test('chunk：20 条一批', () => {
  assert.deepEqual(chunk([1, 2, 3], 2), [[1, 2], [3]]);
  assert.equal(chunk(Array.from({ length: 45 }, (_, i) => i), RECYCLE_BATCH_SIZE).map((b) => b.length).join(','), '20,20,5');
  assert.deepEqual(chunk([], 20), []);
  assert.equal(RECYCLE_BATCH_SIZE, 20);
});

// ================================================================ 批量服务

test('cleanRecycleItems：45 条分 3 批串行，每批带密码；全部成功', async () => {
  const api = makeApi();
  const items = makeItems(45).map(({ id }) => ({ id }));
  const result = await cleanRecycleItems({ api, items, password: '135790' });
  assert.equal(api.calls.clean.length, 3);
  assert.deepEqual(api.calls.clean.map((c) => c.ids.length), [20, 20, 5]);
  assert.ok(api.calls.clean.every((c) => c.password === '135790'));
  assert.equal(api.calls.clean[0].ids[0], '1');
  assert.equal(api.calls.clean[2].ids[4], '45');
  assert.deepEqual(result.cleaned, items.map((it) => it.id));
  assert.deepEqual(result.failed, []);
});

test('cleanRecycleItems：单批失败只记该批，其余批次继续（部分成功）', async () => {
  const api = makeApi({
    clean: async (ids) => {
      if (ids.includes('21')) throw Object.assign(new Error('删除失败'), { code: 888 });
      return { cleaned: ids };
    },
  });
  const items = makeItems(45).map(({ id }) => ({ id }));
  const result = await cleanRecycleItems({ api, items, password: '000000' });
  assert.equal(api.calls.clean.length, 3);
  assert.deepEqual(result.cleaned, [...Array.from({ length: 20 }, (_, i) => String(i + 1)), ...Array.from({ length: 5 }, (_, i) => String(i + 41))]);
  assert.equal(result.failed.length, 1);
  assert.deepEqual(result.failed[0], {
    ids: Array.from({ length: 20 }, (_, i) => String(i + 21)),
    message: '删除失败',
    code: 888,
  });
  assert.equal('needKey' in result.failed[0], false);
});

test('cleanRecycleItems：密钥错误 → 立即停止后续批次，剩余批次各记 needKey:true', async () => {
  const api = makeApi({
    clean: async () => {
      throw Object.assign(new Error('安全密钥错误'), { code: 990001 });
    },
  });
  const items = makeItems(45).map(({ id }) => ({ id }));
  const result = await cleanRecycleItems({ api, items, password: '654321' });
  assert.equal(api.calls.clean.length, 1, '密钥错误后不应继续请求剩余批次');
  assert.deepEqual(result.cleaned, []);
  assert.equal(result.failed.length, 3);
  assert.deepEqual(result.failed.map((f) => f.ids.length), [20, 20, 5]);
  for (const failure of result.failed) {
    assert.equal(failure.needKey, true);
    assert.equal(failure.message, '安全密钥不正确，请重试');
    assert.equal(failure.code, 990001);
  }
});

test('cleanRecycleItems：限流 → 停止后续批次；登录失效且无成功项 → 抛 401 的 RecycleError', async () => {
  const throttleApi = makeApi({
    clean: async (ids) => {
      if (ids.includes('21')) throw Object.assign(new Error('请求过于频繁，请稍后再试'), { code: 911 });
      return { cleaned: ids };
    },
  });
  const items = makeItems(45).map(({ id }) => ({ id }));
  const throttled = await cleanRecycleItems({ api: throttleApi, items, password: '000000' });
  assert.equal(throttleApi.calls.clean.length, 2);
  assert.equal(throttled.cleaned.length, 20);
  assert.equal(throttled.failed.length, 2, '剩余 2 批不再请求、直接记失败');
  assert.ok(throttled.failed.every((f) => /过于频繁/.test(f.message) && f.code === 911));

  const authApi = makeApi({
    clean: async () => {
      throw Object.assign(new Error('登录超时，请重新登录'), { code: 990001 });
    },
  });
  await assert.rejects(
    () => cleanRecycleItems({ api: authApi, items, password: '000000' }),
    (err) => {
      assert.ok(err instanceof RecycleError);
      assert.equal(err.status, 401);
      assert.equal(err.needLogin, true);
      assert.equal(err.message, '登录超时，请重新登录');
      return true;
    }
  );
  assert.equal(authApi.calls.clean.length, 1);
});

test('cleanRecycleItems：前一批成功、后一批登录失效 → 返回部分结果且停止后续批次', async () => {
  const api = makeApi({
    clean: async (ids) => {
      if (ids.includes('21')) throw Object.assign(new Error('登录已失效，请重新登录'), { code: 990001 });
      return { cleaned: ids };
    },
  });
  const items = makeItems(45).map(({ id }) => ({ id }));
  const result = await cleanRecycleItems({ api, items, password: '000000' });
  assert.equal(api.calls.clean.length, 2);
  assert.equal(result.cleaned.length, 20);
  assert.equal(result.failed.length, 2);
  assert.ok(result.failed.every((f) => f.message.includes('登录') && f.code === 990001));
});

test('restoreRecycleItems：45 条分 3 批；每批成功后按 cid 去重刷新索引，失败不阻塞并进 refreshPending', async () => {
  const items = makeItems(45, { cid: '10' }).map((it, i) => ({ ...it, cid: i < 20 ? '10' : i < 40 ? '20' : '30' }));
  const revertBatches = [];
  const refreshCalls = [];
  const broadcasts = [];
  const api = makeApi({
    revert: async (ids) => {
      revertBatches.push(ids.slice());
      if (ids.includes('21')) throw Object.assign(new Error('空间不足'), { code: 300001 });
      return { reverted: ids };
    },
  });
  const index = {
    async refreshDir(cid) {
      refreshCalls.push(cid);
      // 只有第 3 批成功（cid=30），它刷新失败 → refreshPending；第 2 批（cid=20）整批失败，不应被刷新
      if (cid === '30') return false;
      return true;
    },
  };
  const result = await restoreRecycleItems({ api, items, index, broadcast: (payload) => broadcasts.push(payload) });

  assert.deepEqual(revertBatches.map((b) => b.length), [20, 20, 5]);
  assert.equal(api.calls.revert.length, 3);
  assert.deepEqual(result.restored, [...Array.from({ length: 20 }, (_, i) => String(i + 1)), ...Array.from({ length: 5 }, (_, i) => String(i + 41))]);
  assert.equal(result.failed.length, 20);
  assert.deepEqual(result.failed[0], { id: '21', message: '115 空间不足，无法还原', code: 300001 });
  assert.deepEqual(result.failed[19], { id: '40', message: '115 空间不足，无法还原', code: 300001 });
  assert.deepEqual(refreshCalls, ['10', '30'], '只刷新有成功项的 cid，且每个 cid 只刷新一次');
  assert.deepEqual(result.refreshPending, ['30']);
  assert.equal(broadcasts.length, 1);
  assert.deepEqual(broadcasts[0], { action: 'restore', cids: ['10', '30'], ids: result.restored });
});

test('restoreRecycleItems：无 cid / 根目录 cid=0 / 无 index → refreshPending，不抛错', async () => {
  const items = [{ id: '1', cid: '' }, { id: '2', cid: '0' }, { id: '3', cid: '10' }, { id: '4' }];
  const api = makeApi();
  const noIndex = await restoreRecycleItems({ api, items });
  assert.deepEqual(noIndex.restored, ['1', '2', '3', '4']);
  assert.deepEqual(noIndex.refreshPending, ['', '0', '10']);
  assert.deepEqual(noIndex.failed, []);

  const refreshCalls = [];
  const withIndex = await restoreRecycleItems({
    api,
    items,
    index: { refreshDir: async (cid) => { refreshCalls.push(cid); return true; } },
  });
  assert.deepEqual(refreshCalls, ['10'], '只刷新真实子目录');
  assert.deepEqual(withIndex.refreshPending, ['', '0']);
});

test('restoreRecycleItems：首批登录失效 → 抛 401 且不再请求；首批成功后续批失效 → 部分结果', async () => {
  let calls = 0;
  const authApi = makeApi({
    revert: async () => {
      calls += 1;
      throw Object.assign(new Error('登录超时，请重新登录'), { code: 990001 });
    },
  });
  const items = makeItems(45);
  const refreshCalls = [];
  await assert.rejects(
    () => restoreRecycleItems({ api: authApi, items, index: { refreshDir: async (cid) => { refreshCalls.push(cid); return true; } } }),
    (err) => err instanceof RecycleError && err.status === 401 && err.needLogin === true
  );
  assert.equal(calls, 1, '登录失效后停止后续批次');
  assert.deepEqual(refreshCalls, [], '无成功条目不刷新索引');

  calls = 0;
  const partialApi = makeApi({
    revert: async (ids) => {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error('登录超时，请重新登录'), { code: 990001 });
      return { reverted: ids };
    },
  });
  const partial = await restoreRecycleItems({ api: partialApi, items, index: { refreshDir: async () => true } });
  assert.equal(calls, 2);
  assert.equal(partial.restored.length, 20);
  assert.equal(partial.failed.length, 25);
  assert.ok(partial.failed.every((f) => f.code === 990001 && f.message === '登录超时，请重新登录'));
});

test('restoreRecycleItems：VIP 限制映射、限流后停止后续批次', async () => {
  const vipApi = makeApi({
    revert: async () => {
      throw Object.assign(new Error('需要VIP'), { code: 4500032 });
    },
  });
  const vip = await restoreRecycleItems({ api: vipApi, items: makeItems(3) });
  assert.deepEqual(vip.restored, []);
  assert.equal(vip.failed.length, 3);
  assert.ok(vip.failed.every((f) => f.message === '需要 115 VIP 才能还原' && f.code === 4500032));

  const throttled = makeApi({
    revert: async (ids) => {
      if (ids.includes('21')) throw Object.assign(new Error('操作过于频繁'), { code: 990013 });
      return { reverted: ids };
    },
  });
  const result = await restoreRecycleItems({ api: throttled, items: makeItems(45) });
  assert.equal(throttled.calls.revert.length, 2, '限流后不再打剩余批次');
  assert.equal(result.restored.length, 20);
  assert.equal(result.failed.length, 25);
  assert.ok(result.failed.every((f) => /过于频繁/.test(f.message) && f.code === 990013));
});

// ================================================================ resolveCleanPassword / 状态服务

test('resolveCleanPassword：仅完全未开启时用默认 000000；已开启/旧密钥/未知/读取失败 → NEED_KEY；登录失效 → 401', async () => {
  assert.equal(RECYCLE_DEFAULT_PASSWORD, '000000');

  // 完全未开启：is_new=0 / is_set=0 / rb_pass=0 → 000000。
  const pass0 = makeApi({ list: () => ({ items: [], total: 0, hasMore: false, rbPass: 0 }) });
  assert.equal(await resolveCleanPassword({ api: pass0, password: '' }), '000000');
  assert.deepEqual(pass0.calls.list, [{ offset: 0, limit: 1 }], '只拉 limit=1 探测 rb_pass');
  assert.equal(pass0.calls.security, 1, '同时查询 security_key_status 确认未开启');

  // 新密钥已开启但 rb_pass=0：不能误用 000000，必须让用户输入。
  const enabled = makeApi({
    list: () => ({ items: [], total: 0, hasMore: false, rbPass: 0 }),
    security: () => ({ isNew: 1, isSet: 0 }),
  });
  await assert.rejects(
    () => resolveCleanPassword({ api: enabled, password: '' }),
    (err) => err instanceof RecycleError && err.status === 400 && err.code === 'NEED_KEY' && err.needKey === true
  );
  assert.equal(enabled.calls.clean.length, 0);

  // 旧密钥/历史 rb_pass=1：同样不自动使用默认密钥。
  const pass1 = makeApi({
    list: () => ({ items: [], total: 0, hasMore: false, rbPass: 1 }),
    security: () => ({ isNew: 0, isSet: 1 }),
  });
  await assert.rejects(
    () => resolveCleanPassword({ api: pass1, password: '' }),
    (err) => err instanceof RecycleError && err.status === 400 && err.code === 'NEED_KEY' && err.needKey === true
  );

  // 状态字段缺失 → unknown → NEED_KEY。
  const unknown = makeApi({ list: () => ({ items: [], total: 0, hasMore: false, rbPass: null }) });
  await assert.rejects(() => resolveCleanPassword({ api: unknown }), (err) => err.needKey === true);

  // 状态接口失败 + rb_pass=0：unknown，不能误判为未开启。
  const statusFail = makeApi({
    list: () => ({ items: [], total: 0, hasMore: false, rbPass: 0 }),
    security: () => { throw Object.assign(new Error('服务开小差'), { code: 500 }); },
  });
  await assert.rejects(() => resolveCleanPassword({ api: statusFail }), (err) => err.needKey === true);

  const failed = makeApi({ list: () => { throw Object.assign(new Error('服务开小差'), { code: 500 }); } });
  await assert.rejects(() => resolveCleanPassword({ api: failed }), (err) => err instanceof RecycleError && err.code === 'NEED_KEY' && err.needKey === true);

  const authFailed = makeApi({ list: () => { throw Object.assign(new Error('登录超时，请重新登录'), { code: 990001 }); } });
  await assert.rejects(
    () => resolveCleanPassword({ api: authFailed }),
    (err) => err instanceof RecycleError && err.status === 401 && err.needLogin === true
  );

  // 已带密码：不额外读 rb_pass
  const noProbe = makeApi();
  assert.equal(await resolveCleanPassword({ api: noProbe, password: '123456' }), '123456');
  assert.equal(noProbe.calls.list.length, 0);
  assert.equal(noProbe.calls.security, 0);
});

test('readSecurityStatus：始终查 passport；rb_pass=0 + is_new=1 判 ready；60s 缓存、refresh 绕过、unknown 不缓存', async () => {
  let clock = 100000;
  const api0 = makeApi({ list: () => ({ items: [], total: 0, hasMore: false, rbPass: 0 }), security: () => ({ isNew: 1, isSet: 0 }) });
  const s0 = await readSecurityStatus({ api: api0, now: () => clock });
  assert.equal(s0.state, 'ready');
  assert.equal(s0.rbPass, 0);
  assert.equal(s0.isNew, true);
  assert.equal(s0.isSet, false);
  assert.deepEqual(s0.links, RECYCLE_LINKS);
  assert.equal(api0.calls.list.length, 1);
  assert.equal(api0.calls.security, 1, 'rb_pass=0 也必须请求安全密钥状态接口');

  // 完全未开启：rb_pass=0 且 is_new=0 / is_set=0 → not_required。
  clearSecurityCache();
  const apiNoKey = makeApi({
    list: () => ({ items: [], total: 0, hasMore: false, rbPass: 0 }),
    security: () => ({ isNew: 0, isSet: 0 }),
  });
  const sNoKey = await readSecurityStatus({ api: apiNoKey, now: () => clock });
  assert.equal(sNoKey.state, 'not_required');
  assert.equal(sNoKey.isNew, false);
  assert.equal(sNoKey.isSet, false);
  assert.equal(apiNoKey.calls.security, 1);

  clearSecurityCache();
  const api1 = makeApi({
    list: () => ({ items: [], total: 0, hasMore: false, rbPass: 1 }),
    security: () => ({ isNew: 1, isSet: 0 }),
  });
  const r1 = await readSecurityStatus({ api: api1, now: () => clock });
  assert.equal(r1.state, 'ready');
  assert.equal(r1.isNew, true);
  assert.equal(r1.isSet, false);
  assert.equal(api1.calls.list.length, 1);
  assert.equal(api1.calls.security, 1);

  clock += RECYCLE_SECURITY_TTL_MS - 1;
  const cached = await readSecurityStatus({ api: api1, now: () => clock });
  assert.equal(cached.state, 'ready');
  assert.equal(api1.calls.list.length, 1, 'TTL 内命中缓存，不再请求 list/security');
  assert.equal(api1.calls.security, 1);

  clock += 2;
  await readSecurityStatus({ api: api1, now: () => clock });
  assert.equal(api1.calls.list.length, 2, 'TTL 过期后重新读取');
  assert.equal(api1.calls.security, 2);

  clock += 1;
  await readSecurityStatus({ api: api1, now: () => clock, refresh: true });
  assert.equal(api1.calls.list.length, 3, 'refresh=true 绕过缓存');
  assert.equal(api1.calls.security, 3);

  // unknown 不缓存：状态接口失败 → unknown，下次仍会重新探测
  clearSecurityCache();
  const apiUnknown = makeApi({
    list: () => ({ items: [], total: 0, hasMore: false, rbPass: 1 }),
    security: () => { throw Object.assign(new Error('服务开小差'), { code: 500 }); },
  });
  const u1 = await readSecurityStatus({ api: apiUnknown, now: () => clock });
  assert.equal(u1.state, 'unknown');
  assert.equal(u1.rbPass, 1);
  assert.equal(u1.isNew, null);
  assert.equal(u1.isSet, null);
  const u2 = await readSecurityStatus({ api: apiUnknown, now: () => clock });
  assert.equal(u2.state, 'unknown');
  assert.equal(apiUnknown.calls.list.length, 2, 'unknown 不缓存，下次重新读');
  assert.equal(apiUnknown.calls.security, 2);

  // 状态接口登录失效 → 401（不缓存）
  clearSecurityCache();
  const apiAuth = makeApi({
    list: () => ({ items: [], total: 0, hasMore: false, rbPass: 1 }),
    security: () => { throw Object.assign(new Error('登录超时，请重新登录'), { code: 990001 }); },
  });
  await assert.rejects(
    () => readSecurityStatus({ api: apiAuth, now: () => clock }),
    (err) => err instanceof RecycleError && err.status === 401 && err.needLogin === true
  );
});

test('readSecurityStatus：同一 api 实例切换登录账号（cookie UID 变化）不复用旧账号缓存', async () => {
  clearSecurityCache();
  let rbPass = 1;
  const api = makeApi({
    list: () => ({ items: [], total: 0, hasMore: false, rbPass }),
    security: () => (rbPass ? { isNew: 1, isSet: 0 } : { isNew: 0, isSet: 0 }),
  });
  api.cookie = { UID: '1001', CID: '2001' };
  const first = await readSecurityStatus({ api, now: () => 500000 });
  assert.equal(first.state, 'ready');
  assert.equal(api.calls.list.length, 1);

  // server.js 的 api 是单例：退出后换另一个账号登录时 cookie 变了，但实例还是同一个。
  rbPass = 0;
  api.cookie = { UID: '1002', CID: '2002' };
  const second = await readSecurityStatus({ api, now: () => 500001 });
  assert.equal(second.state, 'not_required');
  assert.equal(api.calls.list.length, 2, '账号变化后不能命中上一个账号的缓存');
  assert.equal(api.calls.security, 2, '新账号也必须查询 passport 状态');
});

// ================================================================ 路由注册 / list

test('registerRecycleRoutes：注册 5 条精确的 GET/POST 路由', () => {
  const h = makeHarness({ api: makeApi() });
  assert.deepEqual(
    h.routes.map((r) => `${r.method} ${r.pattern.source}`),
    [
      'GET ^\\/api\\/recycle\\/list$',
      'GET ^\\/api\\/recycle\\/security$',
      'POST ^\\/api\\/recycle\\/restore$',
      'POST ^\\/api\\/recycle\\/clean$',
      'POST ^\\/api\\/recycle\\/empty$',
    ]
  );
  assert.equal(h.routes.some((r) => r.pattern.test('/api/recycle/list/extra')), false);
  assert.equal(h.routes.some((r) => r.pattern.test('/api/recycle')), false);
  assert.throws(() => registerRecycleRoutes({}), /add\(method, pattern, handler\) is required/);
});

test('GET /api/recycle/list：默认 offset=0/limit=50，单次请求，响应字段齐全', async () => {
  const item = { id: '1', name: 'x.txt', type: 'file', size: 5, deletedAt: 1700000000, expireAt: 1702592000, cid: '0', parentName: '', status: 'normal' };
  const api = makeApi({ list: () => ({ items: [item], total: 1, hasMore: false, rbPass: 0 }) });
  const h = makeHarness({ api });
  const res = await h.request('GET', '/api/recycle/list');
  assert.equal(res.status, 200);
  assert.equal(res.responded, true);
  assert.deepEqual(Object.keys(res.body).sort(), ['hasMore', 'items', 'limit', 'offset', 'ok', 'rbPass', 'total']);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.offset, 0);
  assert.equal(res.body.limit, 50);
  assert.equal(res.body.total, 1);
  assert.equal(res.body.hasMore, false);
  assert.equal(res.body.rbPass, 0);
  assert.deepEqual(res.body.items, [item]);
  assert.equal(api.calls.list.length, 1, 'list 不应顺带请求 security/其它接口');
  assert.deepEqual(api.calls.list[0], { offset: 0, limit: 50 });
  assert.equal(api.calls.security, 0);
});

test('GET /api/recycle/list：limit 夹到 115、offset 边界、hasMore 与 2000 上限', async () => {
  const api = makeApi({
    list: (opts) => {
      const count = opts.limit === 999 ? 0 : 10;
      return {
        items: Array.from({ length: count }, (_, i) => ({ id: String(opts.offset + i + 1) })),
        total: 5000,
        hasMore: true,
        rbPass: 1,
      };
    },
  });
  const h = makeHarness({ api });

  const bigLimit = await h.request('GET', '/api/recycle/list?offset=0&limit=999');
  assert.equal(bigLimit.status, 200);
  assert.equal(bigLimit.body.limit, RECYCLE_PAGE_LIMIT_MAX);
  assert.deepEqual(api.calls.list.at(-1), { offset: 0, limit: 115 });
  assert.equal(bigLimit.body.hasMore, true);
  assert.equal(bigLimit.body.rbPass, 1);

  const boundary = await h.request('GET', '/api/recycle/list?offset=1990&limit=50');
  assert.equal(boundary.status, 200);
  assert.equal(boundary.body.limit, 10, 'limit 截到剩余可加载条数');
  assert.equal(boundary.body.hasMore, false, '到 2000 上限后 hasMore 强制 false');
  assert.deepEqual(api.calls.list.at(-1), { offset: 1990, limit: 10 });

  const tooLarge = await h.request('GET', '/api/recycle/list?offset=2000');
  assert.equal(tooLarge.status, 400);
  assert.equal(tooLarge.body.code, 'RECYCLE_TOO_LARGE');
  assert.equal(api.calls.list.length, 2, '越界请求不应再打 115');

  for (const [query, code] of [['offset=abc', 'INVALID_OFFSET'], ['limit=0', 'INVALID_LIMIT'], ['limit=x', 'INVALID_LIMIT']]) {
    const bad = await h.request('GET', `/api/recycle/list?${query}`);
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, code);
  }
  assert.equal(api.calls.list.length, 2);
});

test('GET /api/recycle/list：空 items 即使 total 很大也 hasMore=false；列表错误映射为 400/401 而非 500', async () => {
  const emptyApi = makeApi({ list: () => ({ items: [], total: 100, hasMore: true, rbPass: 1 }) });
  const emptyRes = await makeHarness({ api: emptyApi }).request('GET', '/api/recycle/list?offset=50&limit=50');
  assert.equal(emptyRes.status, 200);
  assert.equal(emptyRes.body.hasMore, false);

  const unknownApi = makeApi({ list: () => { throw Object.assign(new Error('服务开小差'), { code: 500 }); } });
  const unknownRes = await makeHarness({ api: unknownApi }).request('GET', '/api/recycle/list');
  assert.equal(unknownRes.status, 400);
  assert.equal(unknownRes.body.error, '服务开小差');
  assert.equal(unknownRes.body.code, 500);

  const authApi = makeApi({ list: () => { throw Object.assign(new Error('登录超时，请重新登录'), { code: 990001 }); } });
  const authRes = await makeHarness({ api: authApi }).request('GET', '/api/recycle/list');
  assert.equal(authRes.status, 401);
  assert.equal(authRes.body.needLogin, true);
  assert.equal(authRes.body.error, '登录超时，请重新登录');
});

// ================================================================ 路由：security

test('GET /api/recycle/security：状态以 is_new/is_set 为准、始终查状态接口、links 齐全', async () => {
  const scenarios = [
    // 新密钥已开启但列表历史 rb_pass=0：必须判 ready（用户 m15221 的误报场景）。
    [{ list: { rbPass: 0 }, security: { isNew: 1, isSet: 0 } }, 'ready', 0, true, false],
    [{ list: { rbPass: 1 }, security: { isNew: 1, isSet: 0 } }, 'ready', 1, true, false],
    [{ list: { rbPass: 1 }, security: { isNew: 0, isSet: 1 } }, 'needs_reset', 1, false, true],
    [{ list: { rbPass: 0 }, security: { isNew: 0, isSet: 1 } }, 'needs_reset', 0, false, true],
    [{ list: { rbPass: 1 }, security: { isNew: 0, isSet: 0 } }, 'needs_reset', 1, false, false],
    [{ list: { rbPass: 0 }, security: { isNew: 0, isSet: 0 } }, 'not_required', 0, false, false],
    [{ list: { rbPass: 1 }, security: { isNew: null, isSet: null } }, 'unknown', 1, null, null],
  ];
  for (const [overrides, state, rbPass, isNew, isSet] of scenarios) {
    clearSecurityCache();
    const api = makeApi({
      list: () => ({ items: [], total: 0, hasMore: false, ...overrides.list }),
      security: () => overrides.security,
    });
    const res = await makeHarness({ api }).request('GET', '/api/recycle/security');
    assert.equal(res.status, 200, state);
    assert.equal(res.responded, true);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.state, state);
    assert.equal(res.body.rbPass, rbPass);
    assert.equal(res.body.isNew, isNew);
    assert.equal(res.body.isSet, isSet);
    assert.deepEqual(res.body.links, RECYCLE_LINKS);
    assert.equal(res.body.links.setup, 'https://115.com/?nav=safe&child=user&mode=my_set&type=superpwd');
    assert.equal(res.body.links.reset, 'https://115.com/?nav=safe&mode=my_set&open=forgot_superpwd');
    assert.equal(api.calls.list.length, 1);
    assert.equal(api.calls.list[0].limit, 1, 'security 只用 limit=1 探测 rb_pass，不拉全量');
    assert.equal(api.calls.security, 1, '无论 rb_pass 是 0 还是 1 都要查询安全密钥状态');
  }
});

test('GET /api/recycle/security：缓存、refresh=1；状态接口失败→200 unknown；登录失效→401', async () => {
  const api = makeApi({
    list: () => ({ items: [], total: 0, hasMore: false, rbPass: 1 }),
    security: () => ({ isNew: 1, isSet: 0 }),
  });
  const h = makeHarness({ api });
  const first = await h.request('GET', '/api/recycle/security');
  assert.equal(first.status, 200);
  assert.equal(first.body.state, 'ready');

  const second = await h.request('GET', '/api/recycle/security');
  assert.equal(second.status, 200);
  assert.equal(api.calls.list.length, 1, '60s 内第二次命中缓存');
  assert.equal(api.calls.security, 1);

  const refreshed = await h.request('GET', '/api/recycle/security?refresh=1');
  assert.equal(refreshed.status, 200);
  assert.equal(api.calls.list.length, 2, 'refresh=1 绕过缓存');
  assert.equal(api.calls.security, 2);

  clearSecurityCache();
  const failingApi = makeApi({
    list: () => ({ items: [], total: 0, hasMore: false, rbPass: 1 }),
    security: () => { throw Object.assign(new Error('服务开小差'), { code: 500 }); },
  });
  const unknown = await makeHarness({ api: failingApi }).request('GET', '/api/recycle/security');
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.state, 'unknown');
  assert.equal(unknown.body.rbPass, 1);
  assert.equal(unknown.body.isNew, null);
  assert.equal(unknown.body.isSet, null);
  assert.ok(unknown.body.links && unknown.body.links.setup);

  clearSecurityCache();
  const authApi = makeApi({
    list: () => ({ items: [], total: 0, hasMore: false, rbPass: 1 }),
    security: () => { throw Object.assign(new Error('登录超时，请重新登录'), { code: 990001 }); },
  });
  const auth = await makeHarness({ api: authApi }).request('GET', '/api/recycle/security');
  assert.equal(auth.status, 401);
  assert.equal(auth.body.needLogin, true);
  assert.equal(auth.body.error, '登录超时，请重新登录');

  clearSecurityCache();
  const listFail = makeApi({ list: () => { throw Object.assign(new Error('列表暂时不可用'), { code: 700 }); } });
  const bad = await makeHarness({ api: listFail }).request('GET', '/api/recycle/security');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, '列表暂时不可用');
  assert.equal(bad.body.code, 700);
  assert.equal(bad.responded, true);
});

// ================================================================ 路由：restore

test('POST /api/recycle/restore：校验失败返回 400，不调用 115', async () => {
  const api = makeApi();
  const h = makeHarness({ api });
  const cases = [
    [{}, 'INVALID_ITEMS'],
    [{ items: [] }, 'INVALID_ITEMS'],
    [{ items: [{ id: 'abc' }] }, 'INVALID_ID'],
    [{ items: makeItems(RECYCLE_MAX_ITEMS + 1) }, 'TOO_MANY_ITEMS'],
    [{ items: 'nope' }, 'INVALID_ITEMS'],
  ];
  for (const [body, code] of cases) {
    const res = await h.request('POST', '/api/recycle/restore', body);
    assert.equal(res.status, 400, code);
    assert.equal(res.body.code, code);
    assert.equal(res.responded, true);
  }
  assert.equal(api.calls.revert.length, 0);

  const badJson = await makeHarness({
    api,
    readJson: async () => { throw Object.assign(new Error('invalid JSON body'), { status: 400 }); },
  }).request('POST', '/api/recycle/restore', {});
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.code, 'BAD_REQUEST');

  const tooBig = await makeHarness({
    api,
    readJson: async () => { throw Object.assign(new Error('请求体过大'), { status: 413 }); },
  }).request('POST', '/api/recycle/restore', {});
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.body.code, 'PAYLOAD_TOO_LARGE');
});

test('POST /api/recycle/restore：部分失败仍 200，返回 restored/failed/refreshPending，并触发索引刷新与 SSE', async () => {
  const items = makeItems(45).map((it, i) => ({ ...it, cid: i < 20 ? '10' : i < 40 ? '20' : '30' }));
  const api = makeApi({
    revert: async (ids) => {
      if (ids.includes('21')) throw Object.assign(new Error('空间不足'), { code: 300001 });
      return { reverted: ids };
    },
  });
  const refreshCalls = [];
  const broadcasts = [];
  const index = {
    async refreshDir(cid) {
      refreshCalls.push(cid);
      return cid !== '30';
    },
  };
  const h = makeHarness({ api, index, broadcastFiles: (payload) => broadcasts.push(payload) });
  const res = await h.request('POST', '/api/recycle/restore', { items });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), ['failed', 'ok', 'refreshPending', 'restored']);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.restored.length, 25);
  assert.equal(res.body.restored[0], '1');
  assert.equal(res.body.restored[20], '41');
  assert.equal(res.body.failed.length, 20);
  assert.deepEqual(res.body.failed[0], { id: '21', message: '115 空间不足，无法还原', code: 300001 });
  assert.deepEqual(res.body.refreshPending, ['30']);
  assert.deepEqual(refreshCalls, ['10', '30']);
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].action, 'restore');
  assert.deepEqual(broadcasts[0].cids, ['10', '30']);
  assert.equal(broadcasts[0].ids.length, 25);
});

test('POST /api/recycle/restore：全部因登录失效失败 → 401 needLogin；索引刷新异常不阻塞', async () => {
  const authApi = makeApi({
    revert: async () => { throw Object.assign(new Error('登录超时，请重新登录'), { code: 990001 }); },
  });
  const auth = await makeHarness({ api: authApi, index: { refreshDir: async () => true } }).request('POST', '/api/recycle/restore', { items: makeItems(3) });
  assert.equal(auth.status, 401);
  assert.equal(auth.body.needLogin, true);
  assert.equal(auth.body.error, '登录超时，请重新登录');

  const api = makeApi();
  let refreshCalls = 0;
  const res = await makeHarness({
    api,
    index: { refreshDir: async () => { refreshCalls += 1; throw new Error('disk full'); } },
  }).request('POST', '/api/recycle/restore', { items: [{ id: '1', cid: '10' }, { id: '2', cid: '11' }] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.restored, ['1', '2']);
  assert.deepEqual(res.body.refreshPending, ['10', '11'], '刷新异常也只是 pending，不阻塞还原响应');
  assert.equal(refreshCalls, 2);

  // 没有 index 时同样返回待刷新列表
  const noIndex = await makeHarness({ api }).request('POST', '/api/recycle/restore', { items: [{ id: '3', cid: '12' }] });
  assert.equal(noIndex.status, 200);
  assert.deepEqual(noIndex.body.refreshPending, ['12']);
});

test('POST /api/recycle/restore：≤200 条 / 分批 20（200 条 → 10 批）', async () => {
  const api = makeApi();
  const res = await makeHarness({ api }).request('POST', '/api/recycle/restore', { items: makeItems(RECYCLE_MAX_ITEMS) });
  assert.equal(res.status, 200);
  assert.equal(res.body.restored.length, RECYCLE_MAX_ITEMS);
  assert.equal(api.calls.revert.length, RECYCLE_MAX_ITEMS / RECYCLE_BATCH_SIZE);
  assert.deepEqual(api.calls.revert.map((b) => b.length), Array.from({ length: 10 }, () => 20));
});

// ================================================================ 路由：clean

test('POST /api/recycle/clean：confirm 必须为 true，密码格式校验，items 校验（不调用 115）', async () => {
  const api = makeApi();
  const h = makeHarness({ api });

  for (const body of [{ items: [{ id: '1' }] }, { items: [{ id: '1' }], confirm: 'true' }, { items: [{ id: '1' }], confirm: 1 }, { items: [{ id: '1' }], confirm: false }]) {
    const res = await h.request('POST', '/api/recycle/clean', body);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'CONFIRM_REQUIRED');
  }

  for (const [body, code] of [
    [{ confirm: true }, 'INVALID_ITEMS'],
    [{ confirm: true, items: [] }, 'INVALID_ITEMS'],
    [{ confirm: true, items: [{ id: 'x' }] }, 'INVALID_ID'],
    [{ confirm: true, items: makeItems(RECYCLE_MAX_ITEMS + 1) }, 'TOO_MANY_ITEMS'],
  ]) {
    const res = await h.request('POST', '/api/recycle/clean', body);
    assert.equal(res.status, 400, code);
    assert.equal(res.body.code, code);
  }

  for (const bad of ['12345', '1234567', 'abcdef', 123456]) {
    const res = await h.request('POST', '/api/recycle/clean', { confirm: true, items: [{ id: '1' }], password: bad });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'INVALID_PASSWORD');
  }

  assert.equal(api.calls.clean.length, 0);
  assert.equal(api.calls.list.length, 0);
});

test('POST /api/recycle/clean：rb_pass=0 且未带密码 → 自动使用默认密钥 000000', async () => {
  const api = makeApi({ list: () => ({ items: [], total: 0, hasMore: false, rbPass: 0 }) });
  const h = makeHarness({ api });
  const res = await h.request('POST', '/api/recycle/clean', { confirm: true, items: [{ id: '101' }, { id: '102' }] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, cleaned: ['101', '102'], failed: [] });
  assert.deepEqual(api.calls.list, [{ offset: 0, limit: 1 }], '只探测一次 rb_pass');
  assert.deepEqual(api.calls.clean, [{ ids: ['101', '102'], password: '000000' }]);
});

test('POST /api/recycle/clean：已有密钥且未带密码 → 400 NEED_KEY + needKey:true；不调用 clean', async () => {
  const api = makeApi({ list: () => ({ items: [], total: 0, hasMore: false, rbPass: 1 }) });
  const res = await makeHarness({ api }).request('POST', '/api/recycle/clean', { confirm: true, items: [{ id: '101' }] });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: '需要安全密钥', code: 'NEED_KEY', needKey: true });
  assert.equal(api.calls.clean.length, 0);
  assert.equal(api.calls.security, 1, 'clean 未带密码需要刷新安全密钥状态，不能只看 rb_pass');
});

test('POST /api/recycle/clean：rb_pass 读不到 / 列表失败(非登录) → NEED_KEY；列表登录失效 → 401', async () => {
  const missing = makeApi({ list: () => ({ items: [], total: 0, hasMore: false, rbPass: null }) });
  const r1 = await makeHarness({ api: missing }).request('POST', '/api/recycle/clean', { confirm: true, items: [{ id: '1' }] });
  assert.equal(r1.status, 400);
  assert.equal(r1.body.code, 'NEED_KEY');
  assert.equal(r1.body.needKey, true);

  const failed = makeApi({ list: () => { throw Object.assign(new Error('服务开小差'), { code: 500 }); } });
  const r2 = await makeHarness({ api: failed }).request('POST', '/api/recycle/clean', { confirm: true, items: [{ id: '1' }] });
  assert.equal(r2.status, 400);
  assert.equal(r2.body.code, 'NEED_KEY');
  assert.equal(r2.body.needKey, true);
  assert.equal(failed.calls.clean.length, 0, '读不到 rb_pass 时不能贸然用默认密钥');

  const authFailed = makeApi({ list: () => { throw Object.assign(new Error('登录超时，请重新登录'), { code: 990001 }); } });
  const r3 = await makeHarness({ api: authFailed }).request('POST', '/api/recycle/clean', { confirm: true, items: [{ id: '1' }] });
  assert.equal(r3.status, 401);
  assert.equal(r3.body.needLogin, true);
  assert.equal(r3.body.error, '登录超时，请重新登录');
  assert.equal(authFailed.calls.clean.length, 0);
});

test('POST /api/recycle/clean：带密码时直接使用、不探测 rb_pass；分批 20 返回 cleaned', async () => {
  const api = makeApi();
  const res = await makeHarness({ api }).request('POST', '/api/recycle/clean', { confirm: true, items: makeItems(45).map(({ id }) => ({ id })), password: '654321' });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.cleaned.length, 45);
  assert.deepEqual(res.body.failed, []);
  assert.equal(api.calls.list.length, 0, '已带密码不需要读 rb_pass');
  assert.deepEqual(api.calls.clean.map((c) => c.ids.length), [20, 20, 5]);
  assert.ok(api.calls.clean.every((c) => c.password === '654321'));
});

test('POST /api/recycle/clean：密钥错误 → 200 + failed 带 needKey:true；不泄露密码', async () => {
  const api = makeApi({
    clean: async () => { throw Object.assign(new Error('安全密钥 654321 错误'), { code: 990001 }); },
  });
  const res = await makeHarness({ api }).request('POST', '/api/recycle/clean', { confirm: true, items: [{ id: '1' }, { id: '2' }], password: '654321' });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.cleaned, []);
  assert.equal(res.body.failed.length, 1);
  assert.deepEqual(res.body.failed[0], { ids: ['1', '2'], message: '安全密钥不正确，请重试', code: 990001, needKey: true });
  assert.ok(!JSON.stringify(res.body).includes('654321'), '响应中绝不能出现密码');
});

test('POST /api/recycle/clean：部分批次失败仍返回已清理结果与逐批失败明细', async () => {
  const api = makeApi({
    clean: async (ids) => {
      if (ids.includes('21')) throw Object.assign(new Error('删除失败'), { code: 888 });
      return { cleaned: ids };
    },
  });
  const items = makeItems(45).map(({ id }) => ({ id }));
  const res = await makeHarness({ api }).request('POST', '/api/recycle/clean', { confirm: true, items, password: '000000' });
  assert.equal(res.status, 200);
  assert.equal(res.body.cleaned.length, 25);
  assert.equal(res.body.cleaned[0], '1');
  assert.equal(res.body.cleaned[20], '41');
  assert.equal(res.body.failed.length, 1);
  assert.deepEqual(res.body.failed[0].ids, Array.from({ length: 20 }, (_, i) => String(i + 21)));
  assert.equal(res.body.failed[0].message, '删除失败');
  assert.equal(res.body.failed[0].code, 888);
  assert.equal('needKey' in res.body.failed[0], false);
});

test('POST /api/recycle/clean：密钥错误后不再请求后续批次；全部登录失效 → 401 needLogin', async () => {
  const keyApi = makeApi({
    clean: async () => { throw Object.assign(new Error('安全密钥错误'), { code: 990001 }); },
  });
  const items = makeItems(45).map(({ id }) => ({ id }));
  const keyRes = await makeHarness({ api: keyApi }).request('POST', '/api/recycle/clean', { confirm: true, items, password: '654321' });
  assert.equal(keyRes.status, 200);
  assert.equal(keyApi.calls.clean.length, 1, '密钥错误后停止后续批次');
  assert.equal(keyRes.body.failed.length, 3);
  assert.ok(keyRes.body.failed.every((f) => f.needKey === true && f.message === '安全密钥不正确，请重试'));

  const authApi = makeApi({
    clean: async () => { throw Object.assign(new Error('登录超时，请重新登录'), { code: 990001 }); },
  });
  const authRes = await makeHarness({ api: authApi }).request('POST', '/api/recycle/clean', { confirm: true, items, password: '654321' });
  assert.equal(authRes.status, 401);
  assert.equal(authRes.body.needLogin, true);
  assert.equal(authRes.body.error, '登录超时，请重新登录');
  assert.equal(authApi.calls.clean.length, 1);
});

test('POST /api/recycle/clean：限流 → 429 且停止后续批次', async () => {
  const api = makeApi({
    clean: async (ids) => {
      if (ids.includes('21')) throw Object.assign(new Error('操作过于频繁，请稍后再试'), { code: 911 });
      return { cleaned: ids };
    },
  });
  const items = makeItems(45).map(({ id }) => ({ id }));
  const res = await makeHarness({ api }).request('POST', '/api/recycle/clean', { confirm: true, items, password: '000000' });
  assert.equal(res.status, 200);
  assert.equal(api.calls.clean.length, 2);
  assert.equal(res.body.cleaned.length, 20);
  assert.equal(res.body.failed.length, 2);
  assert.ok(res.body.failed.every((f) => f.message === '操作过于频繁，请稍后重试' && f.code === 911));
});

// ================================================================ 路由：empty

test('POST /api/recycle/empty：不再要求确认文字，只校验密钥；错误密码不调用 115', async () => {
  const api = makeApi();
  const h = makeHarness({ api });
  for (const body of [{ password: '12345' }, { password: 123456 }]) {
    const res = await h.request('POST', '/api/recycle/empty', body);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'INVALID_PASSWORD', JSON.stringify(res.body));
  }
  assert.equal(api.calls.empty.length, 0);
  assert.equal(api.calls.list.length, 0);
});

test('POST /api/recycle/empty：rb_pass=0 未带密码 → 默认 000000 整清；返回 {ok,emptied}', async () => {
  const api = makeApi({ list: () => ({ items: [], total: 0, hasMore: false, rbPass: 0 }) });
  const res = await makeHarness({ api }).request('POST', '/api/recycle/empty', {});
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, emptied: true });
  assert.deepEqual(api.calls.empty, [{ password: '000000' }]);
  assert.deepEqual(api.calls.list, [{ offset: 0, limit: 1 }]);
  assert.equal(api.calls.clean.length, 0, 'empty 不按 rid 逐批删除');
});

test('POST /api/recycle/empty：rb_pass=1 未带密码 → 400 NEED_KEY；带密码 → 直接使用且不探测', async () => {
  const api = makeApi({ list: () => ({ items: [], total: 0, hasMore: false, rbPass: 1 }) });
  const noKey = await makeHarness({ api }).request('POST', '/api/recycle/empty', {});
  assert.equal(noKey.status, 400);
  assert.deepEqual(noKey.body, { error: '需要安全密钥', code: 'NEED_KEY', needKey: true });
  assert.equal(api.calls.empty.length, 0);

  const withKey = await makeHarness({ api }).request('POST', '/api/recycle/empty', { password: '112233' });
  assert.equal(withKey.status, 200);
  assert.deepEqual(withKey.body, { ok: true, emptied: true });
  assert.deepEqual(api.calls.empty, [{ password: '112233' }]);
  assert.equal(api.calls.list.length, 1, '只有未带密码那次探测了 rb_pass');
});

test('POST /api/recycle/empty：密钥错误 → 400 needKey 且不泄露密码；登录失效 → 401；未知错误脱敏', async () => {
  const keyApi = makeApi({
    empty: async () => { throw Object.assign(new Error('安全密钥 654321 错误 (password=654321)'), { code: 990001 }); },
  });
  const keyRes = await makeHarness({ api: keyApi }).request('POST', '/api/recycle/empty', { password: '654321' });
  assert.equal(keyRes.status, 400);
  assert.equal(keyRes.body.error, '安全密钥不正确，请重试');
  assert.equal(keyRes.body.code, 990001);
  assert.equal(keyRes.body.needKey, true);
  assert.ok(!JSON.stringify(keyRes.body).includes('654321'));

  const authApi = makeApi({
    empty: async () => { throw Object.assign(new Error('登录超时，请重新登录'), { code: 990001 }); },
  });
  const authRes = await makeHarness({ api: authApi }).request('POST', '/api/recycle/empty', { password: '654321' });
  assert.equal(authRes.status, 401);
  assert.equal(authRes.body.needLogin, true);
  assert.equal(authRes.body.error, '登录超时，请重新登录');

  const oddApi = makeApi({
    empty: async () => { throw Object.assign(new Error('内部编号 654321 异常'), { code: 777 }); },
  });
  const oddRes = await makeHarness({ api: oddApi }).request('POST', '/api/recycle/empty', { password: '654321' });
  assert.equal(oddRes.status, 400);
  assert.equal(oddRes.body.code, 777);
  assert.ok(!JSON.stringify(oddRes.body).includes('654321'), '未知错误回显也必须脱敏');
  assert.ok(oddRes.body.error.includes('***'));
});

test('POST /api/recycle/empty：必须 confirm:true，且缺应用请求头返回 403', async () => {
  const api = makeApi();
  const h = makeHarness({ api });
  const noConfirm = await h.request('POST', '/api/recycle/empty', { password: '123456' }, { noAutoConfirm: true });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.body.code, 'CONFIRM_REQUIRED');
  assert.equal(api.calls.empty.length, 0);
  assert.equal(api.calls.list.length, 0);

  const noHeader = await h.request('POST', '/api/recycle/empty', { password: '123456' }, {
    headers: { 'x-requested-with': 'other-app' },
  });
  assert.equal(noHeader.status, 403);
  assert.equal(noHeader.body.code, 'APP_REQUEST_REQUIRED');
  assert.equal(api.calls.empty.length, 0);
  assert.equal(api.calls.list.length, 0);
});

test('回收站写接口（restore/clean/empty）缺少 X-Requested-With 时一律 403，不调用 115', async () => {
  const cases = [
    ['POST', '/api/recycle/restore', { items: [{ id: '1' }] }],
    ['POST', '/api/recycle/clean', { confirm: true, items: [{ id: '1' }], password: '123456' }],
    ['POST', '/api/recycle/empty', { confirm: true, password: '123456' }],
  ];
  for (const [method, path, body] of cases) {
    const api = makeApi();
    const res = await makeHarness({ api }).request(method, path, body, { headers: { 'x-requested-with': '' } });
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(res.body.code, 'APP_REQUEST_REQUIRED', `${method} ${path}`);
    assert.equal(api.calls.revert.length + api.calls.clean.length + api.calls.empty.length, 0, `${method} ${path}`);
    assert.equal(api.calls.list.length, 0, `${method} ${path}`);
  }
});

// ================================================================ 登录态 / 降级

test('未登录 / getApi 异常：五个接口都返回 401/400 JSON，不 500', async () => {
  const noApi = makeHarness({ getApi: () => null });
  const cases = [
    ['GET', '/api/recycle/list'],
    ['GET', '/api/recycle/security'],
    ['POST', '/api/recycle/restore', { items: [{ id: '1' }] }],
    ['POST', '/api/recycle/clean', { confirm: true, items: [{ id: '1' }] }],
    ['POST', '/api/recycle/empty', {}],
  ];
  for (const [method, path, body] of cases) {
    const res = await noApi.request(method, path, body);
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.equal(res.body.needLogin, true);
    assert.equal(res.body.code, 'AUTH_REQUIRED');
    assert.equal(res.responded, true);
  }

  const loggedOut = await makeHarness({ getApi: () => ({ loggedIn: false }) }).request('GET', '/api/recycle/list');
  assert.equal(loggedOut.status, 401);
  assert.equal(loggedOut.body.needLogin, true);

  const throwAuth = await makeHarness({ getApi: () => { throw new Error('会话已失效，请重新登录'); } }).request('GET', '/api/recycle/list');
  assert.equal(throwAuth.status, 401);
  assert.equal(throwAuth.body.needLogin, true);
  assert.equal(throwAuth.body.error, '会话已失效，请重新登录');

  const throwOther = await makeHarness({ getApi: () => { throw new Error('读取账号配置失败'); } }).request('GET', '/api/recycle/list');
  assert.equal(throwOther.status, 400, '非登录类 getApi 异常是 400 而不是 500');
  assert.equal(throwOther.body.error, '读取账号配置失败');

  const getApiMissing = await makeHarness({ getApi: undefined }).request('GET', '/api/recycle/list');
  assert.equal(getApiMissing.status, 401);
});

test('api 返回错误对象：未知错误 400、空间不足/VIP 文案映射、限流 429（单条操作接口由 safe 统一回复）', async () => {
  const listApi = makeApi({ list: () => { throw Object.assign(new Error('boom'), { code: 777 }); } });
  const listRes = await makeHarness({ api: listApi }).request('GET', '/api/recycle/list');
  assert.equal(listRes.status, 400);
  assert.deepEqual(listRes.body, { error: 'boom', code: 777 });

  const restoreApi = makeApi({
    revert: async () => { throw Object.assign(new Error('空间不足'), { code: 300001 }); },
  });
  const restoreRes = await makeHarness({ api: restoreApi }).request('POST', '/api/recycle/restore', { items: [{ id: '1' }] });
  assert.equal(restoreRes.status, 200);
  assert.equal(restoreRes.body.failed[0].message, '115 空间不足，无法还原');

  const vipApi = makeApi({
    empty: async () => { throw Object.assign(new Error('not vip'), { code: 4500032 }); },
  });
  const vipRes = await makeHarness({ api: vipApi }).request('POST', '/api/recycle/empty', { password: '123456' });
  assert.equal(vipRes.status, 400);
  assert.equal(vipRes.body.error, '需要 115 VIP 才能还原');

  const limitApi = makeApi({
    empty: async () => { throw Object.assign(new Error('请求过于频繁，请稍后再试'), { code: 911 }); },
  });
  const limitRes = await makeHarness({ api: limitApi }).request('POST', '/api/recycle/empty', { password: '123456' });
  assert.equal(limitRes.status, 429);
  assert.equal(limitRes.body.error, '操作过于频繁，请稍后重试');
  assert.equal(limitRes.body.code, 911);
});

// ================================================================ 密钥不落日志 / 不落响应

test('密钥不落日志、不落响应：clean / empty 的远端回显密码均被脱敏，console 无输出', async () => {
  const capture = captureConsole();
  try {
    const api = makeApi({
      clean: async () => { throw Object.assign(new Error('clean failed: 654321 password=654321'), { code: 888 }); },
      empty: async () => { throw Object.assign(new Error('empty failed: password=654321'), { code: 888 }); },
    });
    const h = makeHarness({ api });

    const cleanRes = await h.request('POST', '/api/recycle/clean', { confirm: true, items: [{ id: '1' }], password: '654321' });
    const emptyRes = await h.request('POST', '/api/recycle/empty', { password: '654321' });

    // clean：单条失败走 200 + failed[].needKey；empty：整清失败走 400 错误对象；两者都不得回显密码。
    assert.equal(cleanRes.status, 200);
    assert.equal(cleanRes.body.failed.length, 1);
    assert.equal(cleanRes.body.failed[0].needKey, true);
    assert.equal(cleanRes.body.failed[0].message, '安全密钥不正确，请重试');
    assert.equal(emptyRes.status, 400);
    assert.equal(emptyRes.body.needKey, true);
    assert.equal(emptyRes.body.error, '安全密钥不正确，请重试');
    for (const res of [cleanRes, emptyRes]) {
      assert.ok(!JSON.stringify(res.body).includes('654321'), `响应泄露密码: ${JSON.stringify(res.body)}`);
    }
    assert.ok(!capture.lines.join('\n').includes('654321'), '日志里出现密码');
    assert.equal(capture.lines.length, 0, '回收站模块不应产生日志输出');
  } finally {
    capture.restore();
  }
});

test('密钥不落日志 / 响应：clean 批次失败回显密码被脱敏；成功响应不包含任何密钥字段', async () => {
  const capture = captureConsole();
  try {
    const api = makeApi({
      clean: async (ids) => {
        if (ids.includes('21')) throw Object.assign(new Error('删除 654321 失败'), { code: 888 });
        return { cleaned: ids };
      },
    });
    const items = makeItems(25).map(({ id }) => ({ id }));
    const res = await makeHarness({ api }).request('POST', '/api/recycle/clean', { confirm: true, items, password: '654321' });
    assert.equal(res.status, 200);
    assert.equal(res.body.cleaned.length, 20);
    assert.equal(res.body.failed.length, 1);
    assert.ok(!JSON.stringify(res.body).includes('654321'));
    assert.ok(res.body.failed[0].message.includes('***'));

    const ok = await makeHarness({ api: makeApi() }).request('POST', '/api/recycle/clean', { confirm: true, items: [{ id: '1' }], password: '246810' });
    assert.equal(ok.status, 200);
    assert.ok(!JSON.stringify(ok.body).includes('246810'));
    assert.equal(ok.body.failed.length, 0);
    assert.deepEqual(Object.keys(ok.body).sort(), ['cleaned', 'failed', 'ok']);

    assert.ok(!capture.lines.join('\n').includes('654321'));
    assert.ok(!capture.lines.join('\n').includes('246810'));
  } finally {
    capture.restore();
  }
});

// ================================================================ 端到端（真实 Api115 + stub call）

test('端到端：真实 Api115（stub call）经 registerRecycleRoutes 走通 list → security → clean → empty', async () => {
  const api = new Api115({ cookie: { UID: '1', CID: '2', SEID: '3' } });
  const calls = [];
  api.call = async (url, opts) => {
    calls.push({ url, opts });
    if (url === 'https://webapi.115.com/rb') {
      return {
        state: true,
        error: '',
        count: '2',
        rb_pass: '0',
        data: [
          { id: '101', file_name: 'a.txt', type: '1', file_size: '12', dtime: '1704067200', status: '0', cid: '0', parent_name: '根目录' },
          { id: '102', file_name: 'b', type: '2', dtime: '1704067200', status: '0', cid: '5' },
        ],
      };
    }
    if (url === 'https://passportapi.115.com/app/1.0/web/8.2/user/security_key_status') {
      return { state: true, data: { is_new: 0, is_set: 0 } };
    }
    if (url === 'https://webapi.115.com/rb/clean') return { state: true, error: '' };
    if (url === 'https://webapi.115.com/rb/revert') return { state: true, error: '' };
    throw new Error(`unexpected url ${url}`);
  };
  const refreshCalls = [];
  const h = makeHarness({ api, index: { refreshDir: async (cid) => { refreshCalls.push(cid); return true; } } });

  // list：真实归一化字段
  const listRes = await h.request('GET', '/api/recycle/list?offset=0&limit=2');
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.total, 2);
  assert.equal(listRes.body.items.length, 2);
  assert.equal(listRes.body.items[0].id, '101');
  assert.equal(listRes.body.items[0].type, 'file');
  assert.equal(listRes.body.items[0].size, 12);
  assert.equal(listRes.body.items[0].deletedAt, 1704067200);
  assert.equal(listRes.body.items[0].expireAt, 1704067200 + RECYCLE_RETENTION_SECONDS);
  assert.equal(listRes.body.items[1].type, 'folder');
  assert.equal(listRes.body.items[1].cid, '5');
  assert.equal(listRes.body.rbPass, 0);

  // security：rb_pass=0 且 is_new=0/is_set=0 → not_required；新逻辑仍会查 passportapi 确认
  const securityRes = await h.request('GET', '/api/recycle/security');
  assert.equal(securityRes.status, 200);
  assert.equal(securityRes.body.state, 'not_required');
  assert.equal(securityRes.body.rbPass, 0);
  assert.equal(securityRes.body.isNew, false);
  assert.equal(securityRes.body.isSet, false);
  assert.equal(calls.filter((c) => c.url.includes('security_key_status')).length, 1);

  // clean：未带密码 → 默认 000000；rid[i] + password 落到 form
  const cleanRes = await h.request('POST', '/api/recycle/clean', { confirm: true, items: [{ id: '101' }, { id: '102' }] });
  assert.equal(cleanRes.status, 200);
  assert.deepEqual(cleanRes.body, { ok: true, cleaned: ['101', '102'], failed: [] });
  const cleanCalls = calls.filter((c) => c.url === 'https://webapi.115.com/rb/clean');
  assert.equal(cleanCalls.length, 1);
  assert.deepEqual(cleanCalls[0].opts.form, { 'rid[0]': '101', 'rid[1]': '102', password: '000000' });
  assert.equal(cleanCalls[0].opts.serial, true);

  // empty：未带密码 → rb_pass 探测 → 000000；无任何 rid 参数
  const emptyRes = await h.request('POST', '/api/recycle/empty', {});
  assert.equal(emptyRes.status, 200);
  assert.deepEqual(emptyRes.body, { ok: true, emptied: true });
  const emptyCalls = calls.filter((c) => c.url === 'https://webapi.115.com/rb/clean');
  assert.equal(emptyCalls.length, 2);
  assert.deepEqual(emptyCalls[1].opts.form, { password: '000000' });
  assert.equal(Object.keys(emptyCalls[1].opts.form).some((k) => /^rid/i.test(k)), false);

  // restore：真实 Api115 组 rid[i]；还原后按 cid 刷新索引（cid=0 的根目录不刷新）
  const restoreRes = await h.request('POST', '/api/recycle/restore', { items: [{ id: '102', cid: '5' }, { id: '101', cid: '0' }] });
  assert.equal(restoreRes.status, 200);
  assert.deepEqual(restoreRes.body, { ok: true, restored: ['102', '101'], failed: [], refreshPending: ['0'] });
  const revertCalls = calls.filter((c) => c.url === 'https://webapi.115.com/rb/revert');
  assert.equal(revertCalls.length, 1);
  assert.deepEqual(revertCalls[0].opts.form, { 'rid[0]': '102', 'rid[1]': '101' });
  assert.deepEqual(refreshCalls, ['5']);
});

test('端到端：安全密钥已开启时 security 走 passportapi；rb_pass=1 且未带密码的 clean/empty 不误用默认密钥', async () => {
  const api = new Api115({ cookie: { UID: '1', CID: '2', SEID: '3' } });
  const calls = [];
  api.call = async (url, opts) => {
    calls.push({ url, opts });
    if (url === 'https://webapi.115.com/rb') return { state: true, count: '1', rb_pass: 1, data: [{ id: '1', file_name: 'x', type: '1', dtime: '1700000000' }] };
    if (url === 'https://passportapi.115.com/app/1.0/web/8.2/user/security_key_status') return { state: true, data: { is_new: 0, is_set: 1 } };
    if (url === 'https://webapi.115.com/rb/clean') return { state: true };
    throw new Error(`unexpected url ${url}`);
  };
  const h = makeHarness({ api });

  const securityRes = await h.request('GET', '/api/recycle/security?refresh=1');
  assert.equal(securityRes.status, 200);
  assert.equal(securityRes.body.state, 'needs_reset');
  assert.equal(securityRes.body.rbPass, 1);
  assert.equal(securityRes.body.isNew, false);
  assert.equal(securityRes.body.isSet, true);
  assert.equal(calls.filter((c) => c.url.includes('security_key_status')).length, 1);

  // 未带密码：NEED_KEY，不调用 /rb/clean
  const noKey = await h.request('POST', '/api/recycle/clean', { confirm: true, items: [{ id: '1' }] });
  assert.equal(noKey.status, 400);
  assert.equal(noKey.body.code, 'NEED_KEY');
  assert.equal(noKey.body.needKey, true);
  const emptyNoKey = await h.request('POST', '/api/recycle/empty', {});
  assert.equal(emptyNoKey.status, 400);
  assert.equal(emptyNoKey.body.needKey, true);
  assert.equal(calls.filter((c) => c.url.endsWith('/rb/clean')).length, 0);

  // 带密码：用用户提供的密钥（不是 000000）
  const cleaned = await h.request('POST', '/api/recycle/clean', { confirm: true, items: [{ id: '1' }], password: '778899' });
  assert.equal(cleaned.status, 200);
  assert.deepEqual(cleaned.body, { ok: true, cleaned: ['1'], failed: [] });
  const cleanCall = calls.filter((c) => c.url.endsWith('/rb/clean')).at(-1);
  assert.deepEqual(cleanCall.opts.form, { 'rid[0]': '1', password: '778899' });

  const emptied = await h.request('POST', '/api/recycle/empty', { password: '778899' });
  assert.equal(emptied.status, 200);
  const emptyCall = calls.filter((c) => c.url.endsWith('/rb/clean')).at(-1);
  assert.deepEqual(emptyCall.opts.form, { password: '778899' });
});

test('端到端：真实 Api115 遇到 115 错误响应格式时，错误码/文案能透传到路由 JSON', async () => {
  // 模拟 call() 抛出的 ApiError 形状：state:false 时 Api115.send 会抛 {message, code, status, body}。
  const { ApiError } = require('../lib/api115');
  const api = new Api115({ cookie: { UID: '1', CID: '2', SEID: '3' } });
  api.call = async (url) => {
    if (url === 'https://webapi.115.com/rb/clean') {
      throw new ApiError('安全密钥错误', { code: 990001, status: 200 });
    }
    return { state: true, count: '0', rb_pass: 1, data: [] };
  };
  const res = await makeHarness({ api }).request('POST', '/api/recycle/empty', { password: '111111' });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, '安全密钥不正确，请重试');
  assert.equal(res.body.code, 990001);
  assert.equal(res.body.needKey, true);
  assert.ok(!JSON.stringify(res.body).includes('111111'));
});

test('2.5.1 清空回收站：前端不再要求确认文字，后端不再校验 confirmText', () => {
  const root = path.resolve(__dirname, '..', '..');
  const app = fs.readFileSync(path.join(root, 'web', 'app.js'), 'utf8');
  const lib = fs.readFileSync(path.join(root, 'backend', 'lib', 'recycle.js'), 'utf8');
  assert.ok(!app.includes('rbEmptyConfirm'), '清空弹窗不应再有确认文字输入框');
  assert.ok(!app.includes('RECYCLE_EMPTY_TEXT'), '前端不应再定义清空确认文字');
  assert.match(app, /if \(ctx\.kind === 'empty'\) \{\s*(?:\/\/[^\n]*\n\s*)*const body = \{ confirm: true \};/, '清空请求体带 confirm:true 与可选 password');
  assert.ok(!/confirmText|RECYCLE_EMPTY_CONFIRM_TEXT/.test(lib), '后端不应再校验 confirmText');
});

test('P2：安全密钥文案优先于账号密码登录判定', () => {
  assert.equal(classifyRecycleError({ message: '账号安全密码错误' }), 'needKey');
  assert.equal(classifyRecycleError({ message: '请输入账号的安全密码' }), 'needKey');
  assert.equal(classifyRecycleError({ message: '安全密钥错误' }), 'needKey');
  assert.equal(classifyRecycleError({ message: '账号或密码错误' }), 'auth');
  assert.equal(classifyRecycleError({ message: '账号登录密码不正确' }), 'auth');
});

test('P2：回收站写操作不自动重试，只读请求仍可重试', async () => {
  const api = new Api115({ cookie: { UID: '1', CID: '2', SEID: '3' } });
  let sends = 0;
  api.limiter.run = async (fn) => fn();
  api.limiter.penalize = () => 0;
  api.send = async () => {
    sends += 1;
    throw Object.assign(new Error('操作过于频繁，请稍后重试'), { code: 911, status: 429 });
  };

  await assert.rejects(() => api.call('https://webapi.115.com/rb/clean', { retry: false }), /操作过于频繁/);
  assert.equal(sends, 1, '写操作 retry:false 时只能请求 1 次');

  sends = 0;
  await assert.rejects(() => api.call('https://webapi.115.com/rb'), /操作过于频繁/);
  assert.equal(sends, 4, '只读请求仍保留最多 4 次限流重试');
});

test('P2：安全状态旧请求晚到时不覆盖新账号缓存', async () => {
  let releaseA;
  const api = { cookie: { UID: '1', CID: '1' } };
  let aListCalls = 0;
  api.recycleList = async () => {
    aListCalls += 1;
    if (aListCalls === 1) await new Promise((resolve) => { releaseA = resolve; });
    return { items: [], total: 0, hasMore: false, rbPass: 0 };
  };
  api.recycleSecurityStatus = async () => ({ isNew: 0, isSet: 0 });

  const pendingA = readSecurityStatus({ api, refresh: true });
  await new Promise((resolve) => setImmediate(resolve));
  // 切到账号 B（B 已开启新版密钥）
  api.cookie = { UID: '2', CID: '2' };
  api.recycleList = async () => ({ items: [], total: 0, hasMore: false, rbPass: 1 });
  api.recycleSecurityStatus = async () => ({ isNew: 1, isSet: 0 });
  const resultB = await readSecurityStatus({ api, refresh: true });
  assert.equal(resultB.state, RECYCLE_STATES.READY);

  releaseA();
  const resultA = await pendingA;
  assert.equal(resultA.state, RECYCLE_STATES.UNKNOWN, '旧账号的晚到响应不能当作 B 的状态');
  const again = await readSecurityStatus({ api });
  assert.equal(again.state, RECYCLE_STATES.READY, 'B 的缓存不应被 A 的晚到响应覆盖');
});
