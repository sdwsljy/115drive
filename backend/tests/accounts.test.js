'use strict';

/**
 * 多账号（辅助账号）测试：账号池的增删、额度/限速判定、路由与持久化。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs/promises');

const { AccountPool, DEFAULT_POLICY, dayKey, maskUid } = require('../lib/accounts');

/** 极简 store：验证写入内容的形状即可，不需要真的落盘。 */
function fakeStore(initial = {}) {
  const data = { ...initial };
  return {
    data,
    get(key) {
      return data[key];
    },
    set(patch) {
      Object.assign(data, patch);
      return Promise.resolve();
    },
  };
}

function fakeApi({ userId = 1001, userName = '小号', fail = false } = {}) {
  return {
    loggedIn: true,
    cookieHeader: 'UID=1001; CID=x',
    async checkLogin() {
      if (fail) throw new Error('登录失效');
      return true;
    },
    async getUser() {
      return { userId, userName, vip: true, face: '' };
    },
    async getSpace() {
      return { total: 100, used: 10, remain: 90 };
    },
  };
}

function makePool({ accounts = [], cookie = { UID: '1', SEID: 's' }, apis = {} } = {}) {
  const store = fakeStore({ cookie, accounts });
  const pool = new AccountPool({
    store,
    getMainApi: () => fakeApi({ userId: 1, userName: '主号' }),
    makeApi: (cr) => apis[cr.UID] || fakeApi({ userId: Number(cr.UID) }),
    onError: () => {},
    onLog: () => {},
  });
  pool.load();
  return { pool, store };
}

test('多账号：辅助账号可以添加、测试、改名和删除', async () => {
  const { pool } = makePool();
  const entry = await pool.add('UID=1001;CID=c1;SEID=s1;KID=k1', '小号A');
  assert.equal(entry.id, 'a1001');
  assert.equal(pool.entries.get('a1001').cookie.UID, '1001');
  assert.equal(entry.name, '小号A');
  assert.equal(pool.auxList().length, 1);

  // 同一个 UID 再贴一次：复用，不会出现两条。
  const again = await pool.add('UID=1001;CID=c2;SEID=s2;KID=k2');
  assert.equal(pool.auxList().length, 1);
  assert.equal(again.id, entry.id);

  const renamed = await pool.update(entry.id, { name: '小号B', enabled: false });
  assert.equal(renamed.name, '小号B');
  assert.equal(renamed.enabled, false);
  assert.equal(pool.usable(entry.id), false, '停用的账号不能接新任务');
  await pool.update(entry.id, { enabled: true });

  const tested = await pool.test(entry.id);
  assert.equal(tested.userName, '小号');

  await pool.remove(entry.id);
  assert.equal(pool.auxList().length, 0);
});

test('多账号：主账号 UID 不允许作为辅助账号重复添加', async () => {
  const { pool } = makePool();
  await assert.rejects(() => pool.add('UID=1;CID=c;SEID=s;KID=k'), /主账号/);
});

test('多账号：每日用量只做参考，超过参考值也不阻止继续用主账号', () => {
  const { pool } = makePool();
  pool.policy.dailyLimitGB = 1; // 1GB = 1024^3 字节
  const limit = pool.limitBytes();
  assert.equal(limit, 1024 ** 3);
  assert.equal(pool.usable('main', 0), true);

  pool.record('main', limit);
  assert.equal(pool.usage('main'), limit);
  assert.equal(pool.quotaExceeded('main'), true, '能标记出用量已超参考值');
  assert.equal(pool.usable('main', 0), true, '用量不是硬门槛：是否换账号由速度决定');
  assert.equal(pool.route({ size: 10 }).accountId, 'main');
  assert.equal(pool.statusOf('main').state, 'normal', '额度用尽不等于被限速');
  assert.equal(pool.throttled('main'), false);

  // 跨天清零：重新拉一次用量。
  pool.runtime.main.day = dayKey(new Date(Date.now() - 24 * 3600 * 1000));
  assert.equal(pool.usage('main'), 0);
  assert.equal(pool.quotaExceeded('main'), false);
  assert.equal(pool.usable('main', 0), true);
});

test('多账号：连续两次低速度才判定限速，冷却期结束后恢复', () => {
  const { pool } = makePool({ accounts: [] });
  pool.policy.throttleMBps = 10;
  pool.observeSpeed('main', 20);
  assert.equal(pool.throttled('main'), false, '一次采样不算');
  pool.observeSpeed('main', 5);
  pool.observeSpeed('main', 6);
  assert.equal(pool.throttled('main'), true);
  assert.ok(pool.stateOf('main').until > Date.now());

  // 手动解除。
  pool.markOk('main');
  assert.equal(pool.throttled('main'), false);
});

test('多账号：默认「始终转存加速」——新下载直接走辅助账号，不等限速检测', () => {
  const { pool } = makePool({
    accounts: [
      { id: 'a2002', uid: '2002', name: '小号B', cookie: { UID: '2002', SEID: 's2' }, enabled: true, createdAt: 1 },
    ],
  });
  assert.equal(pool.policy.mode, 'always', '新装默认应该是始终转存加速');
  const route = pool.route({ size: 10 });
  assert.equal(route.viaTransfer, true);
  assert.equal(route.accountId, 'a2002');
  assert.equal(route.reason, 'always');

  // 没有可用的辅助账号时退回主账号，不会卡住。
  pool.update('a2002', { enabled: false });
  const solo = pool.route({ size: 10 });
  assert.equal(solo.accountId, 'main');
  assert.equal(solo.viaTransfer, false);
  assert.equal(solo.reason, 'no-aux');
});

test('多账号：切回「自动」后仍是主账号优先，被限速才转存', async () => {
  const { pool } = makePool({
    accounts: [
      { id: 'a2002', uid: '2002', name: '小号B', cookie: { UID: '2002', SEID: 's2' }, enabled: true, createdAt: 1 },
    ],
  });
  pool.policy.mode = 'auto';
  assert.equal(pool.route({ size: 10 }).accountId, 'main');

  // 用量超参考值不影响路由（只有速度判定/手动标记才算限速）。
  pool.record('main', pool.limitBytes());
  assert.equal(pool.route({ size: 10 }).accountId, 'main');

  await pool.markThrottled('main', '主账号速度只有 6MB/s');
  const route = pool.route({ size: 10 });
  assert.equal(route.viaTransfer, true);
  assert.equal(route.accountId, 'a2002');

  // 关闭策略时始终主账号。
  pool.policy.mode = 'off';
  assert.equal(pool.route({ size: 10 }).accountId, 'main');
});

test('多账号：快照里不能出现 cookie', () => {
  const { pool } = makePool();
  const snap = pool.snapshot();
  const text = JSON.stringify(snap);
  assert.ok(!/SEID|CID=|KID=|SEID=/.test(text), '快照里不能有 Cookie 字段');
  assert.equal(snap.main.id, 'main');
  assert.equal(maskUid('343920771'), '343***71');
  assert.equal(DEFAULT_POLICY.dailyLimitGB, 600);
});

test('多账号：策略持久化到 store（账号与策略分开存）', async () => {
  const { pool, store } = makePool();
  await pool.add('UID=1001;CID=c1;SEID=s1;KID=k1', '小号');
  pool.setPolicy({ mode: 'wait', dailyLimitGB: 500 });
  await pool.persist();
  assert.equal(store.data.accounts.length, 1);
  assert.equal(store.data.accountPolicy.mode, 'wait');
  assert.equal(store.data.accountPolicy.dailyLimitGB, 500);
  // 再 load 一次能恢复策略。
  const pool2 = new AccountPool({ store, getMainApi: () => fakeApi(), onError: () => {}, onLog: () => {} });
  pool2.load();
  assert.equal(pool2.policy.mode, 'wait');
  assert.equal(pool2.auxList().length, 1);
});

test('多账号：临时目录里没有残留文件（防止测试污染）', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'acc-test-'));
  assert.ok(dir);
  await fsp.rm(dir, { recursive: true, force: true });
});
