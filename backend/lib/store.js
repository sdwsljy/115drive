'use strict';

/**
 * Tiny JSON store with atomic writes.
 * The file holds the 115 app credentials and the current OAuth token pair.
 * Writes are serialized and go through a temp file + rename so a crash never
 * leaves a half written config behind (important: 115 rotates refresh tokens
 * on every refresh, losing the new one logs the user out).
 */
const fs = require('node:fs');
const path = require('node:path');

class Store {
  constructor(file) {
    this.file = file;
    this.data = {};
    this._chain = Promise.resolve();
  }

  load() {
    try {
      // 用户可能用记事本等工具手改过配置：Windows 记事本的 UTF-8 带 BOM，
      // JSON.parse 会直接失败，这里先把 BOM 去掉。
      const text = fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '');
      this.data = JSON.parse(text);
      if (!this.data || typeof this.data !== 'object') this.data = {};
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Keep a copy of the broken file for debugging, then start clean.
        try {
          fs.copyFileSync(this.file, this.file + '.broken');
        } catch { /* ignore */ }
      }
      this.data = {};
    }
    return this.data;
  }

  get(key) {
    return this.data[key];
  }

  get all() {
    return this.data;
  }

  set(patch) {
    Object.assign(this.data, patch);
    return this.save();
  }

  save() {
    const snapshot = JSON.stringify(this.data, null, 2);
    const run = this._chain.then(async () => {
      const dir = path.dirname(this.file);
      await fs.promises.mkdir(dir, { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, snapshot, { mode: 0o600 });
      await fs.promises.rename(tmp, this.file);
      try {
        await fs.promises.chmod(this.file, 0o600);
      } catch { /* best effort (not supported on some FS) */ }
    });
    // 链本身必须存活（写磁盘失败不应让后续写入卡死），但错误要抛给调用方：
    // 否则“cookie 没写进去却提示登录成功”，重启后表现为登录态莫名丢失。
    this._chain = run.catch((err) => {
      console.error('[store] save failed:', err.message);
    });
    return run;
  }
}

module.exports = { Store };
