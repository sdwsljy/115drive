'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { diff, SyncManager, normalizeSettings, normalizeExcludes, walkLocal, walkCloudHybrid } = require('../lib/sync');

function settingsOf(patch = {}) {
  return normalizeSettings({ direction: 'both', deletePolicy: 'mirror', concurrency: 2, ...patch });
}

test('同步差异：本地新增要上传、网盘新增要下载', () => {
  const local = new Map([['新建.txt', { size: 10, mtime: 100 }]]);
  const cloud = new Map([['云上.mkv', { id: 'c1', size: 20, updatedAt: 50 }]]);
  const { actions, stats } = diff({ local, cloud, state: new Map(), settings: settingsOf() });
  assert.equal(actions.length, 2);
  assert.equal(actions.find((a) => a.rel === '新建.txt').type, 'upload');
  assert.equal(actions.find((a) => a.rel === '云上.mkv').type, 'download');
  assert.equal(stats.uploads, 1);
  assert.equal(stats.downloads, 1);
});

test('同步差异：本地删除（镜像策略）会删网盘，保守策略会重新下载', () => {
  const cloud = new Map([['a.bin', { id: 'c9', size: 30, updatedAt: 10, pickCode: 'p9' }]]);
  const state = new Map([['a.bin', { cloudId: 'c9', size: 30, mtime: 10 }]]);

  const mirror = diff({ local: new Map(), cloud, state, settings: settingsOf({ deletePolicy: 'mirror' }) });
  assert.equal(mirror.actions.length, 1);
  assert.equal(mirror.actions[0].type, 'deleteCloud');
  assert.equal(mirror.actions[0].id, 'c9');

  const keep = diff({ local: new Map(), cloud, state, settings: settingsOf({ deletePolicy: 'keep' }) });
  assert.equal(keep.actions[0].type, 'download');
  assert.equal(keep.actions[0].reason, 'local-missing');
});

test('同步差异：网盘删除（镜像策略）会删本地，保守策略会重新上传', () => {
  const local = new Map([['b.bin', { size: 12, mtime: 40 }]]);
  const state = new Map([['b.bin', { cloudId: 'c2', size: 12, mtime: 12 }]]);

  const mirror = diff({ local, cloud: new Map(), state, settings: settingsOf({ deletePolicy: 'mirror' }) });
  assert.equal(mirror.actions[0].type, 'deleteLocal');

  const keep = diff({ local, cloud: new Map(), state, settings: settingsOf({ deletePolicy: 'keep' }) });
  assert.equal(keep.actions[0].type, 'upload');
  assert.equal(keep.actions[0].reason, 'cloud-missing');
});

test('同步差异：两边都改过时按修改时间取新的，并标记冲突', () => {
  const cloud = new Map([['c.mkv', { id: 'c3', size: 120, updatedAt: 300 }]]);
  const state = new Map([['c.mkv', { cloudId: 'c3', size: 100, mtime: 100 }]]);

  const localNewer = diff({
    local: new Map([['c.mkv', { size: 100, mtime: 500 }]]),
    cloud,
    state,
    settings: settingsOf(),
  });
  assert.equal(localNewer.actions[0].type, 'upload');
  assert.equal(localNewer.stats.conflicts, 1);

  const cloudNewer = diff({
    local: new Map([['c.mkv', { size: 100, mtime: 200 }]]),
    cloud,
    state,
    settings: settingsOf(),
  });
  assert.equal(cloudNewer.actions[0].type, 'download');
});

test('同步差异：大小一致算已同步；只上传模式不产生下载', () => {
  const local = new Map([['same.txt', { size: 5, mtime: 1 }], ['only-local.txt', { size: 6, mtime: 1 }]]);
  const cloud = new Map([
    ['same.txt', { id: 'c1', size: 5, updatedAt: 1 }],
    ['only-cloud.txt', { id: 'c2', size: 7, updatedAt: 1 }],
  ]);
  const { actions, stats } = diff({ local, cloud, state: new Map(), settings: settingsOf({ direction: 'up' }) });
  assert.equal(stats.skipped >= 1, true);
  assert.equal(actions.every((a) => a.type === 'upload'), true);
});

test('同步设置会夹取范围并补默认排除项', () => {
  const s = normalizeSettings({ intervalMinutes: 1, concurrency: 99, direction: 'weird', deletePolicy: 'x' });
  assert.equal(s.intervalMinutes, 5);
  assert.equal(s.concurrency, 4);
  assert.equal(s.direction, 'both');
  assert.equal(s.deletePolicy, 'mirror');
  assert.equal(normalizeExcludes('a.txt, *.tmp\n@eaDir').includes('*.tmp'), true);
});

test('walkLocal 跳过排除项并按相对路径列出文件', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-local-'));
  await fsp.mkdir(path.join(dir, 'sub'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'a.txt'), 'hello');
  await fsp.writeFile(path.join(dir, 'sub', 'b.bin'), 'x'.repeat(10));
  await fsp.writeFile(path.join(dir, '.DS_Store'), 'junk');
  const { files } = await walkLocal(dir, { excludes: ['.DS_Store'] });
  assert.deepEqual([...files.keys()].sort(), ['a.txt', 'sub/b.bin']);
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function fakeApi(cloudFiles) {
  const calls = { listDir: 0, mkdir: [], remove: [] };
  return {
    calls,
    async listDir() {
      calls.listDir += 1;
      return { files: cloudFiles.map((f) => ({ ...f })), total: cloudFiles.length };
    },
    async mkdir(parentId, name) {
      calls.mkdir.push({ parentId, name });
      return { id: `dir-${name}` };
    },
    async remove(ids) {
      calls.remove.push(...ids);
      return { ok: true };
    },
  };
}

function fakeDownloads() {
  const tasks = new Map();
  return {
    tasks,
    async add(input) {
      const id = `d${tasks.size + 1}`;
      tasks.set(id, input);
      await fsp.mkdir(input.dir, { recursive: true });
      await fsp.writeFile(path.join(input.dir, input.name), `downloaded:${input.name}`);
      return { id };
    },
    get(id) {
      return tasks.has(id) ? { id } : null;
    },
    view() {
      return { status: 'done' };
    },
  };
}

function makeManager(dir, { api, downloads, roots, uploaded = [], getTransferSnapshot } = {}) {
  return new SyncManager({
    dir: path.join(dir, 'sync'),
    getApi: () => api,
    getUploader: () => ({
      async uploadFile({ path: filePath, dirId, name }) {
        uploaded.push({ filePath, dirId, name });
        return { pickCode: `pc-${name}`, id: `c-${name}` };
      },
    }),
    downloads: downloads || fakeDownloads(),
    getTransferSnapshot,
    roots: roots || (() => [dir]),
    onError: (err) => {
      throw err;
    },
  });
}

test('同步任务：可以创建多个任务、改设置、删除，并持久化清单', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-multi-'));
  const manager = makeManager(dir, { api: fakeApi([]) });
  await manager.load();

  const a = manager.create({ name: '照片', localDir: path.join(dir, 'a'), intervalMinutes: 15 });
  const b = manager.create({ name: '文档', localDir: path.join(dir, 'b'), direction: 'up' });
  assert.equal(manager.list().length, 2);
  assert.notEqual(a.id, b.id);

  manager.update(a.id, { deletePolicy: 'keep', intervalMinutes: 60 });
  assert.equal(manager.get(a.id).settings.deletePolicy, 'keep');
  assert.equal(manager.get(a.id).settings.intervalMinutes, 60);

  await manager.persist(manager.get(b.id));
  const index = JSON.parse(await fsp.readFile(path.join(dir, 'sync', 'tasks.json'), 'utf8'));
  assert.equal(index.tasks.length, 2);

  await manager.remove(a.id);
  assert.equal(manager.list().length, 1);
  const reloaded = makeManager(dir, { api: fakeApi([]) });
  await reloaded.load();
  assert.equal(reloaded.list().length, 1);
  assert.equal(reloaded.list()[0].settings.name, '文档');
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('同步任务：目录必须在白名单根里', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-confine-'));
  const manager = makeManager(dir, { api: fakeApi([]), roots: () => [dir] });
  await manager.load();
  assert.throws(
    () => manager.create({ localDir: path.join(os.tmpdir(), 'elsewhere-sync') }),
    (err) => err.status === 403 && err.code === 'OUT_OF_SCOPE',
  );
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('同步目录：/vol* 不再无条件放行，没有授权目录时 fail-closed', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-confine2-'));
  const manager = makeManager(dir, { api: fakeApi([]), roots: () => [dir] });
  assert.equal(manager.confineDir(path.join(dir, 'sub')), path.join(dir, 'sub'));
  assert.throws(
    () => manager.confineDir('/vol1/other'),
    (err) => err.status === 403 && err.code === 'OUT_OF_SCOPE',
  );

  const noRoots = makeManager(dir, { api: fakeApi([]), roots: () => [] });
  assert.throws(
    () => noRoots.confineDir(path.join(dir, 'sub')),
    (err) => err.status === 403 && err.code === 'OUT_OF_SCOPE',
  );
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('同步任务：plan 只算差异不写盘，run 才上传/下载并按任务写基线', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-run-'));
  const localDir = path.join(dir, 'local');
  await fsp.mkdir(path.join(localDir, '2024'), { recursive: true });
  await fsp.writeFile(path.join(localDir, 'up.txt'), 'abc');
  await fsp.writeFile(path.join(localDir, '2024', 'x.txt'), 'xx');

  const uploaded = [];
  const api = fakeApi([{ id: 'c1', name: 'down.txt', isDir: false, size: 12, updatedAt: 9, pickCode: 'pc1' }]);
  const manager = makeManager(dir, { api, uploaded });
  await manager.load();
  const task = manager.create({ localDir, cloudCid: '88' });

  const plan = await manager.plan(task.id);
  assert.equal(plan.actions.filter((a) => a.type === 'upload').length, 2);
  assert.equal(plan.actions.filter((a) => a.type === 'download').length, 1);
  // plan 不建目录、不落盘
  assert.equal(api.calls.mkdir.length, 0);
  assert.equal(fs.existsSync(path.join(dir, 'sync', `${task.id}.state.json`)), false);

  const result = await manager.run(task.id, { dryRun: false });
  assert.equal(result.stats.uploads, 2);
  assert.equal(result.stats.downloads, 1);
  assert.equal(uploaded.length, 2);
  assert.equal(uploaded.some((item) => item.name === 'x.txt' && item.dirId === 'dir-2024'), true);
  assert.equal(fs.existsSync(path.join(localDir, 'down.txt')), true);

  const saved = JSON.parse(await fsp.readFile(path.join(dir, 'sync', `${task.id}.state.json`), 'utf8'));
  assert.equal(Object.keys(saved.entries).includes('up.txt'), true);
  assert.equal(Object.keys(saved.entries).includes('down.txt'), true);
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('同步任务：两个任务的基线互相独立', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-isolate-'));
  const aDir = path.join(dir, 'a');
  const bDir = path.join(dir, 'b');
  await fsp.mkdir(aDir, { recursive: true });
  await fsp.mkdir(bDir, { recursive: true });
  await fsp.writeFile(path.join(aDir, 'only-a.txt'), 'a');

  const manager = makeManager(dir, { api: fakeApi([]) });
  await manager.load();
  const a = manager.create({ localDir: aDir, direction: 'up' });
  const b = manager.create({ localDir: bDir, direction: 'up' });

  await manager.run(a.id, { dryRun: false });
  assert.equal(manager.get(a.id).state.size, 1);
  assert.equal(manager.get(b.id).state.size, 0);
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('暂停会停掉定时并保留已完成条目，继续时只同步剩余文件', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-pause-'));
  const local = path.join(dir, 'src');
  await fsp.mkdir(local, { recursive: true });
  await fsp.writeFile(path.join(local, 'a.txt'), 'aaaa');
  await fsp.writeFile(path.join(local, 'b.txt'), 'bbbbbb');

  const uploads = [];
  const manager = new SyncManager({
    dir: path.join(dir, 'sync'),
    getApi: () => ({ listDir: async () => ({ files: [], total: 0 }) }),
    getUploader: () => ({
      uploadFile: async (opts) => {
        uploads.push(opts.name);
        return { pickCode: 'pc-' + opts.name };
      },
    }),
    downloads: {},
    onError: () => {},
    roots: () => [dir],
  });

  const created = manager.create({ name: 'p', localDir: local, cloudCid: '0', intervalMinutes: 30 });
  const task = manager.get(created.id);

  // 模拟 a.txt 之前已经同步过（在基线里）
  task.state.set('a.txt', { cloudId: 'pc-a.txt', size: 4, mtime: Date.now() });
  await manager.saveState(task);

  await manager.pause(task.id);
  const paused = manager.view(task);
  assert.equal(paused.paused, true);
  assert.equal(paused.nextRunAt, 0);
  assert.equal(task.state.has('a.txt'), true, '已同步条目要保留');

  await manager.runDue();
  assert.deepEqual(uploads, [], '暂停中不应自动跑定时同步');

  await manager.resume(task.id);
  await task.running;
  // a.txt 在基线里但网盘列表是空（模拟 115 目录索引延迟），宽限期规则会把 it 再传一次，
  // 该行为由「宽限期」用例单独断言，这里只要求 b.txt 也被处理、状态收尾。
  assert.deepEqual([...uploads].sort(), ['a.txt', 'b.txt']);
  assert.equal(task.status, 'idle');
  assert.equal(task.paused, false);

  await manager.stopScheduler();
  await new Promise((resolve) => setTimeout(resolve, 120));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
});

test('暂停打断的循环必须自己收尾：status 回到 idle，点继续能重新启动', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-pause3-'));
  const local = path.join(dir, 'src');
  await fsp.mkdir(local, { recursive: true });
  await fsp.writeFile(path.join(local, 'a.txt'), 'aaaa');

  // 上传器卡在 gate 上，模拟“正在传一个大文件时点了暂停”
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const uploads = [];
  const manager = new SyncManager({
    dir: path.join(dir, 'sync'),
    getApi: () => ({ listDir: async () => ({ files: [], total: 0 }) }),
    getUploader: () => ({
      uploadFile: async (opts) => {
        uploads.push(opts.name);
        await gate;
        return { pickCode: 'pc-' + opts.name };
      },
    }),
    downloads: {},
    onError: () => {},
    roots: () => [dir],
  });

  const created = manager.create({ name: 'p3', localDir: local, cloudCid: '0', intervalMinutes: 30 });
  const task = manager.get(created.id);

  const firstRun = manager.run(task.id, { dryRun: false });
  firstRun.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(task.status, 'running');

  await manager.pause(task.id);
  release();
  await firstRun.catch(() => {});

  assert.equal(task.status, 'idle', '被打断后必须收尾成 idle，不能卡在 running');
  assert.equal(task.paused, true);
  assert.equal(task.progress.phase, 'paused');

  // 再点继续：应当真的重新跑起来（过去这里因为 status 还是 running 而被跳过）
  await manager.resume(task.id);
  assert.equal(task.status, 'running', '继续后应立即进入运行态');
  await task.running.catch(() => {});
  assert.equal(task.status, 'idle');
  // 被打断时那个文件其实已经传完并写进了基线，所以继续不会再传一次（这正是“已同步的不重复”）
  assert.ok(uploads.length >= 1, '继续后应该重新开始同步');
  assert.equal(task.state.has('a.txt'), true, '继续后基线里应有这个文件');
  assert.ok(task.lastRunAt > 0, '继续应当真的跑过一轮');

  await manager.stopScheduler();
  await new Promise((resolve) => setTimeout(resolve, 120));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
});

test('宽限期：刚同步过的文件在网盘还没出现时重传，而不是删本地', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-grace-'));
  const local = path.join(dir, 'src');
  await fsp.mkdir(local, { recursive: true });
  await fsp.writeFile(path.join(local, 'fresh.txt'), 'fresh');

  const uploads = [];
  const manager = new SyncManager({
    dir: path.join(dir, 'sync'),
    getApi: () => ({ listDir: async () => ({ files: [], total: 0 }) }),
    getUploader: () => ({
      uploadFile: async (opts) => {
        uploads.push(opts.name);
        return { pickCode: 'pc-' + opts.name };
      },
    }),
    downloads: {},
    onError: () => {},
    roots: () => [dir],
  });

  const created = manager.create({ name: 'g', localDir: local, cloudCid: '0' });
  const task = manager.get(created.id);
  // 基线里刚同步过（1 分钟前），但网盘列表现为空
  task.state.set('fresh.txt', { cloudId: 'pc-fresh', size: 5, mtime: Date.now() - 60 * 1000 });

  const plan = await manager.plan(task.id);
  assert.equal(plan.stats.deleteLocal, 0, '刚同步过的文件不能因为网盘暂时没列出就删本地');
  assert.equal(plan.stats.uploads, 1);
  assert.equal(plan.actions[0].reason, 'cloud-missing-recent');

  // 基线很旧（超过宽限期）时才会按镜像策略删本地
  task.state.set('fresh.txt', { cloudId: 'pc-fresh', size: 5, mtime: Date.now() - 60 * 60 * 1000 });
  const old = await manager.plan(task.id);
  assert.equal(old.stats.deleteLocal, 1, '超宽限期的镜像删除仍然生效');

  await manager.stopScheduler();
  await new Promise((resolve) => setTimeout(resolve, 120));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
});

test('旧版本遗留的 running 状态也能被继续救回来', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-pause4-'));
  const local = path.join(dir, 'src');
  await fsp.mkdir(local, { recursive: true });
  await fsp.writeFile(path.join(local, 'a.txt'), 'aaaa');

  const uploads = [];
  const manager = new SyncManager({
    dir: path.join(dir, 'sync'),
    getApi: () => ({ listDir: async () => ({ files: [], total: 0 }) }),
    getUploader: () => ({
      uploadFile: async (opts) => {
        uploads.push(opts.name);
        return { pickCode: 'pc' };
      },
    }),
    downloads: {},
    onError: () => {},
    roots: () => [dir],
  });

  const created = manager.create({ name: 'p4', localDir: local, cloudCid: '0' });
  const task = manager.get(created.id);
  // 模拟 0.9.7 的坏状态：暂停了、循环被打断但 status 没落回 idle
  task.paused = true;
  task.status = 'running';
  task.cancelled = true;

  await manager.resume(task.id);
  await task.running.catch(() => {});
  assert.equal(uploads.length, 1, '继续应当真的开始同步');
  assert.equal(task.status, 'idle');
  assert.equal(task.paused, false);

  await manager.stopScheduler();
  await new Promise((resolve) => setTimeout(resolve, 120));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
});

test('暂停状态会写进 tasks.json，重启后仍是暂停', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-pause2-'));
  const local = path.join(dir, 'src');
  await fsp.mkdir(local, { recursive: true });

  const make = () =>
    new SyncManager({
      dir: path.join(dir, 'sync'),
      getApi: () => ({ listDir: async () => ({ files: [], total: 0 }) }),
      getUploader: () => ({ uploadFile: async () => ({ pickCode: 'x' }) }),
      downloads: {},
      onError: () => {},
      roots: () => [dir],
    });

  const first = make();
  const created = first.create({ name: 'p2', localDir: local, cloudCid: '0' });
  await first.pause(created.id);
  await first.stopScheduler();
  await new Promise((resolve) => setTimeout(resolve, 60));

  const second = make();
  await second.load();
  const reloaded = second.get(created.id);
  assert.ok(reloaded, '重启后任务应还在');
  assert.equal(reloaded.paused, true);
  assert.equal(second.view(reloaded).nextRunAt, 0);

  await second.stopScheduler();
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
});

test('同步任务：开启定时会排下次运行，关闭后清空', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-sched-'));
  const manager = makeManager(dir, { api: fakeApi([]) });
  await manager.load();
  const task = manager.create({ localDir: dir, enabled: true, intervalMinutes: 15 });
  assert.equal(manager.get(task.id).nextRunAt > Date.now(), true);
  manager.update(task.id, { enabled: false });
  assert.equal(manager.get(task.id).nextRunAt, 0);
  manager.stopScheduler();
  await new Promise((resolve) => setTimeout(resolve, 120));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('同步任务：运行中暴露百分比、速度与剩余时间', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-progress-'));
  const manager = makeManager(dir, { api: fakeApi([]) });
  await manager.load();
  const created = manager.create({ localDir: dir, direction: 'up' });
  const task = manager.get(created.id);

  task.status = 'running';
  task.progress = {
    ...task.progress,
    phase: 'run',
    total: 10,
    totalBytes: 1000,
    bytes: 250,
    current: 'a.mkv',
    currentSize: 100,
    currentReceived: 50,
    sampleAt: Date.now() - 700,
    sampleBytes: 100,
  };

  const view = manager.view(task);
  // 已完成 250 + 当前文件收到 50
  assert.equal(view.progress.bytes, 300);
  assert.equal(view.progress.percent, 30);
  assert.equal(view.progress.speed > 0, true);
  assert.equal(view.progress.etaSec > 0, true);

  task.status = 'idle';
  const idle = manager.view(task);
  assert.equal(idle.progress.speed, 0);
  assert.equal(idle.progress.etaSec, 0);

  manager.stopScheduler();
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('同步：正在下载的文件不会被重复加入下载队列', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-busy-'));
  const local = path.join(dir, 'local');
  await fsp.mkdir(local, { recursive: true });
  const api = fakeApi([
    { name: 'a.mkv', id: 'c-a', size: 10, pickCode: 'pc-a' },
    { name: 'b.mkv', id: 'c-b', size: 20, pickCode: 'pc-b' },
  ]);
  const added = [];
  const busyNames = new Set(['a.mkv']);
  const downloads = {
    // 模拟下载队列：a.mkv 正在下（目标文件还没落盘，磁盘上看不到）。
    findActive({ target, pickCode }) {
      const name = path.basename(String(target || ''));
      if (busyNames.has(name) || pickCode === 'pc-a') return { id: 'd-busy' };
      return null;
    },
    async add(input) {
      added.push(input.name);
      await fsp.mkdir(input.dir, { recursive: true });
      await fsp.writeFile(path.join(input.dir, input.name), 'downloaded');
      return { id: `d${added.length}` };
    },
    get: (id) => ({ id }),
    view: () => ({ status: 'done' }),
  };
  const manager = makeManager(dir, { api, downloads, roots: () => [dir] });
  await manager.load();
  const task = manager.create({ name: '照片', localDir: local, direction: 'down' });

  const preview = await manager.plan(task.id);
  assert.equal(preview.stats.skippedBusy, 1, '预览里要能看到被跳过的那一条');
  assert.equal(preview.stats.downloads, 1);
  assert.deepEqual(preview.actions.map((a) => a.rel), ['b.mkv']);

  const result = await manager.run(task.id);
  assert.deepEqual(added, ['b.mkv'], '正在下载的 a.mkv 不该再被加一次任务');
  assert.equal(result.stats.skippedBusy, 1);
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('同步：上次下了一半的任务会续传，不会再新增一份', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-resume-'));
  const local = path.join(dir, 'local');
  await fsp.mkdir(local, { recursive: true });
  const api = fakeApi([{ name: 'half.mkv', id: 'c-half', size: 30, pickCode: 'pc-half' }]);
  const added = [];
  const retried = [];
  const downloads = {
    // 默认查询（queued/running）没有命中；带 statuses 查中断任务时命中。
    findActive({ statuses }) {
      if (statuses && statuses.includes('interrupted')) return { id: 'd-half', status: 'interrupted' };
      return null;
    },
    async retry(id) {
      retried.push(id);
      return { id };
    },
    async add(input) {
      added.push(input.name);
      return { id: 'd-new' };
    },
    get: (id) => ({ id }),
    view: () => ({ status: 'done', received: 30 }),
  };
  const manager = makeManager(dir, { api, downloads, roots: () => [dir] });
  await manager.load();
  const task = manager.create({ name: '照片', localDir: local, direction: 'down' });

  await manager.run(task.id);
  assert.deepEqual(retried, ['d-half'], '应该续传已有的中断任务');
  assert.deepEqual(added, [], '不该再新增一份下载任务');
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('同步提速：预览完马上点开始会复用对比结果，不再重新扫描（不再长时间准备中）', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-cache-'));
  const local = path.join(dir, 'local');
  await fsp.mkdir(local, { recursive: true });
  await fsp.writeFile(path.join(local, 'new.txt'), 'hello');
  const api = fakeApi([]);
  const manager = makeManager(dir, { api, roots: () => [dir] });
  await manager.load();
  const task = manager.create({ name: '文档', localDir: local, direction: 'up' });

  const preview = await manager.plan(task.id);
  assert.equal(preview.stats.uploads, 1);
  const listCalls = api.calls.listDir;

  await manager.run(task.id);
  const view = manager.view(manager.get(task.id));
  assert.equal(view.progress.planReused, true, '这次开始应该复用预览算好的计划');
  assert.equal(api.calls.listDir, listCalls, '复用计划时不该再列一遍网盘目录');
  assert.equal(manager.get(task.id).planCache, null, '跑完这份计划就作废');
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('重启续跑：升级/重启前正在同步的任务，加载后自动接着跑（不用手动点开始）', async () => {  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-auto-'));
  const local = path.join(dir, 'local');
  await fsp.mkdir(local, { recursive: true });
  await fsp.writeFile(path.join(local, 'a.txt'), 'auto');
  const api = fakeApi([]);
  const manager = makeManager(dir, { api, roots: () => [dir] });
  await manager.load();
  const task = manager.create({ name: '文档', localDir: local, direction: 'up' });

  // 模拟「同步正在跑的时候被重启打断」：状态写成 running 再落盘。
  manager.get(task.id).status = 'running';
  await manager.flush();

  const restarted = new SyncManager({
    dir: path.join(dir, 'sync'),
    getApi: () => api,
    getUploader: () => ({
      async uploadFile({ name }) {
        return { pickCode: `pc-${name}`, id: `c-${name}` };
      },
    }),
    downloads: fakeDownloads(),
    roots: () => [dir],
    autoResumeDelayMs: 20,
    onError: () => {},
  });
  await restarted.load();
  const restored = restarted.get(task.id);
  assert.ok(restored, '任务要能从 tasks.json 读回来');

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !restored.lastRunAt) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(restored.lastRunAt > 0, '重启后应该自动跑过一次同步');
  assert.equal(restored.paused, false);
  restarted.stopScheduler();
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('对比提速：索引只缺一层时只回源那一层，不会把整棵树重新列一遍', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-hybrid-'));
  const local = path.join(dir, 'local');
  await fsp.mkdir(local, { recursive: true });

  // 假索引：根目录已展开（只有「电影」一个子目录），「电影」这一层没扫过。
  const expanded = new Set(['0']);
  const children = new Map([
    ['0', [{ id: 'd100', name: '电影', isDir: true }]],
    ['d100', []],
  ]);
  const refreshes = [];
  const index = {
    status: () => ({ ready: true }),
    isExpanded: (id) => expanded.has(String(id)),
    childrenOf: (id) => (children.get(String(id)) || []).map((item) => ({ ...item })),
    async refreshDir(id) {
      refreshes.push(String(id));
      expanded.add(String(id));
      children.set(String(id), [
        { id: 'f200', name: 'a.mkv', isDir: false, size: 10, updatedAt: 1 },
      ]);
      return true;
    },
  };

  const api = fakeApi([]);
  const callsBefore = api.calls.listDir;
  const result = await walkCloudHybrid(index, api, '0');
  assert.deepEqual(refreshes, ['d100'], '只补没扫过的那一层');
  assert.equal(api.calls.listDir, callsBefore, '补层走索引的 refreshDir，不该再按目录列表回源整棵树');
  assert.ok(result.files.get('电影/a.mkv'), '新补进来的文件要出现在结果里');
  assert.equal(result.source, 'api');
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('对比提速：对比过程中会汇报本地与网盘两段进度（前端不再是死数字）', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-progress-'));
  const local = path.join(dir, 'local');
  await fsp.mkdir(local, { recursive: true });
  await fsp.writeFile(path.join(local, 'a.txt'), 'x');
  const api = fakeApi([{ name: 'b.txt', id: 'c-b', size: 2, pickCode: 'pc-b' }]);
  const manager = makeManager(dir, { api, roots: () => [dir] });
  await manager.load();
  const task = manager.create({ name: '文档', localDir: local });

  await manager.plan(task.id);
  const inner = manager.get(task.id);
  assert.ok(inner.progress.scanFiles >= 1, '本地扫到的文件数要记下来');
  assert.ok(inner.progress.cloudFiles >= 1, '网盘侧也要报扫到的文件数');
  assert.equal(inner.progress.phase, 'idle');
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('快速开工：重启后先按上次对比结果上传，不等目录对比', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-cache-'));
  const local = path.join(dir, 'src');
  await fsp.mkdir(local, { recursive: true });
  await fsp.writeFile(path.join(local, 'a.txt'), 'hello');

  const stat = await fsp.stat(path.join(local, 'a.txt'));
  const api = fakeApi([]);
  const uploaded = [];
  const manager = makeManager(dir, { api, uploaded });
  await manager.load();
  const created = manager.create({ name: 'cache', localDir: local, cloudCid: '0' });
  const task = manager.get(created.id);

  // 上次对比留下的计划：a.txt 要上传
  await manager.savePlan(task, {
    actions: [{ type: 'upload', rel: 'a.txt', name: 'a.txt', size: 5, mtime: Math.round(stat.mtimeMs) }],
    stats: { uploads: 0, downloads: 0 },
  });

  let compared = 0;
  manager.startBackgroundCompare = () => {
    compared += 1;
  };

  await manager.resume(task.id);
  await task.running;
  assert.equal(uploaded.length, 1, '缓存里的上传动作要立刻执行');
  assert.equal(api.calls.listDir, 0, '不该先扫一遍目录才开始');
  assert.equal(task.progress.cacheStart, true, '前端要能看出这次是按上次对比开的工');
  assert.equal(compared, 1, '后台核对仍然要发起');

  manager.stopScheduler();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('后台核对：按缓存开工后新发现的文件会追加进这次任务', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-cache-add-'));
  const local = path.join(dir, 'src');
  await fsp.mkdir(local, { recursive: true });
  await fsp.writeFile(path.join(local, 'a.txt'), 'aaa');
  await fsp.writeFile(path.join(local, 'b.txt'), 'bbb');

  const api = fakeApi([]);
  const uploaded = [];
  const manager = makeManager(dir, { api, uploaded });
  await manager.load();
  const created = manager.create({ name: 'cache-add', localDir: local, cloudCid: '0' });
  const task = manager.get(created.id);
  const stat = await fsp.stat(path.join(local, 'a.txt'));
  await manager.savePlan(task, {
    actions: [{ type: 'upload', rel: 'a.txt', name: 'a.txt', size: 3, mtime: Math.round(stat.mtimeMs) }],
    stats: {},
  });

  await manager.resume(task.id);
  await task.running;
  const names = uploaded.map((item) => item.name || item);
  assert.deepEqual(names.sort(), ['a.txt', 'b.txt'], 'b.txt 是核对后才发现的');
  assert.equal(task.progress.verifyState, 'done');

  manager.stopScheduler();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('缓存里的动作失效时直接丢掉，不中断同步', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-cache-stale-'));
  const local = path.join(dir, 'src');
  await fsp.mkdir(local, { recursive: true });

  const api = fakeApi([]);
  const uploaded = [];
  const manager = makeManager(dir, { api, uploaded });
  await manager.load();
  const created = manager.create({ name: 'stale', localDir: local, cloudCid: '0' });
  const task = manager.get(created.id);
  await manager.savePlan(task, {
    actions: [{ type: 'upload', rel: 'gone.txt', name: 'gone.txt', size: 3, mtime: Date.now() }],
    stats: {},
  });
  manager.startBackgroundCompare = () => {};

  await manager.resume(task.id);
  await task.running;
  assert.equal(uploaded.length, 0, '文件已经不在了，不该上传');
  assert.equal(task.progress.staleDropped, 1);
  assert.equal(task.status, 'idle');

  manager.stopScheduler();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('缓存里的删除动作要等后台核对确认后才执行', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-cache-del-'));
  const local = path.join(dir, 'src');
  await fsp.mkdir(local, { recursive: true });
  await fsp.writeFile(path.join(local, 'keep.txt'), 'keep');

  const manager = makeManager(dir, { api: fakeApi([{ name: 'keep.txt', id: 'c-keep', size: 4, pickCode: 'p' }]) });
  await manager.load();
  const created = manager.create({ name: 'del', localDir: local, cloudCid: '0' });
  const task = manager.get(created.id);
  task.state.set('keep.txt', { cloudId: 'c-old', size: 4, mtime: Date.now() - 60 * 60 * 1000 });
  await manager.savePlan(task, { actions: [{ type: 'deleteLocal', rel: 'keep.txt', name: 'keep.txt', size: 4 }] });

  await manager.resume(task.id);
  await task.running;
  assert.equal(fs.existsSync(path.join(local, 'keep.txt')), true, '核对发现网盘还在，就不该删本地');
  assert.equal(task.progress.staleDropped, 1);

  manager.stopScheduler();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('缓存里的删除动作：核对确认网盘确实没有后才删', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-cache-del2-'));
  const local = path.join(dir, 'src');
  await fsp.mkdir(local, { recursive: true });
  await fsp.writeFile(path.join(local, 'old.txt'), 'old');

  const manager = makeManager(dir, { api: fakeApi([]) });
  await manager.load();
  const created = manager.create({ name: 'del2', localDir: local, cloudCid: '0' });
  const task = manager.get(created.id);
  task.state.set('old.txt', { cloudId: 'c-old', size: 3, mtime: Date.now() - 60 * 60 * 1000 });
  await manager.savePlan(task, { actions: [{ type: 'deleteLocal', rel: 'old.txt', name: 'old.txt', size: 3 }] });

  await manager.resume(task.id);
  await task.running;
  assert.equal(fs.existsSync(path.join(local, 'old.txt')), false, '核对确认网盘没有，才按镜像策略删本地');

  manager.stopScheduler();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('目录同步：下载在途窗口跟随全局同时下载数（默认 3），不会一次全塞', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-window-'));
  const localDir = path.join(dir, 'local');
  await fsp.mkdir(localDir, { recursive: true });
  const files = Array.from({ length: 10 }, (_, i) => ({
    id: `c${i}`,
    name: `f${i}.bin`,
    isDir: false,
    size: 10,
    updatedAt: 9,
    pickCode: `pc${i}`,
  }));
  const api = fakeApi(files);
  const statuses = new Map();
  const added = [];
  const downloads = {
    async add(input) {
      const id = `d${added.length + 1}`;
      added.push({ id, ...input });
      statuses.set(id, 'queued');
      return { id };
    },
    get(id) {
      return added.find((item) => item.id === id) || null;
    },
    view(task) {
      return { status: statuses.get(task.id) || 'queued', received: 0 };
    },
  };
  const manager = makeManager(dir, { api, downloads });
  await manager.load();
  const created = manager.create({ name: '窗口', localDir, cloudCid: '88' });
  const running = manager.run(created.id, { dryRun: false });

  const waitUntil = async (predicate, timeout = 4000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  };

  // 1.5.0：窗口不再写死 6，而是跟随全局「同时下载数」；测试里没注入设置，
  // 回落到默认 3。关键是仍有背压，不会一次把十个全塞进队列。
  assert.equal(await waitUntil(() => added.length >= 3), true, '应该先排到 3 个');
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(added.length, 3, '在途最多 3 个（全局同时下载数）');

  // 下完两个 → 空出两个名额，接着补两个。
  statuses.set('d1', 'done');
  statuses.set('d2', 'done');
  assert.equal(await waitUntil(() => added.length >= 5), true, '空出名额后要接着补任务');

  // 后面补进来的任务也让它们立刻下完，任务最终统计要覆盖全部 10 个。
  const finisher = setInterval(() => {
    for (const item of added) statuses.set(item.id, 'done');
  }, 20);
  const result = await running;
  clearInterval(finisher);
  assert.equal(result.stats.downloads, 10, '十个文件最后都要下完');

  manager.stopScheduler();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('转存模式：占位任务交出真实任务后，名额会释放、下一批继续加入', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-window-x-'));
  const localDir = path.join(dir, 'local');
  await fsp.mkdir(localDir, { recursive: true });
  const files = Array.from({ length: 10 }, (_, i) => ({
    id: `c${i}`,
    name: `g${i}.bin`,
    isDir: false,
    size: 10,
    updatedAt: 9,
    pickCode: `pc${i}`,
  }));
  const api = fakeApi(files);

  // 模拟转存模式：add() 返回占位任务（'x'+批次 id），downloads 里查不到它；
  // 60ms 后批次交出真实任务，再 60ms 后这个真实任务下完。
  const real = new Map();
  const batches = new Map();
  let seq = 0;
  const downloads = {
    added: [],
    async add(input) {
      seq += 1;
      const batchId = `b${seq}`;
      downloads.added.push(batchId);
      batches.set(batchId, { id: batchId, state: 'running', items: [{ state: 'pending', taskId: '' }] });
      setTimeout(() => {
        const taskId = `d${seq}`;
        real.set(taskId, { id: taskId, status: 'queued', transferBatch: batchId });
        const batch = batches.get(batchId);
        if (batch) {
          batch.state = 'downloading';
          batch.items = [{ state: 'downloading', taskId }];
        }
        setTimeout(() => {
          const task = real.get(taskId);
          if (task) task.status = 'done';
          const done = batches.get(batchId);
          if (done) {
            done.state = 'done';
            done.items = [{ state: 'done', taskId }];
          }
        }, 60);
      }, 60);
      return { id: `x${batchId}` };
    },
    get(id) {
      return real.get(id) || null;
    },
    view(task) {
      return { status: task.status, received: 0, error: task.error || '' };
    },
    list() {
      return [...real.values()];
    },
  };
  const manager = makeManager(dir, {
    api,
    downloads,
    getTransferSnapshot: () => ({ batches: [...batches.values()] }),
  });
  await manager.load();
  const created = manager.create({ name: '转存窗口', localDir, cloudCid: '89' });
  const running = manager.run(created.id, { dryRun: false });

  const waitUntil = async (predicate, timeout = 8000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  };

  // 1.5.0 起不再按 6 个窗口截断：十个动作都会交给下载队列（转存占位 + 真实任务）。
  assert.equal(await waitUntil(() => downloads.added.length >= 10), true, '十个下载都应交给队列');
  const result = await running;
  assert.equal(result.stats.downloads, 10, '十个文件最后都要下完');

  manager.stopScheduler();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
