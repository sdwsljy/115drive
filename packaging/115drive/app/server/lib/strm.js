'use strict';

/**
 * STRM 媒体库：把网盘里的视频变成 NAS 上的 .strm 小文件，供 Emby / Jellyfin / Infuse 扫库。
 *
 * 设计要点（详见 docs/STRM方案.md）：
 *  - strm 里**不放 115 直链**（会过期），放本应用的播放地址 /p/<fileId>?sig=…，由播放端点现场换链；
 *  - 签名只签 fileId，不设过期；安全性靠内网 + 密钥轮换；
 *  - 写盘用 tmp + rename，内容没变就不写（避免 Emby 反复扫库）；
 *  - 状态文件记录「我们写过哪些 strm」，清理时只删自己写过的。
 */

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');

const { realpathLoose, isInside } = require('./safepath');

const STATE_VERSION = 1;
const VIDEO_EXT = ['mkv', 'mp4', 'avi', 'ts', 'm2ts', 'mov', 'wmv', 'flv', 'webm', 'mpg', 'mpeg', 'iso', 'rmvb'];
const DEFAULT_EXCLUDES = ['sample', 'trailer', '预告', '花絮'];
const BAD_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g;

function sanitizeName(name) {
  let out = String(name || '').replace(BAD_CHARS, '_').replace(/\s+/g, ' ').trim();
  if (!out) out = '_';
  if (out === '.' || out === '..') out = '_';
  // 预留 ".strm" 的位置，路径段控制在 120 字符以内（SMB/Windows 更稳）
  if (out.length > 120) {
    const dot = out.lastIndexOf('.');
    const ext = dot > 0 ? out.slice(dot) : '';
    out = out.slice(0, Math.max(1, 120 - ext.length)) + ext;
  }
  return out;
}

/** 校验网盘相对路径：只允许普通段，拒绝 `..`、绝对路径、空段和 NUL。 */
function safeStrmRel(rel) {
  const raw = String(rel || '').replace(/\\/g, '/');
  if (!raw || raw.startsWith('/')) return null;
  const parts = raw.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.includes('\0')) return null;
  }
  return parts.join('/');
}

function extOf(name) {
  const dot = String(name || '').lastIndexOf('.');
  return dot >= 0 ? String(name).slice(dot + 1).toLowerCase() : '';
}

function isVideo(name, extensions) {
  const list = Array.isArray(extensions) && extensions.length ? extensions : VIDEO_EXT;
  return list.includes(extOf(name));
}

function matchExclude(name, excludes) {
  const lower = String(name || '').toLowerCase();
  return (excludes || []).some((word) => word && lower.includes(String(word).toLowerCase()));
}

// 播放签名按 90 天一个窗口轮换：窗口内内容稳定、不会每次扫描都重写，
// 到期后旧链接自动失效，用户点一次「全量重建」即可换成新签名。
const SIG_TTL_SECONDS = 90 * 24 * 60 * 60;

function sigExpiry(now = Date.now()) {
  const seconds = Math.floor(now / 1000);
  return Math.floor(seconds / SIG_TTL_SECONDS) * SIG_TTL_SECONDS + SIG_TTL_SECONDS;
}

function sign(secret, fileId, exp = sigExpiry()) {
  return crypto
    .createHmac('sha256', String(secret || ''))
    .update(`strm:${fileId}:${exp}`)
    .digest('hex')
    .slice(0, 32);
}

function verify(secret, fileId, sig, exp) {
  const expires = Number(exp);
  if (!Number.isFinite(expires) || expires < Math.floor(Date.now() / 1000)) return false;
  const expect = sign(secret, fileId, expires);
  const got = String(sig || '');
  if (got.length !== expect.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(got));
  } catch {
    return false;
  }
}

// 应用自己的端口。播放地址默认就用它（播放器直连 NAS 的 8099 端口）。
const PLAY_PORT = 8099;

/** 端口可能被 TRIM_SERVICE_PORT / PORT 改写，生成播放地址时要跟着走。 */
function currentPlayPort() {
  return String(process.env.TRIM_SERVICE_PORT || process.env.PORT || PLAY_PORT);
}

/**
 * 解析「播放地址」：用户只填本机 IP / 主机名，端口一律用应用安装端口。
 *
 * 2.3.0 起这是硬规则：STRM 里必须显式带端口，并且只能是 http://<IP>:<安装端口>。
 * 旧版本保存的完整 URL（可能带 8099、/app/115drive 前缀）只取主机名，
 * 端口和路径都丢掉，避免升级后 STRM 还指向旧端口或网关地址。
 */
function normalizeBase(value) {
  let raw = String(value || '').trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return '';
  }
  if (!parsed.hostname) return '';
  const host = parsed.hostname.replace(/\.$/, '');
  if (!host) return '';
  return `http://${host}:${currentPlayPort()}`;
}

/** 从旧 baseUrl / 用户输入里提取端口，仅用于升级时判断安装端口是否变化。 */
function basePortOf(value) {
  let raw = String(value || '').trim();
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
  try {
    const parsed = new URL(raw);
    return parsed.port ? Number(parsed.port) : null;
  } catch {
    return null;
  }
}

function strmContent(baseUrl, fileId, secret) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const exp = sigExpiry();
  return `${base}/p/${encodeURIComponent(fileId)}?sig=${sign(secret, fileId, exp)}&exp=${exp}&v=2\n`;
}

/** 从已有的 .strm 内容里取回文件 id（全量同步时认领旧文件用）。 */
async function readStrmFileId(filePath) {
  try {
    const text = await fsp.readFile(filePath, 'utf8');
    const match = String(text).match(/\/p\/([^/\s?]+)\?/);
    return match ? decodeURIComponent(match[1]) : '';
  } catch {
    return '';
  }
}

/** 从索引里的 file 节点算出相对目录（segments 只含目录，不含文件名）。 */
function relativePath(file, { keepRootName = false } = {}) {
  const segments = Array.isArray(file.segments) ? file.segments.slice() : String(file.path || '').split(' / ');
  if (!keepRootName && segments.length && /^全部文件$/.test(segments[0])) segments.shift();
  const dirs = segments.filter(Boolean).map(sanitizeName);
  return dirs.length ? path.join(...dirs) : '';
}

/** 播放地址或密钥变了，已生成的 strm 内容就过期了：用指纹判断要不要整批重写。 */
function contentKeyOf(baseUrl, secret) {
  return crypto
    .createHash('sha1')
    .update(`${String(baseUrl || '')}|${String(secret || '')}|${sigExpiry()}`)
    .digest('hex')
    .slice(0, 16);
}

function scopeError(code, message) {
  return Object.assign(new Error(message || 'STRM 生成范围不可用，请先更新索引并重新选择范围'), {
    status: 409,
    code: code || 'STRM_SCOPE_UNRESOLVED',
  });
}

class StrmLibrary {
  constructor({ stateFile, index, getSettings, onError }) {
    this.stateFile = stateFile;
    this.index = index;
    this.getSettings = getSettings || (() => ({}));
    this.onError = onError || console.error;
    this.entries = new Map(); // fileId -> [relPath, mtime, size]
    this.loaded = false;
    this.task = null;
    this.cancelled = false;
    this.state = 'idle';
    this.progress = { running: false, total: 0, done: 0, created: 0, removed: 0, skipped: 0, failed: 0, current: '' };
    this.lastRunAt = 0;
    this.lastDryRun = null;
    // 上次写盘时用的内容指纹（访问地址 + 密钥）。地址一改，所有 strm 的内容都得重写。
    this.contentKey = '';
    // 自动同步：每 intervalMinutes 做一次增量，每 fullIntervalHours 做一次全量。
    this.lastIncrementalAt = 0;
    this.lastFullAt = 0;
    this.schedTimer = null;
    this.schedule = { enabled: true, intervalMinutes: 30, fullIntervalHours: 24 };
  }

  async load() {
    try {
      const data = JSON.parse(await fsp.readFile(this.stateFile, 'utf8'));
      if (data && Number(data.version) === STATE_VERSION && Array.isArray(data.files)) {
        for (const row of data.files) {
          if (Array.isArray(row) && row[0]) this.entries.set(String(row[0]), [row[1], row[2], row[3]]);
        }
      }
      this.lastRunAt = Number(data && data.lastRunAt) || 0;
      this.lastIncrementalAt = Number(data && data.lastIncrementalAt) || 0;
      this.lastFullAt = Number(data && data.lastFullAt) || 0;
      this.contentKey = String((data && data.contentKey) || '');
    } catch (err) {
      if (err.code !== 'ENOENT') this.onError(err);
      this.entries.clear();
    }
    this.loaded = true;
    return this;
  }

  async save() {
    const payload = {
      version: STATE_VERSION,
      contentKey: this.contentKey,
      lastRunAt: this.lastRunAt,
      lastIncrementalAt: this.lastIncrementalAt,
      lastFullAt: this.lastFullAt,
      files: [...this.entries.entries()].map(([id, v]) => [id, v[0], v[1], v[2]]),
    };
    await fsp.mkdir(path.dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
    await fsp.rename(tmp, this.stateFile);
    return payload.files.length;
  }

  /**
   * 运行前校验当前范围是否可以安全解析。
   * 返回错误时不删除任何文件，也不进入 plan/adoptExisting。
   */
  assertScope(settings = this.getSettings()) {
    const cids = Array.isArray(settings && settings.cids) ? settings.cids : [];
    const index = this.index;
    if (!index) throw scopeError('INDEX_NOT_READY', '本地索引尚未建立，请先更新索引后再生成 STRM');
    if (typeof index.resolveScope === 'function') {
      const resolved = index.resolveScope(cids);
      if (!resolved || resolved.ok === false) {
        throw scopeError((resolved && resolved.code) || 'SCOPE_UNRESOLVED', resolved && resolved.message);
      }
      return resolved;
    }
    if (index.ready === false) throw scopeError('INDEX_NOT_READY', '本地索引正在更新或尚未就绪，请稍后再试');
    return { ok: true };
  }

  /** 计算这次要新增/更新/删除的清单（不写盘）。 */
  plan(baseUrl) {
    const settings = this.getSettings();
    const currentBase = String(baseUrl || settings.baseUrl || '');
    const currentKey = contentKeyOf(currentBase, settings.secret);
    // 老版本 state 没有指纹：内容可能已经不对，宁可整批重写一次。
    const contentChanged = this.entries.size > 0 && this.contentKey !== currentKey;
    const extensions = settings.extensions && settings.extensions.length ? settings.extensions : VIDEO_EXT;
    const excludes = Array.isArray(settings.excludes) ? settings.excludes : DEFAULT_EXCLUDES;
    const minBytes = Math.max(0, Number(settings.minSizeMB) || 0) * 1024 * 1024;
    // 范围解析失败/未展开时直接抛错，绝不能把空文件列表当作“全部删除”。
    this.assertScope(settings);
    const files = this.index && this.index.ready ? this.index.collectFiles({ cids: settings.cids }) : [];

    const want = new Map();
    let filtered = 0;
    for (const file of files) {
      if (!file || file.isDir) continue;
      if (!isVideo(file.name, extensions)) {
        filtered += 1;
        continue;
      }
      if (minBytes && Number(file.size) > 0 && Number(file.size) < minBytes) {
        filtered += 1;
        continue;
      }
      if (matchExclude(file.name, excludes)) {
        filtered += 1;
        continue;
      }
      const dir = relativePath(file);
      const name = sanitizeName(file.name).replace(/\.[^.]+$/, '') + '.strm';
      const relPath = dir ? path.join(dir, name) : name;
      const mtime = Number(file.updatedAt) || 0;
      want.set(String(file.id), [relPath, mtime, Number(file.size) || 0]);
    }

    const created = [];
    const updated = [];
    const unchanged = [];
    for (const [id, meta] of want) {
      const old = this.entries.get(id);
      if (!old) created.push({ id, relPath: meta[0], mtime: meta[1], size: meta[2] });
      else if (contentChanged || old[0] !== meta[0] || Number(old[1]) !== meta[1]) {
        updated.push({ id, relPath: meta[0], mtime: meta[1], size: meta[2], from: old[0], contentChanged });
      }
      else unchanged.push({ id, relPath: meta[0] });
    }
    const removed = [];
    for (const [id, old] of this.entries) {
      if (!want.has(id)) removed.push({ id, relPath: old[0] });
    }

    return {
      contentChanged,
      contentKey: currentKey,
      created,
      updated,
      removed,
      unchanged,
      filtered,
      totalFiles: files.length,
      stats: {
        total: want.size,
        create: created.length,
        update: updated.length,
        remove: removed.length,
        unchanged: unchanged.length,
        filtered,
      },
    };
  }

  /** 执行生成；dryRun 只算不写。 */
  scan({ dryRun = false, baseUrl, onProgress, mode = 'auto' } = {}) {
    if (this.task) return this.task;
    this.cancelled = false;
    this.state = 'running';
    this.lastMode = mode === 'full' ? 'full' : mode === 'incremental' ? 'incremental' : 'auto';
    const settings = this.getSettings();
    const startedAt = Date.now();
    this.task = this.run({ dryRun, settings, baseUrl, onProgress, mode: this.lastMode })
      .catch((err) => {
        this.state = 'error';
        this.onError(err);
        throw err;
      })
      .finally(() => {
        this.durationMs = Date.now() - startedAt;
        this.task = null;
        if (this.state === 'running') this.state = 'idle';
        this.scheduleNext();
      });
    return this.task;
  }

  async run({ dryRun, settings, baseUrl, onProgress, mode = 'auto' }) {
    let root = String(settings.dir || '').trim();
    if (!root) {
      const err = new Error('还没有设置 STRM 输出目录');
      err.status = 400;
      err.code = 'NO_STRM_DIR';
      throw err;
    }
    if (!baseUrl) {
      const err = new Error('无法确定播放地址（请在设置里填写“访问地址”）');
      err.status = 400;
      err.code = 'NO_BASE_URL';
      throw err;
    }
    // 必须在 adoptExisting / plan 之前校验范围：范围不可解析时不动磁盘、不改 entries。
    this.assertScope(settings);
    // 输出目录本身可能是符号链接：统一换成真实路径，后面所有写/删都按这个根校验。
    root = realpathLoose(root);
    // 全量：先把磁盘上已有的 strm 认领回来，再算差异，否则网盘删掉的文件删不掉。
    const full = mode === 'full';
    if (full && !dryRun) await this.adoptExisting(root);
    const plan = this.plan(baseUrl);
    this.progress = {
      running: true,
      dryRun: Boolean(dryRun),
      total: plan.created.length + plan.updated.length + plan.removed.length,
      done: 0,
      created: 0,
      updated: 0,
      removed: 0,
      skipped: plan.unchanged.length,
      filtered: plan.filtered,
      failed: 0,
      current: '',
      totalFiles: plan.totalFiles,
    };
    this.lastDryRun = { at: Date.now(), stats: plan.stats, sample: plan.created.slice(0, 20), removedSample: plan.removed.slice(0, 20) };
    if (dryRun) {
      this.progress.running = false;
      this.state = 'idle';
      return this.lastDryRun;
    }

    await fsp.mkdir(root, { recursive: true });
    const samples = [];

    const write = async (item) => {
      try {
        const rel = safeStrmRel(item.relPath);
        if (!rel) throw new Error(`非法的 STRM 相对路径：${item.relPath}`);
        const target = path.join(root, rel);
        if (!isInside([root], target)) throw new Error(`STRM 路径越出输出目录：${item.relPath}`);
        const content = strmContent(baseUrl, item.id, settings.secret);
        const dir = path.dirname(target);
        await fsp.mkdir(dir, { recursive: true });
        let same = false;
        try {
          same = (await fsp.readFile(target, 'utf8')) === content;
        } catch {
          same = false;
        }
        if (!same) {
          const tmp = `${target}.tmp`;
          await fsp.writeFile(tmp, content, 'utf8');
          await fsp.rename(tmp, target);
        }
        this.entries.set(item.id, [item.relPath, item.mtime, item.size]);
        if (samples.length < 5) samples.push({ relPath: item.relPath, url: content.trim() });
        this.progress.created += 1;
      } catch (err) {
        this.progress.failed += 1;
        this.onError(err);
      }
      this.progress.done += 1;
      this.progress.current = item.relPath;
      if (onProgress) onProgress(this.progress);
    };

    for (const item of plan.created) {
      if (this.cancelled) break;
      await write(item);
    }
    for (const item of plan.updated) {
      if (this.cancelled) break;
      // 路径变了：先删旧文件
      if (item.from && item.from !== item.relPath) {
        const fromRel = safeStrmRel(item.from);
        if (fromRel && isInside([root], path.join(root, fromRel))) {
          await fsp.rm(path.join(root, fromRel), { force: true }).catch(() => {});
        }
      }
      await write(item);
    }
    for (const item of plan.removed) {
      if (this.cancelled) break;
      try {
        const rel = safeStrmRel(item.relPath);
        if (!rel) throw new Error(`非法的 STRM 相对路径：${item.relPath}`);
        const target = path.join(root, rel);
        if (!isInside([root], target)) throw new Error(`STRM 路径越出输出目录：${item.relPath}`);
        await fsp.rm(target, { force: true });
        await pruneEmptyDirs(root, path.dirname(rel));
        this.entries.delete(item.id);
        this.progress.removed += 1;
      } catch (err) {
        this.progress.failed += 1;
        this.onError(err);
      }
      this.progress.done += 1;
      if (onProgress) onProgress(this.progress);
    }

    const now = Date.now();
    this.lastRunAt = now;
    if (!dryRun) {
      // 记住这次写盘用的内容指纹：下次 plan 据此判断「地址/密钥变了要整批重写」。
      this.contentKey = plan.contentKey || this.contentKey;
      if (full) this.lastFullAt = now;
      else this.lastIncrementalAt = now;
    }
    this.lastSamples = samples;
    await this.save();
    this.progress.running = false;
    this.state = 'idle';
    return this.progress;
  }

  cancel() {
    this.cancelled = true;
    return { ok: true, cancelled: true };
  }

  /** 清空已生成的清单（重建用）：只删自己记过的条目，不会碰别人的文件。 */
  reset() {
    this.entries.clear();
    this.lastDryRun = null;
    this.lastRunAt = 0;
    this.state = 'idle';
    this.progress = null;
    return this.save().catch((err) => this.onError(err));
  }

  // ------------------------------------------------------------ 自动同步

  /** 归一化自动同步设置：增量最短 5 分钟，全量最短 1 小时。 */
  setSchedule(cfg = {}) {
    const enabled = cfg.enabled !== false;
    const intervalMinutes = Math.min(1440, Math.max(5, Math.round(Number(cfg.intervalMinutes) || 30)));
    const fullIntervalHours = Math.min(168, Math.max(1, Math.round(Number(cfg.fullIntervalHours) || 24)));
    this.schedule = { enabled, intervalMinutes, fullIntervalHours };
    this.scheduleNext();
    return this.scheduleStatus();
  }

  /** 下一次增量/全量的时间点（都基于“上一次实际执行时间”，没有就按现在算）。 */
  scheduleStatus(now = Date.now()) {
    const { enabled, intervalMinutes, fullIntervalHours } = this.schedule;
    const incBase = this.lastIncrementalAt || now;
    const fullBase = this.lastFullAt || now;
    const nextIncrementalAt = incBase + intervalMinutes * 60 * 1000;
    const nextFullAt = fullBase + fullIntervalHours * 60 * 60 * 1000;
    return {
      enabled,
      intervalMinutes,
      fullIntervalHours,
      lastIncrementalAt: this.lastIncrementalAt,
      lastFullAt: this.lastFullAt,
      nextIncrementalAt,
      nextFullAt,
      // 两个时间点取最近的，真正触发时再判断该跑增量还是全量
      nextRunAt: Math.min(nextIncrementalAt, nextFullAt),
    };
  }

  /** 排下一个定时器（只会有一个）。 */
  scheduleNext() {
    if (this.schedTimer) {
      clearTimeout(this.schedTimer);
      this.schedTimer = null;
    }
    const status = this.scheduleStatus();
    if (!status.enabled) return;
    const delay = Math.max(1000, status.nextRunAt - Date.now());
    this.schedTimer = setTimeout(() => {
      this.schedTimer = null;
      this.runScheduled().catch((err) => this.onError(err));
    }, Math.min(delay, 0x7fffffff));
    // 定时器不应该把进程钉住（应用停止时能正常退出）
    if (this.schedTimer.unref) this.schedTimer.unref();
  }

  /** 定时触发：没配目录、索引没建、正在跑，都只往后顺延，不报错。 */
  async runScheduled() {
    const settings = this.getSettings();
    const ready = this.index && this.index.ready;
    if (!this.schedule.enabled || !settings.dir || !ready || this.task) {
      this.schedTimer = setTimeout(() => {
        this.schedTimer = null;
        this.runScheduled().catch((err) => this.onError(err));
      }, 10 * 60 * 1000);
      if (this.schedTimer.unref) this.schedTimer.unref();
      return;
    }
    // 范围目录失效/索引中还有没展开的子树时不要删任何东西，下一轮再试。
    try {
      this.assertScope(settings);
    } catch (err) {
      this.onError(err);
      this.schedTimer = setTimeout(() => {
        this.schedTimer = null;
        this.runScheduled().catch((e) => this.onError(e));
      }, 10 * 60 * 1000);
      if (this.schedTimer.unref) this.schedTimer.unref();
      return;
    }
    const status = this.scheduleStatus();
    const full = Date.now() >= status.nextFullAt;
    try {
      await this.scan({ mode: full ? 'full' : 'incremental', baseUrl: settings.baseUrl || '' });
    } catch (err) {
      this.onError(err);
    }
    this.scheduleNext();
  }

  stopScheduler() {
    if (this.schedTimer) {
      clearTimeout(this.schedTimer);
      this.schedTimer = null;
    }
  }

  /**
   * 全量同步前，把磁盘上已经存在的 strm 认领回清单。
   *
   * 只清空清单再生成有个漏洞：网盘里删掉的文件对应的 strm 永远没人删。
   * 这里读一遍输出目录里的 .strm，从内容里取出文件 id，再按索引补上云端
   * 的更新时间/大小 —— 这样 plan() 就能正确算出“哪些该删、哪些没变”。
   */
  async adoptExisting(root) {
    const adopted = new Map();
    const walk = async (dir, rel) => {
      let list;
      try {
        list = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of list) {
        const abs = path.join(dir, item.name);
        const nextRel = rel ? path.join(rel, item.name) : item.name;
        if (item.isDirectory()) {
          await walk(abs, nextRel);
          continue;
        }
        if (!item.isFile() || !/\.strm$/i.test(item.name)) continue;
        const id = await readStrmFileId(abs);
        if (id) adopted.set(id, nextRel);
      }
    };
    await walk(root, '');
    this.entries = new Map();
    for (const [id, relPath] of adopted) {
      const node = this.index && this.index.node ? this.index.node(id) : null;
      const mtime = Number(node && node.updatedAt) || 0;
      const size = Number(node && node.size) || 0;
      this.entries.set(id, [relPath, mtime, size]);
    }
    return this.entries.size;
  }

  status() {
    const settings = this.getSettings();
    return {
      dir: settings.dir || '',
      baseUrl: settings.baseUrl || '',
      mode: settings.mode || 'proxy',
      concurrency: settings.concurrency || 3,
      total: this.entries.size,
      lastRunAt: this.lastRunAt,
      lastMode: this.lastMode || 'auto',
      state: this.state,
      progress: this.progress,
      lastDryRun: this.lastDryRun,
      samples: this.lastSamples || [],
      schedule: this.scheduleStatus(),
    };
  }
}

/** 删完成列后，把变空的目录一并删掉（只删到 root 为止）。 */
async function pruneEmptyDirs(root, relDir) {
  if (!relDir || relDir === '.' || relDir === '') return;
  let current = safeStrmRel(relDir);
  if (!current) return;
  for (;;) {
    const abs = path.join(root, current);
    if (!isInside([root], abs)) return;
    if (path.resolve(abs) === path.resolve(root)) return;
    try {
      const left = await fsp.readdir(abs);
      if (left.length) return;
      await fsp.rmdir(abs);
    } catch {
      return;
    }
    current = path.dirname(current);
    if (current === '.' || current === '/') return;
  }
}

module.exports = {
  StrmLibrary,
  normalizeBase,
  basePortOf,
  PLAY_PORT,
  currentPlayPort,
  sigExpiry,
  VIDEO_EXT,
  DEFAULT_EXCLUDES,
  STATE_VERSION,
  sanitizeName,
  isVideo,
  matchExclude,
  relativePath,
  sign,
  verify,
  strmContent,
  pruneEmptyDirs,
};
