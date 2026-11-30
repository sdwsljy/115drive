'use strict';
/**
 * 飞牛系统接口封装的最小验证。
 *
 * 真实的 unix socket 只存在于 fnOS 上，本地只能验证「不在 NAS 上时安全失败」，
 * 以及路径归属判断（决定用户选的目录能不能作为下载目标）。
 */
const test = require('node:test');
const assert = require('node:assert');

const fnos = require('../lib/fnos');

test('本地（非 NAS）判定系统接口不可用', () => {
  assert.equal(fnos.available(), false);
});

test('系统接口不可用时，调用以 503 明确失败而不是挂起', async () => {
  await assert.rejects(() => fnos.getUserAccessibleFolders(1000), (err) => {
    assert.equal(err.status, 503);
    assert.match(err.message, /不可用/);
    return true;
  });
});

test('缺少 uid 时直接报 400，不去打系统接口', async () => {
  for (const bad of [0, -1, 'abc', undefined, null]) {
    await assert.rejects(() => fnos.getUserAccessibleFolders(bad), (err) => {
      assert.equal(err.status, 400);
      return true;
    });
  }
});

test('isInside：授权目录本身与其子目录算命中，兄弟/前缀相似的目录不算', () => {
  const roots = ['/vol1/1000/downloads', '/vol2/media'];
  assert.equal(fnos.isInside(roots, '/vol1/1000/downloads'), true);
  assert.equal(fnos.isInside(roots, '/vol1/1000/downloads/movies/2024'), true);
  assert.equal(fnos.isInside(roots, '/vol2/media'), true);
  // 只共享前缀不算
  assert.equal(fnos.isInside(roots, '/vol1/1000/downloads2'), false);
  assert.equal(fnos.isInside(roots, '/vol1/1000'), false);
  assert.equal(fnos.isInside([], '/vol1/1000/downloads'), false);
  assert.equal(fnos.isInside([''], '/vol1/1000/downloads'), false);
});
