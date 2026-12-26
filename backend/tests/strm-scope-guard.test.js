'use strict';

/**
 * 2.5.3 P0 回归：STRM 范围解析失败/未展开/索引未就绪时不能当成空范围，
 * 不能生成 removed 计划，更不能删除已有 .strm 或清空输出目录。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { DriveIndex } = require('../lib/index');
const { StrmLibrary } = require('../lib/strm');

function tree() {
  return {
    0: [
      { id: '11', name: '电视剧', isDir: true, updatedAt: 100 },
      { id: '12', name: '电影', isDir: true, updatedAt: 100 },
      { id: '14', name: '空目录', isDir: true, updatedAt: 100 },
    ],
    11: [{ id: '21', name: 'tv.mkv', isDir: false, size: 100, updatedAt: 200 }],
    12: [
      { id: '31', name: 'movie.mkv', isDir: false, size: 100, updatedAt: 200 },
      { id: '13', name: '子目录', isDir: true, updatedAt: 100 },
    ],
    13: [{ id: '32', name: 'nested.mp4', isDir: false, size: 100, updatedAt: 200 }],
  };
}

function fakeApi(data) {
  return {
    async listDir(cid) {
      const all = data[String(cid)] || [];
      return { cid: String(cid), total: all.length, files: all };
    },
  };
}

async function makeIndex({ maxDepth = 20 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strm-scope-idx-'));
  const data = tree();
  const index = new DriveIndex({ dir, getApi: () => fakeApi(data), onError: () => {} });
  index.maxDepth = maxDepth;
  index.bindAccount({ UID: '900' });
  await index.scan({ start: '0' });
  while (index.state === 'scanning') await new Promise((r) => setTimeout(r, 5));
  return { dir, index };
}

test('resolveScope：多根/空目录/失效目录/未展开目录的判定', async () => {
  const { dir, index } = await makeIndex();
  try {
    const ok = index.resolveScope(['11', '12']);
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.roots, ['11', '12']);

    // 已完整展开的空文件夹是合法范围，不能因为 children 里没有 key 就被当成失效。
    const empty = index.resolveScope(['14']);
    assert.equal(empty.ok, true);
    assert.deepEqual(index.collectFiles({ cids: ['14'] }), []);

    const missing = index.resolveScope(['999']);
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'SCOPE_INVALID');

    index.expanded.delete('13');
    const deep = index.resolveScope(['12']);
    assert.equal(deep.ok, false);
    assert.equal(deep.code, 'SCOPE_UNEXPANDED');
    assert.match(deep.message, /未完整展开/);
    index.expanded.add('13');

    index.state = 'scanning';
    const scanning = index.resolveScope(['11']);
    assert.equal(scanning.ok, false);
    assert.equal(scanning.code, 'INDEX_NOT_READY');
  } finally {
    index.state = 'idle';
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveScope：maxDepth 截断出的未展开目录，以及 all 模式存在未展开目录时都拒绝', async () => {
  const { dir, index } = await makeIndex({ maxDepth: 1 });
  try {
    // maxDepth=1：根目录直接子目录（11/12/14）存在但未展开。
    assert.equal(index.resolveScope(['11']).code, 'SCOPE_UNEXPANDED');
    assert.equal(index.resolveScope(['12']).code, 'SCOPE_UNEXPANDED');
    assert.equal(index.resolveScope([]).code, 'SCOPE_UNEXPANDED');
    assert.equal(index.resolveScope([]).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeScopeCids：父子同时选中只保留父级、去重并稳定排序', async () => {
  const { dir, index } = await makeIndex();
  try {
    // 13 是 12 的子目录：同时选中时保留父级 12；无效 cid 不在这里静默丢弃。
    assert.deepEqual(index.normalizeScopeCids(['13', '12', '11', '999', '11']), ['11', '12', '999']);
    assert.deepEqual(index.normalizeScopeCids(['12', '13']), ['12']);
    assert.deepEqual(index.normalizeScopeCids(['13']), ['13']);
    assert.deepEqual(index.normalizeScopeCids([]), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('STRM P0：已生成文件后范围失效/未展开/索引扫描中，plan/scan 均中止且不删除文件', async () => {
  const { dir: indexDir, index } = await makeIndex();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'strm-scope-out-'));
  const outDir = path.join(base, 'out');
  const settings = {
    dir: outDir,
    baseUrl: 'http://192.168.1.10:8099',
    cids: ['11', '12'],
    secret: 'test-secret',
    extensions: ['mkv', 'mp4'],
    excludes: [],
    minSizeMB: 0,
    concurrency: 2,
  };
  const lib = new StrmLibrary({
    stateFile: path.join(base, 'state.json'),
    index,
    getSettings: () => settings,
    onError: () => {},
  });
  try {
    await lib.scan({ mode: 'full', baseUrl: settings.baseUrl });
    const generated = [
      path.join(outDir, '电视剧', 'tv.strm'),
      path.join(outDir, '电影', 'movie.strm'),
      path.join(outDir, '电影', '子目录', 'nested.strm'),
    ];
    for (const file of generated) assert.equal(await fsp.readFile(file, 'utf8').then(() => true), true);
    assert.equal(lib.entries.size, 3);

    // 1) 范围根未展开：plan 抛 409，scan(full) 不会进入 adoptExisting/删除。
    index.expanded.delete('12');
    assert.throws(
      () => lib.plan(settings.baseUrl),
      (err) => err && err.status === 409 && err.code === 'SCOPE_UNEXPANDED',
    );
    await assert.rejects(
      () => lib.scan({ mode: 'full', baseUrl: settings.baseUrl }),
      (err) => err && err.status === 409 && err.code === 'SCOPE_UNEXPANDED',
    );
    for (const file of generated) {
      assert.equal(fs.existsSync(file), true, `范围失效时不能删除 ${file}`);
    }
    assert.equal(lib.entries.size, 3);
    assert.equal(lib.state, 'error');

    // 2) 目录被删除/换账号后 cid 失效：同样中止。
    index.expanded.add('12');
    settings.cids = ['999'];
    await assert.rejects(
      () => lib.scan({ mode: 'incremental', baseUrl: settings.baseUrl }),
      (err) => err && err.status === 409 && err.code === 'SCOPE_INVALID',
    );
    for (const file of generated) assert.equal(fs.existsSync(file), true);

    // 3) 索引扫描中：即使 cid 合法也不能生成。
    settings.cids = ['11', '12'];
    index.state = 'scanning';
    await assert.rejects(
      () => lib.scan({ mode: 'incremental', baseUrl: settings.baseUrl }),
      (err) => err && err.status === 409 && err.code === 'INDEX_NOT_READY',
    );
    for (const file of generated) assert.equal(fs.existsSync(file), true);
  } finally {
    index.state = 'idle';
    fs.rmSync(indexDir, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
});
