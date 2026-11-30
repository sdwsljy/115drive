'use strict';

/**
 * STRM 自动同步单测：
 * - 增量/全量时间点计算与夹取
 * - 全量同步会认领磁盘上已有的 strm，并把网盘已删除的条目清理掉
 * - 增量同步不会碰清单之外的 strm
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { StrmLibrary, strmContent } = require('../lib/strm');

async function tmpDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix || 'strm-sched-'));
}

function makeSettings(dir, extra = {}) {
  return {
    dir,
    baseUrl: 'http://nas/app/115drive',
    mode: 'proxy',
    concurrency: 3,
    minSizeMB: 0,
    extensions: [],
    excludes: [],
    cids: [],
    secret: 'k',
    enabled: true,
    intervalMinutes: 30,
    fullIntervalHours: 24,
    ...extra,
  };
}

function makeLib({ files, settings, stateFile }) {
  const index = {
    ready: true,
    collectFiles: () => files,
    node: (id) => files.find((f) => String(f.id) === String(id)) || null,
  };
  return new StrmLibrary({
    stateFile,
    index,
    getSettings: () => settings,
    onError: (err) => {
      throw err;
    },
  });
}

function video(id, name, parents, extra = {}) {
  return {
    id: String(id),
    name,
    isDir: false,
    size: extra.size || 800 * 1024 * 1024,
    updatedAt: extra.updatedAt || Date.now(),
    segments: parents,
  };
}

test('计划：默认 30 分钟增量 / 24 小时全量，nextRunAt 取更近的一个', () => {
  const lib = makeLib({ files: [], settings: makeSettings('/tmp/x'), stateFile: path.join(os.tmpdir(), `s-${Date.now()}.json`) });
  const now = Date.now();
  const status = lib.scheduleStatus(now);
  assert.equal(status.enabled, true);
  assert.equal(status.intervalMinutes, 30);
  assert.equal(status.fullIntervalHours, 24);
  assert.equal(status.nextRunAt, status.nextIncrementalAt);
  assert.ok(status.nextIncrementalAt - now >= 29 * 60 * 1000);
  assert.ok(status.nextFullAt - now >= 23 * 60 * 60 * 1000);
  lib.stopScheduler();
});

test('计划：间隔被夹到合理范围，关闭后不排定时器', () => {
  const lib = makeLib({ files: [], settings: makeSettings('/tmp/y'), stateFile: path.join(os.tmpdir(), `s-${Date.now()}.json`) });
  const status = lib.setSchedule({ enabled: false, intervalMinutes: 1, fullIntervalHours: 999 });
  assert.equal(status.enabled, false);
  assert.equal(status.intervalMinutes, 5);
  assert.equal(status.fullIntervalHours, 168);
  assert.equal(lib.schedTimer, null);
  lib.stopScheduler();
});

test('全量同步：认领已有 strm，清掉网盘已删除的文件', async () => {
  const dir = await tmpDir();
  const settings = makeSettings(dir);
  const files = [video('101', '保留.mkv', ['全部文件', '电影'], { updatedAt: 1700000000 })];
  const lib = makeLib({ files, settings, stateFile: path.join(dir, 'state.json') });

  // 先正常生成一次
  await lib.scan({ mode: 'incremental', baseUrl: settings.baseUrl });
  assert.ok(await fs.stat(path.join(dir, '电影', '保留.strm')));

  // 手动造一个"网盘里已经删掉但 strm 还在"的残留文件
  const stale = path.join(dir, '电影', '已删除.strm');
  await fs.writeFile(stale, strmContent(settings.baseUrl, '999', settings.secret), 'utf8');

  // 全量：先认领（999 会被认领），再算差异 → 999 不在索引里，应该被删除
  await lib.scan({ mode: 'full', baseUrl: settings.baseUrl });
  await assert.rejects(() => fs.stat(stale), '网盘已删除的文件对应的 strm 必须被清掉');
  assert.ok(await fs.stat(path.join(dir, '电影', '保留.strm')), '仍在网盘里的文件不能被误删');
  assert.equal(lib.entries.has('999'), false);
  assert.equal(lib.entries.has('101'), true);
  assert.ok(lib.lastFullAt > 0, '全量执行后要记录 lastFullAt');
});

test('全量同步：认领后没变化的文件不会重写', async () => {
  const dir = await tmpDir();
  const settings = makeSettings(dir);
  const files = [video('201', '片子.mkv', ['全部文件', '剧集'], { updatedAt: 1700000000 })];
  const lib = makeLib({ files, settings, stateFile: path.join(dir, 'state.json') });
  await lib.scan({ mode: 'full', baseUrl: settings.baseUrl });
  const target = path.join(dir, '剧集', '片子.strm');
  const before = (await fs.stat(target)).mtimeMs;
  const plan = lib.plan();
  assert.equal(plan.unchanged.length, 1, '认领时应带上云端 updatedAt，才能判断“没变化”');
  assert.equal(plan.created.length + plan.updated.length + plan.removed.length, 0);
  assert.equal((await fs.stat(target)).mtimeMs, before);
});

test('增量同步：不会删除清单之外的 strm（别人的文件不碰）', async () => {
  const dir = await tmpDir();
  const settings = makeSettings(dir);
  const files = [video('301', '我的.mkv', ['全部文件'])];
  const lib = makeLib({ files, settings, stateFile: path.join(dir, 'state.json') });
  await lib.scan({ mode: 'incremental', baseUrl: settings.baseUrl });

  const foreign = path.join(dir, '别人的.strm');
  await fs.writeFile(foreign, 'http://other.example/stream/1\n', 'utf8');
  await lib.scan({ mode: 'incremental', baseUrl: settings.baseUrl });
  assert.ok(await fs.stat(foreign), '增量同步不应动不属于自己的文件');
});
