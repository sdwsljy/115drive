'use strict';

/**
 * 快速转存（秒传）测试：拿源文件 SHA1 -> 在辅助账号按原路径建目录 ->
 * initupload 秒传（一个字节都不传）-> 认出新文件 id -> 建/迁移下载任务 -> 下完删副本。
 *
 * 115 的分享有审核、有 30 秒间隔，所以这条链路里**不存在**建分享、接收、轮询认领。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { TransferPipeline } = require('../lib/transfer');

function fakeAuxApi() {
  const files = new Map(); // cid -> [{ id, name, size, sha1, isDir }]
  const calls = { mkdir: [], remove: [], list: [] };
  let seq = 100;
  const api = {
    async listDir(cid) {
      calls.list.push(String(cid));
      return { files: [...(files.get(String(cid)) || [])] };
    },
    async mkdir(parentId, name) {
      calls.mkdir.push([String(parentId), name]);
      const id = `dir${seq++}`;
      const list = files.get(String(parentId)) || [];
      list.push({ id, name, isDir: true, size: 0, sha1: '' });
      files.set(String(parentId), list);
      files.set(id, files.get(id) || []);
      return { id, name };
    },
    async remove(ids) {
      calls.remove.push(...ids);
      // 真接口是把文件丢进回收站：这里从所在目录里删掉即可。
      for (const [cid, list] of files) {
        files.set(
          cid,
          list.filter((f) => !ids.includes(f.id))
        );
      }
      return true;
    },
    // 分享转存：收到分享后，把同名记录放进目标目录（115 的真实行为是生成一条新记录）。
    async shareReceive({ shareCode, cid, fileIds }) {
      calls.receive = calls.receive || [];
      calls.receive.push({ shareCode, cid, fileIds });
      const list = files.get(String(cid)) || [];
      const id = `f${seq++}`;
      list.push({ id, name: (calls.receivedName || 'A.mkv'), size: calls.receivedSize || 2048, sha1: calls.receivedSha1 || 'AB77', isDir: false, pickCode: `pc${id}` });
      files.set(String(cid), list);
      return { file_id: id };
    },
    async getFileInfo(fileId) {
      for (const list of files.values()) {
        const hit = list.find((f) => String(f.id) === String(fileId));
        if (hit) return [{ id: hit.id, name: hit.name, size: hit.size, sha1: hit.sha1, pickCode: hit.pickCode || `pc${hit.id}` }];
      }
      return [];
    },
  };
  return { api, calls, files };
}

function fakeUploader(aux, { ok = true, reason = '', silent = false } = {}) {
  const calls = [];
  return {
    calls,
    async rapidAdd({ fileName, fileSize, sha1, dirId }) {
      calls.push({ fileName, fileSize, sha1, dirId });
      if (!ok) return { ok: false, status: reason === 'sign_check' ? 7 : 1, reason };
      if (silent) {
        // 模拟「115 说秒传成功，但记录根本没落盘」。
        return { ok: true, status: 2, pickCode: `pc${calls.length}`, raw: { status: 2 } };
      }
      // 秒传命中：115 会在目标目录里凭空多出一条同名记录（id 是新生成的）。
      const list = aux.files.get(String(dirId)) || [];
      list.push({ id: `f${900 + calls.length}`, name: fileName, size: fileSize, sha1, isDir: false });
      aux.files.set(String(dirId), list);
      return { ok: true, status: 2, pickCode: `pc${calls.length}` };
    },
  };
}

function fakeMainApi({ sha1 = 'ABC123', size = 2048, paths = null } = {}) {
  return {
    async getFileInfo() {
      return [{ id: 'f1', sha1, size, pickCode: 'm1', paths: paths || [{ file_id: '0', name: '全部文件' }, { file_id: '1', name: '电影' }] }];
    },
  };
}

function fakeIndex({ sha1 = '', names = [], nodeName = '' } = {}) {
  return {
    node: () => ({
      id: 'f1',
      pid: 'p1',
      isDir: false,
      size: 2048,
      sha1,
      ...(nodeName ? { name: nodeName } : {}),
    }),
    pathOf: () => [{ id: '0', name: '全部文件' }, ...names.map((n, i) => ({ id: `p${i + 1}`, name: n }))],
  };
}

function fakeDownloads({ migrateFails = false, multiSource = true } = {}) {
  const added = [];
  const migrated = [];
  const tasks = new Map();
  const store = {
    added,
    migrated,
    tasks,
    // 并行下载开关：开着才把主账号那份也当一条来源。
    multiSource,
    // 用来模拟「建任务时就已结束」和「结束后回调丢了」两种情况。
    nextStatus: 'running',
    status: () => ({ dir: '/vol2/1000/下载' }),
    get(id) {
      return tasks.get(id) || null;
    },
    async add(job) {
      added.push({ ...job });
      const task = { id: `d${added.length}`, status: store.nextStatus };
      tasks.set(task.id, task);
      return task;
    },
    async migrate(id, opts) {
      // 手动转存时任务可能已经被删/已经下完，迁移会抛错；
      // 这时不能把这次转存扔掉，要退成「新建一个用辅助账号下载的任务」。
      if (migrateFails) throw new Error('任务不在队列里，没法迁移');
      migrated.push({ id, ...opts });
      const task = { id, status: 'queued', account: opts.accountId };
      tasks.set(task.id, task);
      return task;
    },
  };
  return store;
}

function makePipeline({ aux, downloads, uploader, index = null, main = fakeMainApi(), auxList = ['a9'], getUploader = null, policy = {} } = {}) {
  const shares = [];
  const cancelled = [];
  const accounts = {
    policy: { mode: 'auto', throttleMBps: 10, deleteAfterDownload: true, shareFallback: true, ...policy },
    api: (id) => (String(id) === 'main' ? { ...main, shareSend: async (ids) => { shares.push(ids); return { shareCode: 'sc1' }; }, shareCancel: async () => { cancelled.push('sc1'); } } : aux.api),
    route: () => ({ accountId: auxList[0] || 'main', viaTransfer: Boolean(auxList.length), reason: 'aux' }),
    auxList: () => auxList.map((id) => ({ id, enabled: true })),
    canUse: (id) => String(id) === 'a9',
    throttled: () => false,
  };
  return new TransferPipeline({
    accounts,
    downloads,
    index,
    getUploader: getUploader || (() => uploader),
    claimIntervalMs: 10,
    claimTimeoutMs: 300,
    onLog: () => {},
    onError: () => {},
  });
}

function waitFor(predicate, timeout = 2000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeout) return reject(new Error('等待超时'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test('秒传转存：按原路径建目录，不建分享，直接用辅助账号的 pickCode 建任务', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  const uploader = fakeUploader(aux);
  const index = fakeIndex({ sha1: 'abc123', names: ['电影', '2024'] });
  const pipeline = makePipeline({ aux, downloads, uploader, index });

  const info = pipeline.enqueue([{ fileId: 'f1', name: '沙丘2.mkv', size: 2048, targetDir: '/vol2/1000/下载' }], {
    accountId: 'a9',
    reason: '主账号限速',
  });
  assert.equal(info.accountId, 'a9');

  await waitFor(() => downloads.added.length === 1);

  // 镜像原路径：/电影/2024 —— 一级一级建，父 id 逐级传递。
  assert.deepEqual(aux.calls.mkdir[0], ['0', '电影']);
  assert.deepEqual(aux.calls.mkdir[1], ['dir100', '2024']);

  // 秒传用的是源文件 SHA1（索引里就有，不再回源）。
  assert.equal(uploader.calls.length, 1);
  assert.equal(uploader.calls[0].sha1, 'ABC123');
  assert.equal(uploader.calls[0].dirId, 'dir101');

  const job = downloads.added[0];
  assert.equal(job.accountId, 'a9');
  assert.equal(job.pickCode, 'pc1');
  assert.equal(job.dir, '/vol2/1000/下载');
  assert.equal(job.transferBatch, info.batchId);
  // 秒传后按 sha1 + 大小认出的新文件 id（不是主账号的 f1）。
  assert.equal(job.fileId, 'f901');
  // 多账号并行：主账号那条和辅助账号那条都要作为来源交给下载器，
  // 否则下载器只会用一条链接、单账号 2 条连接，突破不了单文件限速。
  assert.deepEqual(job.sources, [
    { accountId: 'main', pickCode: 'm1' },
    { accountId: 'a9', pickCode: 'pc1' },
  ]);

  const snap = pipeline.snapshot();
  assert.equal(snap.batches[0].state, 'downloading');
  assert.equal(snap.batches[0].mode, 'rapid');
  assert.equal(snap.batches[0].total, 1);
});

test('秒传未命中且关掉分享兜底：该文件标记失败，不建任务，交给主账号慢速下', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  const uploader = fakeUploader(aux, { ok: false, reason: 'not_deduped' });
  const pipeline = makePipeline({
    aux,
    downloads,
    uploader,
    index: fakeIndex({ sha1: 'deadbeef', names: ['电影'] }),
    policy: { shareFallback: false },
  });

  pipeline.enqueue([{ fileId: 'f1', name: 'A.mkv', size: 100 }], { accountId: 'a9' });
  await waitFor(() => pipeline.snapshot().batches[0].state === 'failed');

  assert.equal(downloads.added.length, 0, '没命中就不该建任务');
  assert.equal(aux.calls.receive, undefined, '兜底关了就不该转存');
  const item = pipeline.snapshot().batches[0].items[0];
  assert.equal(item.state, 'failed');
  assert.match(item.error, /秒传未命中/);
});

test('秒传未命中时用分享转存兜底：主账号建分享、辅助账号转存后照常建任务', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  const uploader = fakeUploader(aux, { ok: false, reason: 'not_deduped' });
  const pipeline = makePipeline({
    aux,
    downloads,
    uploader,
    index: fakeIndex({ sha1: 'aabbcc', names: ['电影'] }),
  });

  pipeline.enqueue([{ fileId: 'f1', name: 'A.mkv', size: 2048, targetDir: '/nas/电影' }], { accountId: 'a9' });
  await waitFor(() => downloads.added.length === 1);

  const job = downloads.added[0];
  assert.equal(job.accountId, 'a9');
  assert.equal(job.name, 'A.mkv');
  assert.equal(job.total, 2048);
  assert.ok(job.pickCode, '转存后要拿到辅助账号的 pickCode');
  assert.equal(aux.calls.receive[0].shareCode, 'sc1');
  assert.deepEqual(aux.calls.receive[0].fileIds, ['f1']);
  const item = pipeline.snapshot().batches[0].items[0];
  assert.equal(item.mode, 'share');
  assert.match(pipeline.snapshot().batches[0].items[0].name, /A\.mkv/);
});

test('秒传接口直接报 token invalid：不判失败，照样走分享转存兜底', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  // 真实场景：initupload 被 115 回 400 token invalid，rapidAdd 抛异常。
  const uploader = {
    async rapidAdd() {
      throw new Error('initupload rejected: token invalid (code 400) · uid=1 fileid=E9732286… size=2048 t=1');
    },
  };
  const pipeline = makePipeline({
    aux,
    downloads,
    uploader,
    index: fakeIndex({ sha1: 'aabbcc', names: ['电影'] }),
  });

  pipeline.enqueue([{ fileId: 'f1', name: 'A.mkv', size: 2048, targetDir: '/nas/电影' }], { accountId: 'a9' });
  await waitFor(() => downloads.added.length === 1);

  assert.equal(downloads.added[0].accountId, 'a9');
  assert.equal(aux.calls.receive[0].shareCode, 'sc1');
  assert.equal(pipeline.snapshot().batches[0].items[0].mode, 'share');
});

test('秒传说成功但目录里没出现文件：按失败处理，不建任务', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  const uploader = fakeUploader(aux, { silent: true });
  const pipeline = makePipeline({
    aux,
    downloads,
    uploader,
    index: fakeIndex({ sha1: 'aa11', names: ['电影'] }),
  });

  pipeline.enqueue([{ fileId: 'f1', name: 'A.mkv', size: 4096, targetDir: '/dl' }], { accountId: 'a9' });
  await waitFor(() => pipeline.snapshot().batches[0].state === 'failed');

  assert.equal(downloads.added.length, 0, '没落盘就不该建任务');
  const item = pipeline.snapshot().batches[0].items[0];
  assert.equal(item.state, 'failed');
  assert.match(item.error, /没出现这个文件/);
  assert.match(item.error, /status=2/);
});

test('秒传自检：token 被 115 拒绝时说清 uid 是否串号，并拿主账号做对照', async () => {
  const aux = fakeAuxApi();
  const uploader = fakeUploader(aux);
  // 用真实内容跑 initupload 被 400 拒（token invalid）——这才是真「token 坏了」。
  uploader.rapidAdd = async () => {
    throw new Error('initupload rejected: token invalid (code 400)');
  };
  // 辅助账号的 token 自检被 400 拒绝；主账号自检正常
  uploader.probeToken = async () => ({
    ok: false,
    stage: 'initupload',
    statuscode: 400,
    statusmsg: 'initupload rejected: token invalid (code 400)',
    userId: 222,
    cookieUid: '111',
    userkeyLength: 120,
  });
  const mainUploader = {
    probeToken: async () => ({ ok: true, stage: 'initupload', status: 1, userId: 111, cookieUid: '111', userkeyLength: 120 }),
  };
  const pipeline = makePipeline({
    aux,
    downloads: fakeDownloads(),
    uploader,
    getUploader: (id) => (id === 'main' ? mainUploader : uploader),
    index: fakeIndex({ sha1: 'dd44', names: ['电影'] }),
  });

  const result = await pipeline.diagnose('f1', { name: 'A.mkv', size: 2048 });
  assert.equal(result.ok, false);
  const steps = result.steps.map((s) => s.step);
  assert.ok(steps.includes('辅助账号 token 自检'), '要先跑 token 自检');
  assert.ok(steps.includes('主账号 token 自检（对照）'), '要有主账号对照');
  assert.match(result.error, /uid=222/);
  assert.match(result.error, /uid=111/);
  assert.match(result.error, /辅助账号这一侧/, '主账号正常时要指向辅助账号');
});

test('秒传自检：合成探针被拒但组合里认的就是默认写法时，不误判成「要改代码」', async () => {
  const aux = fakeAuxApi();
  const uploader = fakeUploader(aux);
  uploader.probeToken = async () => ({
    ok: false,
    statuscode: 400,
    statusmsg: 'initupload rejected: token invalid (code 400)',
    userId: 222,
    cookieUid: '222',
    userkeyLength: 40,
    synthetic: true,
  });
  uploader.serverSkewMs = async () => ({ skewMs: 300, serverDate: new Date().toUTCString() });
  uploader.probeTokenMatrix = async () => ({
    userId: 222,
    cookieUid: '222',
    userkeyLength: 40,
    results: [{ uid: 'uploadinfo.uid', clock: '秒', ok: true, status: 1 }],
  });
  const pipeline = makePipeline({
    aux,
    downloads: fakeDownloads(),
    uploader,
    index: fakeIndex({ sha1: 'ab77', names: ['电影'] }),
  });

  const result = await pipeline.diagnose('f1', { name: 'A.mkv', size: 2048 });
  const steps = result.steps.map((s) => s.step);
  assert.ok(steps.includes('token 写法'), '要说明 token 写法其实没问题');
  assert.equal(result.ok, true, '默认写法被 115 接受时，自检应继续走完后成功');
});

test('秒传自检：全部 token 写法都被拒且时间对得上时，指向 115 侧校验变化', async () => {
  const aux = fakeAuxApi();
  const uploader = fakeUploader(aux);
  // 真实内容跑 initupload 也被 115 拒（token invalid）——这时才该下「token 有问题」的结论。
  uploader.rapidAdd = async () => {
    throw new Error('initupload rejected: token invalid (code 400)');
  };
  uploader.probeToken = async () => ({ ok: false, statuscode: 400, userId: 222, cookieUid: '222', userkeyLength: 40 });
  uploader.serverSkewMs = async () => ({ skewMs: 1200, serverDate: new Date().toUTCString() });
  uploader.probeTokenMatrix = async () => ({
    userId: 222,
    cookieUid: '222',
    userkeyLength: 40,
    results: [
      { uid: 'uploadinfo.uid', clock: '毫秒', ok: false, message: 'initupload rejected: token invalid (code 400)' },
      { uid: 'uploadinfo.uid', clock: '秒', ok: false, message: 'initupload rejected: token invalid (code 400)' },
    ],
  });
  const mainUploader = {
    probeToken: async () => ({ ok: false, statuscode: 400, userId: 111, cookieUid: '111', userkeyLength: 40 }),
  };
  const pipeline = makePipeline({
    aux,
    downloads: fakeDownloads(),
    uploader,
    getUploader: (id) => (id === 'main' ? mainUploader : uploader),
    index: fakeIndex({ sha1: 'ee55', names: ['电影'] }),
  });

  const result = await pipeline.diagnose('f1', { name: 'A.mkv', size: 2048 });
  assert.equal(result.ok, false);
  const steps = result.steps.map((s) => s.step);
  assert.ok(steps.includes('与 115 对时'), '要检查时间偏差');
  assert.ok(steps.includes('token 组合试探'), '要把几种写法都试一遍');
  assert.ok(steps.includes('token 线索（合成探针仅供参考）'), '合成探针只留线索，不当结论');
  assert.match(result.error, /被 115 拒绝/);
  assert.match(result.error, /主账号自检同样失败|115 侧/);
});

test('秒传自检：只有「Cookie.UID + 秒」写法被接受时，明确说要改代码', async () => {
  const aux = fakeAuxApi();
  const uploader = fakeUploader(aux);
  uploader.probeToken = async () => ({ ok: false, statuscode: 400, userId: 222, cookieUid: '222_P1_1', userkeyLength: 40 });
  uploader.serverSkewMs = async () => ({ skewMs: 500, serverDate: new Date().toUTCString() });
  uploader.probeTokenMatrix = async () => ({
    userId: 222,
    cookieUid: '222_P1_1',
    userkeyLength: 40,
    results: [{ uid: 'Cookie.UID', clock: '秒', ok: true, status: 1 }],
  });
  const pipeline = makePipeline({
    aux,
    downloads: fakeDownloads(),
    uploader,
    getUploader: () => uploader,
    index: fakeIndex({ sha1: 'ff66', names: ['电影'] }),
  });

  const result = await pipeline.diagnose('f1', { name: 'A.mkv', size: 2048 });
  assert.equal(result.ok, false);
  assert.match(result.error, /Cookie\.UID \+ 秒/);
  assert.match(result.error, /要改代码/);
});

test('秒传自检：逐步返回取 SHA1、建目录、initupload、查文件的结果', async () => {
  const aux = fakeAuxApi();
  const uploader = fakeUploader(aux);
  const pipeline = makePipeline({
    aux,
    downloads: fakeDownloads(),
    uploader,
    index: fakeIndex({ sha1: 'bb22', names: ['电影', '2024'] }),
  });

  const result = await pipeline.diagnose('f1', { name: 'A.mkv', size: 2048 });
  assert.equal(result.ok, true);
  const steps = result.steps.map((s) => s.step);
  assert.deepEqual(steps, ['取源文件信息', '选辅助账号', '按原路径建目录', 'initupload 秒传', '在目标目录里查文件']);
  assert.equal(result.steps[3].detail.status, 2);
  assert.ok(result.fileId, '自检要给出认出来的文件 id');

  const silent = makePipeline({
    aux: fakeAuxApi(),
    downloads: fakeDownloads(),
    uploader: fakeUploader(fakeAuxApi(), { silent: true }),
    index: fakeIndex({ sha1: 'cc33', names: ['电影'] }),
  });
  const bad = await silent.diagnose('f1', { name: 'A.mkv', size: 2048 });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /目录里没出现/);
});

test('拿不到 SHA1 时不硬来：直接失败并说明原因', async () => {  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  const uploader = fakeUploader(aux);
  const pipeline = makePipeline({
    aux,
    downloads,
    uploader,
    index: fakeIndex({ sha1: '', names: [] }),
    main: fakeMainApi({ sha1: '', paths: [{ file_id: '0', name: '全部文件' }] }),
  });

  pipeline.enqueue([{ fileId: 'f1', name: 'A.mkv', size: 100 }], { accountId: 'a9' });
  await waitFor(() => pipeline.snapshot().batches[0].state === 'failed');
  assert.equal(uploader.calls.length, 0);
  assert.match(pipeline.snapshot().batches[0].items[0].error, /SHA1/);
});

test('下载完成后删掉辅助账号里的副本（每个任务各自完成各自清）', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  const uploader = fakeUploader(aux);
  const pipeline = makePipeline({
    aux,
    downloads,
    uploader,
    index: fakeIndex({ sha1: 'a1b2c3', names: ['剧集'] }),
  });

  const info = pipeline.enqueue(
    [
      { fileId: 'f1', name: 'A.mkv', size: 100, targetDir: '/dl' },
      { fileId: 'f2', name: 'B.mkv', size: 100, targetDir: '/dl' },
    ],
    { accountId: 'a9' }
  );
  await waitFor(() => downloads.added.length === 2);

  await pipeline.onTaskDone({ id: 'd1', status: 'done' });
  assert.equal(aux.calls.remove.length, 1, '第一个下完就删它自己的副本');

  await pipeline.onTaskDone({ id: 'd2', status: 'done' });
  assert.equal(aux.calls.remove.length, 2);
  const snap = pipeline.snapshot();
  assert.equal(snap.batches.find((b) => b.id === info.batchId).state, 'done');
});

test('下载失败时保留副本（重试还要用辅助账号的 pickCode 续传）', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  const uploader = fakeUploader(aux);
  const pipeline = makePipeline({
    aux,
    downloads,
    uploader,
    index: fakeIndex({ sha1: 'ff00', names: [] }),
  });

  pipeline.enqueue([{ fileId: 'f1', name: 'A.mkv', size: 100, targetDir: '/dl' }], { accountId: 'a9' });
  await waitFor(() => downloads.added.length === 1);
  await pipeline.onTaskDone({ id: 'd1', status: 'error', error: 'CDN 403' });

  assert.equal(aux.calls.remove.length, 0, '失败不删副本');
  const item = pipeline.snapshot().batches[0].items[0];
  assert.equal(item.state, 'failed');
  assert.match(item.error, /CDN 403/);
});

test('限速迁移：秒传成功后改道已有任务，不新建下载任务', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  const uploader = fakeUploader(aux);
  const pipeline = makePipeline({
    aux,
    downloads,
    uploader,
    index: fakeIndex({ sha1: 'beef01', names: ['电影', '2024'] }),
  });

  pipeline.enqueue(
    [
      {
        fileId: 'f1',
        pickCode: 'pc-old',
        name: '沙丘2.mkv',
        size: 2048,
        targetDir: '/vol2/1000/下载',
        migrateTaskId: 'd-slow',
      },
    ],
    { accountId: 'a9', reason: '下载速度低于阈值' }
  );

  await waitFor(() => downloads.migrated.length === 1);
  assert.equal(downloads.added.length, 0, '迁移不该新建任务');
  assert.equal(downloads.migrated[0].id, 'd-slow');
  assert.equal(downloads.migrated[0].accountId, 'a9');
  assert.equal(downloads.migrated[0].pickCode, 'pc1', '换用辅助账号的 pickCode');
  assert.ok(downloads.migrated[0].transferBatch);
});

test('没有辅助账号时 enqueue 直接报错（下载器会回退主账号慢速）', () => {
  const pipeline = makePipeline({ aux: fakeAuxApi(), downloads: fakeDownloads(), uploader: fakeUploader(fakeAuxApi()), auxList: [] });
  assert.throws(() => pipeline.enqueue([{ fileId: 'f1', name: 'x', size: 1 }]), /辅助账号/);
});

test('限速检测：同一个任务连续两个窗口低于阈值才迁移', () => {
  const aux = fakeAuxApi();
  const pipeline = makePipeline({ aux, downloads: fakeDownloads(), uploader: fakeUploader(aux) });
  const asked = [];
  pipeline.requestMigration = (task) => asked.push(task.id);

  const now = Date.now();
  const task = {
    id: 'd1',
    name: 'slow.mkv',
    status: 'running',
    account: 'main',
    pickCode: 'pc1',
    fileId: 'f1',
    total: 10 * 1024 * 1024,
    received: 1024,
    speed: 2 * 1024 * 1024, // 2MB/s < 10MB/s
    createdAt: now - 5 * 60 * 1000,
  };

  pipeline.watchSpeeds([task]); // 第一次只记基线，不算样本
  assert.equal(asked.length, 0);

  task.received += 300 * 1024;
  pipeline.lowSamples.set('d1', { count: 1, at: Date.now() - 50 * 1000 });
  task.received += 300 * 1024;
  pipeline.watchSpeeds([task]);
  assert.deepEqual(asked, ['d1']);

  // 已经在迁移的任务不再重复触发。
  pipeline.migrating.set('d1', { at: Date.now() });
  pipeline.lowSamples.set('d1', { count: 1, at: Date.now() - 50 * 1000 });
  task.received += 300 * 1024;
  pipeline.watchSpeeds([task]);
  assert.deepEqual(asked, ['d1']);

  // 速度恢复后计数清零。
  pipeline.migrating.delete('d1');
  task.received += 400 * 1024 * 1024;
  pipeline.watchSpeeds([task]);
  assert.equal(pipeline.lowSamples.has('d1'), false);
});

test('限速检测：排队中 / 完全没有速度的任务不算被限速，不该转存', () => {
  const aux = fakeAuxApi();
  const pipeline = makePipeline({ aux, downloads: fakeDownloads(), uploader: fakeUploader(aux) });
  const asked = [];
  pipeline.requestMigration = (task) => asked.push(task.id);

  const now = Date.now();
  // 排队等并发位：状态还是 running，但 received 一直不动、speed 为 0。
  const queued = {
    id: 'd1',
    name: 'waiting.mkv',
    status: 'running',
    account: 'main',
    pickCode: 'pc1',
    fileId: 'f1',
    total: 10 * 1024 * 1024,
    received: 3 * 1024 * 1024,
    speed: 0,
    createdAt: now - 10 * 60 * 1000,
  };

  for (let i = 0; i < 6; i += 1) {
    pipeline.flow.set('d1', { received: queued.received, at: Date.now() - 60 * 1000 });
    pipeline.lowSamples.set('d1', { count: 5, at: Date.now() - 50 * 1000 });
    pipeline.watchSpeeds([queued]);
  }
  assert.deepEqual(asked, [], '没在传字节就不该触发转存');

  // 真的在传、但很慢：这才会被判定为限速。
  const slow = { ...queued, received: queued.received + 1024 * 1024 };
  pipeline.flow.set('d1', { received: queued.received, at: Date.now() - 60 * 1000 });
  pipeline.lowSamples.set('d1', { count: 1, at: Date.now() - 50 * 1000 });
  pipeline.watchSpeeds([slow]);
  assert.deepEqual(asked, ['d1']);
});

test('转存中不会一直挂着：建任务时任务就已结束，立刻收敛成 done', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  downloads.nextStatus = 'done';
  const uploader = fakeUploader(aux);
  const index = fakeIndex({ sha1: 'abc123', names: ['电影'] });
  const pipeline = makePipeline({ aux, downloads, uploader, index });

  await pipeline.enqueue([{ fileId: 'f1', name: 'A.mkv', size: 10 * 1024 * 1024, targetDir: '/vol2/1000/下载' }]);
  await waitFor(() => pipeline.snapshot().batches[0].state === 'done');

  const batch = pipeline.snapshot().batches[0];
  assert.equal(batch.state, 'done', '批次要收尾，不能停在 running');
  assert.equal(batch.items[0].state, 'done');
  assert.equal(downloads.added.length, 1);
});

test('转存中不会一直挂着：回调丢了也能靠快照对账收尾', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  const uploader = fakeUploader(aux);
  const index = fakeIndex({ sha1: 'abc123', names: ['电影'] });
  const pipeline = makePipeline({ aux, downloads, uploader, index });

  await pipeline.enqueue([{ fileId: 'f1', name: 'A.mkv', size: 10 * 1024 * 1024, targetDir: '/vol2/1000/下载' }]);
  await waitFor(() => pipeline.snapshot().batches[0].items[0].state === 'downloading');

  // 模拟「下载早就完成了，但 onTaskDone 没被调到」
  const task = downloads.tasks.get('d1');
  task.status = 'done';
  const batch = pipeline.snapshot().batches[0];
  assert.equal(batch.items[0].state, 'done', '对账要把 downloading 收敛成 done');
  assert.equal(batch.state, 'done');
});

test('转存中不会一直挂着：下载任务失败时批次也收尾并写明原因', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  const uploader = fakeUploader(aux);
  const index = fakeIndex({ sha1: 'abc123', names: ['电影'] });
  const pipeline = makePipeline({ aux, downloads, uploader, index });

  await pipeline.enqueue([{ fileId: 'f1', name: 'A.mkv', size: 10 * 1024 * 1024, targetDir: '/vol2/1000/下载' }]);
  await waitFor(() => pipeline.snapshot().batches[0].items[0].state === 'downloading');

  const task = downloads.tasks.get('d1');
  task.status = 'error';
  task.error = 'HTTP 416 InvalidRange';
  const batch = pipeline.snapshot().batches[0];
  assert.equal(batch.items[0].state, 'failed');
  assert.match(batch.items[0].error, /416/);
  assert.equal(batch.state, 'failed');
});

test('落盘名字跟主账号网盘不一致时以主账号为准：115 的「(1)」不会带到本地', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  const uploader = fakeUploader(aux);
  // 索引里是主账号的名字（没有 (1)），转存条目却带着 115 给副本加的 (1)。
  const index = fakeIndex({ sha1: 'abc123', names: ['电影'], nodeName: '沙丘2.mkv' });
  const pipeline = makePipeline({ aux, downloads, uploader, index });

  await pipeline.enqueue([
    { fileId: 'f1', name: '沙丘2 (1).mkv', size: 10 * 1024 * 1024, targetDir: '/vol2/1000/下载' },
  ]);
  await waitFor(() => downloads.added.length === 1);

  assert.equal(downloads.added[0].name, '沙丘2.mkv', '必须用主账号网盘里的名字');
});

test('主账号网盘里的名字本来就带「(1)」时，原样保留，不清洗', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  const uploader = fakeUploader(aux);
  const index = fakeIndex({ sha1: 'abc123', names: ['电影'], nodeName: '沙丘2 (1).mkv' });
  const pipeline = makePipeline({ aux, downloads, uploader, index });

  await pipeline.enqueue([
    { fileId: 'f1', name: '沙丘2 (1).mkv', size: 10 * 1024 * 1024, targetDir: '/vol2/1000/下载' },
  ]);
  await waitFor(() => downloads.added.length === 1);

  assert.equal(downloads.added[0].name, '沙丘2 (1).mkv', '主账号自己带 (1) 就不能动');
});

test('交出下载任务后批次进入「下载中」，不再挂「转存中」；任务下完自动收尾', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  const uploader = fakeUploader(aux);
  const index = fakeIndex({ sha1: 'abc123', names: ['电影'] });
  const pipeline = makePipeline({ aux, downloads, uploader, index });

  await pipeline.enqueue([{ fileId: 'f1', name: 'A.mkv', size: 10 * 1024 * 1024, targetDir: '/vol2/1000/下载' }]);
  await waitFor(() => downloads.added.length === 1);

  const started = pipeline.snapshot().batches[0];
  assert.equal(started.state, 'downloading', '已经交给下载队列的批次不该再算「转存中」');
  assert.deepEqual(started.items.map((i) => i.state), ['downloading']);

  downloads.get('d1').status = 'done';
  await waitFor(() => pipeline.snapshot().batches[0].state === 'done');
  const finished = pipeline.snapshot().batches[0];
  assert.equal(finished.state, 'done');
  assert.equal(finished.items[0].state, 'done');
});

test('重启后遗留的「下载中」批次也会被对账收尾，不会一直挂在转存中', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads();
  const uploader = fakeUploader(aux);
  const index = fakeIndex({ sha1: 'abc123', names: ['电影'] });
  const pipeline = makePipeline({ aux, downloads, uploader, index });

  // 模拟重启前留下的批次：任务已经建好、状态是 downloading，但结束回调丢了。
  downloads.tasks.set('d-old', { id: 'd-old', status: 'done' });
  pipeline.batches = [
    {
      id: 'b-old',
      accountId: 'a9',
      reason: '手动转存',
      mode: 'rapid',
      state: 'downloading',
      createdAt: Date.now() - 60000,
      items: [
        { fileId: 'f1', name: 'A.mkv', size: 10, targetDir: '/vol2/1000/下载', state: 'downloading', taskId: 'd-old' },
      ],
    },
  ];

  const snap = pipeline.snapshot();
  assert.equal(snap.batches[0].state, 'done', '下载任务已完成，批次必须收尾');
  assert.equal(snap.batches[0].items[0].state, 'done');
});

test('手动转存：迁移下载任务失败时退成新建任务，转存不会白做', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads({ migrateFails: true });
  const uploader = fakeUploader(aux);
  const index = fakeIndex({ sha1: 'abc123', names: ['电影'] });
  const pipeline = makePipeline({ aux, downloads, uploader, index });

  pipeline.enqueue(
    [{ fileId: 'f1', pickCode: 'm1', name: 'A.mkv', size: 2048, targetDir: '/vol2/1000/下载', migrateTaskId: 'd-gone' }],
    { accountId: 'a9', reason: '手动转存' }
  );

  await waitFor(() => downloads.added.length === 1);
  assert.equal(downloads.migrated.length, 0, '迁移失败，不该记成成功');
  assert.equal(downloads.added[0].accountId, 'a9', '退成新建任务时要用辅助账号下载');
  assert.equal(downloads.added[0].pickCode, 'pc1', '用辅助账号副本的下载码');
  assert.equal(downloads.added[0].sources.length, 2, '主账号 + 辅助账号两条来源，才能并行加速');
});

test('并行下载关着时（默认）：只建一条辅助账号来源，整条走辅助账号', async () => {
  const aux = fakeAuxApi();
  const downloads = fakeDownloads({ multiSource: false });
  const uploader = fakeUploader(aux);
  const index = fakeIndex({ sha1: 'abc123', names: ['电影'] });
  const pipeline = makePipeline({ aux, downloads, uploader, index });

  pipeline.enqueue(
    [{ fileId: 'f1', pickCode: 'm1', name: 'A.mkv', size: 2048, targetDir: '/vol2/1000/下载' }],
    { accountId: 'a9', reason: '手动转存' }
  );

  await waitFor(() => downloads.added.length === 1);
  const job = downloads.added[0];
  assert.equal(job.accountId, 'a9');
  assert.equal(job.sources.length, 1, '并行关着时不能把限速的主账号也拉进来');
  assert.equal(job.sources[0].accountId, 'a9');
  assert.equal(job.sources[0].pickCode, 'pc1');
});
