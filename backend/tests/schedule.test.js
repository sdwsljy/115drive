'use strict';

// 定时更新时间的纯函数测试：不启定时器，直接验证计算规则。
const { test } = require('node:test');
const assert = require('node:assert');

const { nextRunAt, normalizeSchedule, describeSchedule, parseTime, clampHours } = require('../lib/schedule');

const HOUR = 3600 * 1000;

test('interval：从当前时间起算 N 小时', () => {
  const from = Date.parse('2026-11-29T10:00:00+08:00');
  assert.equal(nextRunAt({ enabled: true, mode: 'interval', hours: 6 }, from), from + 6 * HOUR);
});

test('interval：小时数被夹在 1..168', () => {
  assert.equal(clampHours(0), 1);
  assert.equal(clampHours(999), 168);
  assert.equal(clampHours('abc'), 24);
});

test('daily：当天未到点则今天，已过点则明天', () => {
  const before = Date.parse('2026-11-29T01:00:00+08:00');
  const today = nextRunAt({ enabled: true, mode: 'daily', time: '03:30' }, before);
  assert.equal(new Date(today).getHours(), 3);
  assert.equal(new Date(today).getMinutes(), 30);
  assert.equal(new Date(today).getDate(), 29);

  const after = Date.parse('2026-11-29T09:00:00+08:00');
  const tomorrow = nextRunAt({ enabled: true, mode: 'daily', time: '03:30' }, after);
  assert.equal(new Date(tomorrow).getDate(), 30);
});

test('daily：非法时间回落到 03:00', () => {
  const from = Date.parse('2026-11-29T01:00:00+08:00');
  const at = nextRunAt({ enabled: true, mode: 'daily', time: '25:99' }, from);
  const d = new Date(at);
  assert.equal(d.getHours(), 3);
  assert.equal(d.getMinutes(), 0);
  assert.deepEqual(parseTime('bad'), { hour: 3, minute: 0 });
});

test('normalizeSchedule：默认关闭、默认 24 小时、深度 20', () => {
  const cfg = normalizeSchedule({});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.mode, 'interval');
  assert.equal(cfg.hours, 24);
  assert.equal(cfg.maxDepth, 20);
});

test('describeSchedule 给出可读文案', () => {
  assert.equal(describeSchedule({ enabled: false }), '未开启');
  assert.equal(describeSchedule({ enabled: true, hours: 6 }), '每隔 6 小时');
  assert.equal(describeSchedule({ enabled: true, mode: 'daily', time: '03:00' }), '每天 03:00');
});
