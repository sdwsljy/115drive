'use strict';

// 流量统计：重启后必须还在（0.9.x 的老 bug 是启动没 load，下一次落盘把累计写成 0）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { TransferStats, dayKey } = require('../lib/stats');

function tmpDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), '115stats-'));
}

test('统计：重启后今日与累计都还在', async () => {
  const dir = await tmpDir();
  const file = path.join(dir, 'stats.json');
  const first = new TransferStats({ file });
  await first.load();
  first.add('download', 1000);
  first.add('upload', 500);
  await first.save();

  const second = new TransferStats({ file });
  await second.load();
  assert.equal(second.snapshot().download.today, 1000);
  assert.equal(second.snapshot().download.total, 1000);
  assert.equal(second.snapshot().upload.total, 500);
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('统计：内存被清零也不会覆盖磁盘上的历史累计', async () => {
  const dir = await tmpDir();
  const file = path.join(dir, 'stats.json');
  const seeded = new TransferStats({ file });
  await seeded.load();
  seeded.add('download', 5000);
  await seeded.save();

  // 模拟「启动忘了 load」：新实例内存是 0，直接加一点再落盘。
  const withoutLoad = new TransferStats({ file });
  withoutLoad.add('download', 100);
  await withoutLoad.save();

  const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
  assert.equal(raw.download.total, 5100, '累计应该保留 5000 再加 100');
  assert.equal(raw.download.today, 5100);
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('统计：跨天只清今日，累计保留', async () => {
  const dir = await tmpDir();
  const file = path.join(dir, 'stats.json');
  const old = new Date();
  old.setDate(old.getDate() - 1);
  await fsp.writeFile(
    file,
    JSON.stringify({ day: dayKey(old), download: { today: 900, total: 900 }, upload: { today: 0, total: 0 } }),
  );

  const stats = new TransferStats({ file });
  await stats.load();
  assert.equal(stats.snapshot().download.today, 0);
  assert.equal(stats.snapshot().download.total, 900);
  assert.equal(stats.snapshot().day, dayKey());
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('统计：主文件丢了会退回 .bak', async () => {
  const dir = await tmpDir();
  const file = path.join(dir, 'stats.json');
  const stats = new TransferStats({ file });
  await stats.load();
  stats.add('download', 700);
  await stats.save();
  await stats.save(); // 第二次 save 才会留下 .bak

  await fsp.rm(file);
  const restored = new TransferStats({ file });
  await restored.load();
  assert.equal(restored.snapshot().download.total, 700);
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
