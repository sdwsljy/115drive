'use strict';

// 索引定时更新的时间计算（纯函数，方便单测；不依赖定时器）。

const MIN_INTERVAL_HOURS = 1;
const MAX_INTERVAL_HOURS = 168; // 一周

/** 限制在 1..168 小时之间，非法值回落到 24。 */
function clampHours(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 24;
  return Math.min(MAX_INTERVAL_HOURS, Math.max(MIN_INTERVAL_HOURS, Math.round(n)));
}

/** "03:30" → {hour:3, minute:30}；非法（含越界）返回 03:00。 */
function parseTime(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) return { hour: 3, minute: 0 };
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) return { hour: 3, minute: 0 };
  return { hour, minute };
}

function normalizeSchedule(schedule = {}) {
  const mode = schedule.mode === 'daily' ? 'daily' : 'interval';
  return {
    enabled: Boolean(schedule.enabled),
    mode,
    hours: clampHours(schedule.hours),
    time: String(schedule.time || '03:00'),
    maxDepth: Math.min(50, Math.max(1, Math.round(Number(schedule.maxDepth) || 20))),
  };
}

/**
 * 下一次该跑的时间戳。
 * - interval：from + hours 小时
 * - daily：from 之后最近的一个 HH:MM（本机时区）
 */
function nextRunAt(schedule = {}, from = Date.now()) {
  const cfg = normalizeSchedule(schedule);
  if (cfg.mode === 'daily') {
    const { hour, minute } = parseTime(cfg.time);
    const next = new Date(from);
    next.setHours(hour, minute, 0, 0);
    if (next.getTime() <= from) next.setDate(next.getDate() + 1);
    // 夏令时切换会导致 setDate 后不是整点，这里用本地日期重构一次保证落在 HH:MM
    const fixed = new Date(next.getFullYear(), next.getMonth(), next.getDate(), hour, minute, 0, 0);
    return fixed.getTime();
  }
  return from + cfg.hours * 3600 * 1000;
}

/** 人类可读描述，给日志和 UI 用。 */
function describeSchedule(schedule = {}) {
  const cfg = normalizeSchedule(schedule);
  if (!cfg.enabled) return '未开启';
  return cfg.mode === 'daily' ? `每天 ${cfg.time}` : `每隔 ${cfg.hours} 小时`;
}

module.exports = { nextRunAt, normalizeSchedule, describeSchedule, parseTime, clampHours };
