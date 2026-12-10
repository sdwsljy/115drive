'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { normalizeMediaProxySettings } = require('../server');

test('媒体反代设置：默认只保留 Emby，禁用且端口等于安装端口', () => {
  const settings = normalizeMediaProxySettings({});
  assert.equal(settings.emby.enabled, false);
  assert.equal(settings.emby.port, 8099);
  assert.equal(settings.fntv, undefined);
});

test('媒体反代设置：旧单目标配置迁移到 Emby，端口强制安装端口', () => {
  const settings = normalizeMediaProxySettings({
    enabled: true,
    type: 'emby',
    upstream: 'http://127.0.0.1:8096/',
    port: 8098,
  });
  assert.equal(settings.emby.enabled, true);
  assert.equal(settings.emby.upstream, 'http://127.0.0.1:8096');
  assert.equal(settings.emby.port, 8099);
});

test('媒体反代设置：旧双目标结构只保留 Emby，忽略旧端口和飞牛影音', () => {
  const settings = normalizeMediaProxySettings({
    emby: { enabled: true, upstream: 'http://127.0.0.1:8096', port: 8098 },
    fntv: { enabled: true, upstream: 'http://127.0.0.1:8005', port: 8088 },
  });
  assert.deepEqual(settings, {
    emby: { enabled: true, upstream: 'http://127.0.0.1:8096', port: 8099 },
  });
});

test('媒体反代设置：飞牛影音旧配置不再暴露', () => {
  const settings = normalizeMediaProxySettings({
    enabled: true,
    type: 'fntv',
    upstream: 'http://127.0.0.1:8005',
  });
  assert.equal(settings.emby.enabled, false);
  assert.equal(settings.fntv, undefined);
});
