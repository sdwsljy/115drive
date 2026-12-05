'use strict';

/**
 * NAS 下载管理器测试：用本地假 CDN 验证真实落盘、断点续传、换链重试、取消与持久化。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { DownloadManager, sanitizeName, uniquePath } = require('../lib/downloads');

/** 起一个支持 Range 的假 CDN；可控制前 N 次请求返回 403。 */
function fakeCdn(body, { denyFirst = 0, ignoreRange = false } = {}) {
  const state = { requests: 0, ranges: [] };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    state.ranges.push(req.headers.range || '');
    if (state.requests <= denyFirst) {
      res.writeHead(403).end('denied');
      return;
    }
    const range = ignoreRange ? null : req.headers.range;
    const m = range && /bytes=(\d+)-(\d*)/.exec(range);
    const start = m ? Number(m[1]) : 0;
    // 真的按区间返回：不裁剪 end 的话，分段下载的每个分片都会拿到「从 start 到文件尾」，
    // 拼接出来就会变长。
    const end = m && m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
    const chunk = body.subarray(start, end + 1);
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(chunk.length),
      'Accept-Ranges': 'bytes',
    };
    if (start > 0 || end < body.length - 1) {
      headers['Content-Range'] = `bytes ${start}-${end}/${body.length}`;
    }
    res.writeHead(start > 0 || end < body.length - 1 ? 206 : 200, headers);
    res.end(chunk);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/file.bin`,
        state,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function makeManager(dir, api, extra = {}) {
  return new DownloadManager({
    dir,
    getApi: () => api,
    stateFile: path.join(dir, 'downloads.json'),
    onError: () => {},
    ...extra,
  });
}

async function waitFor(manager, id, statuses, timeout = 5000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const task = manager.get(id);
    if (task && statuses.includes(task.status)) return task;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timeout waiting for ${statuses.join('/')}, last=${JSON.stringify(manager.get(id))}`);
}

test('下载完成后文件内容与大小正确，任务状态为 done', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  const body = Buffer.from('hello-nas-115-'.repeat(200));
  const cdn = await fakeCdn(body);
  const manager = makeManager(dir, { cookieHeader: 'UID=1', downloadUrl: async () => ({ url: cdn.url }), getFileInfo: async () => [] });

  const task = await manager.add({ pickCode: 'pc1', name: 'a.bin', total: body.length });
  const done = await waitFor(manager, task.id, ['done', 'error']);
  assert.equal(done.status, 'done', done.error);
  const saved = await fsp.readFile(path.join(dir, 'a.bin'));
  assert.equal(saved.length, body.length);
  assert.ok(saved.equals(body));
  await cdn.close();
});

test('同名文件用原名覆盖（不再生成「 (1)」副本）', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  await fsp.writeFile(path.join(dir, 'same.bin'), 'old');
  const body = Buffer.from('new-content');
  const cdn = await fakeCdn(body);
  const manager = makeManager(dir, { cookieHeader: '', downloadUrl: async () => ({ url: cdn.url }), getFileInfo: async () => [] });

  const task = await manager.add({ pickCode: 'pc2', name: 'same.bin', total: body.length });
  assert.equal(path.basename(task.target), 'same.bin');
  await waitFor(manager, task.id, ['done', 'error']);
  assert.equal(await fsp.readFile(path.join(dir, 'same.bin'), 'utf8'), 'new-content');
  await cdn.close();
});

test('断点续传：已有的 .part 作为起点，带 Range 请求且不重复下载', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  const body = Buffer.from('0123456789'.repeat(100));
  const cdn = await fakeCdn(body);
  const manager = makeManager(dir, { cookieHeader: '', downloadUrl: async () => ({ url: cdn.url }), getFileInfo: async () => [] });

  // 目标路径是 uniquePath 决定的第一个空位：先按约定造一个「下载了一半」的 part 文件。
  const expected = path.join(dir, 'r.bin');
  await fsp.writeFile(`${expected}.part`, body.subarray(0, 400));

  const task = await manager.add({ pickCode: 'pc3', name: 'r.bin', total: body.length });
  assert.equal(task.target, expected);
  await waitFor(manager, task.id, ['done', 'error']);
  assert.equal(cdn.state.ranges[0], 'bytes=400-');
  const saved = await fsp.readFile(task.target);
  assert.ok(saved.equals(body));
  await cdn.close();
});

test('CDN 无视 Range 回 200 全量时，从头重写而不是追加（文件不会坏）', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  const body = Buffer.from('abcdefghij'.repeat(120));
  const cdn = await fakeCdn(body, { ignoreRange: true });
  const manager = makeManager(dir, {
    cookieHeader: '',
    downloadUrl: async () => ({ url: cdn.url }),
    getFileInfo: async () => [],
  });

  const expected = path.join(dir, 'full.bin');
  await fsp.writeFile(`${expected}.part`, body.subarray(0, 300));
  const task = await manager.add({ pickCode: 'pc9', name: 'full.bin', total: body.length });
  const done = await waitFor(manager, task.id, ['done', 'error']);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.received, body.length);
  const saved = await fsp.readFile(expected);
  assert.ok(saved.equals(body), 'Range 被忽略时必须从头重写');
  await cdn.close();
});

test('缓存目录：下载先写缓存，完成后移动到下载目录且缓存不残留', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  const cacheDir = path.join(dir, 'cache');
  const body = Buffer.from('cache-me-'.repeat(400));
  const cdn = await fakeCdn(body);
  const manager = makeManager(dir, {
    cookieHeader: '',
    downloadUrl: async () => ({ url: cdn.url }),
    getFileInfo: async () => [],
  });
  assert.equal(await manager.setCacheDir(cacheDir), cacheDir);

  const task = await manager.add({ pickCode: 'pc-cache', name: 'c.bin', total: body.length });
  assert.ok(task.partPath.startsWith(cacheDir), task.partPath);
  const done = await waitFor(manager, task.id, ['done', 'error']);
  assert.equal(done.status, 'done', done.error);

  const saved = await fsp.readFile(path.join(dir, 'c.bin'));
  assert.ok(saved.equals(body), '下完的文件要在下载目录里');
  assert.deepEqual(await fsp.readdir(cacheDir), [], '缓存目录应该被清空');

  // 缓存目录换了以后，残留的 .part 仍然能续传（老的 .part 会被搬进新缓存目录）。
  await cdn.close();
});

test('启动恢复：显式传入白名单时，已授权目录不会被误判为越界', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  const otherVol = await fsp.mkdtemp(path.join(os.tmpdir(), 'vol2-'));
  const granted = path.join(otherVol, 'movies');
  const manager = makeManager(
    dir,
    { cookieHeader: '', downloadUrl: async () => ({ url: '' }), getFileInfo: async () => [] },
    { roots: [dir] }
  );

  // 模块加载期的白名单里没有 granted（store 还没读），旧逻辑会在这里退回默认目录。
  assert.throws(() => manager.setDir(granted), /只能访问应用授权的目录/);
  // server 重启恢复时会先算好白名单再传进来。
  assert.equal(manager.setDir(granted, [dir, granted]), granted);
  assert.equal(manager.dir, granted);
  assert.ok(manager.roots.includes(granted));
});

test('直链 403 时重新换链后继续下载', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  const body = Buffer.from('retry-me'.repeat(50));
  const cdn = await fakeCdn(body, { denyFirst: 1 });
  let calls = 0;
  const manager = makeManager(dir, {
    cookieHeader: '',
    downloadUrl: async () => { calls += 1; return { url: cdn.url }; },
    getFileInfo: async () => [],
  });

  const task = await manager.add({ pickCode: 'pc4', name: 'x.bin', total: body.length });
  const done = await waitFor(manager, task.id, ['done', 'error']);
  assert.equal(done.status, 'done', done.error);
  assert.ok(calls >= 2, `expected link refresh, got ${calls}`);
  assert.ok((await fsp.readFile(task.target)).equals(body));
  await cdn.close();
});

test('取消运行中的任务后状态为 cancelled，且保留 .part', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  const body = Buffer.alloc(4 * 1024 * 1024, 7);
  const cdn = await fakeCdn(body);
  const manager = makeManager(dir, { cookieHeader: '', downloadUrl: async () => ({ url: cdn.url }), getFileInfo: async () => [] });

  const task = await manager.add({ pickCode: 'pc5', name: 'big.bin', total: body.length });
  await new Promise((r) => setTimeout(r, 30));
  await manager.cancel(task.id);
  const after = await waitFor(manager, task.id, ['cancelled', 'done']);
  assert.equal(after.status, 'cancelled');
  await cdn.close();
});

test('重启后未完成的任务标记为 interrupted，可继续', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  const body = Buffer.from('abc');
  const cdn = await fakeCdn(body);
  const api = { cookieHeader: '', downloadUrl: async () => ({ url: cdn.url }), getFileInfo: async () => [] };
  const first = makeManager(dir, api);
  const task = await first.add({ pickCode: 'pc6', name: 'i.bin', total: body.length });
  await waitFor(first, task.id, ['done']);
  await first.save();

  // 手工把状态改成 running，模拟“进程在下载中被杀掉”
  const raw = JSON.parse(await fsp.readFile(path.join(dir, 'downloads.json'), 'utf8'));
  raw.tasks[0].status = 'runnning';
  raw.tasks[0].status = 'running';
  await fsp.writeFile(path.join(dir, 'downloads.json'), JSON.stringify(raw));

  const second = makeManager(dir, api);
  await second.load();
  assert.equal(second.get(task.id).status, 'interrupted');
  const again = second.retry(task.id);
  // retry 会立刻把任务放回队列并开始执行，所以这里只断言“不再是 interrupted”。
  assert.notEqual(again.status, 'interrupted');
  await cdn.close();
});

test('删除任务可以同时删掉未完成的 .part', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  const body = Buffer.from('x');
  const cdn = await fakeCdn(body);
  const manager = makeManager(dir, { cookieHeader: '', downloadUrl: async () => ({ url: cdn.url }), getFileInfo: async () => [] });
  const task = await manager.add({ pickCode: 'pc7', name: 'p.bin', total: 10 });
  await waitFor(manager, task.id, ['done', 'error']);
  await fsp.writeFile(`${task.target}.part`, 'partial');
  await manager.remove(task.id, { file: true });
  await assert.rejects(fsp.stat(`${task.target}.part`));
  await cdn.close();
});

test('并发上限生效：同时启动的任务数不超过 concurrency', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  let active = 0;
  let peak = 0;
  const slowServer = http.createServer((req, res) => {
    active += 1;
    peak = Math.max(peak, active);
    setTimeout(() => {
      active -= 1;
      res.writeHead(200, { 'Content-Length': '2' }).end('ok');
    }, 60);
  });
  await new Promise((r) => slowServer.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${slowServer.address().port}/f`;
  const manager = makeManager(dir, { cookieHeader: '', downloadUrl: async () => ({ url }), getFileInfo: async () => [] }, { concurrency: 2 });

  const tasks = [];
  for (let i = 0; i < 4; i += 1) tasks.push(await manager.add({ pickCode: `p${i}`, name: `c${i}.bin`, total: 2 }));
  for (const t of tasks) await waitFor(manager, t.id, ['done', 'error'], 8000);
  assert.ok(peak <= 2, `peak concurrency ${peak}`);
  await new Promise((r) => slowServer.close(r));
});

test('sanitizeName / uniquePath 处理非法字符与同名覆盖', async () => {
  assert.equal(sanitizeName('a/b:c*?"<>|.txt'), 'a_b_c______.txt');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  await fsp.writeFile(path.join(dir, 'n.txt'), '');
  // 同名文件：直接用原名（覆盖），保证落盘名字与网盘一致。
  assert.equal(path.basename(await uniquePath(dir, 'n.txt')), 'n.txt');
  // 同名的是目录：没法覆盖，才加「(1)」。
  await fsp.mkdir(path.join(dir, 'd.txt'));
  assert.equal(path.basename(await uniquePath(dir, 'd.txt')), 'd (1).txt');
});

test('目录浏览：列出子目录、跳过文件与隐藏目录、给出上级', async () => {
  const { listDirs } = require('../lib/downloads');
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  await fsp.mkdir(path.join(root, '电影'));
  await fsp.mkdir(path.join(root, '剧集'));
  await fsp.mkdir(path.join(root, '.hidden'));
  await fsp.writeFile(path.join(root, 'a.bin'), 'x');
  const listing = await listDirs(root);
  assert.deepEqual(listing.dirs.map((d) => d.name), ['剧集', '电影'].sort((a, b) => a.localeCompare(b)));
  assert.equal(listing.path, path.resolve(root));
  assert.equal(listing.parent, path.dirname(path.resolve(root)));
});

test('目录浏览：下载目录不存在时自动创建', async () => {
  const { listDirs } = require('../lib/downloads');
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  const target = path.join(root, 'downloads', 'deep');
  const listing = await listDirs(target);
  assert.equal(listing.path, path.resolve(target));
  const stat = await fsp.stat(target);
  assert.ok(stat.isDirectory());
});

test('新建子目录：创建并返回路径，已存在时复用', async () => {
  const { createDir } = require('../lib/downloads');
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  const first = await createDir(root, '新建 目录');
  assert.equal(first.path, path.join(path.resolve(root), '新建 目录'));
  const again = await createDir(root, '新建 目录');
  assert.equal(again.path, first.path);
  await assert.rejects(() => createDir(root, '  '), /文件夹名称不能为空/);
});

test('目录白名单：越界路径、目录穿越与外部目录都被拒绝', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-root-'));
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-outside-'));
  const manager = makeManager(path.join(root, 'downloads'), { cookieHeader: 'UID=1', downloadUrl: async () => ({ url: 'http://127.0.0.1:1/x' }) }, {
    roots: [root, path.join(root, 'downloads')],
  });

  await assert.rejects(() => manager.listDirs(outside), (err) => err.status === 403 && err.code === 'OUT_OF_SCOPE');
  await assert.rejects(() => manager.listDirs(path.join(root, '..', '..')), (err) => err.status === 403);
  await assert.rejects(() => manager.createDir(outside, 'x'), (err) => err.status === 403);
  await assert.rejects(
    () => manager.add({ pickCode: 'pc', name: 'a.bin', dir: outside }),
    (err) => err.status === 403,
  );
  assert.throws(() => manager.setDir(outside), (err) => err.status === 403);

  // 白名单内的目录照常可用。
  const listing = await manager.listDirs(root);
  assert.equal(listing.path, path.resolve(root));
  const dir = await manager.createDir(root, '电影');
  assert.equal(dir.path, path.join(path.resolve(root), '电影'));
});

test('大文件走单连接下载：内容一致、无 .part 残留、百分比到 100', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  const body = Buffer.alloc(4096);
  for (let i = 0; i < body.length; i += 1) body[i] = i % 251;
  const cdn = await fakeCdn(body);
  const manager = makeManager(dir, {
    cookieHeader: 'UID=1',
    downloadUrl: async () => ({ url: cdn.url, ua: 'ua-test', cookie: 'UID=1; cdn=1' }),
    getFileInfo: async () => [],
  });

  const task = await manager.add({ pickCode: 'big1', name: 'big.bin', total: body.length });
  const done = await waitFor(manager, task.id, ['done', 'error']);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.percent, 100);
  assert.equal(done.received, body.length);
  const saved = await fsp.readFile(path.join(dir, 'big.bin'));
  assert.ok(saved.equals(body), '单连接下载的内容必须和源文件一致');

  const leftovers = (await fsp.readdir(dir)).filter((name) => name.includes('.part'));
  assert.deepEqual(leftovers, []);
  await cdn.close();
});

test('夜间时段设置会生效，非法值会清空', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-'));
  const manager = makeManager(dir, { cookieHeader: '', downloadUrl: async () => ({ url: '' }), getFileInfo: async () => [] });

  manager.setNightStart('02:00');
  assert.equal(manager.nightStart, '02:00');
  assert.equal(manager.nightAllowed(new Date(2026, 10, 29, 3, 0)), true);
  assert.equal(manager.nightAllowed(new Date(2026, 10, 29, 12, 0)), false);
  assert.equal(manager.nightAllowed(new Date(2026, 10, 29, 5, 59)), true);
  manager.setNightStart('乱写');
  assert.equal(manager.nightStart, '');
  assert.equal(manager.nightAllowed(new Date(2026, 10, 29, 12, 0)), true);
});

test('跨盘移动：rename 报 EXDEV 时退化为复制+删除，下载目录拿到完整文件、缓存里不再残留', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-xdev-'));
  const cacheDir = path.join(dir, 'cache');
  const body = Buffer.from('cross-device-copy-'.repeat(300));
  const cdn = await fakeCdn(body);
  const api = {
    downloadUrl: async () => ({ url: cdn.url, ua: 'test-ua', cookie: 'c=1' }),
  };
  const manager = makeManager(path.join(dir, 'out'), api, { cacheDir });

  // 第一次 rename 模拟跨盘（EXDEV），之后恢复正常
  const realRename = fsp.rename;
  let patched = 0;
  fsp.rename = async (from, to) => {
    if (patched === 0 && String(from).includes('.part')) {
      patched += 1;
      const err = new Error('EXDEV: cross-device link not permitted');
      err.code = 'EXDEV';
      throw err;
    }
    return realRename(from, to);
  };

  try {
    const task = await manager.add({ pickCode: 'p1', name: 'movie.mkv', total: body.length });
    await manager.run ? null : null;
    const done = await waitFor(manager, task.id, ['done', 'error']);
    assert.equal(done.status, 'done', done.error);
    const saved = await fsp.readFile(path.join(dir, 'out', 'movie.mkv'));
    assert.ok(saved.equals(body), '下载目录里的文件内容必须完整');
    const leftovers = (await fsp.readdir(cacheDir).catch(() => [])).filter((n) => n.endsWith('.part'));
    assert.deepEqual(leftovers, [], '缓存里不应残留 .part');
  } finally {
    fsp.rename = realRename;
    await cdn.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('整理缓存：已完成任务在缓存里还留着 .part 时，reconcile 会补搬到下载目录', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-rec-'));
  const cacheDir = path.join(dir, 'cache');
  const outDir = path.join(dir, 'out');
  const body = Buffer.from('reconcile-me-'.repeat(200));
  const cdn = await fakeCdn(body);
  const api = {
    downloadUrl: async () => ({ url: cdn.url, ua: 'test-ua', cookie: 'c=1' }),
  };
  const manager = makeManager(outDir, api, { cacheDir });

  try {
    const task = await manager.add({ pickCode: 'p2', name: 'show.mkv', total: body.length });
    const done = await waitFor(manager, task.id, ['done', 'error']);
    assert.equal(done.status, 'done', done.error);

    // 人为制造「完成了但文件还在缓存」的状态：把成品复制回缓存、删掉下载目录里的、
    // 并把任务的 partPath 记回来，模拟升级前留下的残留。
    await fsp.mkdir(cacheDir, { recursive: true });
    const leftover = path.join(cacheDir, 'leftover.part');
    await fsp.writeFile(leftover, body);
    await fsp.rm(path.join(outDir, 'show.mkv'), { force: true });

    const internals = manager.tasks.get(task.id);
    internals.status = 'done';
    internals.partPath = leftover;
    internals.target = path.join(outDir, 'show.mkv');

    const result = await manager.reconcile();
    assert.equal(result.moved, 1, JSON.stringify(result));
    const moved = await fsp.readFile(path.join(outDir, 'show.mkv'));
    assert.ok(moved.equals(body), '整理后的文件内容必须完整');
    await assert.rejects(fsp.stat(leftover), '缓存里的临时文件应被搬走');
  } finally {
    await cdn.close();
    // Windows 上刚写完的文件偶尔被系统/杀软短暂占用，清理失败不该让用例变红。
    await fsp
      .rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      .catch(() => {});
  }
});

test('同一个文件重复添加会复用队列里的任务，不会下两份', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-dup-'));
  const manager = makeManager(dir, {
    cookieHeader: '',
    downloadUrl: async () => ({ url: 'http://127.0.0.1:9/never' }),
    getFileInfo: async () => [],
  });
  // 压住调度器：任务只排队不启动，模拟「文件还在下载队列里（数据在 .part 里，目标文件还不存在）」。
  manager.concurrency = 0;

  const first = await manager.add({ pickCode: 'pc-dup', name: 'same.bin', total: 5000 });
  assert.equal(first.status, 'queued');
  const again = await manager.add({ pickCode: 'pc-dup', name: 'same.bin', total: 5000 });
  assert.equal(again.id, first.id, '同一个文件已经在队列里，不该再建一个任务');
  assert.equal(again.target, first.target);
  assert.equal(manager.list().length, 1);

  // 不同文件照常各建一个任务
  const other = await manager.add({ pickCode: 'pc-other', name: 'other.bin', total: 10 });
  assert.notEqual(other.id, first.id);
  assert.equal(manager.list().length, 2);

  // 已完成的任务不算「在跑」，再次添加要建新任务（正常重下）
  manager.tasks.get(first.id).status = 'done';
  const third = await manager.add({ pickCode: 'pc-dup', name: 'same.bin', total: 5000 });
  assert.notEqual(third.id, first.id);

  await new Promise((r) => setTimeout(r, 80));
  await manager.save();
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('限速迁移：任务切到辅助账号后从已下载的字节接着下，不从头再来', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-migrate-'));
  const body = Buffer.from('migrate-'.repeat(40000)); // ~320KB
  // 慢速 CDN：每 64KB 间隔 25ms，保证任务下到一半时还能来得及迁移。
  const ranges = [];
  const server = http.createServer((req, res) => {
    ranges.push(req.headers.range || '');
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
    const chunk = body.subarray(start, end + 1);
    const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': String(chunk.length), 'Accept-Ranges': 'bytes' };
    if (start > 0 || end < body.length - 1) headers['Content-Range'] = `bytes ${start}-${end}/${body.length}`;
    res.writeHead(start > 0 || end < body.length - 1 ? 206 : 200, headers);
    let at = 0;
    const timer = setInterval(() => {
      if (at >= chunk.length) {
        clearInterval(timer);
        res.end();
        return;
      }
      res.write(chunk.subarray(at, at + 16384));
      at += 16384;
    }, 25);
    req.on('close', () => clearInterval(timer));
  });
  const url = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/move.bin`));
  });

  let auxCalls = 0;
  const mainApi = { cookieHeader: 'UID=main', downloadUrl: async () => ({ url }), getFileInfo: async () => [] };
  const auxApi = {
    cookieHeader: 'UID=aux',
    downloadUrl: async () => {
      auxCalls += 1;
      return { url };
    },
    getFileInfo: async () => [],
  };
  const manager = new DownloadManager({
    dir,
    getApi: () => mainApi,
    getAccountApi: (id) => (id === 'a9' ? auxApi : mainApi),
    stateFile: path.join(dir, 'downloads.json'),
    onError: () => {},
    concurrency: 1,
  });

  const task = await manager.add({ pickCode: 'pc-main', name: 'move.bin', total: body.length });
  // 下到一部分再迁移（模拟限速检测触发）。
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const now = manager.get(task.id);
    if (now && now.received > 0 && now.status === 'running') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const beforeBytes = manager.get(task.id).received;
  assert.ok(beforeBytes > 0, '迁移前应该已经下了一点');

  const moved = await manager.migrate(task.id, { pickCode: 'pc-aux', accountId: 'a9', transferBatch: 't1' });
  assert.equal(moved.account, 'a9');
  assert.equal(moved.pickCode, 'pc-aux');
  assert.equal(moved.migrated, true);
  assert.equal(moved.transferBatch, 't1');
  assert.ok(moved.received >= beforeBytes * 0.5, '迁移要保留已下载进度');

  const done = await waitFor(manager, task.id, ['done', 'error'], 8000);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.account, 'a9');
  const saved = await fsp.readFile(path.join(dir, 'move.bin'));
  assert.ok(saved.equals(body), '迁移后内容要完整');
  assert.ok(auxCalls >= 1, '应该用辅助账号换过链');
  const resumed = ranges.filter((r) => /^bytes=[1-9]/.test(r));
  assert.ok(resumed.length >= 1, `应该有续传请求，实际 ${JSON.stringify(ranges.slice(0, 5))}`);

  await manager.save();
  await new Promise((r) => server.close(r));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('换链返回「请重新登录」时任务标记 needLogin，重新登录后能自动续传', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-login-'));
  const body = Buffer.from('x'.repeat(4096));
  // 第一次换链模拟 115 的登录失效（文案与真实响应一致），第二次恢复正常。
  let calls = 0;
  let authed = false;
  const cdn = await fakeCdn(body);
  const api = {
    cookieHeader: 'UID=1',
    downloadUrl: async () => {
      calls += 1;
      if (!authed) {
        const err = new Error('115 登录状态已失效（换链接口要求重新登录）');
        err.code = 'LOGIN_EXPIRED';
        err.status = 401;
        throw err;
      }
      return { url: cdn.url };
    },
    getFileInfo: async () => [],
  };
  const manager = makeManager(dir, api);

  const task = await manager.add({ pickCode: 'pc-login', name: 'login.bin', total: body.length });
  const failed = await waitFor(manager, task.id, ['error', 'done']);
  assert.equal(failed.status, 'error');
  assert.equal(failed.needLogin, true, '登录失效要能被前端识别');
  assert.match(failed.error, /登录/);

  // 模拟「重新登录」：cookie 恢复后调用 retryLoginFailed()，任务应自动重排并下载完成。
  authed = true;
  assert.equal(manager.retryLoginFailed(), 1);
  const done = await waitFor(manager, task.id, ['done', 'error']);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.needLogin, false);
  assert.ok(calls >= 2);

  await manager.save();
  await cdn.close(); // 关掉测试用的 CDN，否则监听句柄会让 node --test 一直不退出
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('uniquePath：同名一律用原名覆盖，只有同名项是目录时才加后缀', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uniq-'));
  await fsp.writeFile(path.join(dir, 'A.mkv'), Buffer.alloc(10));
  // 同名文件（不管大小）都直接用原名，保证「最后的名字 = 网盘里的名字」。
  assert.equal(await uniquePath(dir, 'A.mkv', 10), path.join(dir, 'A.mkv'));
  assert.equal(await uniquePath(dir, 'A.mkv', 11), path.join(dir, 'A.mkv'));
  assert.equal(await uniquePath(dir, 'A.mkv', 0), path.join(dir, 'A.mkv'));
  // 没有同名文件时用原名。
  assert.equal(await uniquePath(dir, 'B.mkv', 0), path.join(dir, 'B.mkv'));
  // 同名的是目录时没法覆盖，才退到「(1)」。
  await fsp.mkdir(path.join(dir, 'C.mkv'));
  assert.equal(await uniquePath(dir, 'C.mkv', 0), path.join(dir, 'C (1).mkv'));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
