'use strict';

/**
 * 本地目录 ↔ 115 目录的双向增量同步（支持多个同步任务）。
 *
 * 设计要点：
 *  - 每个任务独立保存同步状态（“上次同步时两边的样子”），用来区分「新增」和「被删除」；
 *  - 内容比较只认 size + 修改时间，不做哈希（大文件哈希太慢，115 侧也没法算）；
 *  - 删除策略两种：mirror（镜像删除）/ keep（保守，一边删了从另一边恢复）；
 *  - 方向：both / up / down；动作并发由任务的 concurrency 控制，
 *    API 的 QPS 仍由 Api115 自带限流器兜底，上传/下载分别复用 Uploader 与 DownloadManager。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const STATE_VERSION = 2;
// 刚同步完的文件如果在网盘侧查不到，先认为是索引延迟，宽限期内重传而不是删本地。
const RECENT_SYNC_GRACE_MS = 10 * 60 * 1000;
const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 1440;
const MAX_DIRS = 5000;
const MAX_FILES = 50000;
const MAX_TASKS = 20;
const DEFAULT_EXCLUDES = [
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  '@eaDir',
  '#recycle',
  '$RECYCLE.BIN',
  '.partial',
  '.part',
  '.tmp',
  '.crdownload',
];

const DIRECTIONS = ['both', 'up', 'down'];
const DELETE_POLICIES = ['mirror', 'keep'];

function toNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max, fallback) {
  const n = Math.trunc(toNumber(value, fallback));
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function normalizeExcludes(input) {
  const list = Array.isArray(input)
    ? input
    : String(input || '')
        .split(/[,\n]/)
        .map((item) => item.trim());
  const seen = new Set();
  for (const raw of list) {
    const name = String(raw || '').trim();
    if (!name) continue;
    seen.add(name);
    if (seen.size >= 100) break;
  }
  return [...seen];
}

function normalizeSettings(raw = {}) {
  const direction = DIRECTIONS.includes(raw.direction) ? raw.direction : 'both';
  const deletePolicy = DELETE_POLICIES.includes(raw.deletePolicy) ? raw.deletePolicy : 'mirror';
  const name = String(raw.name || '').trim().slice(0, 60);
  return {
    name,
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    localDir: String(raw.localDir || ''),
    cloudCid: String(raw.cloudCid || '0'),
    cloudPath: String(raw.cloudPath || ''),
    direction,
    deletePolicy,
    intervalMinutes: clamp(raw.intervalMinutes, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES, 30),
    concurrency: clamp(raw.concurrency, 1, 4, 2),
    maxFileMB: clamp(raw.maxFileMB, 0, 1024 * 1024, 0),
    excludes: Array.isArray(raw.excludes) && raw.excludes.length
      ? normalizeExcludes(raw.excludes)
      : normalizeExcludes(DEFAULT_EXCLUDES),
  };
}

/** 相对路径统一用 / 分隔，便于和网盘路径对齐。 */
function toRel(...parts) {
  return parts
    .filter((part) => part !== undefined && part !== null && part !== '')
    .map((part) => String(part).replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');
}

function isExcluded(rel, excludes) {
  const name = rel.split('/').pop() || '';
  const lower = name.toLowerCase();
  return excludes.some((item) => {
    const probe = String(item).toLowerCase();
    if (!probe) return false;
    if (probe.startsWith('*.')) return lower.endsWith(probe.slice(1));
    if (probe.startsWith('.')) return lower.endsWith(probe);
    return lower === probe;
  });
}

/** 递归列出本地目录里的文件（跳过符号链接与排除项）。 */
async function walkLocal(root, { excludes = DEFAULT_EXCLUDES, maxFiles = MAX_FILES } = {}) {
  const files = new Map();
  const dirs = new Set(['']);
  let truncated = false;

  async function visit(dir, prefix) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = toRel(prefix, entry.name);
      if (isExcluded(rel, excludes)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        dirs.add(rel);
        await visit(full, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.size >= maxFiles) {
        truncated = true;
        return;
      }
      const st = await fsp.stat(full);
      files.set(rel, { size: st.size, mtime: Math.round(st.mtimeMs) });
    }
  }

  await visit(root, '');
  return { files, dirs, truncated };
}

/**
 * 优先用本机索引列举网盘目录：索引里已经是完整的树时完全不请求 115。
 * 只有「没被完整列举过的目录」（深度截断/新目录）才回源一次，并顺手让索引补录。
 */
async function walkCloudFromIndex(index, cid, { maxDirs = MAX_DIRS, maxFiles = MAX_FILES, onMissing } = {}) {
  const files = new Map();
  const dirs = new Map([['', String(cid)]]);
  const queue = [{ id: String(cid), prefix: '' }];
  let truncated = false;
  let indexed = 0;
  let fetched = 0;

  while (queue.length) {
    const { id, prefix } = queue.shift();
    if (!index.isExpanded(id)) {
      if (onMissing) onMissing(id);
      return null; // 交给调用方回源这一层
    }
    const items = index.childrenOf(id, { offset: 0, limit: 100000 }) || [];
    indexed += items.length;
    for (const item of items) {
      const rel = toRel(prefix, item.name);
      if (item.isDir) {
        if (dirs.size >= maxDirs) {
          truncated = true;
          continue;
        }
        dirs.set(rel, String(item.id));
        queue.push({ id: String(item.id), prefix: rel });
      } else {
        if (files.size >= maxFiles) {
          truncated = true;
          continue;
        }
        files.set(rel, {
          id: String(item.id),
          size: toNumber(item.size),
          updatedAt: toNumber(item.updatedAt),
          pickCode: '',
        });
      }
    }
  }
  return { files, dirs, truncated, indexed, fetched };
}

/** 索引里没有的层回落一次 API，并把这一层补进索引，下次就纯本地了。 */
async function walkCloudHybrid(index, api, cid, options = {}) {
  if (!index || typeof index.isExpanded !== 'function') return walkCloud(api, cid, options);
  const ready = typeof index.status === 'function' ? index.status().ready : false;
  if (!ready) return walkCloud(api, cid, options);
  const quick = await walkCloudFromIndex(index, cid, options);
  if (quick) return { ...quick, source: 'index' };
  const result = await walkCloud(api, cid, options);
  return { ...result, source: 'api' };
}

/** BFS 列出网盘目录（相对同步根）下的全部文件与目录。 */
async function walkCloud(api, cid, { maxDirs = MAX_DIRS, maxFiles = MAX_FILES } = {}) {
  const files = new Map();
  const dirs = new Map([['', String(cid)]]);
  const queue = [{ cid: String(cid), prefix: '' }];
  let truncated = false;

  while (queue.length) {
    const { cid: current, prefix } = queue.shift();
    let offset = 0;
    for (;;) {
      const page = await api.listDir(current, {
        offset,
        limit: 1150,
        order: 'file_name',
        asc: true,
      });
      const items = Array.isArray(page.files) ? page.files : [];
      for (const item of items) {
        const rel = toRel(prefix, item.name);
        if (item.isDir) {
          if (dirs.size >= maxDirs) {
            truncated = true;
            continue;
          }
          dirs.set(rel, String(item.id));
          queue.push({ cid: String(item.id), prefix: rel });
        } else {
          if (files.size >= maxFiles) {
            truncated = true;
            continue;
          }
          files.set(rel, {
            id: String(item.id),
            size: toNumber(item.size),
            updatedAt: toNumber(item.updatedAt),
            pickCode: item.pickCode || '',
          });
        }
      }
      offset += items.length;
      const total = toNumber(page.total, 0);
      if (!items.length) break;
      if (total > 0 && offset >= total) break;
      if (total <= 0 && items.length < 1150) break;
    }
  }

  return { files, dirs, truncated };
}

/**
 * 纯函数：算出要执行的动作。方便单测，不碰网络与磁盘。
 * state: Map<rel, {cloudId, size, mtime}>
 */
function diff({ local, cloud, state = new Map(), settings, cloudScannedAt = 0 }) {
  const direction = settings.direction === 'up' || settings.direction === 'down' ? settings.direction : 'both';
  const policy = settings.deletePolicy === 'keep' ? 'keep' : 'mirror';
  const maxBytes = toNumber(settings.maxFileMB) * 1024 * 1024;

  const actions = [];
  const stats = {
    uploads: 0,
    downloads: 0,
    deleteLocal: 0,
    deleteCloud: 0,
    skipped: 0,
    conflicts: 0,
    filtered: 0,
    skippedStale: 0,
    // 网盘上有、本地还没有，但下载队列里已经在下的：跳过即可，不要重复加任务。
    skippedBusy: 0,
    bytesUp: 0,
    bytesDown: 0,
  };

  const rels = new Set([...local.keys(), ...cloud.keys()]);
  for (const rel of [...rels].sort()) {
    const L = local.get(rel);
    const C = cloud.get(rel);
    const S = state.get(rel);

    const push = (action) => {
      if (maxBytes > 0 && action.type === 'upload' && action.size > maxBytes) {
        stats.filtered += 1;
        return;
      }
      actions.push(action);
    };

    if (L && C) {
      if (L.size === C.size) {
        stats.skipped += 1;
        continue;
      }
      const localNewer = (L.mtime || 0) > (C.updatedAt || 0);
      const bothChanged = Boolean(S) && (L.mtime || 0) > (S.mtime || 0) && (C.updatedAt || 0) > (S.mtime || 0);
      if (bothChanged) stats.conflicts += 1;
      if (direction === 'down' || (direction === 'both' && !localNewer)) {
        push({ type: 'download', rel, id: C.id, name: path.basename(rel), size: C.size, pickCode: C.pickCode, conflict: bothChanged });
        stats.downloads += 1;
        stats.bytesDown += C.size || 0;
      } else if (direction === 'up' || direction === 'both') {
        push({ type: 'upload', rel, name: path.basename(rel), size: L.size, mtime: L.mtime, conflict: bothChanged });
        stats.uploads += 1;
        stats.bytesUp += L.size || 0;
      } else {
        stats.skipped += 1;
      }
      continue;
    }

    if (L && !C) {
      if (S) {
        // 刚同步过却查不到网盘文件：115 的目录索引有延迟，这时删本地会丢数据，改为重传一次。
        const recentlySynced = Date.now() - (Number(S.mtime) || 0) < RECENT_SYNC_GRACE_MS;
        if (recentlySynced && direction !== 'down') {
          push({ type: 'upload', rel, name: path.basename(rel), size: L.size, mtime: L.mtime, reason: 'cloud-missing-recent' });
          stats.uploads += 1;
          stats.bytesUp += L.size || 0;
          continue;
        }
        // 索引快照比这条记录的同步时间还旧：可能是索引没刷新，不能据此删本地文件。
        if (cloudScannedAt && (Number(S.mtime) || 0) > cloudScannedAt) {
          stats.skippedStale += 1;
          continue;
        }
        // 上次同步时两边都有，现在网盘没了 → 网盘侧删除
        if (policy === 'mirror' && direction !== 'up') {
          push({ type: 'deleteLocal', rel, size: L.size });
          stats.deleteLocal += 1;
        } else if (direction !== 'down') {
          push({ type: 'upload', rel, name: path.basename(rel), size: L.size, mtime: L.mtime, reason: 'cloud-missing' });
          stats.uploads += 1;
          stats.bytesUp += L.size || 0;
        } else {
          stats.skipped += 1;
        }
      } else if (direction !== 'down') {
        push({ type: 'upload', rel, name: path.basename(rel), size: L.size, mtime: L.mtime, reason: 'new-local' });
        stats.uploads += 1;
        stats.bytesUp += L.size || 0;
      } else {
        stats.skipped += 1;
      }
      continue;
    }

    if (!L && C) {
      if (S) {
        // 上次同步时两边都有，现在本地没了 → 本地侧删除
        if (policy === 'mirror' && direction !== 'down') {
          push({ type: 'deleteCloud', rel, id: C.id });
          stats.deleteCloud += 1;
        } else if (direction !== 'up') {
          push({ type: 'download', rel, id: C.id, name: path.basename(rel), size: C.size, pickCode: C.pickCode, reason: 'local-missing' });
          stats.downloads += 1;
          stats.bytesDown += C.size || 0;
        } else {
          stats.skipped += 1;
        }
      } else if (direction !== 'up') {
        push({ type: 'download', rel, id: C.id, name: path.basename(rel), size: C.size, pickCode: C.pickCode, reason: 'new-cloud' });
        stats.downloads += 1;
        stats.bytesDown += C.size || 0;
      } else {
        stats.skipped += 1;
      }
    }
  }

  return { actions, stats };
}

function emptyProgress() {
  return {
    phase: '',
    done: 0,
    total: 0,
    uploaded: 0,
    downloaded: 0,
    deletedLocal: 0,
    deletedCloud: 0,
    skipped: 0,
    conflicts: 0,
    failed: 0,
    current: '',
    bytes: 0,
    totalBytes: 0,
    currentSize: 0,
    currentReceived: 0,
    startedAt: 0,
    sampleAt: 0,
    sampleBytes: 0,
  };
}

/**
 * 多个同步任务的管理器：任务元数据存 tasks.json，每个任务的同步基线存 <id>.state.json。
 */
class SyncManager {
  constructor({ dir, getApi, getUploader, downloads, onError, roots, getIndex, getConcurrency } = {}) {
    this.dir = path.resolve(String(dir || 'sync'));
    this.getApi = getApi;
    this.getUploader = getUploader;
    this.downloads = downloads;
    this.onError = onError || ((err) => console.error('[115drive] sync error:', err && err.message ? err.message : err));
    this.roots = typeof roots === 'function' ? roots : () => (Array.isArray(roots) ? roots : []);
    this.getIndex = typeof getIndex === 'function' ? getIndex : () => null;
    this.getConcurrency = typeof getConcurrency === 'function' ? getConcurrency : () => 0;
    this.tasks = new Map();
    this.loaded = false;
    this.schedTimer = null;
  }

  indexFile() {
    return path.join(this.dir, 'tasks.json');
  }

  stateFile(id) {
    return path.join(this.dir, `${id}.state.json`);
  }

  /** 新建任务：id 稳定、目录必须在白名单里。 */
  create(input = {}) {
    if (this.tasks.size >= MAX_TASKS) {
      throw Object.assign(new Error(`最多 ${MAX_TASKS} 个同步任务`), { status: 400, code: 'TOO_MANY_TASKS' });
    }
    const settings = normalizeSettings(input);
    if (!settings.localDir) {
      throw Object.assign(new Error('请选择本地目录'), { status: 400, code: 'NO_LOCAL_DIR' });
    }
    settings.localDir = this.confineDir(settings.localDir);
    const id = `s${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
    if (!settings.name) settings.name = path.basename(settings.localDir) || '同步任务';
    const task = this.makeTask(id, settings);
    this.tasks.set(id, task);
    this.scheduleNext(task);
    return this.view(task);
  }

  /** 修改任务；换本地目录会重置基线（路径体系变了）。 */
  update(id, patch = {}) {
    const task = this.tasks.get(String(id));
    if (!task) throw Object.assign(new Error('同步任务不存在'), { status: 404, code: 'TASK_NOT_FOUND' });
    const merged = normalizeSettings({ ...task.settings, ...patch });
    if (merged.localDir) merged.localDir = this.confineDir(merged.localDir);
    const movedDir = merged.localDir !== task.settings.localDir;
    task.settings = merged;
    if (movedDir) task.state = new Map();
    this.scheduleNext(task);
    this.persist(task).catch((err) => this.onError(err));
    return this.view(task);
  }

  async remove(id) {
    const task = this.tasks.get(String(id));
    if (!task) throw Object.assign(new Error('同步任务不存在'), { status: 404, code: 'TASK_NOT_FOUND' });
    if (task.timer) clearTimeout(task.timer);
    this.tasks.delete(String(id));
    await fsp.rm(this.stateFile(task.id), { force: true }).catch(() => {});
    await this.saveIndex();
    return true;
  }

  confineDir(dir) {
    const resolved = path.resolve(String(dir));
    // 数据盘下的目录一律放行：卷根用 listVolumes/环境变量推导不一定全，
    // 但 /vol1、/vol2 这种命名是飞牛固定的，写不进去时同步会在文件级报错。
    if (/^\/vol[1-9]\d*(\/|$)/.test(resolved)) return resolved;
    const roots = (this.roots() || []).map((root) => path.resolve(String(root)));
    if (!roots.length) return resolved;
    const inside = roots.some((root) => resolved === root || resolved.startsWith(root + path.sep));
    if (!inside) {
      throw Object.assign(new Error('同步目录必须在数据盘或已授权的目录里'), { status: 403, code: 'OUT_OF_SCOPE' });
    }
    return resolved;
  }

  makeTask(id, settings) {
    return {
      id,
      settings,
      state: new Map(),
      progress: emptyProgress(),
      status: 'idle',
      error: '',
      lastRunAt: 0,
      lastSummary: null,
      nextRunAt: 0,
      timer: null,
      running: null,
      cancelled: false,
      paused: false,
      saveTimer: null,
    };
  }

  async load() {
    this.loaded = true;
    try {
      const raw = await fsp.readFile(this.indexFile(), 'utf8');
      const data = JSON.parse(raw);
      const list = Array.isArray(data && data.tasks) ? data.tasks : [];
      for (const item of list.slice(0, MAX_TASKS)) {
        if (!item || !item.id) continue;
        const settings = normalizeSettings(item.settings || item);
        const task = this.makeTask(String(item.id), settings);
        task.lastRunAt = toNumber(item.lastRunAt);
        task.lastSummary = item.lastSummary || null;
        task.paused = Boolean(item.paused);
        this.tasks.set(task.id, task);
        await this.loadState(task);
      }
    } catch (err) {
      if (err.code !== 'ENOENT') this.onError(err);
    }
    for (const task of this.tasks.values()) this.scheduleNext(task);
    return this;
  }

  async loadState(task) {
    try {
      const raw = await fsp.readFile(this.stateFile(task.id), 'utf8');
      const data = JSON.parse(raw);
      const entries = data && data.entries && typeof data.entries === 'object' ? data.entries : {};
      for (const [rel, value] of Object.entries(entries)) {
        if (!value) continue;
        task.state.set(rel, {
          cloudId: value.cloudId ? String(value.cloudId) : '',
          size: toNumber(value.size),
          mtime: toNumber(value.mtime),
        });
      }
    } catch (err) {
      if (err.code !== 'ENOENT') this.onError(err);
    }
  }

  async saveIndex() {
    // 串行化：定时器和保存按钮可能同时触发两次写，共用一个 tmp 会被抢（rename ENOENT）。
    const run = async () => {
      const payload = {
        version: STATE_VERSION,
        tasks: [...this.tasks.values()].map((task) => ({
          id: task.id,
          settings: task.settings,
          lastRunAt: task.lastRunAt,
          lastSummary: task.lastSummary,
          paused: Boolean(task.paused),
        })),
      };
      await fsp.mkdir(this.dir, { recursive: true });
      const tmp = `${this.indexFile()}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(payload), { mode: 0o600 });
      await fsp.rename(tmp, this.indexFile());
    };
    this.indexChain = (this.indexChain || Promise.resolve()).then(run, run);
    return this.indexChain;
  }

  async saveState(task) {
    const entries = {};
    for (const [rel, value] of task.state) entries[rel] = value;
    await fsp.mkdir(this.dir, { recursive: true });
    const file = this.stateFile(task.id);
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({ version: STATE_VERSION, entries }), { mode: 0o600 });
    await fsp.rename(tmp, file);
  }

  async persist(task) {
    await this.saveState(task);
    await this.saveIndex();
  }

  scheduleSave(task, delay = 800) {
    if (task.saveTimer) clearTimeout(task.saveTimer);
    task.saveTimer = setTimeout(() => {
      task.saveTimer = null;
      this.persist(task).catch((err) => this.onError(err));
    }, delay);
    if (task.saveTimer.unref) task.saveTimer.unref();
  }

  view(task) {
    const progress = { ...task.progress };
    const bytes = (Number(progress.bytes) || 0) + (Number(progress.currentReceived) || 0);
    progress.bytes = bytes;
    if (task.status === 'running') {
      const now = Date.now();
      const sampleAt = Number(progress.sampleAt) || 0;
      if (!sampleAt) {
        progress.sampleAt = now;
        progress.sampleBytes = bytes;
      } else if (now - sampleAt >= 600) {
        progress.speed = Math.max(0, Math.round(((bytes - (Number(progress.sampleBytes) || 0)) * 1000) / (now - sampleAt)));
        progress.sampleAt = now;
        progress.sampleBytes = bytes;
      }
    } else {
      progress.speed = 0;
    }
    const totalBytes = Number(progress.totalBytes) || 0;
    const total = Number(progress.total) || 0;
    progress.percent = totalBytes
      ? Math.min(100, Math.round((bytes / totalBytes) * 100))
      : total
        ? Math.min(100, Math.round(((Number(progress.done) || 0) / total) * 100))
        : 0;
    progress.etaSec =
      progress.speed > 0 && totalBytes > bytes ? Math.round((totalBytes - bytes) / progress.speed) : 0;
    return {
      id: task.id,
      settings: { ...task.settings },
      status: task.status,
      error: task.error,
      lastRunAt: task.lastRunAt,
      lastSummary: task.lastSummary,
      progress,
      entries: task.state.size,
      nextRunAt: task.nextRunAt,
      paused: Boolean(task.paused),
    };
  }

  list() {
    return [...this.tasks.values()].map((task) => this.view(task));
  }

  get(id) {
    return this.tasks.get(String(id));
  }

  get runningCount() {
    return [...this.tasks.values()].filter((task) => task.status === 'running').length;
  }

  /** 只算差异，不落盘、不写基线。 */
  async plan(id) {
    const task = this.get(id);
    if (!task) throw Object.assign(new Error('同步任务不存在'), { status: 404, code: 'TASK_NOT_FOUND' });
    const settings = task.settings;
    if (!settings.localDir) {
      throw Object.assign(new Error('任务还没有选择本地目录'), { status: 400, code: 'NO_LOCAL_DIR' });
    }
    const local = await walkLocal(settings.localDir, { excludes: settings.excludes });
    const cloud = await walkCloudHybrid(this.getIndex(), this.getApi(), settings.cloudCid || '0');
    if (!task.state.size) {
      // 首次同步没有基线：把“两边都有且大小一致”的文件记为已同步，避免误判成新增
      for (const [rel, L] of local.files) {
        const C = cloud.files.get(rel);
        if (C && C.size === L.size) task.state.set(rel, { cloudId: C.id, size: L.size, mtime: C.updatedAt || 0 });
      }
    }
    const idx = this.getIndex();
    const scannedAt = idx && typeof idx.status === 'function' ? Number(idx.status().scannedAt) || 0 : 0;
    const result = diff({
      local: local.files,
      cloud: cloud.files,
      state: task.state,
      settings,
      cloudScannedAt: cloud.source === 'index' ? scannedAt : 0,
    });
    // 正在下载的文件不要再排一次任务：下载中的数据在缓存目录的 .part 里，目标文件还不存在，
    // 只对比文件系统会把它当成「新增」重复入队（用户看到的是同一个文件下了两份）。
    if (this.downloads && typeof this.downloads.findActive === 'function') {
      const pending = [];
      for (const action of result.actions) {
        if (action.type === 'download') {
          const target = path.join(settings.localDir, ...action.rel.split('/'));
          const busy = this.downloads.findActive({
            target,
            pickCode: action.pickCode,
            dir: path.dirname(target),
          });
          if (busy) {
            result.stats.skippedBusy += 1;
            result.stats.downloads = Math.max(0, result.stats.downloads - 1);
            result.stats.bytesDown = Math.max(0, result.stats.bytesDown - (Number(action.size) || 0));
            continue;
          }
        }
        pending.push(action);
      }
      result.actions = pending;
    }
    return {
      ...result,
      localFiles: local.files.size,
      cloudFiles: cloud.files.size,
      localTruncated: local.truncated,
      cloudTruncated: cloud.truncated,
      cloudSource: cloud.source || 'api',
      settings,
    };
  }

  async run(id, { dryRun = false } = {}) {
    const task = this.get(id);
    if (!task) throw Object.assign(new Error('同步任务不存在'), { status: 404, code: 'TASK_NOT_FOUND' });
    if (task.status === 'running') {
      throw Object.assign(new Error('这个任务正在同步中'), { status: 409, code: 'ALREADY_RUNNING' });
    }
    task.status = 'running';
    task.error = '';
    task.cancelled = false;
    task.paused = false;
    task.progress = emptyProgress();

    task.running = (async () => {
      let result;
      try {
        result = await this.plan(task.id);
      } catch (err) {
        task.status = 'error';
        task.error = err && err.message ? err.message : String(err);
        task.cancelled = false;
        throw err;
      }

      const { actions, stats, settings } = result;
      task.progress.total = actions.length;
      task.progress.totalBytes = actions.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
      task.progress.startedAt = Date.now();
      task.progress.sampleAt = task.progress.startedAt;
      task.progress.sampleBytes = 0;
      task.progress.phase = dryRun ? 'preview' : 'run';

      if (!dryRun) {
        const api = this.getApi();
        const uploader = this.getUploader();
        const cloudDirCache = new Map([['', String(settings.cloudCid || '0')]]);

        const ensureCloudDir = async (relDir) => {
          if (!relDir) return String(settings.cloudCid || '0');
          if (cloudDirCache.has(relDir)) return cloudDirCache.get(relDir);
          const parentRel = path.posix.dirname(relDir);
          const parent = await ensureCloudDir(parentRel === '.' ? '' : parentRel);
          const created = await api.mkdir(parent, path.posix.basename(relDir));
          const createdId = String((created && (created.id || created.cid || created.fileId)) || '');
          if (!createdId) throw new Error(`创建网盘目录失败：${relDir}`);
          cloudDirCache.set(relDir, createdId);
          return createdId;
        };

        const runAction = async (action) => {
          if (task.cancelled) throw new Error('cancelled');
          task.progress.current = action.rel;
          task.progress.currentSize = Number(action.size) || 0;
          task.progress.currentReceived = 0;
          try {
            if (action.type === 'upload') {
              const dirRel = path.posix.dirname(action.rel);
              const dirId = await ensureCloudDir(dirRel === '.' ? '' : dirRel);
              const filePath = path.join(settings.localDir, ...action.rel.split('/'));
              const up = await uploader.uploadFile({
                path: filePath,
                dirId,
                name: path.basename(action.rel),
                onProgress: (_pct, sent) => {
                  task.progress.currentReceived = Number(sent) || 0;
                },
              });
              task.progress.uploaded += 1;
              task.state.set(action.rel, { cloudId: String(up.id || up.pickCode || ''), size: action.size, mtime: Date.now() });
              this.scheduleSave(task, 1500);
              return;
            }
            if (action.type === 'download') {
              const dirRel = path.posix.dirname(action.rel);
              const targetDir = path.join(settings.localDir, ...(dirRel === '.' ? [] : dirRel.split('/')));
              const targetPath = path.join(targetDir, path.basename(action.rel));
              // 计划阶段已经过滤过一次，这里再兜两次底：
              // 1) 计划与执行之间又起了新的下载 → 直接等它；
              // 2) 上次下了一半（interrupted）→ 续传那条任务，而不是再建一份。
              let running = null;
              if (typeof this.downloads.findActive === 'function') {
                running = this.downloads.findActive({ target: targetPath, pickCode: action.pickCode, dir: targetDir });
                if (!running) {
                  running = this.downloads.findActive({
                    target: targetPath,
                    pickCode: action.pickCode,
                    dir: targetDir,
                    statuses: ['interrupted', 'error'],
                  });
                  if (running && typeof this.downloads.retry === 'function') {
                    await this.downloads.retry(running.id);
                  }
                }
              }
              const dl = running || await this.downloads.add({
                pickCode: action.pickCode,
                fileId: action.id,
                name: path.basename(action.rel),
                total: action.size,
                dir: targetDir,
              });
              await this.waitDownload(task, dl.id);
              task.progress.downloaded += 1;
              task.state.set(action.rel, { cloudId: action.id, size: action.size, mtime: Date.now() });
              this.scheduleSave(task, 1500);
              return;
            }
            if (action.type === 'deleteCloud') {
              await api.remove([action.id]);
              task.state.delete(action.rel);
              task.progress.deletedCloud += 1;
              this.scheduleSave(task, 1500);
              return;
            }
            if (action.type === 'deleteLocal') {
              const target = path.join(settings.localDir, ...action.rel.split('/'));
              await fsp.rm(target, { force: true });
              task.state.delete(action.rel);
              task.progress.deletedLocal += 1;
              this.scheduleSave(task, 1500);
            }
          } catch (err) {
            if (String(err && err.message) === 'cancelled') throw err;
            task.progress.failed += 1;
            this.onError(err);
          } finally {
            task.progress.done += 1;
            task.progress.bytes += Number(action.size) || 0;
            task.progress.currentReceived = 0;
          }
        };

        const queue = [...actions];
        // 并发统一走「风控保护 → 同时下载」（没有全局值时才用任务自己的）
    const globalLimit = Number(this.getConcurrency()) || 0;
    const workers = Array.from({ length: Math.max(1, Math.min(4, globalLimit || settings.concurrency)) }, async () => {
          for (;;) {
            const action = queue.shift();
            if (!action) return;
            await runAction(action);
          }
        });
        try {
          await Promise.all(workers);
        } catch (err) {
          // 暂停/取消会让 runAction 抛 cancelled：这里必须吞掉，否则下面的收尾不会执行，
          // 任务会永远停在 status='running'（前端就显示「准备中…」，点继续也不再启动）。
          if (!(err && err.message === 'cancelled')) {
            task.error = err && err.message ? err.message : String(err);
            this.onError(err);
          }
        }
      }

      task.lastRunAt = Date.now();
      task.lastSummary = { ...stats, actions: actions.length, dryRun, at: task.lastRunAt };
      task.progress.phase = task.paused ? 'paused' : task.cancelled ? 'cancelled' : task.error ? 'error' : 'done';
      task.status = 'idle';
      task.cancelled = false;
      if (!dryRun) {
        await this.persist(task).catch((err) => this.onError(err));
        this.scheduleNext(task);
      }
      return { ok: true, dryRun, stats, actions: actions.slice(0, 200), total: actions.length };
    })();

    return task.running;
  }

  async waitDownload(task, id) {
    const started = Date.now();
    const limit = 60 * 60 * 1000;
    for (;;) {
      if (task.cancelled) throw new Error('cancelled');
      const dl = this.downloads.get(id);
      if (!dl) throw new Error('下载任务丢失');
      const view = this.downloads.view(dl);
      task.progress.currentReceived = Number(view.received) || 0;
      if (view.status === 'done') return view;
      if (['error', 'cancelled', 'interrupted'].includes(view.status)) {
        throw new Error(view.error || `下载失败（${view.status}）`);
      }
      if (Date.now() - started > limit) throw new Error('下载超时（1 小时）');
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  /** 暂停：停掉正在跑的循环并清掉定时；已完成的条目已落盘，继续时不会重传。 */
  async pause(id) {
    const task = this.get(id);
    if (!task) throw Object.assign(new Error('同步任务不存在'), { status: 404, code: 'TASK_NOT_FOUND' });
    task.paused = true;
    task.nextRunAt = 0;
    task.progress.phase = 'paused';
    if (task.status === 'running') task.cancelled = true;
    // 立刻落盘：暂停后即使应用重启，也不该把已同步完的文件当成待同步
    await this.persist(task).catch((err) => this.onError(err));
    await this.saveIndex().catch((err) => this.onError(err));
    this.armTimer();
    return this.view(task);
  }

  /** 继续：清掉暂停标记并立即接着跑（plan 会按基线跳过已同步的文件）。 */
  async resume(id) {
    const task = this.get(id);
    if (!task) throw Object.assign(new Error('同步任务不存在'), { status: 404, code: 'TASK_NOT_FOUND' });
    if (!task.settings.localDir) {
      throw Object.assign(new Error('任务还没有选择本地目录'), { status: 400, code: 'NO_LOCAL_DIR' });
    }
    // 上一次的循环可能是被暂停打断的：先等它收尾（最多等 3 秒，避免卡在 walkLocal/walkCloud）。
    if (task.running) {
      await Promise.race([
        Promise.resolve(task.running).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    }
    task.paused = false;
    task.error = '';
    task.cancelled = false;
    // 兜底：旧版本被打断时可能把 status 留在 running，这里纠正，否则下面的判断会以为“已经在跑”。
    if (task.status === 'running') task.status = 'idle';
    await this.saveIndex().catch((err) => this.onError(err));
    try {
      this.run(task.id, { dryRun: false }).catch((err) => {
        if (err && err.status === 409) return;
        this.onError(err);
      });
    } catch (err) {
      if (!(err && err.status === 409)) this.onError(err);
    }
    return this.view(task);
  }

  cancel(id) {
    const task = this.get(id);
    if (!task || task.status !== 'running') return false;
    task.cancelled = true;
    task.progress.phase = 'cancelled';
    return true;
  }

  async reset(id) {
    const task = this.get(id);
    if (!task) throw Object.assign(new Error('同步任务不存在'), { status: 404, code: 'TASK_NOT_FOUND' });
    task.state.clear();
    task.lastSummary = null;
    task.lastRunAt = 0;
    await this.saveState(task);
    return true;
  }

  /** 记录下一次要跑的时间；单个定时器跑最早到期的任务。 */
  scheduleNext(task) {
    task.nextRunAt = 0;
    if (task.paused) return;
    if (!task.settings.enabled) return;
    if (!task.settings.localDir) return;
    task.nextRunAt = Date.now() + task.settings.intervalMinutes * 60 * 1000;
    this.armTimer();
  }

  armTimer() {
    if (this.schedTimer) clearTimeout(this.schedTimer);
    this.schedTimer = null;
    const due = [...this.tasks.values()]
      .filter((task) => !task.paused && task.settings.enabled && task.settings.localDir && task.nextRunAt)
      .sort((a, b) => a.nextRunAt - b.nextRunAt)[0];
    if (!due) return;
    const wait = Math.min(Math.max(due.nextRunAt - Date.now(), 1000), 0x7fffffff);
    this.schedTimer = setTimeout(() => {
      this.schedTimer = null;
      this.runDue().catch((err) => this.onError(err));
    }, wait);
    if (this.schedTimer.unref) this.schedTimer.unref();
  }

  async runDue() {
    const now = Date.now();
    const due = [...this.tasks.values()].filter(
      (task) => !task.paused && task.settings.enabled && task.nextRunAt && task.nextRunAt <= now,
    );
    for (const task of due) {
      if (task.status === 'running') {
        this.scheduleNext(task);
        continue;
      }
      try {
        await this.run(task.id, { dryRun: false });
      } catch (err) {
        this.onError(err);
      } finally {
        this.scheduleNext(task);
      }
    }
    this.armTimer();
  }

  stopScheduler() {
    if (this.schedTimer) clearTimeout(this.schedTimer);
    this.schedTimer = null;
    for (const task of this.tasks.values()) {
      if (task.saveTimer) {
        clearTimeout(task.saveTimer);
        task.saveTimer = null;
      }
    }
  }

  status() {
    return {
      tasks: this.list(),
      running: this.runningCount,
    };
  }
}

module.exports = {
  SyncManager,
  walkCloudFromIndex,
  walkCloudHybrid,
  SyncEngine: SyncManager,
  diff,
  walkLocal,
  walkCloud,
  normalizeSettings,
  normalizeExcludes,
  DEFAULT_EXCLUDES,
  DIRECTIONS,
  DELETE_POLICIES,
  MIN_INTERVAL_MINUTES,
  MAX_INTERVAL_MINUTES,
  RECENT_SYNC_GRACE_MS,
  MAX_TASKS,
  toRel,
  isExcluded,
};
