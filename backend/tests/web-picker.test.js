'use strict';

// 前端目录选择器的静态回归：这些改动没法在 node 里跑 DOM，但关键调用参数
// 和按钮/副作用一旦退回旧写法，真机上就会重新出现「弹出自绘目录」的问题。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const APP = fs.readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8');

test('目录选择器：显式请求系统目录，取消不再静默降级', () => {
  assert.match(APP, /pickUserFile\(\{[\s\S]{0,120}?directory:\s*true/, 'pickUserFile 必须传 directory: true');
  assert.match(APP, /okText:\s*'选择此目录'/, '系统选择器应显示明确的确认文案');
  assert.match(APP, /\[picker\]/, '应保留目录选择器诊断日志');
});

test('目录选择器：缓存/STRM 只授权目录，不覆盖默认下载目录', () => {
  assert.match(APP, /purpose:\s*'cache'[\s\S]{0,80}?remember:\s*false/, '缓存目录不能写 rememberDownloadDir');
  assert.match(APP, /purpose:\s*'strm'[\s\S]{0,80}?remember:\s*false/, 'STRM 目录不能写 rememberDownloadDir');
  assert.match(APP, /options\.remember !== false && \$\('#dirRemember'/, '内置选择器也要遵守 remember');
});

test('辅助账号：不再暴露「解除限速」按钮和调用', () => {
  assert.doesNotMatch(APP, /data-acc-reset/);
  assert.doesNotMatch(APP, /accReset/);
  assert.doesNotMatch(APP, /\/reset`/);
});
