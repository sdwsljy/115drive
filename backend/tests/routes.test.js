'use strict';

// 路由级集成测试：用假的 115 api + 临时 http 服务，验证下载路由（尤其是
// /api/download/id/:fid 与 /api/download/:pickcode 的匹配顺序）、索引树与限流接口。
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const fsp = require('node:fs/promises');
const os = require('node:os');

const { makeRouter, createHandler } = require('../lib/routes');
const { sign, sigExpiry } = require('../lib/strm');

const FILES = {
  42: { id: '42', name: 'a.mkv', isDir: false, pickCode: 'pc42', size: 1024 * 1024 },
  1: { id: '1', name: '电影', isDir: true, pickCode: 'pcdir' },
  nopick: { id: 'nopick', name: 'b.mkv', isDir: false, pickCode: '' },
};

function fakeCtx(options = {}) {
  // 假目录树：1=电影，11=电影/子目录，13=电影/空目录
  const FAKE_PATHS = {
    '0': [],
    '1': [{ id: '1', name: '电影' }],
    '9': [{ id: '1', name: '电影' }],
    '11': [{ id: '1', name: '电影' }, { id: '11', name: '子目录' }],
    '13': [{ id: '1', name: '电影' }, { id: '13', name: '空目录' }],
    '99': [{ id: '99', name: '其它' }],
  };
  const state = { fileInfoCalls: 0, downloadCalls: [], cdnRequests: [], refreshDirs: [], listDirs: [], removed: [], removedNodes: [] };
  // 只用于垃圾清理规则持久化的内存 store（真实的 store 行为由 store.test 覆盖）
  const memory = {};
  state.volumes = options.volumes || [];
  state.strmScans = [];
  state.strmResets = 0;
  state.strmSettingsCalls = [];
  state.strmBaseUrl = options.strmBaseUrl || 'http://old.local/app/115drive';
  state.strmCids = Array.isArray(options.strmCids) ? options.strmCids.map(String) : [];
  state.storageMoves = [];
  const api = {
    cookie: { UID: '1', CID: '2' },
    loggedIn: options.loggedIn !== false,
    cookieHeader: 'UID=1; CID=2',
    limiter: { snapshot: () => ({ stats: { requests: 3 }, pending: 0 }) },
    cache: { size: 0 },
    async getFileInfo(id) {
      state.fileInfoCalls += 1;
      const file = FILES[id];
      return file ? [file] : [];
    },
    async downloadUrl(pickCode, opts = {}) {
      state.downloadCalls.push(pickCode);
      const url = options.cdn ? `${options.cdn}/${pickCode}` : `https://cdn.test/${pickCode}`;
      return { url, fileName: `${pickCode}.mkv`, ua: opts.ua || 'Mozilla/5.0 115Browser/36.0.1' };
    },
    async explainLink(fileId, opts = {}) {
      state.explainUas = state.explainUas || [];
      state.explainUas.push(opts.ua || '');
      const list = await this.getFileInfo(fileId);
      const file = Array.isArray(list) ? list[0] : null;
      if (!file) return { ok: false, attempts: [], error: '文件不存在或已删除' };
      if (file.isDir) return { ok: false, attempts: [], error: '这是文件夹，不能播放' };
      if (!file.pickCode) return { ok: false, attempts: [], error: '该文件缺少下载码，请刷新目录后重试' };
      if (options.linkBroken) {
        return {
          ok: false,
          file: { id: file.id, name: file.name, size: Number(file.size) || 0, pickCode: file.pickCode },
          attempts: [{ name: '电脑端', ok: false, status: 403, message: 'HTTP 403 文件已删除或封禁' }],
        };
      }
      const info = await this.downloadUrl(file.pickCode, { ua: opts.ua });
      return {
        ok: true,
        file: { id: file.id, name: file.name, size: Number(file.size) || 0, pickCode: file.pickCode },
        info: { ...info, ua: opts.ua || 'Mozilla/5.0 115Browser/36.0.1', cookie: 'UID=1; CID=2' },
        attempts: [{ name: '电脑端', ok: true, status: 200, message: '' }],
      };
    },
    async remove(ids) {
      state.removed.push(...ids.map(String));
    },
    async rename(id, name) {
      state.renamed = state.renamed || [];
      state.renamed.push({ id: String(id), name: String(name) });
    },
    async getUser() {
      return { userId: 10086, userName: '胖啥胖', vip: 1, face: '' };
    },
    async getSpace() {
      return { total: 1024, used: 256, remain: 768, totalText: '1 TB', usedText: '256 GB', remainText: '768 GB' };
    },
    async getOfflineQuota() {
      return { total: 15, used: 4, remain: 11, packages: [] };
    },
    async addOfflineUrls(urls, dirId) {
      state.offlineCalls = state.offlineCalls || [];
      state.offlineCalls.push({ urls, dirId: String(dirId) });
      return [];
    },
    async listDir(cid, opts = {}) {
      state.listDirs.push(String(cid));
      if (String(cid) === '13') {
        // 空文件夹：没有子项
        return { cid: String(cid), total: 0, offset: 0, files: [] };
      }
      return {
        cid: String(cid),
        total: 1,
        offset: opts.offset || 0,
        files: [{ id: `live-${cid}`, name: '云端.mkv', isDir: false, size: 1, pickCode: `pc-${cid}`, updatedAt: 1 }],
      };
    },
  };
  const index = {
    dir: '/data/index',
    file: '/data/index/index-1.json',
    ready: options.indexReady !== false,
    status: () => ({ ready: options.indexReady !== false, state: 'idle', total: 1 }),
    scanUsage: () => ({ stats: { requests: 1 }, pending: 0 }),
    scan: () => {},
    cancel: () => ({ ok: true }),
    clear: async () => {},
    // 0/1/9 号目录被完整列举过；11 号目录没展开过（下载文件夹时需回源）。
    isExpanded: (cid) => ['0', '1', '9'].includes(String(cid)),
    refreshDir: async (cid) => {
      state.refreshDirs.push(String(cid));
      return true;
    },
    childCount: () => 1,
    // 9 = 文件夹「电影」（已列举），11 = 其子目录「子目录」（未列举，需要回源）
    childrenOf: (cid) => {
      if (String(cid) === '9') {
        return [
          { id: '10', name: 'a.mkv', isDir: false, size: 100, sha1: '', updatedAt: 1 },
          { id: '11', name: '子目录', isDir: true, size: 0, sha1: '', updatedAt: 1 },
        ];
      }
      if (String(cid) === '13') return []; // 空文件夹
      return [{ id: '7', name: '本地条目.mkv', isDir: false, size: 10, sha1: '', updatedAt: 1 }];
    },
    node: (cid) => {
      if (String(cid) === '1') return { id: '1', name: '电影', isDir: true };
      if (String(cid) === '9') return { id: '9', name: '电影', isDir: true };
      if (String(cid) === '11') return { id: '11', name: '子目录', isDir: true };
      if (String(cid) === '13') return { id: '13', name: '空目录', isDir: true };
      if (String(cid) === '10') return { id: '10', pid: '11', name: 'a.mkv', isDir: false, size: 100 };
      return undefined;
    },
    // 垃圾清理扫描用的假索引内容
    collectFiles: () => [
      { id: 'j1', pid: '1', name: 'Thumbs.db', isDir: false, size: 2048, path: '电影' },
      { id: 'j2', pid: '1', name: '空文件.txt', isDir: false, size: 0, path: '电影' },
      { id: 'j3', pid: '1', name: '正片.mkv', isDir: false, size: 1024 * 1024 * 800, path: '电影' },
      { id: 'j4', pid: '1', name: '最新地址.txt', isDir: false, size: 512, path: '电影' },
    ],
    removeNodes: (ids) => {
      state.removedNodes.push(...ids.map(String));
    },
    renameNode: (id, name) => {
      state.renamedNodes = state.renamedNodes || [];
      state.renamedNodes.push({ id: String(id), name: String(name) });
    },
    insertDir: () => {},
    moveNodes: () => {},
    // 自动核对用的本地快照指纹（内容由测试按需覆盖）。
    snapshotFingerprint: () => 'local-fingerprint',
    scheduleSave: () => {},
    toFileView: (node) => ({ id: node.id, name: node.name, isDir: node.isDir, size: node.size, pickCode: '' }),
    pathOf: (cid) => FAKE_PATHS[String(cid)] || [],
    ...(typeof options.resolveScope === 'function' ? { resolveScope: options.resolveScope } : {}),
    normalizeScopeCids: (cids) => (Array.isArray(cids)
      ? [...new Set(cids.map((cid) => String(cid || '').trim()).filter(Boolean))].sort((a, b) => Number(a) - Number(b))
      : []),
  };
  const ctx = {
    // STRM 设置：保存接口会对比 baseUrl，变了就自动触发一次增量重写。
    applyStrmSettings: async (patch, opts) => {
      state.strmSettingsCalls.push({ patch, opts });
      if (patch.baseUrl !== undefined) state.strmBaseUrl = String(patch.baseUrl || '');
      if (patch.cids !== undefined) {
        // 保持数组引用不变：ctx.config.strm.cids 与 state.strmCids 是同一个数组，
        // 真实 applyStrmSettings 更新的是 config.strm.cids，这里要模拟同样的原地更新。
        const next = Array.isArray(patch.cids) ? patch.cids.map(String) : [];
        state.strmCids.splice(0, state.strmCids.length, ...next);
      }
      return {
        dir: '/vol1/115drive/strm',
        baseUrl: state.strmBaseUrl,
        mode: 'auto',
        concurrency: 2,
        minSizeMB: 0,
        extensions: [],
        excludes: [],
        hasSecret: true,
        cids: state.strmCids,
      };
    },
    applyMediaProxySettings: async (patch, opts) => {
      state.mediaProxyCalls = state.mediaProxyCalls || [];
      state.mediaProxyCalls.push({ patch, opts });
      return { ...patch, available: true, port: 8099 };
    },
    strm: {
      status: () => ({ state: 'idle', total: 3 }),
      scan: async (args) => {
        state.strmScans.push(args);
        return { ok: true };
      },
      plan: async () => ({ created: [], updated: [], removed: [], unchanged: [], stats: {} }),
      reset: async () => {
        state.strmResets += 1;
        return true;
      },
    },
    onError: (err) => { if (process.env.TEST_DEBUG) console.error('[test] ctx error:', err); },
    // 首页传输统计：固定值，只验证 /api/overview 透出（真实累加见 stats.test.js）。
    stats: options.stats || {
      snapshot: () => ({
        day: '2026-01-01',
        download: { today: 10, total: 20 },
        upload: { today: 1, total: 2 },
      }),
    },
    // 播放路由会读 config.strm：默认 auto 模式，测试里用注入的 probePlayLink 代替真探测。
    probePlayLink: async () => ({
      ok: options.probeRedirect !== false,
      status: options.probeRedirect === false ? 403 : 206,
      via: 'range',
      headers: {},
    }),
    async listVolumes() {
      return state.volumes;
    },
    async moveStorage(what, target) {
      state.storageMoves.push({ what, target });
      return { ok: true, what, dir: `${target}/115drive/${what === 'cache' ? 'cache' : 'index'}` };
    },
    config: {
      version: '0.1.3',
      prefix: '',
      webDir: path.join(__dirname, '..', '..', 'web'),
      limits: { downloadConcurrency: 2 },
      // 自动核对间隔（前端轮询用；0 = 关闭）。
      indexSettings: { watchSeconds: 15 },
      strm: {
        mode: options.strmMode || 'auto',
        secret: 'test-secret',
        concurrency: 2,
        dir: '/vol1/115drive/strm',
        baseUrl: options.strmBaseUrl || 'http://old.local/app/115drive',
        cids: state.strmCids,
      },
    },
    store: {
      get: (key) => memory[key],
      set: async (patch) => {
        Object.assign(memory, patch || {});
      },
      save: async () => {},
    },
    getApi: () => api,
    getUploader: () => options.uploader || null,
    nasRoots: () => (typeof options.nasRoots === 'function' ? options.nasRoots() : (options.nasRoots || [])),
    saveCookie: async () => {},
    clearCookie: async () => {},
    applyLimits: async (patch) => ({ ...ctx.config.limits, ...patch }),
    applyIndexSettings: async (patch) => ({
      enabled: patch.enabled !== undefined ? patch.enabled : true,
      mode: patch.mode || 'daily',
      time: patch.time || '03:00',
      hours: patch.hours || 24,
      maxDepth: patch.maxDepth || 20,
      nextScanAt: Date.now() + 3600 * 1000,
      description: patch.enabled === false ? '未开启' : '每天 03:00',
    }),
    hasCookie: () => true,
    login: {},
    index,
  };
  const dlState = { added: [], tasks: [], dir: '/vol1/115drive/downloads', concurrency: 2, multiSource: false };
  state.dlAdded = dlState.added;
  ctx.downloads = {
    status: () => ({
      dir: dlState.dir,
      concurrency: dlState.concurrency,
      multiSource: dlState.multiSource,
      running: 0,
      queued: 0,
      total: dlState.tasks.length,
    }),
    list: () => dlState.tasks,
    async add(input) {
      dlState.added.push(input);
      const task = {
        id: `d${dlState.tasks.length + 1}`,
        name: input.name || 'x.bin',
        total: input.total || 0,
        received: 0,
        percent: 0,
        speed: 0,
        status: 'queued',
        target: `${dlState.dir}/${input.name || 'x.bin'}`,
      };
      dlState.tasks.unshift(task);
      return task;
    },
    cancel: (id) => ({ id, status: 'cancelled' }),
    retry: (id) => ({ id, status: 'queued' }),
    async remove(id) {
      dlState.tasks = dlState.tasks.filter((t) => t.id !== String(id));
      return true;
    },
    clearFinished: () => 1,
    async reconcile() {
      dlState.reconciled = (dlState.reconciled || 0) + 1;
      return { moved: 1, failed: 0 };
    },
  };
  ctx.config.sync = { enabled: false, localDir: '', cloudCid: '0', direction: 'both', deletePolicy: 'mirror', intervalMinutes: 30, concurrency: 2, maxFileMB: 0, excludes: [] };
  // 目录同步：多任务模型，任务增删改与预览都用桩，引擎本身在 sync.test.js 里测。
  ctx.allowedSyncDirs = () => ['/vol1', '/vol2'];
  const syncTasks = [];
  const syncSettingsOf = (input = {}) => ({
    name: input.name || '任务',
    enabled: input.enabled === undefined ? true : Boolean(input.enabled),
    localDir: input.localDir || '/vol1/1000/照片',
    cloudCid: input.cloudCid || '0',
    cloudPath: input.cloudPath || '/全部文件',
    direction: input.direction || 'both',
    deletePolicy: input.deletePolicy || 'mirror',
    intervalMinutes: input.intervalMinutes || 30,
    concurrency: input.concurrency || 2,
    maxFileMB: input.maxFileMB || 0,
    excludes: input.excludes || [],
  });
  ctx.sync = {
    runningCount: 0,
    list: () => syncTasks,
    get: (id) => syncTasks.find((task) => task.id === String(id)),
    view: (task) => task,
    create(input = {}) {
      const task = { id: `t${syncTasks.length + 1}`, settings: syncSettingsOf(input), status: 'idle', progress: {}, entries: 0, lastRunAt: 0, lastSummary: null, nextRunAt: 0, paused: false };
      syncTasks.push(task);
      return task;
    },
    update(id, patch = {}) {
      const task = syncTasks.find((item) => item.id === String(id));
      if (!task) throw Object.assign(new Error('同步任务不存在'), { status: 404, code: 'TASK_NOT_FOUND' });
      task.settings = { ...task.settings, ...patch };
      return task;
    },
    async remove(id) {
      const idx = syncTasks.findIndex((item) => item.id === String(id));
      if (idx < 0) throw Object.assign(new Error('同步任务不存在'), { status: 404, code: 'TASK_NOT_FOUND' });
      syncTasks.splice(idx, 1);
      return true;
    },
    async persist() {},
    plan: async () => ({
      settings: {},
      stats: { uploads: 1, downloads: 0, deleteLocal: 0, deleteCloud: 0, skipped: 0, conflicts: 0 },
      actions: [{ type: 'upload', rel: 'a.txt', size: 3 }],
      localFiles: 1,
      cloudFiles: 0,
      localTruncated: false,
      cloudTruncated: false,
    }),
    run: async () => ({ ok: true }),
    async pause(id) {
      const task = syncTasks.find((item) => item.id === String(id));
      if (!task) throw Object.assign(new Error('同步任务不存在'), { status: 404, code: 'TASK_NOT_FOUND' });
      task.paused = true;
      task.nextRunAt = 0;
      return task;
    },
    async resume(id) {
      const task = syncTasks.find((item) => item.id === String(id));
      if (!task) throw Object.assign(new Error('同步任务不存在'), { status: 404, code: 'TASK_NOT_FOUND' });
      task.paused = false;
      return task;
    },
    cancel: () => false,
    reset: async () => true,
  };

  ctx.applyDownloads = async (patch = {}) => {
    if (patch.cacheDir && String(patch.cacheDir).includes('outside')) {
      throw Object.assign(new Error('缓存目录必须在应用数据目录或已授权的共享目录里'), {
        status: 400,
        code: 'CACHE_OUT_OF_SCOPE',
      });
    }
    if (patch.cacheDir !== undefined) dlState.cacheDir = patch.cacheDir;
    if (patch.dir !== undefined && patch.dir !== '') dlState.dir = patch.dir;
    if (patch.concurrency) dlState.concurrency = patch.concurrency;
    if (patch.multiSource !== undefined) dlState.multiSource = Boolean(patch.multiSource);
    return { dir: dlState.dir, concurrency: dlState.concurrency, multiSource: dlState.multiSource };
  };
  state.dl = dlState;
  // 飞牛系统接口的替身：默认不可用（本地开发就是这样）。
  state.granted = [];
  ctx.grantedDownloadDirs = () => state.granted.slice();
  ctx.addGrantedDownloadDir = async (dir) => {
    if (!state.granted.includes(dir)) state.granted.push(dir);
    dlState.roots = [...(dlState.roots || []), dir];
    return dir;
  };
  ctx.fnos = {
    available: () => Boolean(options.systemApi),
    async getUserAccessibleFolders(uid) {
      state.uidSeen = uid;
      return options.systemApi ? options.systemApi.folders || [] : [];
    },
    isInside: (paths, target) =>
      paths.some((root) => target === root || String(target).startsWith(`${root}/`)),
  };
  ctx.router = makeRouter(ctx);
  ctx.overviewTimeoutMs = options.overviewTimeoutMs;
  state.api = api;
  state.ctx = ctx;
  return state;
}

async function withServer(fn, options = {}) {
  const state = fakeCtx(options);
  const handler = createHandler(state.ctx);
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, state);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function get(base, p, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(base + p, { headers: options.headers || {} }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
  });
}

function head(base, p, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + p, { method: 'HEAD', headers: options.headers || {} }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

function postJson(base, p, payload) {
  return postJsonWithHeaders(base, p, payload, {});
}

function postJsonWithHeaders(base, p, payload, headers) {
  const data = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request(
      base + p,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          ...headers,
        },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

test('按文件 id 下载：先换 pickCode 再 302', async () => {
  await withServer(async (base, state) => {
    const res = await get(base, '/api/download/id/42?direct=1');
    assert.equal(res.status, 302, '加 ?direct=1 才给 302');
    assert.equal(res.headers.location, 'https://cdn.test/pc42');
    assert.match(res.headers['content-disposition'] || '', /a\.mkv/);
    assert.deepEqual(state.downloadCalls, ['pc42']);
    assert.equal(state.fileInfoCalls, 1);
  });
});

test('按 pickCode 下载不会走 id 分支（路由顺序正确）', async () => {
  await withServer(async (base, state) => {
    const res = await get(base, '/api/download/pc77?direct=1');
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, 'https://cdn.test/pc77');
    assert.equal(state.fileInfoCalls, 0, 'pickCode 直链不该再查一次文件信息');
  });
});

test('文件夹与缺 pickCode 的文件分别返回 400 / 409', async () => {
  await withServer(async (base) => {
    const dir = await get(base, '/api/download/id/1');
    assert.equal(dir.status, 400);
    assert.match(dir.body, /文件夹不能直接下载/);

    const nopick = await get(base, '/api/download/id/nopick');
    assert.equal(nopick.status, 409);
    assert.match(nopick.body, /缺少下载码/);

    const missing = await get(base, '/api/download/id/unknown');
    assert.equal(missing.status, 404);
    assert.match(missing.body, /文件不存在/);

    // 文件夹 id（0 / 空）不应该进入换链流程：直接 400，且不请求 getFileInfo。
    const rootId = await get(base, '/api/download/id/0');
    assert.equal(rootId.status, 400);
    assert.match(rootId.body, /文件夹不能直接下载/);
  });
});

test('首页状态栏：返回账号、空间、离线配额与下载/索引摘要', async () => {
  await withServer(async (base) => {
    const res = await get(base, '/api/overview');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.loggedIn, true);
    assert.equal(data.user.userName, '胖啥胖');
    assert.equal(data.user.userId, 10086);
    assert.equal(data.space.total, 1024);
    assert.equal(data.space.used, 256);
    assert.equal(data.offline.total, 15);
    assert.equal(data.offline.used, 4);
    assert.equal(data.offline.remain, 11);
    assert.deepEqual(data.degraded, []);
    assert.equal(typeof data.overviewMs, 'number');
    assert.equal(typeof data.downloads.running, 'number');
    assert.equal(data.index.ready, true);
    assert.equal(data.transfer.download.total, 20);
    assert.equal(data.transfer.upload.today, 1);
  });
});

test('未登录时 overview 返回 loggedIn:false（前端据此不渲染状态栏）', async () => {
  await withServer(async (base) => {
    const res = await get(base, '/api/overview');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.loggedIn, false);
    assert.equal(data.user, undefined);
  }, { loggedIn: false });
});

test('overview：离线配额卡住时按预算超时，账号/空间照常返回 200', async () => {
  await withServer(async (base, state) => {
    state.api.getOfflineQuota = () => new Promise(() => {});
    const started = Date.now();
    const res = await get(base, '/api/overview');
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.loggedIn, true);
    assert.equal(data.user.userName, '胖啥胖');
    assert.equal(data.space.total, 1024);
    assert.equal(data.offline, null);
    assert.deepEqual(data.degraded, ['offline']);
    assert.ok(data.overviewMs >= 200, `overviewMs=${data.overviewMs}`);
    assert.ok(elapsed < 1500, `overview 被慢接口拖住了：${elapsed}ms`);
  }, { overviewTimeoutMs: 300 });
});

test('overview：单个接口失败只降级该块，不返回 500', async () => {
  await withServer(async (base, state) => {
    state.api.getUser = async () => { throw new Error('user unavailable'); };
    state.api.getSpace = async () => { throw new Error('space unavailable'); };
    const res = await get(base, '/api/overview');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.loggedIn, true);
    assert.equal(data.user, null);
    assert.equal(data.space, null);
    assert.equal(data.offline.total, 15);
    assert.deepEqual(data.degraded, ['user', 'space']);
  });
});

test('overview：离线配额内部降级或不可用时也进 degraded，但仍返回已有数据', async () => {
  await withServer(async (base, state) => {
    state.api.getOfflineQuota = async () => ({
      total: 15, used: 4, remain: 11, packages: [], unavailable: '', partial: true,
    });
    let res = await get(base, '/api/overview');
    let data = JSON.parse(res.body);
    assert.equal(res.status, 200);
    assert.deepEqual(data.degraded, ['offline']);
    assert.equal(data.offline.total, 15);

    state.api.getOfflineQuota = async () => ({
      total: 0, used: 0, remain: 0, packages: [], unavailable: '配额接口不可用', partial: true,
    });
    res = await get(base, '/api/overview');
    data = JSON.parse(res.body);
    assert.equal(res.status, 200);
    assert.deepEqual(data.degraded, ['offline']);
    assert.equal(data.offline.unavailable, '配额接口不可用');
  });
});

test('overview：三个接口都卡住时整体仍按预算返回，不叠加等待', async () => {
  await withServer(async (base, state) => {
    state.api.getUser = () => new Promise(() => {});
    state.api.getSpace = () => new Promise(() => {});
    state.api.getOfflineQuota = () => new Promise(() => {});
    const started = Date.now();
    const res = await get(base, '/api/overview');
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.loggedIn, true);
    assert.equal(data.user, null);
    assert.equal(data.space, null);
    assert.equal(data.offline, null);
    assert.deepEqual(data.degraded, ['user', 'space', 'offline']);
    assert.ok(elapsed < 1000, `overview 超时预算没有生效：${elapsed}ms`);
  }, { overviewTimeoutMs: 200 });
});

test('overview：预算到点会中止底层请求的 AbortSignal（P1-5）', async () => {
  await withServer(async (base, state) => {
    const seen = [];
    let aborted = 0;
    const hanging = (name) => (opts = {}) => new Promise((resolve, reject) => {
      seen.push({ name, hasSignal: Boolean(opts.signal) });
      if (opts.signal) {
        opts.signal.addEventListener('abort', () => {
          aborted += 1;
          reject(Object.assign(new Error(`${name} aborted`), { aborted: true }));
        }, { once: true });
      }
    });
    state.api.getUser = hanging('user');
    state.api.getSpace = hanging('space');
    state.api.getOfflineQuota = hanging('offline');
    const started = Date.now();
    const res = await get(base, '/api/overview');
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.user, null);
    assert.equal(data.space, null);
    assert.equal(data.offline, null);
    assert.deepEqual(data.degraded, ['user', 'space', 'offline']);
    assert.equal(seen.length, 3);
    assert.ok(seen.every((item) => item.hasSignal), '三个调用都必须收到 signal');
    assert.equal(aborted, 3, '超时后三个底层 signal 都应被 abort');
    assert.ok(elapsed < 1000, `abort 预算没有生效：${elapsed}ms`);
  }, { overviewTimeoutMs: 200 });
});

test('限流接口返回日常与索引扫描两套配置', async () => {
  await withServer(async (base, state) => {
    state.api.limiter.snapshot = () => ({ stats: { requests: 3, lastThrottle: 'raw 115 throttle detail' }, pending: 0 });
    const res = await get(base, '/api/limits');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.ok(data.limits.downloadConcurrency >= 1);
    assert.ok(data.indexUsage, '应带 indexUsage');
    assert.equal(data.usage.stats.requests, 3);
    assert.equal(Object.prototype.hasOwnProperty.call(data.usage.stats, 'lastThrottle'), false, '未登录接口不能泄露原始限流错误文本');
    assert.equal(state.api.limiter.snapshot().stats.lastThrottle, 'raw 115 throttle detail', '内部诊断字段仍保留');

    const post = await postJson(base, '/api/limits', {});
    assert.equal(post.status, 200);
    const postData = JSON.parse(post.body);
    assert.equal(Object.prototype.hasOwnProperty.call(postData.usage.stats, 'lastThrottle'), false);
  });
});

test('索引树：已展开目录读本地，未展开目录回源并补录（不能显示成空文件夹）', async () => {
  await withServer(async (base, state) => {
    const indexed = JSON.parse((await get(base, '/api/index/tree?cid=1')).body);
    assert.equal(indexed.source, 'index');
    assert.equal(indexed.files[0].name, '本地条目.mkv');
    // pathOf 只回真实目录链（不含「全部文件」），面包屑由前端补根
    assert.equal(indexed.path.length, 1);
    assert.deepEqual(state.listDirs, [], '读本地时不应该请求 115');

    const live = JSON.parse((await get(base, '/api/index/tree?cid=2')).body);
    assert.equal(live.source, 'live', '没展开过的目录必须回源');
    assert.equal(live.files.length, 1, '回源结果不能是空列表');
    assert.equal(live.files[0].name, '云端.mkv');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(state.refreshDirs, ['2'], '回源后应把它补进索引');
  });
});

/** 起一个假 CDN，记录收到的请求头，并回固定内容。 */
async function fakeCdn(payload = 'hello-115', { failFirst = 0 } = {}) {
  const seen = [];
  let failures = failFirst;
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (failures > 0) {
      failures -= 1;
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('expired');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'video/x-matroska', 'Content-Length': Buffer.byteLength(payload) });
    res.end(payload);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => server.close(r)) };
}

test('普通文件走代理下载：返回真实字节并带上 115 的 Cookie/UA', async () => {
  const cdn = await fakeCdn();
  try {
    await withServer(
      async (base) => {
        const res = await get(base, '/api/download/pc9?proxy=1');
        assert.equal(res.status, 200);
        assert.equal(res.body, 'hello-115');
        assert.match(res.headers['content-disposition'] || '', /attachment/);
        assert.equal(cdn.seen.length, 1);
        assert.equal(cdn.seen[0].url, '/pc9');
        assert.equal(cdn.seen[0].headers.cookie, 'UID=1; CID=2');
        assert.match(cdn.seen[0].headers['user-agent'] || '', /115/);
      },
      { cdn: cdn.base },
    );
  } finally {
    await cdn.close();
  }
});

test('索引条目下载也走同一条代理链路（先换链再代理）', async () => {
  const cdn = await fakeCdn('indexed-bytes');
  try {
    await withServer(
      async (base) => {
        const res = await get(base, '/api/download/id/42?proxy=1');
        assert.equal(res.status, 200);
        assert.equal(res.body, 'indexed-bytes');
        assert.equal(cdn.seen[0].url, '/pc42', '应按 id 换到的 pickCode 取流');
        assert.match(res.headers['content-disposition'] || '', /a\.mkv/, '文件名用最新查到的名字');
      },
      { cdn: cdn.base },
    );
  } finally {
    await cdn.close();
  }
});

test('索引设置：保存定时更新与深度，并回传下次运行时间', async () => {
  await withServer(async (base) => {
    const res = await postJson(base, '/api/index/settings', {
      enabled: true,
      mode: 'daily',
      time: '04:30',
      hours: 12,
      maxDepth: 5,
    });
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.ok, true);
    assert.equal(data.schedule.enabled, true);
    assert.equal(data.schedule.time, '04:30');
    assert.equal(data.schedule.maxDepth, 5);
    assert.ok(data.schedule.nextScanAt > Date.now());

    const off = await postJson(base, '/api/index/settings', { enabled: false });
    assert.equal(JSON.parse(off.body).schedule.enabled, false);
  });
});

test('默认走代理（不走 302）：直链校验 UA/Cookie，浏览器直接跳会 403', async () => {
  const cdn = await fakeCdn('default-proxy-bytes');
  try {
    await withServer(
      async (base) => {
        const res = await get(base, '/api/download/id/42');
        assert.equal(res.status, 200);
        assert.equal(res.body, 'default-proxy-bytes');
        assert.match(res.headers['content-disposition'] || '', /attachment/);
        assert.equal(cdn.seen.length, 1);
      },
      { cdn: cdn.base },
    );
  } finally {
    await cdn.close();
  }
});

test('代理透传 Range：续传返回 206 与 Content-Range', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.range);
    res.writeHead(206, {
      'Content-Type': 'video/x-matroska',
      'Content-Length': payload.length,
      'Content-Range': `bytes 0-${payload.length - 1}/99999`,
    });
    res.end(payload);
  });
  const payload = Buffer.from('partial');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const cdnBase = `http://127.0.0.1:${server.address().port}`;
  try {
    await withServer(
      async (base) => {
        const res = await new Promise((resolve, reject) => {
          const req = http.get(
            `${base}/api/download/pc9`,
            { headers: { Range: 'bytes=0-6' } },
            (r) => {
              let body = '';
              r.setEncoding('utf8');
              r.on('data', (c) => (body += c));
              r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body }));
            },
          );
          req.on('error', reject);
        });
        assert.equal(res.status, 206);
        assert.equal(res.headers['content-range'], `bytes 0-${payload.length - 1}/99999`);
        assert.equal(res.body, 'partial');
        assert.equal(seen[0], 'bytes=0-6');
      },
      { cdn: cdnBase },
    );
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('下载失败时，浏览器导航拿到 HTML 错误页而不是 JSON', async () => {
  await withServer(async (base) => {
    const res = await new Promise((resolve, reject) => {
      const req = http.get(
        `${base}/api/download/id/unknown`,
        { headers: { Accept: 'text/html,application/xhtml+xml' } },
        (r) => {
          let body = '';
          r.setEncoding('utf8');
          r.on('data', (c) => (body += c));
          r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body }));
        },
      );
      req.on('error', reject);
    });
    assert.equal(res.status, 404);
    assert.match(res.headers['content-type'] || '', /text\/html/);
    assert.match(res.body, /下载失败/);
    assert.match(res.body, /文件不存在/);
  });
});

function del(base, p) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + p, { method: 'DELETE' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('NAS 下载：按文件 id 建任务，不会把文件流给浏览器', async () => {
  await withServer(async (base, state) => {
    const res = await postJson(base, '/api/nas/download', { id: '42', name: 'a.mkv', size: 1024 });
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.ok, true);
    assert.equal(state.dl.added.length, 1);
    assert.equal(state.dl.added[0].fileId, '42');
    assert.equal(state.dl.added[0].total, 1024);
    assert.equal(data.task.status, 'queued');
  });
});

test('NAS 下载：任务列表带保存目录与并发信息', async () => {
  await withServer(async (base, state) => {
    await postJson(base, '/api/nas/download', { pickCode: 'pc9', name: 'b.bin' });
    const res = await get(base, '/api/nas/downloads');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.tasks.length, 1);
    assert.equal(data.status.dir, '/vol1/115drive/downloads');
    assert.equal(data.status.concurrency, 2);
  });
});

test('NAS 下载：可以修改保存目录，并发只由「风控保护」统一控制', async () => {
  await withServer(async (base, state) => {
    const before = state.dl.concurrency;
    const res = await postJson(base, '/api/nas/settings', { dir: '/vol2/media', concurrency: 4 });
    assert.equal(res.status, 200);
    assert.equal(state.dl.dir, '/vol2/media');
    // 旧字段仍然接受但不生效：并发只有一个入口（limits.downloadConcurrency）
    assert.equal(state.dl.concurrency, before);
    const got = JSON.parse((await get(base, '/api/nas/settings')).body);
    assert.equal(got.dir, '/vol2/media');
  });
});

test('NAS 下载：并行下载开关可以单独切换并立即生效', async () => {
  await withServer(async (base, state) => {
    const on = await postJson(base, '/api/nas/settings', { multiSource: true });
    assert.equal(on.status, 200);
    assert.equal(JSON.parse(on.body).multiSource, true);
    assert.equal(state.dl.multiSource, true);
    const off = await postJson(base, '/api/nas/settings', { multiSource: false });
    assert.equal(JSON.parse(off.body).multiSource, false);
    assert.equal(state.dl.multiSource, false);
  });
});

test('NAS 下载：1.5.1 设置接口也会返回并行下载开关（刷新不再刷回关闭）', async () => {
  await withServer(async (base, state) => {
    await postJson(base, '/api/nas/settings', { multiSource: true });
    assert.equal(state.dl.multiSource, true);
    // 关键：GET 也要带 multiSource，否则页面一刷新就按 undefined 显示成「关闭」。
    const got = JSON.parse((await get(base, '/api/nas/settings')).body);
    assert.equal(got.multiSource, true);
  });
});

test('自动核对：只查当前目录，每次只发 1 个请求', async () => {
  await withServer(async (base, state) => {
    const before = state.listDirs.length;
    const res = await get(base, '/api/index/watch?cid=11');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.cid, '11');
    // 11 号目录在假索引里没展开过：必须判成「有变化」，页面才会回源刷新。
    assert.equal(data.changed, true);
    assert.equal(data.local, 1);
    assert.equal(data.cloud, 1);
    assert.equal(state.listDirs.length - before, 1, '核对只发一个目录请求');
  });
});

test('自动核对：5 秒内复用结果，多标签/并发不会重复请求 115', async () => {
  await withServer(async (base, state) => {
    const before = state.listDirs.length;
    const [a, b] = await Promise.all([
      get(base, '/api/index/watch?cid=11'),
      get(base, '/api/index/watch?cid=11'),
    ]);
    assert.equal(JSON.parse(a.body).cid, '11');
    assert.equal(JSON.parse(b.body).cid, '11');
    assert.equal(state.listDirs.length - before, 1, '并发请求应共用同一个目录请求');

    const c = await get(base, '/api/index/watch?cid=11');
    assert.equal(JSON.parse(c.body).cached, true);
    assert.equal(state.listDirs.length - before, 1, '5 秒内不再打 115');
  });
});

test('限流设置：未知字段直接 400，不会被静默保存', async () => {
  await withServer(async (base) => {
    const bad = await postJson(base, '/api/limits', { downloadConcurrency: 3, dlConcurrency: 3 });
    assert.equal(bad.status, 400);
    const ok = await postJson(base, '/api/limits', { downloadConcurrency: 3 });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).ok, true);
  });
});

function openSse(base) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${base}/api/events`, (res) => {
      res.resume();
      resolve({ req, res });
    });
    req.on('error', reject);
  });
}

test('实时推送：连接数有上限，超出返回 503', async () => {
  const old = process.env.DRIVE_MAX_SSE_CLIENTS;
  process.env.DRIVE_MAX_SSE_CLIENTS = '2';
  try {
    await withServer(async (base) => {
      const a = await openSse(base);
      const b = await openSse(base);
      const over = await get(base, '/api/events');
      assert.equal(over.status, 503);
      a.req.destroy();
      b.req.destroy();
    });
  } finally {
    if (old === undefined) delete process.env.DRIVE_MAX_SSE_CLIENTS;
    else process.env.DRIVE_MAX_SSE_CLIENTS = old;
  }
});

test('文件列表实时推送：自己的写操作通过 SSE 通知页面刷新', async () => {
  await withServer(async (base) => {
    const chunks = [];
    let ready = false;
    const req = http.get(`${base}/api/events`, (res) => {
      assert.match(res.headers['content-type'] || '', /text\/event-stream/);
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        chunks.push(chunk);
        if (String(chunk).includes('event: ready')) ready = true;
      });
    });
    req.on('error', () => {});
    for (let i = 0; i < 40 && !ready; i += 1) await new Promise((r) => setTimeout(r, 25));
    assert.equal(ready, true, 'SSE 连接应先收到 ready');

    await postJson(base, '/api/rename', { id: '10', name: '改名了.mkv' });
    await new Promise((r) => setTimeout(r, 150));
    req.destroy();

    const text = chunks.join('');
    assert.match(text, /event: files/);
    assert.match(text, /"action":"rename"/);
    // 事件里要带父目录，页面据此判断该刷新哪一层。
    assert.match(text, /"cids":\["11"\]/);
  });
});

test('NAS 下载：删除任务与清空已完成', async () => {
  await withServer(async (base, state) => {
    await postJson(base, '/api/nas/download', { pickCode: 'pcX', name: 'c.bin' });
    const removed = await del(base, '/api/nas/downloads/d1');
    assert.equal(JSON.parse(removed.body).removed, true);
    assert.equal(state.dl.tasks.length, 0);
    const cleared = await postJson(base, '/api/nas/downloads/clear', {});
    assert.equal(JSON.parse(cleared.body).removed, 1);
  });
});

test('下载设置：没有系统接口时告诉前端用内置目录浏览', async () => {
  await withServer(async (base) => {
    const res = await get(base, '/api/nas/settings');
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).hostPicker, false);
  });
});

test('下载设置：系统接口可用时提示前端使用飞牛自带选择器', async () => {
  await withServer(
    async (base) => {
      const res = await get(base, '/api/nas/settings');
      assert.equal(JSON.parse(res.body).hostPicker, true);
    },
    { systemApi: { folders: ['/vol1/1000/downloads'] } },
  );
});

test('目录授权：只接受系统选择器授权过的目录，并按网关 uid 复核', async () => {
  await withServer(
    async (base, state) => {
      const ok = await postJson(base, '/api/nas/grant', { path: '/vol1/1000/downloads/movies' });
      assert.equal(ok.status, 200, ok.body);
      const data = JSON.parse(ok.body);
      assert.equal(data.dir, '/vol1/1000/downloads/movies');
      assert.deepEqual(state.granted, ['/vol1/1000/downloads/movies']);
      assert.equal(state.uidSeen, 0, '没有网关头时按 0 查询');

      const denied = await postJson(base, '/api/nas/grant', { path: '/vol9/secret' });
      assert.equal(denied.status, 403);
      assert.equal(JSON.parse(denied.body).error, '该目录未获得授权，请在应用内重新选择');
    },
    { systemApi: { folders: ['/vol1/1000/downloads'] } },
  );
});

test('目录授权：缺路径与相对路径都拒绝', async () => {
  await withServer(
    async (base) => {
      const empty = await postJson(base, '/api/nas/grant', { path: '  ' });
      assert.equal(empty.status, 400);
      const relative = await postJson(base, '/api/nas/grant', { path: 'vol1/1000/x' });
      assert.equal(relative.status, 400);
    },
    { systemApi: { folders: ['/vol1'] } },
  );
});

test('目录授权：系统接口不可用时明确返回 503', async () => {
  await withServer(async (base) => {
    const res = await postJson(base, '/api/nas/grant', { path: '/vol1/1000/downloads' });
    assert.equal(res.status, 503);
    assert.equal(JSON.parse(res.body).error, '飞牛系统接口不可用，无法授权目录');
  });
});

test('下载文件夹：展开成文件任务，并保持子目录结构', async () => {
  await withServer(async (base, state) => {
    const root = path.join('/vol1/115drive/downloads', '电影');
    const res = await postJson(base, '/api/nas/download', {
      id: '9',
      name: '电影',
      dir: '/vol1/115drive/downloads',
    });
    assert.equal(res.status, 200, res.body);
    const data = JSON.parse(res.body);
    assert.equal(data.ok, true);
    assert.equal(data.added, 2);
    assert.equal(data.dir, root);
    assert.equal(state.dl.added.length, 2);
    // 索引里的文件直接入队，落在「下载目录/电影/」下
    assert.equal(state.dl.added[0].name, 'a.mkv');
    assert.equal(state.dl.added[0].dir, root);
    // 未列举过的子目录回源后展开，落在「下载目录/电影/子目录/」下
    assert.equal(state.dl.added[1].fileId, 'live-11');
    assert.equal(state.dl.added[1].dir, path.join(root, '子目录'));
    assert.deepEqual(state.listDirs, ['11']);
  });
});

test('下载文件夹：空文件夹给出明确错误而不是「没有可下载的文件」', async () => {
  await withServer(async (base, state) => {
    const res = await postJson(base, '/api/nas/download', {
      id: '13',
      name: '空目录',
      dir: '/vol1/115drive/downloads',
    });
    assert.equal(res.status, 400);
    const data = JSON.parse(res.body);
    assert.equal(data.code, 'EMPTY_FOLDER');
    assert.match(data.error, /没有可下载的文件/);
    assert.equal(state.dl.added.length, 0);
  });
});

test('垃圾清理：默认规则扫描（系统缓存 / 空文件 / 网页文本），目录不入选', async () => {
  await withServer(async (base, state) => {
    const res = await postJson(base, '/api/junk/scan', {});
    const body = JSON.parse(res.body);
    assert.equal(res.status, 200);
    assert.deepEqual(body.candidates.map((file) => file.id).sort(), ['j1', 'j2', 'j4']);
    assert.equal(body.total, 3);
    assert.equal(body.wastedBytes, 2048 + 512);
    assert.equal(body.byRule.system, 1);
    assert.equal(body.byRule.zero, 1);
    assert.ok(body.signature, '返回规则指纹，供界面判断是否过期');
    assert.equal(body.signature, body.scannedSignature === undefined ? body.signature : body.signature);
    assert.equal(state.removed.length, 0, '扫描不会删任何东西');
  });
});

test('垃圾清理：规则可保存，改动后与扫描指纹不一致', async () => {
  await withServer(async (base) => {
    const before = JSON.parse((await get(base, '/api/junk/rules')).body);
    assert.ok(Array.isArray(before.rules) && before.rules.length >= 6);
    assert.equal(before.scannedSignature, '', '还没扫描过');

    await postJson(base, '/api/junk/scan', {});
    const scanned = JSON.parse((await get(base, '/api/junk/rules')).body);
    assert.ok(scanned.scannedSignature, '扫描后记录指纹');

    const changed = before.rules.map((rule) => (rule.id === 'zero' ? { ...rule, title: '空文件（改名）' } : rule));
    const saved = await postJson(base, '/api/junk/rules', { rules: changed });
    assert.equal(saved.status, 200);
    const after = JSON.parse((await get(base, '/api/junk/rules')).body);
    assert.notEqual(after.signature, after.scannedSignature, '改规则后应提示重新扫描');
    assert.equal(after.rules.find((rule) => rule.id === 'zero').title, '空文件（改名）');
  });
});

test('垃圾清理：自定义规则（关键词/后缀）与禁用规则生效', async () => {
  await withServer(async (base) => {
    const custom = JSON.parse(
      (await postJson(base, '/api/junk/scan', {
        rules: [{ id: 'custom-1', title: '正片', keywords: ['正片'], enabled: true }],
      })).body,
    );
    assert.deepEqual(custom.candidates.map((f) => f.id), ['j3']);
    assert.equal(custom.candidates[0].ruleId, 'custom-1');

    const all = JSON.parse((await get(base, '/api/junk/rules')).body).rules;
    const disabled = all.map((rule) => ({ ...rule, enabled: rule.id === 'system' ? false : rule.enabled }));
    const scan = JSON.parse((await postJson(base, '/api/junk/scan', { rules: disabled })).body);
    assert.ok(!scan.candidates.some((file) => file.id === 'j1'), '禁用系统缓存规则后不再命中 Thumbs.db');
  });
});

test('垃圾清理：确认后调用删除接口并同步索引', async () => {
  await withServer(async (base, state) => {
    const res = await postJson(base, '/api/junk/delete', { ids: ['j1', 'j2'] });
    const body = JSON.parse(res.body);
    assert.equal(res.status, 200);
    assert.equal(body.deleted, 2);
    assert.deepEqual(state.removed.sort(), ['j1', 'j2']);
    assert.deepEqual(state.removedNodes.sort(), ['j1', 'j2']);
  });
});

test('垃圾清理：空选择返回 400，索引没建好返回 409', async () => {
  await withServer(async (base) => {
    const empty = await postJson(base, '/api/junk/delete', { ids: [] });
    assert.equal(empty.status, 400);
    assert.equal(JSON.parse(empty.body).code, 'EMPTY_SELECTION');
  });
  await withServer(async (base) => {
    const res = await postJson(base, '/api/junk/scan', {});
    assert.equal(res.status, 409);
    assert.equal(JSON.parse(res.body).code, 'INDEX_NOT_READY');
  }, { indexReady: false });
});

test('存储位置：返回索引/缓存目录与可选存储空间', async () => {
  const volumes = [
    { path: '/vol1', free: 1000, total: 4000 },
    { path: '/vol2', free: 3000, total: 8000 },
  ];
  await withServer(
    async (base, state) => {
      const res = await get(base, '/api/storage');
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.indexDir, '/data/index');
      assert.equal(body.indexFile, '/data/index/index-1.json');
      assert.ok(String(body.cacheDir || '').length >= 0, 'cacheDir 可以是空串');
      assert.equal(body.volumes.length, 2);
      assert.equal(body.volumes[1].path, '/vol2');
    },
    { volumes },
  );
});

test('存储位置：迁移会调用 moveStorage 并带上目标卷', async () => {
  await withServer(async (base, state) => {
    const res = await postJson(base, '/api/storage/move', { what: 'index', path: '/vol2' });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.deepEqual(state.storageMoves, [{ what: 'index', target: '/vol2' }]);
    assert.equal(body.storage.indexDir, '/data/index');
  });
});

test('POST /api/nas/settings：缓存目录越界时返回 400 而不是悄悄回退', async () => {
  await withServer(async (base) => {
    const res = await postJson(base, '/api/nas/settings', { cacheDir: '/outside/cache' });
    assert.equal(res.status, 400);
    const body = JSON.parse(res.body);
    assert.equal(body.code, 'CACHE_OUT_OF_SCOPE');
    assert.match(String(body.error), /缓存目录/);
  });
});

test('POST /api/nas/downloads/reconcile：整理缓存并返回搬移数量', async () => {
  await withServer(async (base, state) => {
    const res = await fetch(`${base}/api/nas/downloads/reconcile`, { method: 'POST' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.moved, 1);
    assert.ok(Array.isArray(body.tasks), '应返回任务列表');
  });
});

test('批量下载保留原结构：文件按它相对当前目录的子路径落盘', async () => {
  await withServer(async (base, state) => {
    const out = JSON.parse((await postJson(base, '/api/nas/download', {
      id: '10', name: 'a.mkv', size: 100, dir: '/vol1/115drive/downloads', cwd: '1', keepPath: true,
    })).body);
    assert.equal(out.ok, true);
    assert.equal(state.dlAdded.at(-1).dir, path.join("/vol1/115drive/downloads", "子目录"));
  });
});

test('批量下载保留原结构：不在当前目录下时退回平铺', async () => {
  await withServer(async (base, state) => {
    await postJson(base, '/api/nas/download', {
      id: '10', name: 'a.mkv', size: 100, dir: '/vol1/115drive/downloads', cwd: '99', keepPath: true,
    });
    assert.equal(state.dlAdded.at(-1).dir, "/vol1/115drive/downloads");
  });
});

test('文件夹下载按相对当前目录的路径建根目录', async () => {
  await withServer(async (base, state) => {
    const out = JSON.parse((await postJson(base, '/api/nas/download', {
      id: '9', name: '电影', dir: '/vol1/115drive/downloads', cwd: '0',
    })).body);
    assert.equal(out.ok, true);
    assert.equal(out.dir, path.join("/vol1/115drive/downloads", "电影"));
  });
});

test('STRM 播放：自动模式探测到直链可匿名访问 → 302 跳转（用播放器 UA 换链）', async () => {
  await withServer(async (base, state) => {
    const id = Object.keys(FILES).find((k) => FILES[k].pickCode && !FILES[k].isDir);
    const exp = sigExpiry();
    const sig = sign('test-secret', id, exp);
    const playerUa = 'Emby/4.8.0.0 (Linux; Android 12)';
    const res = await get(base, `/p/${encodeURIComponent(id)}?sig=${sig}&exp=${exp}`, {
      headers: { 'user-agent': playerUa },
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, `https://cdn.test/${FILES[id].pickCode}`);
    assert.equal(res.headers['content-length'], '0');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(state.explainUas, [playerUa]);
  });
});

test('STRM 播放：严格 302 探测失败直接 502，不降级代理', async () => {
  const cdn = await fakeCdn(Buffer.from('should-not-proxy-bytes'));
  await withServer(async (base) => {
    const id = Object.keys(FILES).find((k) => FILES[k].pickCode && !FILES[k].isDir);
    const exp = sigExpiry();
    const sig = sign('test-secret', id, exp);
    const res = await get(base, `/p/${encodeURIComponent(id)}?sig=${sig}&exp=${exp}`, {
      headers: { 'user-agent': 'Emby/4.8.0.0' },
    });
    assert.equal(res.status, 502);
    assert.match(res.body, /严格 302/);
    assert.equal(res.headers['x-115drive-play-mode'], 'redirect');
    assert.equal(cdn.seen.length, 0, '严格模式失败后不应再请求 CDN 代理');
  }, { cdn: cdn.base, strmMode: 'redirect', probeRedirect: false });
  await cdn.close();
});

test('STRM 播放：自动模式探测失败仍然回退代理', async () => {
  const payload = Buffer.from('auto-fallback-bytes');
  const cdn = await fakeCdn(payload);
  await withServer(async (base) => {
    const id = Object.keys(FILES).find((k) => FILES[k].pickCode && !FILES[k].isDir);
    const exp = sigExpiry();
    const sig = sign('test-secret', id, exp);
    const res = await get(base, `/p/${encodeURIComponent(id)}?sig=${sig}&exp=${exp}`, {
      headers: { 'user-agent': 'Emby/4.8.0.0' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body, payload.toString());
  }, { cdn: cdn.base, strmMode: 'auto', probeRedirect: false });
  await cdn.close();
});

test('STRM 播放：严格 302 没有播放器 UA 时 GET 502，但 HEAD 探活仍返回 200', async () => {
  await withServer(async (base) => {
    const id = Object.keys(FILES).find((k) => FILES[k].pickCode && !FILES[k].isDir);
    const exp = sigExpiry();
    const sig = sign('test-secret', id, exp);
    const url = `/p/${encodeURIComponent(id)}?sig=${sig}&exp=${exp}`;
    // Emby / 飞牛影音会先用没有 UA 的 HEAD 取文件大小；这一步不能打死，
    // 否则播放器认为文件不存在，压根不会发 GET 流。
    const probe = await head(base, url);
    assert.equal(probe.status, 200);
    assert.ok(Number(probe.headers['content-length']) > 0);
    // 真正 GET 流时严格模式才要求播放器自己的 UA。
    const res = await get(base, url);
    assert.equal(res.status, 502);
    assert.match(res.body, /User-Agent/);
  }, { strmMode: 'redirect' });
});

test('STRM 播放：HEAD 换链失败也返回空 200，避免媒体服务器探活被 502 打死', async () => {
  await withServer(async (base) => {
    const id = Object.keys(FILES).find((k) => FILES[k].pickCode && !FILES[k].isDir);
    const exp = sigExpiry();
    const sig = sign('test-secret', id, exp);
    const probe = await head(base, `/p/${encodeURIComponent(id)}?sig=${sig}&exp=${exp}`);
    assert.equal(probe.status, 200);
    assert.equal(probe.headers['accept-ranges'], 'bytes');
    assert.equal(probe.headers['content-length'], undefined);
  }, { strmMode: 'redirect', linkBroken: true });
});

test('STRM 播放：不同播放器 UA 不能共用换链缓存', async () => {
  await withServer(async (base, state) => {
    const id = Object.keys(FILES).find((k) => FILES[k].pickCode && !FILES[k].isDir);
    const exp = sigExpiry();
    const sig = sign('test-secret', id, exp);
    const url = `/p/${encodeURIComponent(id)}?sig=${sig}&exp=${exp}`;
    const one = await get(base, url, { headers: { 'user-agent': 'Emby/4.8.0.0' } });
    const two = await get(base, url, { headers: { 'user-agent': 'VLC/3.0.20 LibVLC/3.0.20' } });
    assert.equal(one.status, 302);
    assert.equal(two.status, 302);
    assert.deepEqual(state.explainUas, ['Emby/4.8.0.0', 'VLC/3.0.20 LibVLC/3.0.20']);
  });
});

test('STRM 播放：同一文件 + 同一 UA 的换链在 2 分钟内只做一次', async () => {
  await withServer(async (base, state) => {
    const id = Object.keys(FILES).find((k) => FILES[k].pickCode && !FILES[k].isDir);
    const exp = sigExpiry();
    const sig = sign('test-secret', id, exp);
    const url = `/p/${encodeURIComponent(id)}?sig=${sig}&exp=${exp}`;
    const ua = 'Emby/4.8.0.0 (Linux; Android 12)';
    const one = await get(base, url, { headers: { 'user-agent': ua } });
    const two = await get(base, url, { headers: { 'user-agent': ua } });
    assert.equal(one.status, 302);
    assert.equal(two.status, 302);
    assert.equal(state.explainUas.length, 1, '重复播放应复用换链结果');
  });
});

test('STRM 播放：探测到直链不能匿名访问 → 自动退回代理并回源播放', async () => {
  const payload = Buffer.from('proxy-play-bytes');
  const cdn = await fakeCdn(payload);
  await withServer(async (base) => {
    const id = Object.keys(FILES).find((k) => FILES[k].pickCode && !FILES[k].isDir);
    const exp = sigExpiry();
    const sig = sign('test-secret', id, exp);
    const res = await get(base, `/p/${encodeURIComponent(id)}?sig=${sig}&exp=${exp}`);
    assert.equal(res.status, 200);
    assert.equal(res.body, payload.toString());
    assert.equal(res.headers['accept-ranges'], 'bytes');
  }, { cdn: cdn.base, probeRedirect: false });
  await cdn.close();
});

test('STRM 播放：代理遇到 403 会清缓存重新换链再重试一次', async () => {
  const payload = Buffer.from('retry-after-403');
  const cdn = await fakeCdn(payload, { failFirst: 1 });
  await withServer(async (base, state) => {
    const id = Object.keys(FILES).find((k) => FILES[k].pickCode && !FILES[k].isDir);
    const exp = sigExpiry();
    const sig = sign('test-secret', id, exp);
    // 不带 UA：走代理；第一次 CDN 403，路由应重新换链并重试一次。
    const res = await get(base, `/p/${encodeURIComponent(id)}?sig=${sig}&exp=${exp}`);
    assert.equal(res.status, 200);
    assert.equal(res.body, payload.toString());
    assert.equal(cdn.seen.length, 2, '第一次 403 后应重新请求一次 CDN');
    assert.equal(state.explainUas.length, 2, '403 后应强制重新换链');
  }, { cdn: cdn.base });
  await cdn.close();
});

test('STRM 播放：换链失败结果短缓存，连续请求不会反复打 115', async () => {
  await withServer(async (base, state) => {
    const id = Object.keys(FILES).find((k) => FILES[k].pickCode && !FILES[k].isDir);
    const exp = sigExpiry();
    const sig = sign('test-secret', id, exp);
    const url = `/p/${encodeURIComponent(id)}?sig=${sig}&exp=${exp}`;
    const one = await get(base, url);
    const two = await get(base, url);
    assert.equal(one.status, 502);
    assert.equal(two.status, 502);
    assert.equal(state.explainUas.length, 1, '30 秒内应复用失败结果');
  }, { linkBroken: true, probeRedirect: false });
});

test('STRM 播放：签名不对返回 403', async () => {
  await withServer(async (base) => {
    const id = Object.keys(FILES).find((k) => FILES[k].pickCode && !FILES[k].isDir);
    const res = await get(base, `/p/${encodeURIComponent(id)}?sig=bad`);
    assert.equal(res.status, 403);
    assert.match(res.body, /播放地址无效/);
  });
});

test('STRM 设置：改访问地址会自动触发一次增量重写（regenerating）', async () => {
  await withServer(async (base, state) => {
    const res = await postJson(base, '/api/strm/settings', { baseUrl: 'http://new.local:5666/app/115drive' });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.regenerating, true);
    assert.equal(body.baseChanged, true);
    assert.equal(state.strmScans.length, 1);
    // 2.3.0：旧 URL 的端口/路径被丢弃，扫描使用安装端口。
    assert.equal(state.strmScans[0].baseUrl, 'http://new.local:8099');
    assert.equal(state.strmScans[0].mode, 'incremental');
  });
});

test('STRM 设置：302 页只保存播放字段，不会把生成字段清空', async () => {
  await withServer(async (base, state) => {
    const res = await postJson(base, '/api/strm/settings', {
      mode: 'redirect',
      probeEnabled: false,
      probeTimeoutMs: 6000,
      linkCacheSeconds: 60,
      allowServerUaFallback: false,
    });
    assert.equal(res.status, 200);
    const patch = state.strmSettingsCalls.at(-1).patch;
    assert.equal(patch.mode, 'redirect');
    assert.equal(patch.probeEnabled, false);
    assert.equal(patch.probeTimeoutMs, 6000);
    assert.equal(patch.linkCacheSeconds, 60);
    assert.equal(patch.allowServerUaFallback, false);
    assert.equal(patch.dir, undefined, '没提交的生成字段不应被当成清空');
    assert.equal(patch.concurrency, undefined);
  });
});

test('STRM 设置：auto 模式回显保持 auto，不归一成 proxy', async () => {
  await withServer(async (base) => {
    const res = await get(base, '/api/strm');
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.settings.mode, 'auto');
  }, { strmMode: 'auto' });
});

test('STRM 设置：地址没变就不重写', async () => {
  await withServer(async (base, state) => {
    const res = await postJson(base, '/api/strm/settings', { baseUrl: 'http://old.local/app/115drive' });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.regenerating, false);
    assert.equal(state.strmScans.length, 0);
  });
});

test('STRM 设置：GET 回显已保存的文件夹范围（含名称与路径）', async () => {
  await withServer(async (base) => {
    const res = await get(base, '/api/strm');
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.scope, 'folders');
    assert.deepEqual(body.cids, ['1']);
    assert.deepEqual(body.folders, [{ cid: '1', name: '电影', path: '电影' }]);
    assert.equal(body.settings.scope, 'folders');
    assert.deepEqual(body.settings.cids, ['1']);
  }, { strmCids: ['1'] });
});

test('STRM 设置：保存文件夹范围会写入 cids 并返回 scopeChanged，不触发重写', async () => {
  await withServer(async (base, state) => {
    const res = await postJson(base, '/api/strm/settings', { scope: 'folders', cids: ['1', '13'] });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.scopeChanged, true);
    assert.equal(body.regenerating, false);
    assert.deepEqual(state.strmSettingsCalls.at(-1).patch.cids, ['1', '13']);
    assert.deepEqual(state.strmCids, ['1', '13']);
    assert.equal(state.strmScans.length, 0);

    const got = JSON.parse((await get(base, '/api/strm')).body);
    assert.equal(got.scope, 'folders');
    assert.deepEqual(got.folders.map((f) => f.cid), ['1', '13']);
  });
});

test('STRM 设置：文件夹范围无效/为空/过多时拒绝，不落盘', async () => {
  await withServer(async (base, state) => {
    const invalid = await postJson(base, '/api/strm/settings', { scope: 'folders', cids: ['999'] });
    assert.equal(invalid.status, 400);
    assert.equal(JSON.parse(invalid.body).code, 'STRM_SCOPE_INVALID');
    const empty = await postJson(base, '/api/strm/settings', { scope: 'folders', cids: [] });
    assert.equal(empty.status, 400);
    assert.equal(JSON.parse(empty.body).code, 'STRM_SCOPE_EMPTY');
    const tooMany = await postJson(base, '/api/strm/settings', {
      scope: 'folders',
      cids: Array.from({ length: 31 }, (_, i) => String(i + 1)),
    });
    assert.equal(tooMany.status, 400);
    assert.equal(JSON.parse(tooMany.body).code, 'STRM_SCOPE_TOO_MANY');
    assert.equal(state.strmSettingsCalls.length, 0);
  });
});

test('STRM 设置：cids 稳定排序，顺序变化不算 scopeChanged，增删才触发', async () => {
  await withServer(async (base, state) => {
    let res = await postJson(base, '/api/strm/settings', { scope: 'folders', cids: ['13', '1'] });
    assert.equal(res.status, 200);
    let body = JSON.parse(res.body);
    assert.deepEqual(state.strmSettingsCalls.at(-1).patch.cids, ['1', '13']);
    assert.equal(body.scopeChanged, false, '同一组文件夹只是顺序变化，不应触发按范围重写');

    res = await postJson(base, '/api/strm/settings', { scope: 'folders', cids: ['1'] });
    body = JSON.parse(res.body);
    assert.deepEqual(state.strmSettingsCalls.at(-1).patch.cids, ['1']);
    assert.equal(body.scopeChanged, true, '移除文件夹应触发 scopeChanged');
  }, { strmCids: ['1', '13'] });
});

test('STRM 设置：切回全部已索引视频会清空 cids', async () => {
  await withServer(async (base, state) => {
    const res = await postJson(base, '/api/strm/settings', { scope: 'all', cids: ['1'] });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.scopeChanged, true);
    assert.deepEqual(state.strmSettingsCalls.at(-1).patch.cids, []);
    assert.deepEqual(state.strmCids, []);
    const got = JSON.parse((await get(base, '/api/strm')).body);
    assert.equal(got.scope, 'all');
    assert.deepEqual(got.folders, []);
  }, { strmCids: ['1'] });
});

test('STRM P0：范围未展开/失效时 GET 回报 scopeError，生成/预览/重建全部拒绝且不 reset', async () => {
  let scopeCheck = {
    ok: false,
    code: 'SCOPE_UNEXPANDED',
    message: '所选文件夹或其子目录尚未完整展开，请等索引更新完成后再生成 STRM',
  };
  await withServer(async (base, state) => {
    let got = JSON.parse((await get(base, '/api/strm')).body);
    assert.equal(got.scopeCode, 'SCOPE_UNEXPANDED');
    assert.match(got.scopeError, /未完整展开/);

    for (const [p, payload] of [
      ['/api/strm/preview', { mode: 'incremental' }],
      ['/api/strm/scan', { mode: 'full' }],
      ['/api/strm/rebuild', {}],
    ]) {
      const res = await postJson(base, p, payload);
      assert.equal(res.status, 409, `${p} 应拒绝未展开范围`);
      const body = JSON.parse(res.body);
      assert.equal(body.code, 'STRM_SCOPE_UNEXPANDED');
    }
    assert.equal(state.strmScans.length, 0);
    assert.equal(state.strmResets, 0);

    // cid 已失效：400 STRM_SCOPE_INVALID，同样不进入扫描/重置。
    scopeCheck = { ok: false, code: 'SCOPE_INVALID', message: '所选文件夹中有 1 个已不在索引里' };
    got = JSON.parse((await get(base, '/api/strm')).body);
    assert.equal(got.scopeCode, 'SCOPE_INVALID');
    const invalid = await postJson(base, '/api/strm/scan', { mode: 'incremental' });
    assert.equal(invalid.status, 400);
    assert.equal(JSON.parse(invalid.body).code, 'STRM_SCOPE_INVALID');
    assert.equal(state.strmScans.length, 0);

    // 范围恢复后又能正常进入生成。
    scopeCheck = { ok: true };
    const ok = await postJson(base, '/api/strm/scan', { mode: 'incremental' });
    assert.equal(ok.status, 200);
    assert.equal(state.strmScans.length, 1);
  }, { strmCids: ['9'], resolveScope: () => scopeCheck });
});

test('STRM P0：保存范围时未展开/失效返回 409/400 且不落盘', async () => {
  let scopeCheck = { ok: false, code: 'SCOPE_UNEXPANDED', message: '所选文件夹或其子目录尚未完整展开' };
  await withServer(async (base, state) => {
    let res = await postJson(base, '/api/strm/settings', { scope: 'folders', cids: ['9'] });
    assert.equal(res.status, 409);
    assert.equal(JSON.parse(res.body).code, 'STRM_SCOPE_UNEXPANDED');
    assert.equal(state.strmSettingsCalls.length, 0);

    scopeCheck = { ok: false, code: 'SCOPE_INVALID', message: '所选文件夹中有 1 个已不在索引里' };
    res = await postJson(base, '/api/strm/settings', { scope: 'folders', cids: ['999'] });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).code, 'STRM_SCOPE_INVALID');
    assert.equal(state.strmSettingsCalls.length, 0);
  }, { resolveScope: () => scopeCheck });
});

test('媒体反代设置：GET 默认关闭，POST 只保存 Emby 且忽略端口', async () => {
  await withServer(async (base, state) => {
    const got = await get(base, '/api/media-proxy/settings');
    assert.equal(got.status, 200);
    const defaults = JSON.parse(got.body);
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.emby.enabled, false);
    assert.equal(defaults.fntv, undefined);
    assert.equal(defaults.emby.port, 8099);
    assert.equal(defaults.available, true);

    const saved = await postJson(base, '/api/media-proxy/settings', {
      emby: { enabled: true, upstream: 'http://127.0.0.1:8096', port: 8098 },
      fntv: { enabled: true, upstream: 'http://127.0.0.1:8005', port: 8098 },
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(state.mediaProxyCalls.at(-1).patch, {
      emby: { enabled: true, upstream: 'http://127.0.0.1:8096', port: 8098 },
    });
  });
});

test('STRM 按钮：增量生成只比索引（incremental），全量重建走 full', async () => {
  await withServer(async (base, state) => {
    // 1.6.1：「增量生成」= 只读本地索引的增量模式，不请求 115。
    const scan = await postJson(base, '/api/strm/scan', { mode: 'incremental', baseUrl: 'http://nas:8099' });
    assert.equal(scan.status, 200);
    assert.equal(state.strmScans.at(-1).mode, 'incremental');
    assert.equal(state.strmScans.at(-1).dryRun, false);
    // 「全量重建」= 清空清单后 full。
    const rebuild = await postJson(base, '/api/strm/rebuild', {});
    assert.equal(rebuild.status, 200);
    assert.equal(state.strmScans.at(-1).mode, 'full');
  });
});

test('CSRF：网关改写 Host 时同源写请求放行，跨站和缺 Sec-Fetch-Site 的伪造仍拒绝', async () => {
  await withServer(async (base) => {
    // 飞牛网关经 socket 转发时常把 Host 改成内部名；浏览器仍声明 same-origin。
    const same = await postJsonWithHeaders(
      base,
      '/api/strm/rebuild',
      {},
      { Origin: 'https://nas.example.com', 'Sec-Fetch-Site': 'same-origin', Host: 'app.sock' },
    );
    assert.equal(same.status, 200, '同源请求不能因为 Host 被网关改写而误杀');

    // 前端自己的请求带 X-Requested-With；即使网关把 Sec-Fetch-Site/Origin 弄得不可信也放行。
    const app = await postJsonWithHeaders(
      base,
      '/api/strm/rebuild',
      {},
      { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site', 'X-Requested-With': '115drive' },
    );
    assert.equal(app.status, 200, '应用内带自定义头的写请求不能被误杀');

    const cross = await postJsonWithHeaders(
      base,
      '/api/strm/rebuild',
      {},
      { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
    );
    assert.equal(cross.status, 403);
    assert.equal(JSON.parse(cross.body).code, 'BAD_ORIGIN');

    // 老浏览器没有 Sec-Fetch-Site：回退到 Origin/Host 比对，跨站仍然拒绝。
    const legacy = await postJsonWithHeaders(
      base,
      '/api/strm/rebuild',
      {},
      { Origin: 'https://evil.example' },
    );
    assert.equal(legacy.status, 403);
    assert.equal(JSON.parse(legacy.body).code, 'BAD_ORIGIN');
  });
});

test('STRM 播放：HEAD 探测失败时也要给真实文件大小（不能是 403 页长度）', async () => {
  await withServer(async (base) => {
    const id = Object.keys(FILES).find((k) => FILES[k].pickCode && !FILES[k].isDir);
    const exp = sigExpiry();
    const sig = sign('test-secret', id, exp);
    const status = await new Promise((resolve) => {
      const req = require('node:http').request(`${base}/p/${encodeURIComponent(id)}?sig=${sig}&exp=${exp}`, { method: 'HEAD' }, (res) => {
        res.resume();
        resolve({ code: res.statusCode, headers: res.headers });
      });
      req.on('error', () => resolve({ code: 0, headers: {} }));
      req.end();
    });
    assert.equal(status.code, 200);
    assert.equal(status.headers['accept-ranges'], 'bytes');
    assert.equal(Number(status.headers['content-length']), Number(FILES[id].size));
  });
});

test('目录同步：列表返回任务与可选根目录', async () => {
  await withServer(async (base) => {
    const res = await get(base, '/api/sync');
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.ok(Array.isArray(body.tasks));
    assert.equal(body.running, 0);
    assert.deepEqual(body.dirs, ['/vol1', '/vol2']);
  });
});

test('目录同步：可以新建任务并再列出来', async () => {
  await withServer(async (base) => {
    const created = await postJson(base, '/api/sync/tasks', {
      name: '照片',
      localDir: '/vol1/1000/照片',
      cloudCid: '88',
      cloudPath: '/全部文件/照片',
      direction: 'up',
      intervalMinutes: 15,
    });
    assert.equal(created.status, 200);
    const body = JSON.parse(created.body);
    assert.equal(body.task.settings.localDir, '/vol1/1000/照片');
    assert.equal(body.task.settings.direction, 'up');

    const list = JSON.parse((await get(base, '/api/sync')).body);
    assert.equal(list.tasks.length, 1);
    assert.equal(list.tasks[0].settings.name, '照片');
  });
});

test('目录同步：可以修改任务与删除任务', async () => {
  await withServer(async (base) => {
    const created = JSON.parse((await postJson(base, '/api/sync/tasks', { localDir: '/vol1/1000/a' })).body);
    const id = created.task.id;
    const patched = await fetch(base + '/api/sync/tasks/' + id, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deletePolicy: 'keep', intervalMinutes: 60 }),
    });
    assert.equal(patched.status, 200);
    const updated = JSON.parse(await patched.text());
    assert.equal(updated.task.settings.deletePolicy, 'keep');

    const removed = await fetch(base + '/api/sync/tasks/' + id, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    const after = JSON.parse((await get(base, '/api/sync')).body);
    assert.equal(after.tasks.length, 0);
  });
});

test('目录同步：暂停与继续接口', async () => {
  await withServer(async (base) => {
    const created = JSON.parse((await postJson(base, '/api/sync/tasks', { localDir: '/vol1/1000/a' })).body);
    const id = created.task.id;

    const paused = await postJson(base, '/api/sync/tasks/' + id + '/pause', {});
    assert.equal(paused.status, 200);
    assert.equal(JSON.parse(paused.body).task.paused, true);

    const listed = JSON.parse((await get(base, '/api/sync')).body);
    assert.equal(listed.tasks[0].paused, true, '暂停状态要能从列表里读到');

    const resumed = await postJson(base, '/api/sync/tasks/' + id + '/resume', {});
    assert.equal(resumed.status, 200);
    assert.equal(JSON.parse(resumed.body).task.paused, false);
  });
});

test('目录同步：任务级预览返回动作与统计', async () => {
  await withServer(async (base) => {
    const created = JSON.parse((await postJson(base, '/api/sync/tasks', { localDir: '/vol1/1000/a' })).body);
    const res = await postJson(base, '/api/sync/tasks/' + created.task.id + '/preview', {});
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.total, 1);
    assert.equal(body.actions[0].type, 'upload');
    assert.equal(body.stats.uploads, 1);
  });
});

test('离线下载：目标目录只接受数字 cid 且透传给 115', async () => {
  await withServer(async (base, state) => {
    const bad = await postJson(base, '/api/offline', { urls: ['magnet:?xt=urn:btih:abc'], dirId: '../x' });
    assert.equal(bad.status, 400);
    assert.match(bad.body, /目标文件夹不合法/);
    assert.equal(state.offlineCalls, undefined, '非法目录不应调用 115');

    const ok = await postJson(base, '/api/offline', { urls: ['magnet:?xt=urn:btih:abc'], dirId: '1' });
    assert.equal(ok.status, 200);
    assert.equal(state.offlineCalls.length, 1);
    assert.equal(state.offlineCalls[0].dirId, '1');
  });
});

test('NAS 上传：浏览授权目录并把任务交给共享上传器，可轮询到完成', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'nas-route-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }).catch(() => {}));
  await fsp.writeFile(path.join(root, 'a.mkv'), Buffer.alloc(1024, 2));
  const uploaded = [];
  const uploader = {
    async uploadFile({ path: filePath, dirId, name }) {
      uploaded.push({ path: filePath, dirId, name });
      return { fileId: 'nas-file-1', rapid: false };
    },
  };
  await withServer(async (base, state) => {
    const listing = await get(base, '/api/nas/files?path=' + encodeURIComponent(root));
    assert.equal(listing.status, 200);
    const data = JSON.parse(listing.body);
    assert.equal(data.path, root);
    assert.deepEqual(data.files.map((f) => f.name), ['a.mkv']);

    const res = await postJson(base, '/api/upload/nas', { paths: [path.join(root, 'a.mkv')], dirId: '0' });
    assert.equal(res.status, 200);
    const jobs = JSON.parse(res.body).jobs;
    assert.equal(jobs.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const job = JSON.parse((await get(base, '/api/upload/nas/' + jobs[0].id)).body);
    assert.equal(job.status, 'done');
    assert.equal(job.fileId, 'nas-file-1');
    assert.equal(uploaded[0].name, 'a.mkv');
    assert.equal(state.refreshDirs.includes('0'), true);
  }, { nasRoots: () => [root], uploader });
});
