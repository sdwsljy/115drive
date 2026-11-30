'use strict';

// 115 列表行的真实形态（按 115driver pkg/driver/file.go:44-61 的判定：
// 文件 fid 有值、cid 是父目录；文件夹 fid 为空/0、自身 id 在 cid 里）。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  normalizeFile,
  normalizeDownload,
  normalizeQuota,
  cookiesFromHeaders,
  mergeCookies,
  probeLink,
  clientUa,
  getClientUA,
  parseClientVersion,
  downloadHeaders,
  Api115,
} = require('../lib/api115');
const { DriveIndex } = require('../lib/index');

const FOLDER_ROW = {
  cid: '3100',
  pid: '0',
  n: '电影',
  s: 0,
  pc: '',
  ico: 'folder',
  t: '2026-11-01 10:00',
  te: '2026-11-01 10:00',
};
const FOLDER_ROW_NO_ICO = { cid: '3101', pid: '0', n: '备份', s: 0, t: '2026-11-02 10:00' };
const FOLDER_ROW_ZERO_FID = { fid: 0, cid: '3102', pid: '0', n: '照片', s: 0 };
const FILE_ROW = {
  fid: '9001',
  cid: '3100',
  pid: '3100',
  n: 'a.mkv',
  s: 1234,
  pc: 'abcdefg',
  ico: 'movie',
  sha: 'sha1ofA',
  u: 'https://thumb.115.com/a.jpg',
  te: 1730000000,
};

test('normalizeFile：没有 fid 的行是文件夹，id 取 cid', () => {
  const dir = normalizeFile(FOLDER_ROW);
  assert.equal(dir.isDir, true);
  assert.equal(dir.id, '3100');
  assert.equal(dir.parentId, '0');
  assert.equal(dir.size, 0);
  assert.equal(dir.pickCode, '');
  assert.equal(dir.thumb, '');
  assert.equal(dir.name, '电影');
});

test('normalizeFile：ico 缺失时也不能把文件夹当文件', () => {
  const dir = normalizeFile(FOLDER_ROW_NO_ICO);
  assert.equal(dir.isDir, true);
  assert.equal(dir.id, '3101');
});

test('normalizeFile：fid 为 0 的行同样是文件夹', () => {
  const dir = normalizeFile(FOLDER_ROW_ZERO_FID);
  assert.equal(dir.isDir, true);
  assert.equal(dir.id, '3102');
  assert.equal(dir.pickCode, '');
});

test('normalizeFile：文件保留 fid/pc/size/sha1/thumb', () => {
  const file = normalizeFile(FILE_ROW);
  assert.equal(file.isDir, false);
  assert.equal(file.id, '9001');
  assert.equal(file.pickCode, 'abcdefg');
  assert.equal(file.size, 1234);
  assert.equal(file.sha1, 'sha1ofA');
  assert.equal(file.thumb, 'https://thumb.115.com/a.jpg');
  assert.equal(file.updatedAt, 1730000000);
});

test('索引扫描：用真实形态的行建树，目录 id 是 cid、文件 id 是 fid', async () => {
  const rows = {
    0: [normalizeFile(FOLDER_ROW), normalizeFile(FILE_ROW)],
    3100: [normalizeFile({ fid: '9002', cid: '3100', pid: '3100', n: 'b.mp4', s: 10, pc: 'p9002' })],
  };
  const api = {
    async listDir(cid, opts = {}) {
      const all = rows[String(cid)] || [];
      return { cid: String(cid), total: all.length, files: all.slice(opts.offset || 0, (opts.offset || 0) + (opts.limit || 100)) };
    },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-rows-'));
  const index = new DriveIndex({ dir, getApi: () => api });
  index.bindAccount({ UID: '1' });
  await index.scan({ start: '0' });
  while (index.state === 'scanning') await new Promise((r) => setTimeout(r, 5));

  const rootFiles = index.childrenOf('0').map((n) => index.toFileView(n));
  assert.deepEqual(rootFiles.map((f) => [f.name, f.isDir, f.id]), [
    ['电影', true, '3100'],
    ['a.mkv', false, '9001'],
  ]);

  const inner = index.childrenOf('3100').map((n) => index.toFileView(n));
  assert.equal(inner.length, 1);
  assert.equal(inner[0].name, 'b.mp4');
  assert.equal(inner[0].isDir, false);
  assert.equal(inner[0].id, '9002');
  assert.deepEqual(
    index.pathOf('3100').map((p) => [p.id, p.name]),
    [['0', '全部文件'], ['3100', '电影']]
  );
});

test('旧格式索引（version=1）被视为过期，需要重建', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-old-'));
  fs.writeFileSync(
    path.join(dir, 'index-1.json'),
    JSON.stringify({ version: 1, uid: '1', nodes: [['', '0', '坏目录', 1, 0, '', 0]] })
  );
  const index = new DriveIndex({ dir, getApi: () => ({}) });
  index.bindAccount({ UID: '1' });
  await index.load();
  assert.equal(index.ready, false);
  assert.match(index.status().staleReason, /旧版本|重建/);
});

test('损坏索引（空 id）被丢弃', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-bad-'));
  fs.writeFileSync(
    path.join(dir, 'index-1.json'),
    JSON.stringify({ version: 2, uid: '1', nodes: [['5', '0', 'ok', 0, 1, '', 0], ['', '0', 'bad', 1, 0, '', 0]] })
  );
  const index = new DriveIndex({ dir, getApi: () => ({}) });
  index.bindAccount({ UID: '1' });
  await index.load();
  assert.equal(index.ready, false);
  assert.match(index.status().staleReason, /损坏/);
});

test('normalizeDownload：兼容 web/app/分享三种换链响应', () => {
  // webapi/files/download 常见形态：data.url 是对象
  const web = normalizeDownload(
    { file_name: 'a.mkv', file_size: 1024, url: { url: 'https://cdn/a', client: 'web' } },
    'pc1',
    'ua-web'
  );
  assert.equal(web.url, 'https://cdn/a');
  assert.equal(web.fileName, 'a.mkv');
  assert.equal(web.size, 1024);
  assert.equal(web.ua, 'ua-web');

  // data 是 JSON 字符串
  const fromString = normalizeDownload('{"url":"https://cdn/b","fn":"b.mkv","fs":"2048"}', 'pc2', 'ua');
  assert.equal(fromString.url, 'https://cdn/b');
  assert.equal(fromString.fileName, 'b.mkv');
  assert.equal(fromString.size, 2048);

  // url 直接是字符串
  assert.equal(normalizeDownload({ url: 'https://cdn/c' }, 'pc3', 'ua').url, 'https://cdn/c');

  // 缺 url 要报清楚，而不是抛 undefined
  assert.throws(() => normalizeDownload({ file_name: 'x' }, 'pc4', 'ua'), /没有返回下载地址/);
  assert.throws(() => normalizeDownload('not json', 'pc5', 'ua'), /无法解析/);
});

test('probeLink：记录状态码/头，403 时带回正文片段', async () => {
  const http = require('node:http');
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/ok')) {
      res.writeHead(206, {
        'content-type': 'video/mp4',
        'content-range': 'bytes 0-1023/2048',
        'accept-ranges': 'bytes',
      });
      res.end(Buffer.alloc(1024));
      return;
    }
    res.writeHead(403, { 'content-type': 'text/html' });
    res.end('<html><body>link expired</body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const ok = await probeLink(`${base}/ok/file.mp4`, { cookie: 'UID=1', ua: 'ua-test' });
    assert.equal(ok.status, 206);
    assert.equal(ok.headers['content-range'], 'bytes 0-1023/2048');

    const bad = await probeLink(`${base}/bad/file.mp4`, {});
    assert.equal(bad.status, 403);
    assert.match(bad.snippet, /link expired/);
  } finally {
    server.close();
  }
});

test('cookiesFromHeaders 提取换链下发的 CDN Cookie', () => {
  assert.equal(cookiesFromHeaders(null), '');
  assert.equal(cookiesFromHeaders({}), '');
  assert.equal(
    cookiesFromHeaders({ 'set-cookie': ['uid=abc; Path=/; Max-Age=900', 'cid=def; Path=/'] }),
    'uid=abc; cid=def'
  );
});

test('mergeCookies 合并登录 Cookie 与 CDN Cookie', () => {
  assert.equal(mergeCookies('UID=1; CID=2', ''), 'UID=1; CID=2');
  assert.equal(mergeCookies('', 'cdn=9'), 'cdn=9');
  assert.equal(mergeCookies('UID=1; CID=2;', 'CID=3; cdn=9'), 'UID=1; CID=3; cdn=9');
});


test('download client UA must be 115Browser, never 115Desktop', () => {
  // 115 用 UA 区分网页端/客户端：115Desktop/2.0.3.6 打 /app/chrome/downurl 直接 405。
  assert.equal(clientUa('36.0.1'), 'Mozilla/5.0 115Browser/36.0.1');
  assert.match(getClientUA(), /^Mozilla\/5\.0 115Browser\/\d+\.\d+\.\d+$/);
  assert.doesNotMatch(getClientUA(), /115Desktop/);
});

test('parseClientVersion tolerates bad payloads', () => {
  assert.equal(parseClientVersion({ data: { win: { version_code: '36.0.7' } } }), '36.0.7');
  assert.equal(parseClientVersion({ data: { win: { version_code: ' 36.1 ' } } }), '36.1');
  assert.equal(parseClientVersion({ data: { win: { version_code: 'abc' } } }), '');
  assert.equal(parseClientVersion({ data: {} }), '');
  assert.equal(parseClientVersion(null), '');
});

test('downloadHeaders carry X-Requested-With and charset content type', () => {
  const post = downloadHeaders({ ua: 'Mozilla/5.0 115Browser/36.0.1' });
  assert.equal(post['X-Requested-With'], 'XMLHttpRequest');
  assert.equal(post.Accept, 'application/json, text/plain, */*');
  assert.equal(post['Content-Type'], 'application/x-www-form-urlencoded; charset=utf-8');
  assert.equal(post.Referer, 'https://115.com/');
  assert.equal(post.Cookie, undefined);

  const withCookie = downloadHeaders({ cookie: 'UID=1', method: 'GET' });
  assert.equal(withCookie.Cookie, 'UID=1');
  assert.equal(withCookie['Content-Type'], undefined);
  assert.match(withCookie['User-Agent'], /115Browser/);
});

test('normalizeQuota：识别自洽配额，并拒绝 0/3000 之类的假数据', () => {
  const flat = normalizeQuota({ state: true, count: 15, used: 4, surplus: 11 });
  assert.equal(flat.total, 15);
  assert.equal(flat.used, 4);
  assert.equal(flat.remain, 11);
  assert.equal(flat.consistent, true);

  const nested = normalizeQuota({
    state: true,
    data: { count: 20, used: 5, surplus: 15, package: [{ name: 'VIP', count: 20, used: 5, surplus: 15 }] },
  });
  assert.equal(nested.total, 20);
  assert.equal(nested.used, 5);
  assert.equal(nested.remain, 15);
  assert.equal(nested.consistent, true);
  assert.equal(nested.packages[0].name, 'VIP');

  // 实测踩到的坑：顶层只有 0，套餐只给总额 3000，没有 used/surplus。
  // 这种情况必须标成不一致，前端只显示“本月配额 3000”，绝不显示“剩余 0 / 共 3000（已用 0）”。
  const bogus = normalizeQuota({
    state: true,
    data: { count: 0, used: 0, surplus: 0, package: [{ name: '云下载套餐', count: 3000 }] },
  });
  assert.equal(bogus.total, 3000);
  assert.equal(bogus.consistent, false);

  // 套餐没用 used/surplus，但 expire_info 里带剩余量时按它累加
  const expire = normalizeQuota({
    state: true,
    data: { package: [{ name: '套餐', count: 3000, expire_info: [{ surplus: 1200 }, { surplus: 800 }] }] },
  });
  assert.equal(expire.total, 3000);
  assert.equal(expire.remain, 2000);
  assert.equal(expire.consistent, false, '只有剩余、没有已用时仍不算自洽');

  const empty = normalizeQuota(null);
  assert.equal(empty.total, 0);
  assert.equal(empty.used, 0);
  assert.equal(empty.remain, 0);
  assert.equal(empty.consistent, false);
  assert.deepEqual(empty.packages, []);
});

test('getOfflineQuota：用「总量 - 剩余」反推已用，并把任务数取 count', async () => {
  const api = new Api115({ cookie: { UID: '1', CID: '2', SEID: '3' } });
  // 115 实测返回：get_quota_info 全是 0，task_lists 的 total 是本月配额总量
  api.call = async () => ({
    state: true,
    data: { count: 0, used: 0, surplus: 0, package: [{ name: '云下载套餐', count: 3000 }] },
  });
  api.listOffline = async () => ({
    total: 0,
    count: 0,
    quotaTotal: 3000,
    quota: 3000,
    page: 1,
    pageCount: 1,
    tasks: [],
  });

  const full = await api.getOfflineQuota();
  assert.equal(full.total, 3000);
  assert.equal(full.used, 0);
  assert.equal(full.remain, 3000);
  assert.equal(full.consistent, true, '总量 - 剩余 能推出来就该算自洽');
  assert.equal(full.taskCount, 0, '任务数必须取 count，不能拿配额总量当任务数');

  // 用掉了 159 个：剩余 2841 → 已用 159
  api.listOffline = async () => ({
    total: 5,
    count: 5,
    quotaTotal: 3000,
    quota: 2841,
    page: 1,
    pageCount: 1,
    tasks: [],
  });
  const partly = await api.getOfflineQuota();
  assert.equal(partly.total, 3000);
  assert.equal(partly.used, 159);
  assert.equal(partly.remain, 2841);
  assert.equal(partly.consistent, true);
  assert.equal(partly.taskCount, 5);
});
