'use strict';

// 符号链接逃逸：授权目录里的链接如果指向目录外，真实路径校验必须拒绝。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { realpathLoose, isInside, assertInside } = require('../lib/safepath');
const { confine } = require('../lib/downloads');
const fnos = require('../lib/fnos');
const { SyncManager } = require('../lib/sync');

function makeTree(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-link-'));
  const root = path.join(tmp, 'root');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  const link = path.join(root, 'escape');
  try {
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'ENOSYS') {
      t.skip(`当前环境不允许创建符号链接：${err.code}`);
      return null;
    }
    throw err;
  }
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return { tmp, root, outside, link };
}

test('safepath：目录内指向目录外的符号链接按真实路径判为越界', (t) => {
  const tree = makeTree(t);
  if (!tree) return;
  assert.equal(realpathLoose(tree.link), realpathLoose(tree.outside));
  assert.equal(isInside([tree.root], tree.link), false);
  assert.equal(isInside([tree.root], path.join(tree.root, 'ok.txt')), true);
  assert.throws(() => assertInside([tree.root], tree.link), (err) => err.status === 403 && err.code === 'OUT_OF_SCOPE');
});

test('downloads.confine：符号链接不能把下载目标带出授权根', (t) => {
  const tree = makeTree(t);
  if (!tree) return;
  assert.throws(() => confine(tree.link, [tree.root]), (err) => err.status === 403 && err.code === 'OUT_OF_SCOPE');
  const inside = confine(path.join(tree.root, 'new-dir'), [tree.root]);
  assert.equal(inside, path.resolve(path.join(tree.root, 'new-dir')));
});

test('fnos.isInside：授权目录内的符号链接逃逸返回 false', (t) => {
  const tree = makeTree(t);
  if (!tree) return;
  assert.equal(fnos.isInside([tree.root], tree.link), false);
  assert.equal(fnos.isInside([tree.root], tree.outside), false);
});

test('SyncManager.confineDir：同步目录里的符号链接逃逸被拒绝', (t) => {
  const tree = makeTree(t);
  if (!tree) return;
  const manager = new SyncManager({ dir: path.join(tree.tmp, 'sync'), roots: [tree.root] });
  assert.throws(() => manager.confineDir(tree.link), (err) => err.status === 403 && err.code === 'OUT_OF_SCOPE');
  assert.equal(manager.confineDir(tree.root), path.resolve(tree.root));
});
