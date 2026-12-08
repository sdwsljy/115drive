'use strict';

// 顶部刷新按钮的静态回归：它必须刷新当前页，不能借 refreshCurrent() 的
// loadFiles() 把用户从首页/下载/同步等页面带回文件页。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const APP = fs.readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8');

test('刷新按钮：刷新当前页，不切回文件首页', () => {
  assert.match(APP, /function refreshView\(\)\s*\{[\s\S]{0,600}?state\.view === 'files'[\s\S]{0,300}?gotoView\(state\.view\)/, 'refreshView 应先处理文件页，其它页面重新进入当前 view');
  assert.match(APP, /\$\('#refreshBtn'\)\.addEventListener\('click', refreshView\)/, '顶部刷新按钮必须绑定 refreshView');
  assert.doesNotMatch(APP, /\$\('#refreshBtn'\)\.addEventListener\('click', refreshCurrent\)/, '顶部刷新按钮不能再直接绑定 refreshCurrent');
});
