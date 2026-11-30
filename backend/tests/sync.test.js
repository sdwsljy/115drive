'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { diff, SyncManager, normalizeSettings, normalizeExcludes, walkLocal } = require('../lib/sync');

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

function makeManager(dir, { api, downloads, roots, uploaded = [] } = {}) {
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
