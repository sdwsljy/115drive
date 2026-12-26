'use strict';

// DriveIndex 单测：用假的 115 api 驱动扫描，验证树、搜索、路径、写操作维护与持久化。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DriveIndex, fingerprintFiles } = require('../lib/index');
const { StrmLibrary } = require('../lib/strm');

/** 小目录树：0 → (电影/1, a.mkv/2, b.zip/3)，1 → (c.mp4/4)。 */
function fakeTree() {
  return {
    0: [
      { id: '1', name: '电影', isDir: true, updatedAt: 200 },
      { id: '2', name: 'a.mkv', isDir: false, size: 100, updatedAt: 100 },
      { id: '3', name: 'b.zip', isDir: false, size: 200, updatedAt: 300 },
    ],
    1: [{ id: '4', name: 'c.mp4', isDir: false, size: 300, updatedAt: 400 }],
  };
}

function fakeApi(tree, { pageSize = 2 } = {}) {
  const calls = [];
  const api = {
    calls,
    async listDir(cid, opts = {}) {
      const all = tree[String(cid)] || [];
      const offset = opts.offset || 0;
      const limit = Math.min(opts.limit || 100, pageSize);
      calls.push(String(cid));
      return { cid: String(cid), total: all.length, files: all.slice(offset, offset + limit) };
    },
    async getDirInfo(cid) {
      return { id: String(cid), name: cid === '1' ? '电影' : '全部文件' };
    },
  };
  return api;
}

function makeIndex({ tree = fakeTree(), pageSize = 2 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-'));
  const api = fakeApi(tree, { pageSize });
  const index = new DriveIndex({ dir, getApi: () => api });
  return { dir, api, index, tree };
}

async function scan(index) {
  await index.scan({ start: '0' });
  while (index.state === 'scanning') await new Promise((r) => setTimeout(r, 5));
}

test('扫描建立完整目录树（含分页）', async () => {
  const { dir, api, index } = makeIndex();
  index.bindAccount({ UID: '777' });
  await scan(index);

  assert.equal(index.state, 'idle');
  assert.equal(index.ready, true);
  assert.equal(index.status().total, 4);
  assert.equal(index.status().dirs, 1);
  assert.equal(index.status().files, 3);
  // 根目录 3 项按 pageSize=2 分成两页
  assert.ok(api.calls.filter((c) => c === '0').length >= 2, '分页应请求多次');
  assert.deepEqual(index.childrenOf('0', {}).map((n) => n.name), ['电影', 'b.zip', 'a.mkv']);
  assert.deepEqual(index.childrenOf('0', { order: 'file_name', asc: true }).map((n) => n.name), ['电影', 'a.mkv', 'b.zip']);
  assert.deepEqual(index.childrenOf('0', { order: 'file_size', asc: false }).map((n) => n.name), ['电影', 'b.zip', 'a.mkv']);
  assert.deepEqual(index.pathOf('1').map((p) => p.name).join('/'), '全部文件/电影');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('搜索大小写不敏感、目录优先、可按类型过滤', async () => {
  const { dir, index } = makeIndex({
    tree: {
      0: [
        { id: '1', name: 'Movies', isDir: true },
        { id: '2', name: 'movies-1080p', isDir: true },
        { id: '3', name: 'movies.txt', isDir: false },
      ],
    },
  });
  await scan(index);
  assert.equal(index.search('MOVIES', { limit: 10 }).length, 3);
  assert.deepEqual(index.search('movies', { limit: 10 }).map((n) => n.name), ['Movies', 'movies-1080p', 'movies.txt']);
  assert.deepEqual(index.search('movies', { limit: 10, kind: 'dir' }).map((n) => n.name), ['Movies', 'movies-1080p']);
  assert.deepEqual(index.search('movies', { limit: 10, kind: 'file' }).map((n) => n.name), ['movies.txt']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('扫描期间标脏的目录：扫描结束后补刷新，不会一直脏着', async () => {
  const { dir, api, index } = makeIndex();
  await scan(index);

  // 扫描中上传/改名：refreshDir 只记目录号，不立刻回源。
  index.state = 'scanning';
  assert.equal(await index.refreshDir('1'), false);
  assert.equal(await index.refreshDir('99'), false);
  assert.deepEqual([...index.dirtyDirs].sort(), ['1', '99']);
  index.state = 'idle';

  // 下一次扫描：1 号目录会被扫到（脏标记自然消掉），99 不在树里，靠收尾补刷新。
  const before = api.calls.filter((c) => c === '99').length;
  await scan(index);
  assert.equal(index.dirtyDirs.size, 0, '扫描结束所有脏目录都要被回收');
  assert.ok(api.calls.filter((c) => c === '99').length > before, '没被扫描到的脏目录要补一次 refreshDir');

  // reset 也要清掉，避免把旧账号的脏目录带到新索引。
  index.dirtyDirs.add('1');
  index.reset();
  assert.equal(index.dirtyDirs.size, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('指纹只依赖内容顺序无关：本地快照与云端列表顺序不同也能对上', async () => {
  const { dir, index } = makeIndex();
  await scan(index);
  const local = index.snapshotFingerprint('0');
  const reversed = index.childrenOf('0', {}).reverse();
  assert.equal(index.snapshotFingerprint('0'), local, '同一目录多次取指纹要稳定');
  assert.equal(fingerprintFiles(reversed), local, '指纹不应受列表顺序影响');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('写操作本地维护：insertDir / renameNode / removeNodes / moveNodes', async () => {
  const { dir, tree, index } = makeIndex();
  await scan(index);

  index.insertDir({ id: '10', name: '新建', pid: '0' });
  index.insertDir({ id: '11', name: '子', pid: '10' });
  assert.ok(index.children.get('0').includes('10'));

  index.renameNode('10', '改名了');
  assert.equal(index.node('10').name, '改名了');

  index.removeNodes(['10']);
  assert.equal(index.node('10'), undefined);
  assert.equal(index.node('11'), undefined, '子节点要跟着删');
  assert.ok(!index.children.get('0').includes('10'));

  index.moveNodes(['1'], '0'); // 同目录移动不应丢节点
  assert.equal(index.node('1').pid, '0');
  assert.ok(index.children.get('0').includes('1'));

  // 没建立索引时写操作不应留下半成品
  const other = new DriveIndex({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'idx-')), getApi: () => fakeApi(tree) });
  other.insertDir({ id: '99', name: 'x', pid: '0' });
  assert.equal(other.node('99'), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('持久化：保存后新实例读回同样的树', async () => {
  const { dir, index } = makeIndex();
  index.bindAccount({ UID: '888' });
  await scan(index);
  await index.save();

  const raw = JSON.parse(fs.readFileSync(index.file, 'utf8'));
  assert.equal(raw.version, 2);
  assert.equal(raw.uid, '888');
  assert.equal(raw.nodes.length, 4);

  const again = new DriveIndex({ dir, getApi: () => fakeApi(fakeTree()) });
  again.bindAccount({ UID: '888' });
  await again.load();
  assert.equal(again.ready, true);
  assert.deepEqual(again.childrenOf('0', {}).map((n) => n.name), ['电影', 'b.zip', 'a.mkv']);
  assert.deepEqual(again.pathOf('4').map((p) => p.name).join('/'), '全部文件/电影/c.mp4');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('refreshDir 用云端结果替换单个目录，移除已消失的子节点', async () => {
  const { dir, tree, index } = makeIndex();
  await scan(index);
  assert.deepEqual(index.childrenOf('0', {}).map((n) => n.name), ['电影', 'b.zip', 'a.mkv']);

  tree[0] = [
    { id: '1', name: '电影', isDir: true, updatedAt: 200 },
    { id: '2', name: 'a.mkv', isDir: false, size: 100, updatedAt: 100 },
    { id: '9', name: 'd.txt', isDir: false, size: 10, updatedAt: 500 },
  ];
  assert.equal(await index.refreshDir('0'), true);
  assert.deepEqual(index.childrenOf('0', { order: 'file_name', asc: true }).map((n) => n.name), ['电影', 'a.mkv', 'd.txt']);
  assert.equal(index.node('3'), undefined, '云端已删除的节点要从索引里移除');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('账号切换使用独立的索引文件', () => {
  const { dir, index } = makeIndex();
  index.bindAccount({ UID: '111' });
  assert.equal(path.basename(index.file), 'index-111.json');
  index.bindAccount({ UID: '222' });
  assert.equal(path.basename(index.file), 'index-222.json');
  index.bindAccount({});
  assert.equal(path.basename(index.file), 'index.json');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('扫描深度：maxDepth=1 只索引第一层，子树不再展开', async () => {
  const { dir, api, index } = makeIndex();
  index.setOptions({ maxDepth: 1 });
  index.bindAccount({ UID: '555' });
  await scan(index);

  assert.ok(index.childrenOf('0', {}).some((n) => n.name === '电影'), '第一层目录本体要保留');
  assert.deepEqual(index.childrenOf('1', {}), [], '超过深度的目录不再展开');
  assert.equal(api.calls.includes('1'), false, '超过深度的目录不应发起列表请求');
  assert.equal(index.status().progress.skippedDeep, 1);
  assert.equal(index.status().schedule.maxDepth, 1, 'status 要带上深度设置');

  // 关键：没展开过的目录不能被当成“已列举”，否则前端会显示空文件夹。
  assert.equal(index.isExpanded('0'), true);
  assert.equal(index.isExpanded('1'), false, '被深度截断的目录不算已展开');
  assert.equal(index.children.has('1'), false, '不在 children 里塞空数组，交给回源');

  index.setOptions({ maxDepth: 20 });
  assert.equal(index.maxDepth, 20);
  index.setOptions({ maxDepth: 999 });
  assert.equal(index.maxDepth, 50, '深度上限 50');
  index.setOptions({ maxDepth: 0 });
  assert.equal(index.maxDepth, 0, '0 表示不限');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('未展开的目录 refreshDir 后变为可读本地（补齐深层目录）', async () => {
  const { dir, index } = makeIndex();
  index.setOptions({ maxDepth: 1 });
  index.bindAccount({ UID: '556' });
  await scan(index);
  assert.equal(index.isExpanded('1'), false);

  assert.equal(await index.refreshDir('1'), true);
  assert.equal(index.isExpanded('1'), true);
  assert.deepEqual(index.childrenOf('1', {}).map((n) => n.name), ['c.mp4'], '补齐后可以直接读本地');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('空文件夹也算已展开，且重启后保持（不会被误判成没索引）', async () => {
  const tree = {
    0: [{ id: '5', name: '空目录', isDir: true, updatedAt: 1 }],
    5: [],
  };
  const { dir, index } = makeIndex({ tree });
  index.bindAccount({ UID: '557' });
  await scan(index);
  assert.equal(index.isExpanded('5'), true, '空目录扫过之后应标记为已展开');
  assert.deepEqual(index.childrenOf('5', {}), []);
  await index.save();

  const again = new DriveIndex({ dir, getApi: () => null });
  again.bindAccount({ UID: '557' });
  await again.load();
  assert.equal(again.isExpanded('5'), true, '重启后空目录仍应视为已展开');
  assert.equal(again.isExpanded('0'), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('定时更新：setSchedule 计算下次时间并可关闭', () => {
  const { dir, index } = makeIndex();
  index.bindAccount({ UID: '666' });

  index.setSchedule({ enabled: true, mode: 'interval', hours: 6 });
  const status = index.scheduleStatus();
  assert.equal(status.enabled, true);
  assert.equal(status.description, '每隔 6 小时');
  const delta = status.nextScanAt - Date.now();
  assert.ok(delta > 5.9 * 3600 * 1000 && delta <= 6 * 3600 * 1000, `下次时间应约 6 小时后，实际 ${Math.round(delta / 60000)} 分钟`);

  index.setSchedule({ enabled: false });
  assert.equal(index.scheduleStatus().nextScanAt, 0);
  assert.equal(index.scheduleStatus().description, '未开启');
  index.stopScheduler();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('定时更新：到点前未登录则跳过扫描，但会重排下一次', async () => {
  const { dir, index } = makeIndex();
  index.bindAccount({ UID: '888' });
  index.setSchedule({ enabled: true, hours: 1 });
  const before = index.nextScanAt;

  // getApi 返回 null（未登录）时 runScheduled 不应抛错，且重排下一次。
  const original = index.getApi;
  index.getApi = () => null;
  assert.equal(index.runScheduled(), null);
  assert.equal(index.state, 'idle');
  assert.ok(index.nextScanAt > Date.now(), '应重新排期');
  index.getApi = original;
  index.stopScheduler();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('扫描限流：相邻 listDir 调用间隔不小于设定值', async () => {
  const { dir, api, index } = makeIndex({ pageSize: 50 });
  index.setScanLimits({ concurrency: 1, minIntervalMs: 80, maxPerMinute: 600 });
  assert.equal(index.status().scanLimits.minIntervalMs, 80);

  const times = [];
  const rawListDir = api.listDir.bind(api);
  api.listDir = async (...args) => {
    times.push(Date.now());
    return rawListDir(...args);
  };

  index.bindAccount({ UID: '999' });
  await scan(index);

  assert.ok(times.length >= 2, `至少应发生 2 次列表请求，实际 ${times.length}`);
  for (let i = 1; i < times.length; i++) {
    const gap = times[i] - times[i - 1];
    assert.ok(gap >= 60, `第 ${i} 次请求间隔 ${gap}ms，小于设定下限（Windows 定时器精度约 15ms）`);
  }
  assert.equal(index.status().scanUsage.options.minIntervalMs, 80);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('缩略图地址随索引持久化：toFileView 会带出 thumb', async () => {
  const tree = {
    0: [
      { id: 'p1', name: 'photo.jpg', isDir: false, size: 10, updatedAt: 1, thumb: 'https://thumb.115.com/p1' },
      { id: 'f1', name: '文件夹', isDir: true, updatedAt: 1 },
    ],
  };
  const { dir, index } = makeIndex({ tree, pageSize: 10 });
  index.bindAccount({ UID: '901' });
  await scan(index);

  const photos = index.childrenOf('0', { order: 'file_name', asc: true });
  const view = photos.map((n) => index.toFileView(n)).find((f) => f.id === 'p1');
  assert.equal(view.thumb, 'https://thumb.115.com/p1');
  const folder = index.toFileView(photos.find((n) => n.id === 'f1'));
  assert.equal(folder.thumb, '', '文件夹没有缩略图');

  await index.save();
  const again = new DriveIndex({ dir, getApi: () => fakeApi(tree) });
  again.bindAccount({ UID: '901' });
  await again.load();
  const restored = again.toFileView(again.childrenOf('0').find((n) => n.id === 'p1'));
  assert.equal(restored.thumb, 'https://thumb.115.com/p1', '重新加载后缩略图还在');
});

test('排序：名称按拼音/数字序，升降序方向正确', async () => {
  const tree = {
    0: [
      { id: '1', name: 'file10.mkv', isDir: false, size: 10, updatedAt: 10 },
      { id: '2', name: 'file2.mkv', isDir: false, size: 20, updatedAt: 20 },
      { id: '3', name: '阿尔法', isDir: false, size: 30, updatedAt: 30 },
      { id: '4', name: 'zeta', isDir: false, size: 40, updatedAt: 40 },
    ],
  };
  const { index } = makeIndex({ tree, pageSize: 10 });
  index.bindAccount({ UID: '902' });
  await scan(index);

  const names = (asc) =>
    index.childrenOf('0', { order: 'file_name', asc }).map((n) => n.name);
  // Intl.Collator 中文按拼音：阿尔法(a) 排在 file 之前，数字按大小 file2 < file10。
  assert.deepEqual(names(true), ['阿尔法', 'file2.mkv', 'file10.mkv', 'zeta']);
  assert.deepEqual(names(false), ['zeta', 'file10.mkv', 'file2.mkv', '阿尔法']);

  const bySize = (asc) => index.childrenOf('0', { order: 'file_size', asc }).map((n) => n.size);
  assert.deepEqual(bySize(true), [10, 20, 30, 40]);
  assert.deepEqual(bySize(false), [40, 30, 20, 10]);

  const byTime = (asc) => index.childrenOf('0', { order: 'user_ptime', asc }).map((n) => n.updatedAt);
  assert.deepEqual(byTime(true), [10, 20, 30, 40]);
  assert.deepEqual(byTime(false), [40, 30, 20, 10]);
});

test('并发扫描：同时在飞的目录数不超过并发设置，且全部目录都被列举', async () => {
  // 根目录下 6 个子目录，每个目录 1 个文件；并发设成 3，记录同时进行的 listDir 数量。
  const tree = { 0: [] };
  for (let i = 1; i <= 6; i += 1) {
    tree[0].push({ id: 'd' + i, name: 'd' + i, isDir: true });
    tree['d' + i] = [{ id: 'f' + i, name: 'f' + i + '.txt', isDir: false, size: 1 }];
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-'));
  let inflight = 0;
  let peak = 0;
  const api = {
    async listDir(cid) {
      inflight += 1;
      peak = Math.max(peak, inflight);
      await new Promise((r) => setTimeout(r, 10));
      inflight -= 1;
      const all = tree[String(cid)] || [];
      return { cid: String(cid), total: all.length, files: all };
    },
  };
  const index = new DriveIndex({ dir, getApi: () => api, limits: { concurrency: 3, minIntervalMs: 0, maxPerMinute: 600 } });
  index.bindAccount({ UID: '888' });
  await scan(index);

  assert.equal(index.status().total, 12, '6 个目录 + 6 个文件（根目录本身不计入）');
  assert.ok(peak <= 3, '同时在飞的请求不应超过 3，实际 ' + peak);
  assert.ok(peak >= 2, '应确实并发（至少 2 个同时在飞），实际 ' + peak);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('分页：一个目录超过一页时会翻完所有页（2500 个文件）', async () => {
  const totalFiles = 2500; // 1150 + 1150 + 200，三页
  const tree = { 0: [] };
  for (let i = 1; i <= totalFiles; i += 1) {
    tree[0].push({ id: 'x' + i, name: 'x' + i, isDir: false, size: i });
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-'));
  const api = {
    async listDir(cid, opts = {}) {
      const all = tree[String(cid)] || [];
      const offset = opts.offset || 0;
      const limit = Math.min(opts.limit || 1150, 1150); // 服务端单页上限 1150
      return { cid: String(cid), total: all.length, files: all.slice(offset, offset + limit) };
    },
  };
  const index = new DriveIndex({ dir, getApi: () => api, limits: { concurrency: 4, minIntervalMs: 0, maxPerMinute: 600 } });
  index.bindAccount({ UID: '999' });
  await scan(index);

  assert.equal(index.status().files, totalFiles, '三页文件都应进索引');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('分页：服务端每页只回 100 条时，要按实际条数推进，不能按请求的 1150 跳步', async () => {
  const totalFiles = 250;
  const tree = { 0: [] };
  for (let i = 1; i <= totalFiles; i += 1) {
    tree[0].push({ id: 'y' + i, name: 'y' + i, isDir: false, size: i });
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-'));
  let calls = 0;
  const api = {
    async listDir(cid, opts = {}) {
      calls += 1;
      const all = tree[String(cid)] || [];
      const offset = opts.offset || 0;
      const limit = Math.min(opts.limit || 1150, 100); // 服务端偷偷把单页压到 100
      return { cid: String(cid), total: all.length, files: all.slice(offset, offset + limit) };
    },
  };
  const index = new DriveIndex({ dir, getApi: () => api, limits: { concurrency: 4, minIntervalMs: 0, maxPerMinute: 600 } });
  index.bindAccount({ UID: '998' });
  await scan(index);

  assert.equal(index.status().files, totalFiles, '每页只有 100 条也要把 250 个文件都收进来');
  assert.equal(index.childCount('0'), totalFiles, '根目录子项数要等于云端总数');
  assert.ok(calls >= 3, '应该按实际条数多次翻页，实际 ' + calls);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('迁移索引目录：换盘后按同一账号重新绑定并重新加载', async () => {
  const { index } = makeIndex({ tree: fakeTree() });
  index.bindAccount({ UID: '42' });
  index.nodes.set('7', { id: '7', pid: '0', name: 'x', isDir: false });
  const from = index.dir;
  const to = path.join(path.dirname(from), 'moved-index');
  await index.setDir(to);
  assert.equal(index.dir, path.resolve(to));
  assert.equal(index.uid, '42');
  assert.ok(index.file.endsWith('index-42.json'));
  assert.equal(index.nodes.size, 0, '换目录后旧数据必须清掉，等重建/重新加载');
  assert.equal(index.loaded, true);
});

test('索引留存：退出登录、换号、升级后都还能读回上次建的索引（不用白扫一遍）', async () => {
  const { dir, index } = makeIndex({ tree: fakeTree() });
  index.bindAccount({ UID: '777' });
  await scan(index);
  await index.flush();
  assert.ok(fs.existsSync(index.file), '本账号文件要落盘');
  assert.ok(fs.existsSync(index.mirrorFile), '镜像文件要落盘');

  // 1) 退出登录（没有 UID）：文件变成 index.json，就是刚才写下的镜像。
  const loggedOut = new DriveIndex({ dir, getApi: () => null, onError: () => {} });
  loggedOut.bindAccount({});
  await loggedOut.load();
  assert.equal(loggedOut.ready, true, '退出登录后索引仍然可用');
  assert.equal(loggedOut.status().total, index.status().total);

  // 2) 重新登录成另一个账号：本账号文件不存在，沿用镜像。
  const other = new DriveIndex({ dir, getApi: () => null, onError: () => {}, onLog: () => {} });
  other.bindAccount({ UID: '424242' });
  assert.ok(!fs.existsSync(path.join(dir, 'index-424242.json')));
  await other.load();
  assert.equal(other.ready, true, '换号后索引仍然可用');
  assert.equal(other.status().sourceUid, '777', '沿用时要记录原索引属于哪个账号');

  // 3) 原账号再登录回来：读自己的文件，不依赖镜像。
  const back = new DriveIndex({ dir, getApi: () => null, onError: () => {}, onLog: () => {} });
  back.bindAccount({ UID: '777' });
  await back.load();
  assert.equal(back.ready, true);
  assert.equal(back.loadedFrom, back.file);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('索引留存：主文件写坏时自动退回 .bak，不会直接清空', async () => {
  const { dir, index } = makeIndex({ tree: fakeTree() });
  index.bindAccount({ UID: '778' });
  await scan(index);
  await index.flush();
  const total = index.status().total;
  assert.ok(fs.existsSync(`${index.file}.bak`), '保存时应留一份备份');

  fs.writeFileSync(index.file, '{"version":2,"nodes":[[', 'utf8'); // 半个 JSON
  const again = new DriveIndex({ dir, getApi: () => null, onError: () => {}, onLog: () => {} });
  again.bindAccount({ UID: '778' });
  await again.load();
  assert.equal(again.ready, true);
  assert.equal(again.status().total, total);
  assert.ok(again.loadedFrom.endsWith('.bak'));

  fs.rmSync(dir, { recursive: true, force: true });
});

test('索引留存：点「清空索引」会连镜像和备份一起删掉，重启不会自己长回来', async () => {
  const { dir, index } = makeIndex({ tree: fakeTree() });
  index.bindAccount({ UID: '779' });
  await scan(index);
  await index.flush();
  const files = [index.file, `${index.file}.bak`, index.mirrorFile].filter(Boolean);
  for (const file of files) assert.ok(fs.existsSync(file), `应存在 ${file}`);

  await index.clear();
  for (const file of files) assert.equal(fs.existsSync(file), false, `${file} 应被删掉`);

  const again = new DriveIndex({ dir, getApi: () => null, onError: () => {}, onLog: () => {} });
  again.bindAccount({ UID: '779' });
  await again.load();
  assert.equal(again.ready, false, '清空后不能从镜像里复活');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('索引留存：flush 立刻落盘（升级停进程前那一次保存不会丢）', async () => {
  const { dir, index } = makeIndex({ tree: fakeTree() });
  index.bindAccount({ UID: '780' });
  await scan(index);
  // 扫描完会排一个 800ms 防抖保存；这里不等它，直接走退出流程。
  await index.flush();
  const again = new DriveIndex({ dir, getApi: () => null, onError: () => {}, onLog: () => {} });
  again.bindAccount({ UID: '780' });
  await again.load();
  assert.equal(again.ready, true);
  assert.equal(again.status().total, index.status().total);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('1.6.0 修复：上次没列全的目录，重启后不会被当成完整目录读', async () => {
  const { dir, tree } = makeIndex();
  const index = new DriveIndex({ dir, getApi: () => fakeApi(tree) });
  index.bindAccount({ UID: '790' });
  index.built = true;
  // 模拟「分页被截断」：9 号目录只拿到 1 个子项，dirMeta.complete = 0，
  // 且它不在 expanded 里（扫描时没列全的目录本来就不该标已展开）。
  index.nodes.set('9', { id: '9', pid: '0', name: '半截目录', isDir: true, size: 0, sha1: '', updatedAt: 1 });
  index.nodes.set('91', { id: '91', pid: '9', name: '只看到一个.mkv', isDir: false, size: 1, sha1: '', updatedAt: 1 });
  index.children.set('9', ['91']);
  index.dirMeta.set('9', { scannedAt: Date.now(), count: 1, complete: 0 });
  await index.save();

  const again = new DriveIndex({ dir, getApi: () => fakeApi(tree) });
  again.bindAccount({ UID: '790' });
  await again.load();
  // 旧实现会把「有子节点」的目录一律补成已展开，于是重启后读半截本地列表。
  assert.equal(again.isExpanded('9'), false, '不完整目录重启后不能当已展开');
  assert.equal(again.dirMeta.get('9').complete, 0, 'complete=0 要跟着落盘并恢复');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('1.6.0 修复：旧格式索引里没列全的目录同样要回源', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-'));
  // 旧格式没有 dirs 数组，只能靠 dirMeta 的第 4 列判断是否列全。
  const payload = {
    version: 2,
    uid: '791',
    scannedAt: Date.now(),
    dirMeta: [
      ['8', Date.now(), 1, 1],
      ['9', Date.now(), 1, 0],
    ],
    nodes: [
      ['8', '0', '完整目录', 1, 0, '', 1, ''],
      ['81', '8', 'x.mkv', 0, 1, '', 1, ''],
      ['9', '0', '半截目录', 1, 0, '', 1, ''],
      ['91', '9', 'y.mkv', 0, 1, '', 1, ''],
    ],
  };
  fs.writeFileSync(path.join(dir, 'index-791.json'), JSON.stringify(payload), 'utf8');

  const index = new DriveIndex({ dir, getApi: () => null, onError: () => {} });
  index.bindAccount({ UID: '791' });
  await index.load();
  assert.equal(index.isExpanded('8'), true, '列全的目录沿用旧格式兜底（有子节点 = 已展开）');
  assert.equal(index.isExpanded('9'), false, 'complete=0 的目录不能被兜底成已展开');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('1.6.0 自动核对：目录快照指纹只随内容变化', async () => {
  const { dir, index } = makeIndex();
  index.bindAccount({ UID: '792' });
  await scan(index);
  const before = index.snapshotFingerprint('0');
  assert.equal(index.snapshotFingerprint('0'), before, '内容没变指纹不变');

  index.nodes.get('2').updatedAt = 999;
  const renamed = index.snapshotFingerprint('0');
  assert.notEqual(renamed, before, '改了修改时间文件指纹要变');

  index.nodes.get('3').name = '改名.zip';
  assert.notEqual(index.snapshotFingerprint('0'), renamed, '改名也要算变化');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('2.5.1 文件夹范围：多个根目录都能收集到文件，无效范围返回空', async () => {
  const tree = {
    0: [
      { id: '11', name: '电视剧', isDir: true, updatedAt: 100 },
      { id: '12', name: '电影', isDir: true, updatedAt: 100 },
      { id: '99', name: 'root.mkv', isDir: false, size: 100, updatedAt: 100 },
    ],
    11: [{ id: '21', name: 'tv.mkv', isDir: false, size: 100, updatedAt: 100 }],
    12: [
      { id: '31', name: 'movie.mkv', isDir: false, size: 100, updatedAt: 100 },
      { id: '13', name: '子目录', isDir: true, updatedAt: 100 },
    ],
    13: [{ id: '32', name: 'nested.mp4', isDir: false, size: 100, updatedAt: 100 }],
  };
  const { dir, index } = makeIndex({ tree });
  index.bindAccount({ UID: '793' });
  await scan(index);

  const siblingFiles = index.collectFiles({ cids: ['11', '12'] });
  assert.deepEqual(siblingFiles.map((f) => f.name).sort(), ['movie.mkv', 'nested.mp4', 'tv.mkv']);

  // 父子目录同时选中时不能重复；只选父级也要包含其子目录文件。
  assert.deepEqual(index.collectFiles({ cids: ['12', '13'] }).map((f) => f.name).sort(), ['movie.mkv', 'nested.mp4']);

  // 明确给了 cids 但一个都无效时返回空，不能退化成全部文件，否则会误删范围外 STRM。
  assert.deepEqual(index.collectFiles({ cids: ['999'] }), []);
  assert.deepEqual(index.collectFiles({ cids: [] }).map((f) => f.name).sort(), ['movie.mkv', 'nested.mp4', 'root.mkv', 'tv.mkv']);

  // STRM plan 必须同时包含两个已选文件夹的文件，不能只生成第一个文件夹。
  const strm = new StrmLibrary({
    stateFile: path.join(dir, 'strm-state.json'),
    index,
    getSettings: () => ({
      cids: ['11', '12'],
      baseUrl: 'http://192.168.1.10:8099',
      secret: 'test-secret',
      extensions: ['mkv', 'mp4'],
      excludes: [],
      minSizeMB: 0,
      dir: '',
    }),
    onError: () => {},
  });
  const plan = strm.plan('http://192.168.1.10:8099');
  assert.deepEqual(plan.created.map((f) => path.basename(f.relPath)).sort(), ['movie.strm', 'nested.strm', 'tv.strm']);
  assert.equal(plan.stats.total, 3);
  assert.equal(plan.stats.create, 3);

  fs.rmSync(dir, { recursive: true, force: true });
});
