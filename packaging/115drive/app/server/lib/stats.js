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
    try {
      const raw = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      this.day = typeof raw.day === 'string' ? raw.day : this.day;
      this.download = { today: num(raw.download && raw.download.today), total: num(raw.download && raw.download.total) };
      this.upload = { today: num(raw.upload && raw.upload.today), total: num(raw.upload && raw.upload.total) };
    } catch (err) {
      if (err.code !== 'ENOENT') this.onError(err);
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
    const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(this.snapshot()), { mode: 0o600 });
    await fsp.rename(tmp, this.file);
  }

  stop() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }
}

module.exports = { TransferStats, dayKey };
