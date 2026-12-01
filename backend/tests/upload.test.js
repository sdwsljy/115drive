'use strict';

/**
 * 秒传建文件（rapidAdd）的单元测试。
 *
 * 这里只盖「协议判断」这一层：status 2 = 命中、1 = 未命中、7 = sign_check 要本地区间哈希。
 * 真接口在 upload.test 之外，由 transfer.test.js 用假 uploader 覆盖调用方式。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { Uploader } = require('../lib/upload');

function makeUploader(handler) {
  const calls = [];
  const api = {
    cookie: { UID: '1' },
    headers: () => ({}),
    call: async () => ({ user_id: 1, userkey: 'k' }),
  };
  const uploader = new Uploader(api);
  uploader.initUpload = async (opts) => {
    calls.push(opts);
    return handler(opts, calls.length);
  };
  return { uploader, calls };
}

test('rapidAdd：status 2 表示秒传命中，直接拿到 pickCode', async () => {
  const { uploader, calls } = makeUploader(() => ({ status: 2, pickCode: 'pc-hit' }));
  const res = await uploader.rapidAdd({ fileName: 'A.mkv', fileSize: 2048, sha1: 'abc123', dirId: '777' });
  assert.equal(res.ok, true);
  assert.equal(res.pickCode, 'pc-hit');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fileId, 'ABC123', 'fileid 要用大写 SHA1');
  assert.equal(calls[0].dirId, '777');
  assert.equal(calls[0].fileName, 'A.mkv');
});

test('rapidAdd：status 1 表示池子里没有，标记未命中（不抛错）', async () => {
  const { uploader } = makeUploader(() => ({ status: 1 }));
  const res = await uploader.rapidAdd({ fileName: 'B.mkv', fileSize: 10, sha1: 'def', dirId: '1' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'not_deduped');
  assert.equal(res.status, 1);
});

test('rapidAdd：status 7（sign_check）没有本地文件可校验，按未命中回退', async () => {
  const { uploader } = makeUploader(() => ({ status: 7, signCheck: '0-131072' }));
  const res = await uploader.rapidAdd({ fileName: 'C.mkv', fileSize: 10, sha1: 'ghi', dirId: '1' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'sign_check');
});

test('rapidAdd：没有 SHA1 时直接返回未命中，不打接口', async () => {
  const { uploader, calls } = makeUploader(() => ({ status: 2, pickCode: 'x' }));
  const res = await uploader.rapidAdd({ fileName: 'D.mkv', fileSize: 10, sha1: '', dirId: '1' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no_sha1');
  assert.equal(calls.length, 0);
});

test('rapidAdd：第一次网络失败会重试，第二次命中就算成功', async () => {
  const { uploader, calls } = makeUploader((opts, n) => {
    if (n === 1) throw new Error('ECONNRESET');
    return { status: 2, pickCode: 'pc-retry' };
  });
  const res = await uploader.rapidAdd({ fileName: 'E.mkv', fileSize: 10, sha1: 'jk', dirId: '1', attempts: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.pickCode, 'pc-retry');
  assert.equal(calls.length, 2);
});

test('rapidAdd：status 7 二次校验，能取到区间字节时算 SHA1 再提交，命中就成功', async () => {
  const { uploader, calls } = makeUploader((opts, n) => {
    if (n === 1) return { status: 7, signKey: 'SK', signCheck: '1024-1151' };
    return { status: 2, pickCode: 'pc-signed' };
  });
  const ranges = [];
  const bytes = Buffer.from('hello-sign-check');
  const res = await uploader.rapidAdd({
    fileName: 'F.mkv',
    fileSize: 999,
    sha1: 'aa',
    dirId: '1',
    fetchRange: async (from, to) => {
      ranges.push([from, to]);
      return bytes;
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.pickCode, 'pc-signed');
  assert.equal(res.signRound, 1);
  assert.deepEqual(ranges, [[1024, 1151]]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].signKey, 'SK');
  assert.equal(
    calls[1].signVal,
    require('node:crypto').createHash('sha1').update(bytes).digest('hex').toUpperCase(),
    'sign_val 必须是区间字节的大写 SHA1'
  );
});

test('rapidAdd：status 7 但拿不到区间字节时按未命中返回', async () => {
  const { uploader, calls } = makeUploader(() => ({ status: 7, signKey: 'SK', signCheck: '0-99' }));
  const res = await uploader.rapidAdd({
    fileName: 'G.mkv',
    fileSize: 10,
    sha1: 'bb',
    dirId: '1',
    fetchRange: async () => null,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'sign_check');
  assert.equal(calls.length, 1, '拿不到字节就不该再提交第二次');
});

test('parseSignCheck：解析 115 的字节区间写法', () => {
  const { parseSignCheck } = require('../lib/upload');
  assert.deepEqual(parseSignCheck('0-1048575'), [0, 1048575]);
  assert.deepEqual(parseSignCheck(' 1024 - 2047 '), [1024, 2047]);
  assert.deepEqual(parseSignCheck('4096'), [0, 4096]);
  assert.deepEqual(parseSignCheck(''), [0, -1]);
  assert.deepEqual(parseSignCheck('nonsense'), [0, -1]);
});

test('Ec115Cipher：ECB+XOR 链加密结果与标准 AES-128-CBC 完全一致', () => {
  const crypto = require('node:crypto');
  const { Ec115Cipher } = require('../lib/crypto-ec115');
  const cipher = new Ec115Cipher();
  const plain = Buffer.from('appid=0&appversion=36.0.1&fileid=ABC&filesize=123&t=1796136759');
  const viaChain = cipher.encrypt(plain);
  const padLen = 16 - (plain.length % 16);
  const padded = Buffer.concat([plain, Buffer.alloc(padLen, padLen)]);
  const ref = crypto.createCipheriv('aes-128-cbc', cipher.key, cipher.iv);
  ref.setAutoPadding(false);
  const viaCbc = Buffer.concat([ref.update(padded), ref.final()]);
  assert.deepEqual(viaChain, viaCbc);
});
