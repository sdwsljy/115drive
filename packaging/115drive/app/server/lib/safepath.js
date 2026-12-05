'use strict';

/**
 * 路径边界校验：先解析符号链接，再做「是否在根目录内」判断。
 *
 * 只比较 path.resolve 的字符串不够：授权目录里一个指向 /etc 的符号链接，
 * 字符串上仍在根内，实际读写却跑到了根外。飞牛 FAQ 明确要求防符号链接。
 *
 * realpathLoose 会解析「最近的已存在祖先」，所以目标文件还不存在时也能校验；
 * 如果路径里有一个解析不了的符号链接（悬空链接），直接拒绝，避免写穿到链接目标。
 */
const fs = require('node:fs');
const path = require('node:path');

function realpathLoose(target) {
  const original = path.resolve(String(target || '.'));
  let current = original;
  const suffix = [];
  for (;;) {
    let real;
    try {
      real = fs.realpathSync.native ? fs.realpathSync.native(current) : fs.realpathSync(current);
      return suffix.length ? path.join(real, ...suffix.reverse()) : real;
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
      let stat = null;
      try {
        stat = fs.lstatSync(current);
      } catch {
        /* 不存在，继续找父目录 */
      }
      if (stat && stat.isSymbolicLink()) {
        throw Object.assign(new Error('路径包含无法解析的符号链接'), {
          status: 403,
          code: 'OUT_OF_SCOPE',
        });
      }
      const parent = path.dirname(current);
      if (parent === current) return original;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

function isInside(paths, target) {
  const real = realpathLoose(target);
  return (Array.isArray(paths) ? paths : []).some((item) => {
    const root = realpathLoose(item);
    return real === root || real.startsWith(root + path.sep);
  });
}

function assertInside(paths, target, message = '路径越出授权目录') {
  if (!isInside(paths, target)) {
    throw Object.assign(new Error(message), { status: 403, code: 'OUT_OF_SCOPE' });
  }
  return realpathLoose(target);
}

module.exports = { realpathLoose, isInside, assertInside };
