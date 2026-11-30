'use strict';

/**
 * 分段下载测试：默认 2 段（115 单链接只稳定支持 2 线程），服务端拒绝 Range 时退回单连接。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { DownloadManager } = require('../lib/downloads');

/** 支持 Range 的假 CDN；ignoreRange=true 时故意忽略 Range 直接回整个文件。 */
function fakeCdn(body, { ignoreRange = false } = {}) {
  const state = { requests: 0, ranges: [] };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    state.ranges.push(req.headers.range || '');
    const range = ignoreRange ? null : req.headers.range;
    const m = range && /bytes=(\d+)-(\d*)/.exec(range);
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
    const chunk = body.subarray(start, end + 1);
    const partial = Boolean(m) && !ignoreRange;
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(chunk.length),
      'Accept-Ranges': 'bytes',
    };
    if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${body.length}`;
    res.writeHead(partial ? 206 : 200, headers);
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

async function waitFor(manager, id, statuses, timeout = 8000) {
  const started = Date.now();
  for (;;) {
    const task = manager.get(id);
    if (task && statuses.includes(task.status)) return task;
    if (Date.now() - started > timeout) {
      throw new Error(`timeout waiting for ${statuses.join('/')}, now ${task && task.status}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('分段下载：2 段各带 Range，拼出的文件内容一致，且不留 .seg 临时文件', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-seg-'));
  const body = Buffer.from('segmented-download-'.repeat(512)); // 9.7KB
  const cdn = await fakeCdn(body);
  const manager = makeManager(dir, {
    cookieHeader: '',
    downloadUrl: async () => ({ url: cdn.url }),
    getFileInfo: async () => [],
  });
  manager.setSegments(2);
  manager.setSegmentThreshold(1024);

  const task = await manager.add({ pickCode: 'ps', name: 'seg.bin', total: body.length });
  const done = await waitFor(manager, task.id, ['done', 'error']);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.mode, 'segmented');
  const saved = await fsp.readFile(path.join(dir, 'seg.bin'));
  assert.equal(saved.length, body.length);
  assert.ok(saved.equals(body), '分段拼出来的内容必须与源一致');

  const files = await fsp.readdir(dir);
  assert.deepEqual(files.filter((f) => f.includes('.seg')), []);
  assert.equal(cdn.state.ranges.filter((r) => r.startsWith('bytes=')).length >= 2, true);
  await cdn.close();
  await fsp.rm(dir, { recursive: true, force: true });
});

test('服务端忽略 Range 时，分段失败自动退回单连接并完成下载', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-segfb-'));
  const body = Buffer.from('fallback-to-single-'.repeat(512));
  const cdn = await fakeCdn(body, { ignoreRange: true });
  const manager = makeManager(dir, {
    cookieHeader: '',
    downloadUrl: async () => ({ url: cdn.url }),
    getFileInfo: async () => [],
  });
  manager.setSegments(2);
  manager.setSegmentThreshold(1024);

  const task = await manager.add({ pickCode: 'pf', name: 'fb.bin', total: body.length });
  const done = await waitFor(manager, task.id, ['done', 'error']);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.mode, 'single', '拿不到分段时应退回单连接');
  const saved = await fsp.readFile(path.join(dir, 'fb.bin'));
  assert.ok(saved.equals(body));
  await cdn.close();
  await fsp.rm(dir, { recursive: true, force: true });
});

test('小于阈值的文件不分段，只发一次请求', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-small-'));
  const body = Buffer.from('small-file');
  const cdn = await fakeCdn(body);
  const manager = makeManager(dir, {
    cookieHeader: '',
    downloadUrl: async () => ({ url: cdn.url }),
    getFileInfo: async () => [],
  });
  manager.setSegments(2);
  manager.setSegmentThreshold(1024 * 1024);

  const task = await manager.add({ pickCode: 'psm', name: 'small.bin', total: body.length });
  const done = await waitFor(manager, task.id, ['done', 'error']);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.mode, 'single');
  assert.equal(cdn.state.requests, 1);
  await cdn.close();
  await fsp.rm(dir, { recursive: true, force: true });
});

/** 慢速 CDN：一边按 Range 回数据一边慢慢吐，用来观察「多个任务同时在跑」时的连接分配。 */
function slowCdn(body, stepMs = 12) {
  const state = { requests: 0, ranges: [] };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    state.ranges.push(req.headers.range || '');
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
    const chunk = body.subarray(start, end + 1);
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(chunk.length),
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${body.length}`,
    });
    let off = 0;
    const step = 16 * 1024;
    const timer = setInterval(() => {
      if (off >= chunk.length) {
        clearInterval(timer);
        res.end();
        return;
      }
      res.write(chunk.subarray(off, Math.min(off + step, chunk.length)));
      off += step;
    }, stepMs);
    res.on('close', () => clearInterval(timer));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${server.address().port}/slow.bin`,
        state,
        close: () => new Promise((r) => server.close(r)),
      }),
    );
  });
}

test('连接预算决定分段：预算 6 + 3 个任务 → 每个任务 2 段；预算 4 → 每个任务 1 条', async () => {
  const body = Buffer.from('connection-budget-'.repeat(16384)); // 320KB 左右
  const cdn = await slowCdn(body);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl-budget-'));
  const manager = makeManager(dir, {
    cookieHeader: '',
    downloadUrl: async () => ({ url: cdn.url }),
    getFileInfo: async () => [],
  });
  manager.setConcurrency(3);
  manager.setSegments(2);
  manager.setSegmentThreshold(1024);

  // 预算 6：3 个任务各 2 段
  manager.setConnBudget(6);
  const one = await manager.add({ pickCode: 'b1', name: 'b1.bin', total: body.length });
  const two = await manager.add({ pickCode: 'b2', name: 'b2.bin', total: body.length });
  const three = await manager.add({ pickCode: 'b3', name: 'b3.bin', total: body.length });
  const started = Date.now();
  let modes = [];
  while (Date.now() - started < 3000) {
    await new Promise((r) => setTimeout(r, 20));
    const views = [one.id, two.id, three.id].map((id) => manager.get(id));
    modes = views.map((v) => (v ? v.mode : '?'));
    if (views.every((v) => v && v.mode === 'segmented' && v.segments === 2)) break;
  }
  assert.deepEqual(modes, ['segmented', 'segmented', 'segmented'], '预算 6 时 3 个任务都该分段');
  const segs = [one.id, two.id, three.id].map((id) => manager.get(id).segments);
  assert.deepEqual(segs, [2, 2, 2], '预算 6 / 3 任务 → 每任务 2 段');
  assert.equal(manager.status().connBudget, 6);

  // 预算 4：新任务只分到 1 条连接（不分段）
  manager.setConnBudget(4);
  const four = await manager.add({ pickCode: 'b4', name: 'b4.bin', total: body.length });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(manager.get(four.id).mode === 'segmented' && manager.get(four.id).segments > 1, false, '预算 4 / 3 任务时不应多分段');

  await manager.cancel(one.id);
  await manager.cancel(two.id);
  await manager.cancel(three.id);
  await manager.cancel(four.id);
  await cdn.close();
  await new Promise((r) => setTimeout(r, 100));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
});
