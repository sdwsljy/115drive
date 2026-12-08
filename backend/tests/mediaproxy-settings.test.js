'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { normalizeMediaProxySettings } = require('../server');

test('媒体反代设置：默认两个目标都关闭且端口不冲突', () => {
  const settings = normalizeMediaProxySettings({});
  assert.equal(settings.emby.enabled, false);
  assert.equal(settings.fntv.enabled, false);
  assert.notEqual(settings.emby.port, settings.fntv.port);
});

test('媒体反代设置：旧单目标配置迁移到对应目标，另一个保持关闭', () => {
  const settings = normalizeMediaProxySettings({
    enabled: true,
    type: 'fntv',
    upstream: 'http://127.0.0.1:8005/',
  });
  assert.equal(settings.fntv.enabled, true);
  assert.equal(settings.fntv.upstream, 'http://127.0.0.1:8005');
  assert.equal(settings.emby.enabled, false);
  assert.equal(settings.emby.upstream, '');
});

test('媒体反代设置：新结构完整保留两个目标的端口和上游', () => {
  const settings = normalizeMediaProxySettings({
    emby: { enabled: true, upstream: 'http://127.0.0.1:8096', port: 8099 },
    fntv: { enabled: true, upstream: 'http://127.0.0.1:8005', port: 8098 },
  });
  assert.deepEqual(settings.emby, { enabled: true, upstream: 'http://127.0.0.1:8096', port: 8099 });
  assert.deepEqual(settings.fntv, { enabled: true, upstream: 'http://127.0.0.1:8005', port: 8098 });
});

test('媒体反代设置：2.2.1 页面保存时关闭旧的飞牛影音目标', () => {
  const settings = normalizeMediaProxySettings({
    emby: { enabled: true, upstream: 'http://127.0.0.1:8096', port: 8099 },
    fntv: { enabled: false, upstream: '' },
  });
  assert.equal(settings.emby.enabled, true);
  assert.equal(settings.fntv.enabled, false);
  assert.equal(settings.fntv.upstream, '');
});

test('媒体反代设置：非法端口回退到该目标的默认端口', () => {
  const settings = normalizeMediaProxySettings({
    emby: { enabled: true, upstream: 'http://127.0.0.1:8096', port: 80 },
    fntv: { enabled: true, upstream: 'http://127.0.0.1:8005', port: 70000 },
  });
  assert.ok(settings.emby.port >= 1024);
  assert.ok(settings.fntv.port >= 1024);
  assert.notEqual(settings.emby.port, settings.fntv.port);
});
