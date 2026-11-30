'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { TransferStats, dayKey } = require('../lib/stats');

async function tempDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-stats-'));
}

test('统计：累加下载与上传字节，今日和累计分开记', async () => {
  const dir = await tempDir();
  const stats = new TransferStats({ file: path.join(dir, 'stats.json') });
  await stats.load();

  stats.add('download', 1024 * 1024 * 1024);
  stats.add('download', 512 * 1024 * 1024);
  stats.add('upload', 256 * 1024 * 1024);

  const snap = stats.snapshot();
  assert.equal(snap.download.today, 1536 * 1024 * 1024);
  assert.equal(snap.download.total, 1536 * 1024 * 1024);
  assert.equal(snap.upload.today, 256 * 1024 * 1024);
  assert.equal(snap.upload.total, 256 * 1024 * 1024);
  stats.stop();
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('统计：跨天只清零今日，累计保留', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'stats.json');
  await fsp.writeFile(
    file,
    JSON.stringify({ day: '2000-01-01', download: { today: 5, total: 5 }, upload: { today: 3, total: 3 } }),
  );

  const stats = new TransferStats({ file });
  await stats.load();
  const snap = stats.snapshot();
  assert.equal(snap.day, dayKey());
  assert.equal(snap.download.today, 0);
  assert.equal(snap.download.total, 5);
  assert.equal(snap.upload.today, 0);
  assert.equal(snap.upload.total, 3);
  stats.stop();
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('统计：写入后能原样读回', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'stats.json');
  const stats = new TransferStats({ file });
  await stats.load();
  stats.add('download', 700);
  stats.add('upload', 300);
  stats.stop();
  await stats.save();

  const again = new TransferStats({ file });
  await again.load();
  const snap = again.snapshot();
  assert.equal(snap.download.total, 700);
  assert.equal(snap.upload.total, 300);
  again.stop();
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('统计：非法或 0 字节不计入', async () => {
  const dir = await tempDir();
  const stats = new TransferStats({ file: path.join(dir, 'stats.json') });
  await stats.load();
  stats.add('download', 0);
  stats.add('download', -100);
  stats.add('download', 'abc');
  const snap = stats.snapshot();
  assert.equal(snap.download.today, 0);
  assert.equal(snap.download.total, 0);
  stats.stop();
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
