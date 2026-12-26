'use strict';

// STRM 范围前端静态回归（2.5.3 P2）：
// - 父子/排序/保存窗口由后端测试覆盖，这里锁定前端不能退回“改回原样仍 dirty”
//   或“保存后仍用旧 state.strm 范围预览/生成”的旧实现。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const APP = fs.readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8');

test('STRM 范围：dirty 与已保存值比较，改回原样自动清除', () => {
  assert.match(APP, /function recomputeStrmDirty\(\)\s*\{[\s\S]{0,900}?d\.dirty = savedScope !== draftScope/, '应存在按已保存范围重算 dirty 的实现');
  const pick = APP.match(/async function pickStrmScopeFolders\(\)[\s\S]*?\n  \}/);
  assert.ok(pick, '应能定位 pickStrmScopeFolders');
  assert.match(pick[0], /recomputeStrmDirty\(\);/, '选择文件夹后应重算 dirty');
  const remove = APP.match(/function onStrmScopeRemoveCid\(id\)[\s\S]*?\n  \}/);
  assert.ok(remove, '应能定位 onStrmScopeRemoveCid');
  assert.match(remove[0], /recomputeStrmDirty\(\);/, '移除文件夹后应重算 dirty');
  const mode = APP.match(/function onStrmScopeModeChange\(value\)[\s\S]*?\n  \}/);
  assert.ok(mode, '应能定位 onStrmScopeModeChange');
  assert.match(mode[0], /recomputeStrmDirty\(\);/, '切换全部/指定文件夹后应重算 dirty');
});

test('STRM 范围：保存后立即更新 state.strm 范围，避免旧范围预览/生成', () => {
  const save = APP.match(/async function saveStrmSettings\(\)[\s\S]*?\n  \}/);
  assert.ok(save, '应能定位 saveStrmSettings');
  assert.match(save[0], /if \(saved && saved\.settings\)\s*\{[\s\S]{0,500}?state\.strm = \{/, '保存成功应先用返回的 settings 更新 state.strm');
  assert.match(save[0], /cids: savedCids,/, '应同步保存后的 cids');
  assert.match(save[0], /await loadStrm\(\);/, '随后仍应刷新完整 STRM 状态');
});

test('STRM 文件夹选择器：>500 子文件夹加载更多，且丢弃过期响应', () => {
  const picker = APP.match(/function openStrmScopePicker\(\)[\s\S]*?\n  \}\n\n  async function pickStrmScopeFolders/);
  assert.ok(picker, '应能定位 openStrmScopePicker');
  assert.match(picker[0], /data-fs-more/, '超过一页时应提供“加载更多”');
  assert.match(picker[0], /offset=\$\{currentDirs\.length\}&limit=500/, '加载更多必须带 offset');
  assert.match(picker[0], /if \(!modalAlive\(\) \|\| seq !== listSeq \|\| current !== target\) return;/, '旧目录请求晚到必须丢弃');
  assert.match(picker[0], /const loadMore = async \(\) => \{/, '应实现 loadMore');
});
