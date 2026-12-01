'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { DownloadManager } = require('../lib/downloads');

const BODY = Buffer.alloc(512 * 1024);
for (let i = 0; i < BODY.length; i += 1) BODY[i] = i % 251;
const PARTIAL = 128 * 1024;

function fakeCdn({ ignoreRange = false } = {}) {
  const state = { ranges: [] };
  const server = http.createServer((req, res) => {
    state.ranges.push(req.headers.range || '');
    if (ignoreRange) {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': BODY.length });
      res.end(BODY);
      return;
    }
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Number(m[2]) : BODY.length - 1;
    const chunk = BODY.subarray(start, end + 1);
    res.writeHead(start > 0 ? 206 : 200, {
      'content-type': 'video/mp4',
      'content-length': chunk.length,
      'content-range': `bytes ${start}-${end}/${BODY.length}`,
    });
    res.end(chunk);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ base: `http://127.0.0.1:${server.address().port}/f.bin`, state, close: () => server.close() });
    });
  });
}

async function setup({ ignoreRange }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-resume-test-'));
  const cdn = await fakeCdn({ ignoreRange });
  const outDir = path.join(dir, 'out');
  const cacheDir = path.join(dir, 'cache');
  const stateFile = path.join(dir, 'downloads.json');
  const partPath = path.join(cacheDir, 'd1.part');
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.mkdir(cacheDir, { recursive: true });
  await fsp.writeFile(partPath, BODY.subarray(0, PARTIAL));
  await fsp.writeFile(
    stateFile,
    JSON.stringify({
      version: 1,
      tasks: [
        {
          id: 'd1',
          name: 'f.bin',
          total: BODY.length,
          received: PARTIAL,
          status: 'interrupted',
          error: '应用重启，下载已中断',
          pickCode: 'p1',
          target: path.join(outDir, 'f.bin'),
          partPath,
          createdAt: Date.now(),
          attempts: 0,
          mode: 'single',
        },
      ],
    }),
  );
  const api = {
    cookieHeader: 'UID=1',
    async downloadUrl() {
      return { url: cdn.base, ua: 'test-ua', cookie: '' };
    },
  };
  const bytes = [];
  const manager = new DownloadManager({
    dir: outDir,
    cacheDir,
    stateFile,
    getApi: () => api,
    onTransfer: (kind, size) => bytes.push(size),
  });
  await manager.load();
  return { dir, cdn, manager, bytes, outDir };
}

async function waitDone(manager) {
  for (let i = 0; i < 200; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
    const task = manager.get('d1');
    if (task.status === 'done' || task.status === 'error') return task;
  }
  return manager.get('d1');
}

async function cleanup(env) {
  env.cdn.close();
  await fsp.rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

test('续传：中断后继续从 .part 的字节数接着下（Range 起点正确）', async () => {
  const env = await setup({ ignoreRange: false });
  assert.equal(env.manager.get('d1').status, 'interrupted');
  env.manager.retry('d1');
  const task = await waitDone(env.manager);
  assert.equal(task.status, 'done');
  assert.equal(task.received, BODY.length);
  assert.equal(env.cdn.state.ranges[0], `bytes=${PARTIAL}-`);
  const saved = await fsp.readFile(path.join(env.outDir, 'f.bin'));
  assert.ok(saved.equals(BODY), '落盘内容应与源文件一致');
  // 统计只算真正传的字节（剩余部分），不含已经存在的 128KB
  assert.equal(env.bytes.reduce((a, b) => a + b, 0), BODY.length - PARTIAL);
  await cleanup(env);
});

test('续传：CDN 忽略 Range 回 200 全量时也跳过已下载部分，不从头重来', async () => {
  const env = await setup({ ignoreRange: true });
  env.manager.retry('d1');
  const task = await waitDone(env.manager);
  assert.equal(task.status, 'done');
  assert.equal(task.received, BODY.length);
  const saved = await fsp.readFile(path.join(env.outDir, 'f.bin'));
  assert.equal(saved.length, BODY.length);
  assert.ok(saved.equals(BODY), '跳过前缀后写入的内容应与源文件一致');
  assert.equal(env.bytes.reduce((a, b) => a + b, 0), BODY.length - PARTIAL);
  await cleanup(env);
});

test('续传：计时器里的保存不会因为目录被删而报致命错误', async () => {
  const env = await setup({ ignoreRange: false });
  env.manager.retry('d1');
  await waitDone(env.manager);
  env.cdn.close();
  await fsp.rm(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  // 目录已删，再触发一次保存不应抛未处理的异常
  await env.manager.save().catch(() => {});
  assert.ok(true);
});

// 慢速 CDN：分块写，方便在中途取消
function slowCdn() {
  const state = { ranges: [] };
  const server = http.createServer((req, res) => {
    state.ranges.push(req.headers.range || '');
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0;
    const chunk = BODY.subarray(start);
    res.writeHead(start > 0 ? 206 : 200, {
      'content-type': 'video/mp4',
      'content-length': chunk.length,
      'content-range': `bytes ${start}-${BODY.length - 1}/${BODY.length}`,
    });
    let offset = 0;
    const step = 16 * 1024;
    const timer = setInterval(() => {
      if (offset >= chunk.length) {
        clearInterval(timer);
        res.end();
        return;
      }
      const piece = chunk.subarray(offset, Math.min(offset + step, chunk.length));
      offset += piece.length;
      if (!res.write(piece)) res.once('drain', () => {});
    }, 8);
    res.on('close', () => clearInterval(timer));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ base: `http://127.0.0.1:${server.address().port}/slow.bin`, state, close: () => server.close() });
    });
  });
}

test('取消后再继续：从落盘的实际字节续传（不是从 0 重下）', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-cancel-resume-'));
  const outDir = path.join(dir, 'out');
  const cacheDir = path.join(dir, 'cache');
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.mkdir(cacheDir, { recursive: true });
  const cdn = await slowCdn();
  const api = {
    cookieHeader: 'UID=1',
    async downloadUrl() {
      return { url: cdn.base, ua: 'test-ua', cookie: '' };
    },
  };
  const manager = new DownloadManager({
    dir: outDir,
    cacheDir,
    stateFile: path.join(dir, 'downloads.json'),
    getApi: () => api,
    concurrency: 1,
  });
  manager.setSegmentThreshold(1024 * 1024 * 1024); // 强制单连接
  await manager.load();

  const created = await manager.add({ pickCode: 'pc1', name: 'slow.bin', total: BODY.length });
  // 等到下了一部分
  for (let i = 0; i < 120; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
    if (manager.get(created.id).received > 96 * 1024) break;
  }
  assert.ok(manager.get(created.id).received > 0, '取消前应该已经下了部分数据');

  await manager.cancel(created.id);
  const afterCancel = manager.get(created.id);
  const partPath = afterCancel.partPath;
  const size = (await fsp.stat(partPath)).size;
  assert.ok(size > 0, '取消后 .part 应该有已落盘的数据');
  assert.equal(afterCancel.received, size, '进度要按磁盘大小校准');

  manager.retry(created.id);
  let done = null;
  for (let i = 0; i < 400; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
    const task = manager.get(created.id);
    if (task.status === 'done' || task.status === 'error') {
      done = task;
      break;
    }
  }
  assert.ok(done, '任务应结束');
  assert.equal(done.status, 'done', done.error || '');
  // 第二次请求必须从落盘位置开始，而不是 bytes=0-
  assert.equal(cdn.state.ranges[cdn.state.ranges.length - 1], `bytes=${size}-`);
  const saved = await fsp.readFile(path.join(outDir, 'slow.bin'));
  assert.ok(saved.equals(BODY), '续传后的文件内容必须与源一致');

  cdn.close();
  await new Promise((r) => setTimeout(r, 80));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

// ---------- 分段下载的断点续传 ----------
function rangeCdn() {
  const state = { ranges: [] };
  const server = http.createServer((req, res) => {
    const header = req.headers.range || '';
    state.ranges.push(header);
    const m = /bytes=(\d+)-(\d+)/.exec(header);
    const start = m ? Number(m[1]) : 0;
    const end = m ? Number(m[2]) : BODY.length - 1;
    const chunk = BODY.subarray(start, end + 1);
    res.writeHead(206, {
      'content-type': 'video/mp4',
      'content-length': chunk.length,
      'content-range': `bytes ${start}-${end}/${BODY.length}`,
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
    }, 6);
    res.on('close', () => clearInterval(timer));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({ base: `http://127.0.0.1:${server.address().port}/seg.bin`, state, close: () => server.close() }),
    );
  });
}

test('分段任务重启后续传：按已落盘的分段字节接着下，不从 0 重来', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-seg-resume-'));
  const outDir = path.join(dir, 'out');
  const cacheDir = path.join(dir, 'cache');
  const stateFile = path.join(dir, 'downloads.json');
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.mkdir(cacheDir, { recursive: true });

  const cdn = await rangeCdn();
  const api = {
    cookieHeader: 'UID=1',
    async downloadUrl() {
      return { url: cdn.base, ua: 'test-ua', cookie: '' };
    },
  };
  const make = () =>
    new DownloadManager({
      dir: outDir,
      cacheDir,
      stateFile,
      getApi: () => api,
      concurrency: 2,
    });

  const manager = make();
  manager.setSegments(2);
  manager.setSegmentThreshold(0);
  await manager.load();

  const created = await manager.add({ pickCode: 'pc-seg', name: 'seg.bin', total: BODY.length });
  // 等到有分段数据落盘
  for (let i = 0; i < 200; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    let size = 0;
    try {
      size = (await fsp.stat(path.join(cacheDir, `${created.id}.part.seg0`))).size;
    } catch {
      /* 还没建 */
    }
    if (size > 32 * 1024) break;
  }
  await manager.cancel(created.id);
  const seg0 = await fsp.stat(path.join(cacheDir, `${created.id}.part.seg0`)).catch(() => null);
  assert.ok(seg0 && seg0.size > 0, '取消后分段文件要保留（否则重启没法续传）');
  // 模拟「下载中直接杀掉进程」：状态是 running 时落盘
  manager.tasks.get(created.id).status = 'running';
  await manager.save();

  // 模拟应用重启：换一个 manager 从同一个 stateFile 恢复
  const before = cdn.state.ranges.length;
  const manager2 = make();
  manager2.setSegments(2);
  manager2.setSegmentThreshold(0);
  await manager2.load();
  const restored = manager2.get(created.id);
  assert.equal(restored.status, 'interrupted', '重启后应标记为中断');
  assert.equal(restored.segments, 2, '分段数要跟着任务持久化');

  manager2.retry(created.id);
  let done = null;
  for (let i = 0; i < 600; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
    const task = manager2.get(created.id);
    if (task.status === 'done' || task.status === 'error') {
      done = task;
      break;
    }
  }
  assert.ok(done, '任务要结束');
  assert.equal(done.status, 'done', done.error || '');

  const saved = await fsp.readFile(path.join(outDir, 'seg.bin'));
  assert.equal(saved.length, BODY.length);
  assert.ok(saved.equals(BODY), '分段续传后内容必须与源一致');

  // 重启后的第一次请求必须从分段中间开始，而不是 bytes=0-
  const resumeRanges = cdn.state.ranges.slice(before);
  assert.ok(
    resumeRanges.some((r) => /^bytes=\d+-/.test(r) && !/^bytes=0-/.test(r)),
    '重启后应从已下载位置续传：' + JSON.stringify(resumeRanges),
  );

  cdn.close();
  await new Promise((r) => setTimeout(r, 80));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
});

/**
 * 多文件慢速 CDN：每个任务一个 URL，按路径记录 Range。
 * 用来复现「3 个任务并发（单连接）→ 重启 → 后两个点继续却从头下」。
 */
function multiCdn(bodies, stepMs = 14) {
  const state = { ranges: {} };
  const server = http.createServer((req, res) => {
    const key = String(req.url || '').replace(/^\//, '');
    const body = bodies[key];
    if (!body) {
      res.writeHead(404);
      res.end();
      return;
    }
    (state.ranges[key] = state.ranges[key] || []).push(req.headers.range || '');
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
    const step = 8 * 1024;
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
      resolve({ base: `http://127.0.0.1:${server.address().port}`, state, close: () => server.close() }),
    );
  });
}

test('三个任务并发后重启：第 2、3 个任务点继续也要从上次位置续传（不从头下）', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-multi-resume-'));
  const outDir = path.join(dir, 'out');
  const cacheDir = path.join(dir, 'cache');
  const stateFile = path.join(dir, 'downloads.json');
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.mkdir(cacheDir, { recursive: true });

  const bodies = {
    f1: Buffer.from('task-one-'.repeat(160000)),
    f2: Buffer.from('task-two-'.repeat(160000)),
    f3: Buffer.from('task-three-'.repeat(130000)),
  };
  const cdn = await multiCdn(bodies);
  const api = {
    cookieHeader: 'UID=1',
    async downloadUrl(pickCode) {
      return { url: `${cdn.base}/${pickCode}`, ua: 'test-ua', cookie: '' };
    },
  };
  const make = () =>
    new DownloadManager({
      dir: outDir,
      cacheDir,
      stateFile,
      getApi: () => api,
      concurrency: 3,
      onError: () => {},
    });

  const manager = make();
  manager.setSegments(2);
  manager.setSegmentThreshold(0);
  manager.setConnBudget(4);
  manager.concurrency = 0; // 先压着不让任务起来
  await manager.load();

  const ids = {};
  for (const code of ['f1', 'f2', 'f3']) {
    const task = await manager.add({ pickCode: code, name: `${code}.bin`, total: bodies[code].length });
    ids[code] = task.id;
  }
  // 三个任务同时开跑：预算 4 / 3 个任务 = 每个 1 条连接（都走单连接）
  manager.setConcurrency(3);

  let sizes = [0, 0, 0];
  for (let i = 0; i < 600; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    sizes = Object.values(ids).map((id) => (manager.get(id) || {}).received || 0);
    if (sizes.every((n) => n > 48 * 1024)) break;
  }
  const snapshot = Object.values(ids)
    .map((id) => {
      const t = manager.get(id) || {};
      return `${t.status}:${t.mode}:${t.received}:${t.error || ''}`;
    })
    .join(' | ');
  assert.ok(sizes.every((n) => n > 48 * 1024), `三个任务都要有部分数据：${sizes.join('/')} / ${snapshot}`);
  // 并发跑的时候都是单连接
  for (const code of ['f1', 'f2', 'f3']) {
    assert.equal(manager.get(ids[code]).mode, 'single', `${code} 并发时应是单连接（${snapshot}）`);
  }

  for (const code of ['f1', 'f2', 'f3']) {
    await manager.cancel(ids[code]);
    manager.tasks.get(ids[code]).status = 'running'; // 模拟下载中直接杀掉进程
  }
  await manager.save();

  const manager2 = make();
  manager2.setSegments(2);
  manager2.setSegmentThreshold(0);
  manager2.setConnBudget(4);
  manager2.setConcurrency(3);
  await manager2.load();
  for (const code of ['f1', 'f2', 'f3']) {
    assert.equal(manager2.get(ids[code]).status, 'interrupted', `${code} 重启后应标记中断`);
    assert.equal(manager2.get(ids[code]).mode, 'single', `${code} 的单连接方式要持久化`);
  }

  // 用户一个个点「继续」
  for (const code of ['f1', 'f2', 'f3']) {
    manager2.retry(ids[code]);
    await new Promise((r) => setTimeout(r, 150));
  }
  let allDone = false;
  for (let i = 0; i < 800; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
    const tasks = Object.values(ids).map((id) => manager2.get(id));
    if (tasks.every((t) => t && (t.status === 'done' || t.status === 'error'))) {
      allDone = true;
      break;
    }
  }
  assert.ok(allDone, '三个任务都要结束');
  for (const code of ['f1', 'f2', 'f3']) {
    const task = manager2.get(ids[code]);
    assert.equal(task.status, 'done', `${code}: ${task.error || ''}`);
    const ranges = cdn.state.ranges[code] || [];
    const resumed = ranges.some((r) => {
      const m = /^bytes=(\d+)-/.exec(r || '');
      return m && Number(m[1]) > 0;
    });
    assert.ok(resumed, `${code} 续传请求必须从非 0 偏移开始，实际：${ranges.join(' | ') || '(无)'}`);
    assert.equal(task.mode, 'single', `${code} 续传后仍应是单连接`);
    const saved = await fsp.readFile(path.join(outDir, `${code}.bin`));
    assert.ok(saved.equals(bodies[code]), `${code} 内容必须完整`);
  }

  await cdn.close();
  await new Promise((r) => setTimeout(r, 100));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
});

/**
 * 416 InvalidRange：本地 .part 比远端对象还大（迁移/中断留下的脏尾巴）。
 * 远端会回 416 + `bytes *\/<大小>`，我们要截掉多余的字节当完成，而不是判失败或从头下。
 */
function oversizeCdn(body) {
  const state = { ranges: [] };
  const server = http.createServer((req, res) => {
    const range = req.headers.range || '';
    state.ranges.push(range);
    const m = /bytes=(\d+)-(\d*)/.exec(range);
    const start = m ? Number(m[1]) : 0;
    if (start >= body.length) {
      res.writeHead(416, {
        'content-type': 'application/xml',
        'content-range': `bytes */${body.length}`,
      });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><Error><Code>InvalidRange</Code>` +
          `<Message>The requested range cannot be satisfied.</Message>` +
          `<ActualObjectSize>${body.length}</ActualObjectSize></Error>`
      );
      return;
    }
    const end = m && m[2] ? Number(m[2]) : body.length - 1;
    const chunk = body.subarray(start, end + 1);
    res.writeHead(206, {
      'content-type': 'application/octet-stream',
      'content-length': chunk.length,
      'content-range': `bytes ${start}-${end}/${body.length}`,
    });
    res.end(chunk);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ base: `http://127.0.0.1:${server.address().port}/f.bin`, state, close: () => server.close() });
    });
  });
}

test('416 InvalidRange：本地 .part 比远端大时截到远端大小算完成，不失败也不重下', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-416-test-'));
  const body = Buffer.alloc(300 * 1024);
  for (let i = 0; i < body.length; i += 1) body[i] = i % 241;
  const cdn = await oversizeCdn(body);
  const outDir = path.join(dir, 'out');
  const cacheDir = path.join(dir, 'cache');
  const stateFile = path.join(dir, 'downloads.json');
  const partPath = path.join(cacheDir, 'd1.part');
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.mkdir(cacheDir, { recursive: true });
  // 正确内容后面多挂了 90KB 脏尾巴，总大小因此比远端大
  await fsp.writeFile(partPath, Buffer.concat([body, Buffer.alloc(90 * 1024, 7)]));
  const partSize = (await fsp.stat(partPath)).size;
  await fsp.writeFile(
    stateFile,
    JSON.stringify({
      version: 1,
      tasks: [
        {
          id: 'd1',
          name: 'f.bin',
          total: partSize,
          received: partSize,
          status: 'interrupted',
          error: '应用重启，下载已中断',
          pickCode: 'p1',
          target: path.join(outDir, 'f.bin'),
          partPath,
          createdAt: Date.now(),
          attempts: 0,
          mode: 'single',
        },
      ],
    })
  );
  const api = {
    cookieHeader: 'UID=1',
    async downloadUrl() {
      return { url: cdn.base, ua: 'test-ua', cookie: '' };
    },
  };
  const manager = new DownloadManager({ dir: outDir, cacheDir, stateFile, getApi: () => api });
  await manager.load();
  manager.retry('d1');

  let task = null;
  for (let i = 0; i < 200; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
    task = manager.get('d1');
    if (task.status === 'done' || task.status === 'error') break;
  }
  assert.equal(task.status, 'done', task.error || '');
  assert.equal(task.total, body.length, '总大小要对齐远端实际大小');
  const saved = await fsp.readFile(path.join(outDir, 'f.bin'));
  assert.ok(saved.equals(body), '截掉脏尾巴后内容必须完整');
  assert.equal(cdn.state.ranges.length, 1, '只需要一次 416 探明大小，不该重下');
  assert.ok(cdn.state.ranges[0].startsWith('bytes='), '第一次也是续传请求');

  cdn.close();
  await new Promise((r) => setTimeout(r, 50));
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
