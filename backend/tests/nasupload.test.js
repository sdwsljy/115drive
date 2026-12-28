'use strict';

// 3.1.0 NAS 本机文件上传：白名单、浏览、任务进度与失败处理。
const { test } = require('node:test');
const assert = require('node:assert');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { createNasUploadManager } = require('../lib/nasupload');

async function tempRoot(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'nas-upload-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }).catch(() => {}));
  await fsp.mkdir(path.join(root, '电影'), { recursive: true });
  await fsp.writeFile(path.join(root, '电影', 'a.mkv'), Buffer.alloc(2048, 1));
  await fsp.writeFile(path.join(root, 'b.txt'), 'hello');
  await fsp.writeFile(path.join(root, '.hidden'), 'secret');
  return root;
}

test('NAS 上传：浏览只返回授权目录内的普通目录与文件', async (t) => {
  const root = await tempRoot(t);
  const manager = createNasUploadManager({ getRoots: () => [root] });
  const listing = await manager.browse(root);
  assert.equal(listing.path, root);
  assert.equal(listing.parent, null);
  assert.deepEqual(listing.dirs.map((d) => d.name), ['电影']);
  assert.deepEqual(listing.files.map((f) => f.name).sort(), ['b.txt']);
  assert.equal(listing.files[0].size, 5);
  assert.equal(listing.roots[0], root);

  const child = await manager.browse(path.join(root, '电影'));
  assert.equal(child.parent, root);
  assert.deepEqual(child.files.map((f) => f.name), ['a.mkv']);
  await assert.rejects(() => manager.browse(path.join(os.tmpdir(), 'definitely-outside-115drive')), /授权|OUT_OF_SCOPE|ENOENT/);
});

test('NAS 上传：路径白名单拒绝越界、目录、空文件与空列表', async (t) => {
  const root = await tempRoot(t);
  const manager = createNasUploadManager({ getRoots: () => [root] });
  await assert.rejects(() => manager.resolvePaths([]), /请选择要上传/);
  await assert.rejects(() => manager.resolvePaths([path.join(os.tmpdir(), 'outside.mkv')]), /授权/);
  await assert.rejects(() => manager.resolvePaths([path.join(root, '电影')]), /只能上传 NAS 文件/);
  await fsp.writeFile(path.join(root, 'empty.mkv'), '');
  await assert.rejects(() => manager.resolvePaths([path.join(root, 'empty.mkv')]), /空文件/);
  const list = await manager.resolvePaths([path.join(root, '电影', 'a.mkv'), path.join(root, '电影', 'a.mkv'), path.join(root, 'b.txt')]);
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((f) => f.name).sort(), ['a.mkv', 'b.txt']);
});

test('NAS 上传：异步任务上传成功、刷新索引并广播；失败任务记录错误', async (t) => {
  const root = await tempRoot(t);
  const uploaded = [];
  const refreshed = [];
  const broadcast = [];
  const uploader = {
    async uploadFile({ path: filePath, dirId, name, onProgress }) {
      uploaded.push({ name, dirId });
      if (name === 'fail.mkv') throw new Error('模拟上传失败');
      onProgress && onProgress(40);
      onProgress && onProgress(100);
      return { fileId: 'file-1', rapid: true };
    },
  };
  const manager = createNasUploadManager({
    getRoots: () => [root],
    getUploader: () => uploader,
    getIndex: () => ({ refreshDir: async (cid) => { refreshed.push(String(cid)); } }),
    getSlots: () => ({ acquire: async () => () => {} }),
    onUploaded: (info) => broadcast.push(info),
  });
  await fsp.writeFile(path.join(root, 'fail.mkv'), 'x');

  const jobs = await manager.createJobs({ paths: [path.join(root, '电影', 'a.mkv'), path.join(root, 'fail.mkv')], dirId: '42' });
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every((job) => job.dirId === '42'));
  await new Promise((resolve) => setTimeout(resolve, 120));
  const ok = manager.getJob(jobs[0].id);
  const bad = manager.getJob(jobs[1].id);
  assert.equal(ok.status, 'done');
  assert.equal(ok.progress, 100);
  assert.equal(ok.rapid, true);
  assert.equal(ok.fileId, 'file-1');
  assert.equal(bad.status, 'failed');
  assert.match(bad.error, /模拟上传失败/);
  assert.equal(refreshed[0], '42');
  assert.equal(broadcast[0].fileId, 'file-1');
  assert.equal(manager.getJob('missing'), null);
});
