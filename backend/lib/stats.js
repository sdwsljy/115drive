'use strict';

// 传输量统计：下载/上传的今日与累计字节数，按天自动滚动。
// 只记成功落盘/成功上传的字节，避免把失败重试算进去。

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

function dayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

class TransferStats {
  constructor({ file, onError } = {}) {
    this.file = file || '';
    this.onError = onError || ((err) => console.error('[115drive] stats:', err && err.message ? err.message : err));
    this.day = dayKey();
    this.download = { today: 0, total: 0 };
    this.upload = { today: 0, total: 0 };
    this.loaded = false;
    this.saveTimer = null;
  }

  async load() {
    if (!this.file) {
      this.loaded = true;
      return this;
    }
    // 主文件读不出来时退到 .bak：升级/断电时宁可回到上一次快照，也不能从 0 开始。
    for (const file of [this.file, `${this.file}.bak`]) {
      try {
        const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
        this.day = typeof raw.day === 'string' ? raw.day : this.day;
        this.download = { today: num(raw.download && raw.download.today), total: num(raw.download && raw.download.total) };
        this.upload = { today: num(raw.upload && raw.upload.today), total: num(raw.upload && raw.upload.total) };
        break;
      } catch (err) {
        if (err.code !== 'ENOENT') this.onError(err);
      }
    }
    this.loaded = true;
    this.rollover();
    return this;
  }

  rollover() {
    const today = dayKey();
    if (this.day !== today) {
      this.day = today;
      this.download.today = 0;
      this.upload.today = 0;
      this.scheduleSave(0);
    }
  }

  /** kind: 'download' | 'upload' */
  add(kind, bytes) {
    const size = num(bytes);
    if (!size) return this.snapshot();
    this.rollover();
    const bucket = kind === 'upload' ? this.upload : this.download;
    bucket.today += size;
    bucket.total += size;
    this.scheduleSave();
    return this.snapshot();
  }

  snapshot() {
    return {
      day: this.day,
      download: { today: this.download.today, total: this.download.total },
      upload: { today: this.upload.today, total: this.upload.total },
    };
  }

  scheduleSave(delay = 800) {
    if (!this.file) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save().catch((err) => this.onError(err));
    }, delay);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  async save() {
    if (!this.file) return;
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    // 双保险：写盘前和旧文件比一次。内存里如果是 0（旧版本启动没 load、或加载失败），
    // 也不能把已经累计的历史覆盖成 0；同一天内「今日」同样只增不减。
    await this.reconcileFromDisk();
    const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(this.snapshot()), { mode: 0o600 });
    // 上一份留成 .bak：主文件写坏时还能退回去。
    await fsp.rename(this.file, `${this.file}.bak`).catch(() => {});
    await fsp.rename(tmp, this.file);
  }

  async reconcileFromDisk() {
    try {
      const raw = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      const sameDay = typeof raw.day === 'string' && raw.day === this.day;
      // 没 load 过说明内存里的数字只是本次启动后的增量：磁盘值当基数，加上增量。
      const additive = !this.loaded;
      for (const kind of ['download', 'upload']) {
        const old = raw[kind] || {};
        this[kind].total = additive ? num(old.total) + this[kind].total : Math.max(this[kind].total, num(old.total));
        if (sameDay) {
          this[kind].today = additive ? num(old.today) + this[kind].today : Math.max(this[kind].today, num(old.today));
        }
      }
      this.loaded = true;
    } catch {
      // 没有历史文件 / 读坏了：按内存里的值写，交给 .bak 兜底。
    }
  }

  stop() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }
}

module.exports = { TransferStats, dayKey };
