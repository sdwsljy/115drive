'use strict';

/**
 * STRM 媒体库单测。
 *
 * 覆盖：签名（含篡改）、文件名清洗、相对路径、plan 过滤、生成落盘、
 * 二次运行不写盘、删除过期条目与空目录、重置清单。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  StrmLibrary,
  sanitizeName,
  relativePath,
  sign,
  verify,
  strmContent,
  normalizeBase,
  basePortOf,
  PLAY_PORT,
  sigExpiry,
} = require('../lib/strm');

function tmpDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix || 'strm-'));
}

function makeLib({ files, settings, stateFile }) {
  const index = {
    ready: true,
    collectFiles: () => files,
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

test('normalizeBase：只接受本机 IP，端口强制使用安装端口并显式写出', () => {
  assert.equal(PLAY_PORT, 8099);
  assert.equal(normalizeBase(''), '');
  assert.equal(normalizeBase('  '), '');
  assert.equal(normalizeBase('192.168.1.10'), 'http://192.168.1.10:8099');
  assert.equal(normalizeBase('192.168.1.10/'), 'http://192.168.1.10:8099');
  assert.equal(normalizeBase('http://192.168.1.10'), 'http://192.168.1.10:8099');
  assert.equal(normalizeBase('nas.local'), 'http://nas.local:8099');
  // 2.3.0：旧 URL 里的端口和路径一律丢掉，重新使用安装端口
  assert.equal(normalizeBase('http://192.168.1.10:5666/app/115drive/'), 'http://192.168.1.10:8099');
  assert.equal(normalizeBase('https://a.b:8443/x'), 'http://a.b:8099');
  // 生成的播放地址必须显式带端口
  assert.equal(normalizeBase('192.168.1.10') + '/p/1', 'http://192.168.1.10:8099/p/1');
  assert.match(normalizeBase('192.168.1.10') + '/p/1', /^http:\/\/192\.168\.1\.10:\d+\/p\//);
  assert.equal(basePortOf('http://192.168.1.10:5666/app/115drive'), 5666);
  assert.equal(basePortOf('192.168.1.10'), null);
});

test('normalizeBase：安装端口是 8100 时，旧地址也被改写为显式 8100 端口', () => {
  const previous = process.env.TRIM_SERVICE_PORT;
  process.env.TRIM_SERVICE_PORT = '8100';
  try {
    assert.equal(normalizeBase('192.168.1.10'), 'http://192.168.1.10:8100');
    assert.equal(normalizeBase('http://192.168.1.10:8099/p/1'), 'http://192.168.1.10:8100');
    const line = strmContent(normalizeBase('192.168.1.10'), '42', 'secret');
    assert.match(line, /^http:\/\/192\.168\.1\.10:8100\/p\/42\?sig=[a-f0-9]{32}&exp=\d+&v=2\n$/);
  } finally {
    if (previous === undefined) delete process.env.TRIM_SERVICE_PORT;
    else process.env.TRIM_SERVICE_PORT = previous;
  }
});

test('sign/verify：改一个字符就验不过，过期签名也验不过', () => {
  const secret = 's3cret';
  const exp = sigExpiry();
  const sig = sign(secret, '123456', exp);
  assert.match(sig, /^[a-f0-9]{32}$/);
  assert.equal(verify(secret, '123456', sig, String(exp)), true);
  assert.equal(verify(secret, '1234567', sig, String(exp)), false);
  assert.equal(verify('other', '123456', sig, String(exp)), false);
  assert.equal(verify(secret, '123456', '', String(exp)), false);
  assert.equal(verify(secret, '123456', sig, String(exp - 90 * 24 * 60 * 60)), false);
  assert.equal(verify(secret, '123456', sig, 'abc'), false);
});

test('sanitizeName：非法字符、空白、保留扩展名', () => {
  assert.equal(sanitizeName('a/b:c*?.mkv'), 'a_b_c__.mkv');
  assert.equal(sanitizeName('  多余   空格  '), '多余 空格');
  assert.equal(sanitizeName('../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(sanitizeName('..'), '_', '单独的 .. 必须被替换掉，否则能跳出输出目录');
  assert.equal(sanitizeName('.'), '_');
  const long = sanitizeName(`${'长'.repeat(300)}.mkv`);
  assert.ok(long.length <= 124, `too long: ${long.length}`);
  assert.ok(long.endsWith('.mkv'));
});

test('relativePath：跳过「全部文件」，逐段清洗', () => {
  const file = video('1', 'a/b.mkv', ['全部文件', '电影', '2024']);
  assert.equal(relativePath(file), path.join('电影', '2024'));
});

test('plan：按扩展名、体积、排除词过滤，并区分新建/更新', () => {
  const settings = {
    dir: '',
    baseUrl: 'http://nas/app/115drive',
    mode: 'proxy',
    concurrency: 3,
    minSizeMB: 100,
    extensions: [],
    excludes: ['sample'],
    cids: [],
    secret: 'k',
  };
  const files = [
    video('1', '小文件.mkv', ['全部文件', '电影'], { size: 10 * 1024 * 1024 }),
    video('2', 'sample.mkv', ['全部文件', '电影']),
    video('3', '正常.mkv', ['全部文件', '电影', '2024']),
    video('4', '说明.txt', ['全部文件']),
    { id: '5', name: '文件夹', isDir: true, size: 0, segments: ['全部文件'] },
  ];
  const lib = makeLib({ files, settings, stateFile: path.join(os.tmpdir(), `plan-${Date.now()}.json`) });
  const plan = lib.plan();
  assert.equal(plan.created.length, 1);
  assert.equal(plan.created[0].id, '3');
  assert.equal(plan.created[0].relPath, path.join('电影', '2024', '正常.strm'));
  assert.equal(plan.filtered, 3);
  assert.equal(plan.stats.create, 1);
});

test('生成：落盘内容带签名，二次运行不重复写', async () => {
  const dir = await tmpDir('strm-out-');
  const stateFile = path.join(dir, 'state.json');
  const settings = {
    dir,
    baseUrl: 'http://nas/app/115drive',
    mode: 'proxy',
    concurrency: 3,
    minSizeMB: 0,
    extensions: [],
    excludes: [],
    cids: [],
    secret: 'k',
  };
  const files = [video('11', '影片.mkv', ['全部文件', '电影'])];
  const lib = makeLib({ files, settings, stateFile });
  library: {
    await lib.scan({ baseUrl: settings.baseUrl });
  }
  const target = path.join(dir, '电影', '影片.strm');
  const content = await fs.readFile(target, 'utf8');
  assert.equal(content, strmContent(settings.baseUrl, '11', 'k'));
  assert.match(content, /\/p\/11\?sig=[a-f0-9]{32}/);
  assert.equal(lib.entries.size, 1);

  const mtimeBefore = (await fs.stat(target)).mtimeMs;
  await lib.scan({ baseUrl: settings.baseUrl });
  const plan = lib.plan();
  assert.equal(plan.created.length, 0);
  assert.equal(plan.updated.length, 0);
  assert.equal(plan.unchanged.length, 1);
  assert.equal((await fs.stat(target)).mtimeMs, mtimeBefore, '内容没变时不应该重写文件');
});

test('删除：网盘文件没了就删 strm 并清掉空目录', async () => {
  const dir = await tmpDir('strm-del-');
  const settings = {
    dir,
    baseUrl: 'http://nas/app/115drive',
    mode: 'proxy',
    concurrency: 3,
    minSizeMB: 0,
    extensions: [],
    excludes: [],
    cids: [],
    secret: 'k',
  };
  const files = [video('21', '旧片.mkv', ['全部文件', '电影', '1999'])];
  const lib = makeLib({ files, settings, stateFile: path.join(dir, 'state.json') });
  await lib.scan({ baseUrl: settings.baseUrl });
  assert.ok(await fs.stat(path.join(dir, '电影', '1999', '旧片.strm')));

  files.length = 0;
  await lib.scan({ baseUrl: settings.baseUrl });
  await assert.rejects(() => fs.stat(path.join(dir, '电影', '1999', '旧片.strm')));
  await assert.rejects(() => fs.stat(path.join(dir, '电影', '1999')), '空目录应该被清掉');
  assert.equal(lib.entries.size, 0);
});

test('预热与重置：reset 清掉清单但不动磁盘上的 strm', async () => {
  const dir = await tmpDir('strm-reset-');
  const settings = {
    dir,
    baseUrl: 'http://nas/app/115drive',
    mode: 'proxy',
    concurrency: 3,
    minSizeMB: 0,
    extensions: [],
    excludes: [],
    cids: [],
    secret: 'k',
  };
  const lib = makeLib({
    files: [video('31', '片子.mkv', ['全部文件'])],
    settings,
    stateFile: path.join(dir, 'state.json'),
  });
  await lib.scan({ baseUrl: settings.baseUrl });
  assert.equal(lib.entries.size, 1);
  lib.reset();
  assert.equal(lib.entries.size, 0);
  assert.ok(await fs.stat(path.join(dir, '片子.strm')), 'reset 不删文件，交给下一次全量重建去清');
});

test('dryRun：只算不写', async () => {
  const dir = await tmpDir('strm-dry-');
  const settings = {
    dir,
    baseUrl: 'http://nas/app/115drive',
    mode: 'proxy',
    concurrency: 3,
    minSizeMB: 0,
    extensions: [],
    excludes: [],
    cids: [],
    secret: 'k',
  };
  const lib = makeLib({
    files: [video('41', '试跑.mkv', ['全部文件'])],
    settings,
    stateFile: path.join(dir, 'state.json'),
  });
  const result = await lib.scan({ dryRun: true, baseUrl: settings.baseUrl });
  assert.equal(result.stats.create, 1);
  assert.equal(lib.entries.size, 0);
  await assert.rejects(() => fs.stat(path.join(dir, '试跑.strm')));
});

test('地址变了要整批重写：plan 把所有已存在条目算成 updated', async () => {
  const dir = await tmpDir();
  const root = path.join(dir, 'out');
  const stateFile = path.join(dir, 'state.json');
  const files = [video('1', 'a.mkv', ['电影']), video('2', 'b.mkv', ['电影'])];
  const settings = { dir: root, baseUrl: 'http://old.local/app/115drive', secret: 'sec', minSizeMB: 0 };
  const lib = makeLib({ files, settings, stateFile });
  await lib.load();
  await lib.run({ settings, baseUrl: settings.baseUrl, mode: 'incremental' });

  const again = lib.plan(settings.baseUrl);
  assert.equal(again.created.length, 0);
  assert.equal(again.unchanged.length, 2);
  assert.equal(again.contentChanged, false);

  // 只改访问地址：条目路径/时间都没变，但内容过期了
  const moved = { ...settings, baseUrl: 'http://new.local:5666/app/115drive' };
  const plan = lib.plan(moved.baseUrl);
  assert.equal(plan.contentChanged, true);
  assert.equal(plan.updated.length, 2, JSON.stringify(plan.stats || {}));
  assert.equal(plan.unchanged.length, 0);
  await fs.rm(dir, { recursive: true, force: true });
});

test('run 用新地址覆盖已有 strm 的内容', async () => {
  const dir = await tmpDir();
  const root = path.join(dir, 'out');
  const stateFile = path.join(dir, 'state.json');
  const files = [video('7', '沙丘.mkv', ['电影'])];
  const settings = { dir: root, baseUrl: 'http://old.local/app/115drive', secret: 'sec', minSizeMB: 0 };
  const lib = makeLib({ files, settings, stateFile });
  await lib.load();
  await lib.run({ settings, baseUrl: settings.baseUrl, mode: 'incremental' });

  const target = path.join(root, '电影', '沙丘.strm');
  const before = await fs.readFile(target, 'utf8');
  assert.match(before, /^http:\/\/old\.local\/app\/115drive\/p\/7\?sig=/);

  const moved = { ...settings, baseUrl: 'http://new.local:5666/app/115drive' };
  await lib.run({ settings: moved, baseUrl: moved.baseUrl, mode: 'incremental' });
  const after = await fs.readFile(target, 'utf8');
  assert.match(after, /^http:\/\/new\.local:5666\/app\/115drive\/p\/7\?sig=/);
  assert.notEqual(after, before);

  // 再跑一次：内容已经一致，不该被再算成 updated
  const plan = lib.plan(moved.baseUrl);
  assert.equal(plan.contentChanged, false);
  assert.equal(plan.updated.length, 0);
  assert.equal(plan.unchanged.length, 1);
  await fs.rm(dir, { recursive: true, force: true });
});
