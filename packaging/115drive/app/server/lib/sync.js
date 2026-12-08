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

const { realpathLoose, isInside } = require('./safepath');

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

/** 单个路径段消毒：网盘文件名不可信，`.`、`..`、NUL 一律不能进入本地路径。 */
/**
 * Windows 上杀毒软件/索引服务偶尔会短暂占用刚写出的临时文件，rename 报 EPERM/EBUSY。
 * 这不是数据错误，退避重试几次即可；Linux 上通常一次成功。
 */
async function renameWithRetry(from, to, attempts = 5) {
  for (let i = 0; ; i += 1) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (err) {
      const transient = err && ['EPERM', 'EBUSY', 'EACCES'].includes(err.code);
      if (!transient || i >= attempts - 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50 * (i + 1)));
    }
  }
}

function safeRelSegment(value) {
  return String(value)
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.replace(/\0/g, '').trim())
    .filter(Boolean)
    .map((part) => (part === '.' || part === '..' ? '_' : part));
}

/** 相对路径统一用 / 分隔，便于和网盘路径对齐。 */
function toRel(...parts) {
  return parts
    .filter((part) => part !== undefined && part !== null && part !== '')
    .flatMap((part) => safeRelSegment(part))
    .join('/');
}

/** 把相对路径拼到同步根下，并确保结果仍在根目录内（防 `..`、绝对路径、编码变体）。 */
function resolveLocal(root, rel) {
  const base = path.resolve(String(root));
  const baseReal = realpathLoose(base);
  const parts = String(rel || '').split('/').filter(Boolean);
  for (const part of parts) {
    if (part === '.' || part === '..') {
      throw Object.assign(new Error('同步路径包含非法目录段'), { status: 400, code: 'BAD_REL_PATH' });
    }
  }
  const full = path.resolve(base, ...parts);
  // 按真实路径判边界：同步根里可能存在指向根外的符号链接；返回值保留 base 的原路径。
  if (!isInside([baseReal], full)) {
    throw Object.assign(new Error('同步路径越出本地目录'), { status: 403, code: 'OUT_OF_SCOPE' });
  }
  return full;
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
async function walkLocal(root, { excludes = DEFAULT_EXCLUDES, maxFiles = MAX_FILES, onTick = null } = {}) {
  const files = new Map();
  const dirs = new Set(['']);
  let truncated = false;

  // 以前是「每个目录、每个文件都串行 stat」——几万个文件的目录光准备阶段就要几十秒，
  // 用户看到的就是长时间的「准备中」。现在目录并发 8 个、每目录内 stat 并发 32 个。
  const queue = [{ dir: root, prefix: '' }];
  let cursor = 0;
  let active = 0;

  const statOne = async (full, rel) => {
    if (files.size >= maxFiles) {
      truncated = true;
      return;
    }
    let st = null;
    try {
      st = await fsp.stat(full);
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    if (!st.isFile()) return;
    files.set(rel, { size: st.size, mtime: Math.round(st.mtimeMs) });
  };

  const walkDir = async ({ dir, prefix }) => {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    const subdirs = [];
    let pending = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = toRel(prefix, entry.name);
      if (isExcluded(rel, excludes)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        dirs.add(rel);
        subdirs.push({ dir: full, prefix: rel });
        continue;
      }
      if (!entry.isFile()) continue;
      pending.push(statOne(full, rel));
      if (pending.length >= 32) {
        await Promise.all(pending);
        pending = [];
      }
    }
    if (pending.length) await Promise.all(pending);
    for (const sub of subdirs) queue.push(sub);
    if (onTick) onTick(files.size);
  };

  const worker = async () => {
    for (;;) {
      if (cursor >= queue.length) {
        // 队列空了：别的 worker 还在跑的话，它们可能又塞进新目录，让出一次事件循环再看。
        if (active === 0) return;
        await new Promise((r) => setTimeout(r, 5));
        continue;
      }
      const item = queue[cursor];
      cursor += 1;
      active += 1;
      try {
        await walkDir(item);
      } finally {
        active -= 1;
      }
    }
  };

  await Promise.all(Array.from({ length: 8 }, () => worker()));
  return { files, dirs, truncated };
}

/**
 * 优先用本机索引列举网盘目录：索引里已经是完整的树时完全不请求 115。
 * 只有「没被完整列举过的目录」（深度截断/新目录）才回源一次，并顺手让索引补录。
 */
async function walkCloudFromIndex(index, cid, { maxDirs = MAX_DIRS, maxFiles = MAX_FILES, onMissing, onTick = null } = {}) {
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
    if (onTick) onTick({ dirs: dirs.size, files: files.size });
  }
  return { files, dirs, truncated, indexed, fetched };
}

/** 一个目录的所有分页（服务端不给 total 时靠“本页满就继续翻”）。 */
async function listAllPages(api, cid, options = {}) {
  const out = [];
  let offset = 0;
  for (;;) {
    const page = await api.listDir(String(cid), {
      offset,
      limit: 1150,
      order: 'file_name',
      asc: true,
      ...options,
    });
    const items = Array.isArray(page && page.files) ? page.files : [];
    out.push(...items);
    offset += items.length;
    const total = toNumber(page && page.total, 0);
    if (!items.length) break;
    if (total > 0 && offset >= total) break;
    if (total <= 0 && items.length < 1150) break;
  }
  return out;
}

/**
 * 索引覆盖到的层直接读本地；没覆盖到的**只补那一层**（并发补，补完继续走索引）。
 * 以前只要有一层没扫到就整棵树回源，大目录会卡在「对比中」很久不动。
 */
async function walkCloudHybrid(index, api, cid, { onTick = null, ...options } = {}) {
  const ready = index && typeof index.isExpanded === 'function' && typeof index.status === 'function' && index.status().ready;
  if (!ready) return { ...(await walkCloud(api, cid, { ...options, onTick })), source: 'api' };

  const maxDirs = options.maxDirs || MAX_DIRS;
  const maxFiles = options.maxFiles || MAX_FILES;
  const maxFetch = Math.max(1, toNumber(options.maxFetchDirs, 2000));
  const files = new Map();
  const dirs = new Map([['', String(cid)]]);
  const queue = [{ id: String(cid), prefix: '' }];
  const batch = [];
  let truncated = false;
  let fetched = 0;

  const state = () => (typeof index.status === 'function' ? index.status().state : '');
  const pushChildren = (items, prefix) => {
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
          pickCode: item.pickCode || '',
        });
      }
    }
  };

  // 一次补 8 个目录（索引的扫描限流允许并发），比一个目录一个 400ms 快得多。
  const flush = async () => {
    if (!batch.length) return;
    const pending = batch.splice(0, batch.length);
    fetched += pending.length;
    await Promise.all(
      pending.map(async ({ id, prefix }) => {
        let items = [];
        try {
          const ok = state() !== 'scanning' && (await index.refreshDir(id));
          items = ok ? index.childrenOf(id, { offset: 0, limit: 100000 }) || [] : await listAllPages(api, id);
        } catch {
          items = await listAllPages(api, id).catch(() => []);
        }
        pushChildren(items, prefix);
      }),
    );
    if (onTick) onTick({ dirs: dirs.size, files: files.size, fetched });
  };

  while (queue.length) {
    const { id, prefix } = queue.shift();
    if (index.isExpanded(id)) {
      pushChildren(index.childrenOf(id, { offset: 0, limit: 100000 }) || [], prefix);
      if (onTick && queue.length % 200 === 0) onTick({ dirs: dirs.size, files: files.size, fetched });
      continue;
    }
    if (fetched + batch.length >= maxFetch) {
      truncated = true;
      continue;
    }
    batch.push({ id, prefix });
    if (batch.length >= 8) await flush();
  }
  await flush();

  return { files, dirs, truncated, source: fetched ? 'api' : 'index', fetched };
}

/** BFS 列出网盘目录（相对同步根）下的全部文件与目录。 */
async function walkCloud(api, cid, { maxDirs = MAX_DIRS, maxFiles = MAX_FILES, onTick = null } = {}) {
  const files = new Map();
  const dirs = new Map([['', String(cid)]]);
  const queue = [{ cid: String(cid), prefix: '' }];
  let truncated = false;

  while (queue.length) {
    const { cid: current, prefix } = queue.shift();
    const items = await listAllPages(api, current);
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
    if (onTick) onTick({ dirs: dirs.size, files: files.size, fetched: queue.length });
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
    scanFiles: 0,
    scanAt: 0,
    // 扫描分两段：先本地（scanFiles），再网盘（cloudDirs/cloudFiles）；scanPhase 用来告诉前端现在在哪一段。
    scanPhase: '',
    cloudDirs: 0,
    cloudFiles: 0,
    planReused: false,
    // 「按上次对比先开工」的状态：cacheStart=这次是拿缓存起的，verifyState 是后台核对的进度。
    cacheStart: false,
    planAt: 0,
    verifyState: '',
    verifyDirs: 0,
    verifyFiles: 0,
    staleDropped: 0,
  };
}

/** 对比结果的复用时间窗口：刚预览完就点开始，不必把目录再扫一遍。 */
const PLAN_CACHE_MS = 3 * 60 * 1000;
/** 落盘的对比结果能用多久：重启后先按它开跑，再把「真对比」放后台。 */
const PLAN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PLAN_ACTIONS = 5000;
// 同步的下载在途窗口跟随全局「同时下载数」（不再写死 6 个）：既不会绕过设置，
// 也不会一次把几百个任务塞进下载/转存队列。

/** 影响对比结果的设置项：变了就不能复用上次的计划。 */
function planCacheKey(settings = {}) {
  return JSON.stringify({
    localDir: settings.localDir || '',
    cloudCid: settings.cloudCid || '0',
    direction: settings.direction || 'both',
    deletePolicy: settings.deletePolicy || 'mirror',
    excludes: settings.excludes || [],
    maxFileMB: Number(settings.maxFileMB) || 0,
  });
}

/**
 * 多个同步任务的管理器：任务元数据存 tasks.json，每个任务的同步基线存 <id>.state.json。
 */
class SyncManager {
  constructor({
    dir,
    getApi,
    getUploader,
    downloads,
    onError,
    roots,
    getIndex,
    getConcurrency,
    getTransferSnapshot,
    getTransfer,
    autoResumeDelayMs = 3000,
  } = {}) {
    this.dir = path.resolve(String(dir || 'sync'));
    this.getApi = getApi;
    this.getUploader = getUploader;
    this.downloads = downloads;
    this.onError = onError || ((err) => console.error('[115drive] sync error:', err && err.message ? err.message : err));
    this.roots = typeof roots === 'function' ? roots : () => (Array.isArray(roots) ? roots : []);
    this.getIndex = typeof getIndex === 'function' ? getIndex : () => null;
    this.getConcurrency = typeof getConcurrency === 'function' ? getConcurrency : () => 0;
    // 转存模式靠这个查「占位任务」对应的批次（以前漏了这一句，占位任务永远等不到结果）。
    this.getTransferSnapshot =
      typeof getTransferSnapshot === 'function'
        ? getTransferSnapshot
        : typeof getTransfer === 'function'
          ? () => {
              const pipeline = getTransfer();
              return pipeline && typeof pipeline.snapshot === 'function' ? pipeline.snapshot() : null;
            }
          : null;
    this.tasks = new Map();
    this.loaded = false;
    this.schedTimer = null;
    // 重启后自动续跑的延迟（测试里会调小）。
    this.autoResumeDelayMs = Math.max(0, toNumber(autoResumeDelayMs, 3000));
  }

  log(message) {
    console.log(`[115drive] sync: ${message}`);
  }

  indexFile() {
    return path.join(this.dir, 'tasks.json');
  }

  stateFile(id) {
    return path.join(this.dir, `${id}.state.json`);
  }

  /** 上次对比的结果（动作清单）：重启后先按它开跑，再在后台核对。 */
  planFile(id) {
    return path.join(this.dir, `${id}.plan.json`);
  }

  async savePlan(task, { actions = [], stats = {}, at = Date.now(), cursor = 0 } = {}) {
    const run = async () => {
      const payload = {
        version: STATE_VERSION,
        at,
        settingsKey: planCacheKey(task.settings),
        cursor: Number(cursor) || 0,
        stats: stats || {},
        actions: (Array.isArray(actions) ? actions : []).slice(0, MAX_PLAN_ACTIONS),
        truncated: (Array.isArray(actions) ? actions.length : 0) > MAX_PLAN_ACTIONS,
      };
      await fsp.mkdir(this.dir, { recursive: true });
      const tmp = `${this.planFile(task.id)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(payload), { mode: 0o600 });
      await fsp.rename(tmp, this.planFile(task.id));
    };
    this.planChain = (this.planChain || Promise.resolve()).then(run, run);
    return this.planChain;
  }

  async loadPlan(task) {
    let data;
    try {
      const raw = await fsp.readFile(this.planFile(task.id), 'utf8');
      data = JSON.parse(raw);
    } catch (err) {
      if (err.code !== 'ENOENT') this.onError(err);
      return null;
    }
    if (!data || !Array.isArray(data.actions)) return null;
    if (Number(data.version) !== STATE_VERSION) return null;
    // 设置改了（换目录/方向/删除策略/排除…）就不认旧计划。
    if (String(data.settingsKey || '') !== planCacheKey(task.settings)) return null;
    if (Date.now() - (Number(data.at) || 0) > PLAN_TTL_MS) return null;
    return data;
  }

  /** 缓存里的一条动作在真跑之前先核一遍：文件被删/被改、网盘记录没了，就丢掉。 */
  async verifyCachedAction(task, action) {
    if (!action || !action.rel) return false;
    const settings = task.settings;
    if (action.type === 'upload') {
      const full = resolveLocal(settings.localDir, action.rel);
      const st = await fsp.stat(full).catch(() => null);
      if (!st || !st.isFile()) return false;
      if (Number(action.size) && st.size !== Number(action.size)) return false;
      if (Number(action.mtime) && Math.abs(Math.round(st.mtimeMs) - Number(action.mtime)) > 2000) return false;
      return true;
    }
    if (action.type === 'download') {
      const idx = this.getIndex();
      const node = idx && typeof idx.node === 'function' ? idx.node(action.id) : null;
      if (node && !node.isDir && (!action.size || Number(node.size) === Number(action.size))) return true;
      const api = this.getApi();
      if (!api || typeof api.getFileInfo !== 'function') return Boolean(node);
      try {
        const info = (await api.getFileInfo(action.id))[0];
        if (!info) return false;
        return !action.size || Number(info.size) === Number(action.size);
      } catch {
        return false;
      }
    }
    return true;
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
    // 设置改了，上次的对比结果不再算数（内存缓存 + 磁盘计划都清掉）。
    task.planCache = null;
    fsp.rm(this.planFile(task.id), { force: true }).catch(() => {});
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
    await fsp.rm(this.planFile(task.id), { force: true }).catch(() => {});
    await this.saveIndex();
    return true;
  }

  confineDir(dir) {
    const resolved = path.resolve(String(dir));
    const real = realpathLoose(resolved);
    const roots = (this.roots() || []).map((root) => realpathLoose(String(root)));
    // fail-closed：没有拿到任何授权目录时，不能把任意绝对路径当成合法同步目录。
    if (!roots.length) {
      throw Object.assign(new Error('没有可用的同步目录授权，请先在设置里选择共享目录'), {
        status: 403,
        code: 'OUT_OF_SCOPE',
      });
    }
    const inside = roots.some((root) => real === root || real.startsWith(root + path.sep));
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
      // 按上次对比先开工时用到的运行时状态。
      queue: [],
      deferred: [],
      executed: new Set(),
      actionKey: null,
      comparing: false,
      compareDone: false,
      comparePromise: null,
      // 正在排队/下载的下载任务（id -> Promise）。在途数量跟随全局「同时下载数」，
      // 不再写死 6 个；这样同步不会绕过设置里的并发，也不会一次把几百个塞进队列。
      downloadWaits: new Map(),
      // 已经拿到名额、但还没把下载任务登记进 downloadWaits 的并发数。
      // 没有它，两个 worker 同时通过检查会多塞一个任务。
      downloadReservations: 0,
      // 这次跑出去的真实下载任务 / 转存批次，用来按下载列表判断是否真的塞满了。
      downloadIds: new Set(),
      downloadBatches: new Set(),
    };
  }

  async load() {
    this.loaded = true;
    const resumeLater = [];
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
        // 停机时还在同步 / 定时已经到点：重启后自动接着跑（暂停中的不算）。
        const wasRunning = Boolean(item.running);
        const overdue = toNumber(item.nextRunAt) > 0 && toNumber(item.nextRunAt) <= Date.now();
        if (!task.paused && settings.enabled && settings.localDir && (wasRunning || overdue)) {
          resumeLater.push({ task, wasRunning });
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') this.onError(err);
    }
    for (const task of this.tasks.values()) this.scheduleNext(task);
    for (const [index, entry] of resumeLater.entries()) {
      // 错开一点启动，避免几个任务同时扫盘把机器压住。
      const timer = setTimeout(() => {
        if (entry.task.paused || entry.task.status === 'running') return;
        this.log(
          `重启后自动接着同步：${entry.task.settings.name || entry.task.id}（${entry.wasRunning ? '停机时正在同步' : '定时已到点'}）`,
        );
        this.resume(entry.task.id).catch((err) => this.onError(err));
      }, this.autoResumeDelayMs + index * 1500);
      if (timer.unref) timer.unref();
    }
    return this;
  }

  /** 停机前刷盘：任务索引（含「正在运行」标记）先落盘，再写基线。 */
  async flush() {
    this.stopScheduler();
    await this.saveIndex().catch((err) => this.onError(err));
    for (const task of this.tasks.values()) {
      await this.saveState(task).catch((err) => this.onError(err));
      if (task.status === 'running') {
        await this.savePlan(task, {
          actions: [...(task.queue || []), ...(task.deferred || [])],
          stats: task.lastSummary || {},
        }).catch(() => {});
      }
    }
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
          // 记下「停机那一刻是不是还在同步」：升级/重启后要自动接着跑，
          // 不能让用户每次都手动点「开始」（以前就是这样，用户体感像是任务被取消了）。
          running: task.status === 'running',
          nextRunAt: toNumber(task.nextRunAt),
        })),
      };
      await fsp.mkdir(this.dir, { recursive: true });
      const tmp = `${this.indexFile()}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(payload), { mode: 0o600 });
      await renameWithRetry(tmp, this.indexFile());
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
    await renameWithRetry(tmp, file);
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
    // 界面上能看到「在途几个下载」，也方便判断有没有一次塞太多。
    progress.pending = this.pendingDownloads(task);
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

  /**
   * 真正扫一遍：本地目录 + 网盘（索引优先）。
   * hooks 只负责报进度，不碰 task.progress —— 后台核对要用「影子进度」，不能覆盖前台的数字。
   */
  async computePlan(task, hooks = {}) {
    const settings = task.settings;
    if (!settings.localDir) {
      throw Object.assign(new Error('任务还没有选择本地目录'), { status: 400, code: 'NO_LOCAL_DIR' });
    }
    const onLocal = typeof hooks.onLocal === 'function' ? hooks.onLocal : () => {};
    const onCloud = typeof hooks.onCloud === 'function' ? hooks.onCloud : () => {};
    onLocal(0);
    const local = await walkLocal(settings.localDir, {
      excludes: settings.excludes,
      onTick: (count) => onLocal(count),
    });
    onCloud({ dirs: 0, files: 0 });
    const cloud = await walkCloudHybrid(this.getIndex(), this.getApi(), settings.cloudCid || '0', {
      onTick: ({ dirs, files }) => onCloud({ dirs, files }),
    });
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
          const target = resolveLocal(settings.localDir, action.rel);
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

  /** 只算差异，不落盘、不写基线。 */
  async plan(id) {
    const task = this.get(id);
    if (!task) throw Object.assign(new Error('同步任务不存在'), { status: 404, code: 'TASK_NOT_FOUND' });
    // 让前端能看到「正在扫描」而不是干等一个空白的「准备中」：扫描过程中刷新已读文件数。
    task.progress.phase = 'planning';
    task.progress.scanFiles = 0;
    task.progress.cloudDirs = 0;
    task.progress.cloudFiles = 0;
    task.progress.scanAt = Date.now();
    // 网盘侧也报进度：本地扫完后如果还要补目录，前端就不会一直停在同一个数字上。
    const view = await this.computePlan(task, {
      onLocal: (count) => {
        task.progress.scanFiles = count;
        task.progress.scanAt = Date.now();
      },
      onCloud: ({ dirs, files }) => {
        task.progress.scanPhase = 'cloud';
        task.progress.scanFiles = task.progress.scanFiles || 0;
        task.progress.cloudDirs = Number(dirs) || 0;
        task.progress.cloudFiles = Number(files) || 0;
        task.progress.scanAt = Date.now();
      },
    });
    task.progress.scanPhase = '';
    // 缓存一份「刚算出来的对比结果」：用户点完「预览」马上点「开始」时，
    // 不必把整个目录再扫一遍（以前开始后又要重新「准备中」，就是这个原因）。
    const key = planCacheKey(task.settings);
    task.planCache = { at: Date.now(), key, result: view };
    task.progress.phase = 'idle';
    task.progress.planAt = Date.now();
    // 同时落盘：应用重启后先按这份结果开工，再在后台核对（用户不用干等对比）。
    await this.savePlan(task, { actions: view.actions, stats: view.stats }).catch((err) => this.onError(err));
    return view;
  }

  /**
   * 后台真对比：用户已经在跑缓存里的动作了，这里重新扫一遍（索引优先），
   * 把新增的追加进队列、失效的撤掉、删除动作在确认后放行。
   */
  startBackgroundCompare(task) {
    if (task.comparing) return task.comparing;
    task.comparing = true;
    task.compareDone = false;
    task.progress.verifyState = 'running';
    task.progress.verifyDirs = 0;
    task.progress.verifyFiles = 0;
    const runner = (async () => {
      try {
        const fresh = await this.computePlan(task, {
          onLocal: (count) => {
            task.progress.verifyFiles = Number(count) || 0;
          },
          onCloud: ({ dirs, files }) => {
            task.progress.verifyDirs = Number(dirs) || 0;
            task.progress.verifyFiles = Number(files) || 0;
          },
        });
        if (task.cancelled) {
          task.progress.verifyState = 'cancelled';
          return;
        }
        task.compareDone = true;
        task.progress.verifyState = 'done';
        this.log(
          `后台核对完成：${task.settings.name || task.id}（本地 ${fresh.localFiles} / 网盘 ${fresh.cloudFiles} 个文件，` +
            `待处理 ${fresh.actions.length} 条）`,
        );
        task.planCache = { at: Date.now(), key: planCacheKey(task.settings), result: fresh };
        this.mergePlan(task, fresh);
        this.releaseDeferred(task, fresh);
        await this.savePlan(task, {
          actions: [...(task.queue || []), ...(task.deferred || [])],
          stats: fresh.stats,
        }).catch((err) => this.onError(err));
      } catch (err) {
        task.compareDone = true;
        task.progress.verifyState = 'error';
        // 核对失败就别冒险删东西了：延后的删除直接丢弃，等下一轮。
        task.deferred = [];
        this.onError(err);
      } finally {
        task.comparing = false;
      }
    })();
    task.comparePromise = runner;
    return runner;
  }

  /** 后台核对的结果并进正在跑的队列：失效的撤掉，新发现的追加。 */
  mergePlan(task, fresh) {
    if (task.status !== 'running') return;
    const list = Array.isArray(fresh && fresh.actions) ? fresh.actions : [];
    const keyOf = task.actionKey || ((action) => `${action.type}|${action.rel}`);
    const freshKeys = new Set(list.map(keyOf));
    const kept = [];
    for (const action of task.queue || []) {
      if (freshKeys.has(keyOf(action))) kept.push(action);
      else task.progress.staleDropped += 1;
    }
    task.queue = kept;
    const queued = new Set(kept.map(keyOf));
    for (const action of list) {
      const key = keyOf(action);
      if (task.executed.has(key) || queued.has(key)) continue;
      if (action.type === 'deleteLocal' || action.type === 'deleteCloud') {
        task.deferred.push(action);
        continue;
      }
      task.queue.push(action);
      queued.add(key);
      task.progress.totalBytes += Number(action.size) || 0;
    }
    task.progress.total = task.progress.done + task.queue.length + (task.deferred || []).length;
  }

  /** 后台核对确认后，才把缓存里压着的删除动作放出来。 */
  releaseDeferred(task, fresh) {
    const deferred = Array.isArray(task.deferred) ? task.deferred : [];
    task.deferred = [];
    if (!deferred.length) return;
    const keyOf = task.actionKey || ((action) => `${action.type}|${action.rel}`);
    const list = Array.isArray(fresh && fresh.actions) ? fresh.actions : [];
    const freshKeys = new Set(list.map(keyOf));
    for (const action of deferred) {
      if (!freshKeys.has(keyOf(action))) {
        task.progress.staleDropped += 1;
        continue;
      }
      task.queue.push(action);
    }
    task.progress.total = task.progress.done + task.queue.length;
  }

  async run(id, { dryRun = false, reusePlan = true } = {}) {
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
      let cacheStart = false;
      try {
        // 刚「预览」过就点「开始」：直接复用那份对比结果，不再扫第二遍。
        const cache = task.planCache;
        const key = planCacheKey(task.settings);
        const fresh =
          reusePlan &&
          cache &&
          cache.key === key &&
          Date.now() - cache.at <= PLAN_CACHE_MS &&
          Array.isArray(cache.result && cache.result.actions);
        if (fresh) {
          result = cache.result;
          task.progress.planReused = true;
        } else if (!dryRun) {
          // 重启 / 升级后：先按上次落盘的对比结果开工，真对比放后台。
          const saved = reusePlan ? await this.loadPlan(task) : null;
          if (saved) {
            cacheStart = true;
            task.progress.cacheStart = true;
            task.progress.planAt = Number(saved.at) || 0;
            result = { actions: saved.actions || [], stats: saved.stats || {}, settings: task.settings };
            this.startBackgroundCompare(task);
          } else {
            result = await this.plan(task.id);
            task.progress.planReused = false;
          }
        } else {
          result = await this.plan(task.id);
          task.progress.planReused = false;
        }
      } catch (err) {
        task.status = 'error';
        task.error = err && err.message ? err.message : String(err);
        task.cancelled = false;
        throw err;
      }

      const { stats, settings } = result;
      const planned = Array.isArray(result.actions) ? result.actions : [];
      // 缓存开工时，删除动作一律压后：等后台真对比确认「它确实该删」再执行，
      // 免得拿几小时前的旧清单把文件删了。
      task.executed = new Set();
      task.downloadWaits = new Map();
      task.downloadIds = new Set();
      task.downloadBatches = new Set();
      task.queue = [];
      task.deferred = [];
      for (const action of planned) {
        if (!action || !action.rel) continue;
        if (cacheStart && (action.type === 'deleteLocal' || action.type === 'deleteCloud')) {
          task.deferred.push(action);
          continue;
        }
        task.queue.push(action);
      }
      const actionKey = (action) => `${action.type}|${action.rel}`;
      task.actionKey = actionKey;
      task.progress.total = planned.length;
      task.progress.totalBytes = planned.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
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
              const filePath = resolveLocal(settings.localDir, action.rel);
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
              const targetDir = resolveLocal(settings.localDir, dirRel === '.' ? '' : dirRel);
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
              // 1.5.0：不再写死「最多 6 个在路上」，但必须有背压——窗口取
              // 「设置 → 下载与转存 → 同时下载数」，改设置立刻生效。
              // 没有背压时一次同步几百个文件会把下载/转存队列灌满，等待方
              // 还会因为 1 小时超时全部被判失败。
              await this.acquireDownloadSlot(task);
              try {
                const dl = running || await this.downloads.add({
                  pickCode: action.pickCode,
                  fileId: action.id,
                  name: path.basename(action.rel),
                  total: action.size,
                  dir: targetDir,
                });
                // 记下这个动作对应的下载任务 / 转存批次，后面按真实队列算「在路上」的数量。
                if (dl && dl.id) {
                  const dlId = String(dl.id);
                  if (!task.downloadIds) task.downloadIds = new Set();
                  if (!task.downloadBatches) task.downloadBatches = new Set();
                  task.downloadIds.add(dlId);
                  if (dlId.startsWith('x')) task.downloadBatches.add(dlId.slice(1));
                }
                // 不在这里等它下完：任务已经交给全局下载队列，那边按同时下载数执行；
                // 这里只记一个 promise，用于统计进度和结束时收尾。
                const entry = { promise: null, done: false, at: Date.now() };
                const wait = this.waitDownload(task, dl.id, action.rel)
                  .then(() => {
                    task.progress.downloaded += 1;
                    task.state.set(action.rel, { cloudId: action.id, size: action.size, mtime: Date.now() });
                    this.scheduleSave(task, 1500);
                  })
                  .catch((err) => {
                    task.progress.failed += 1;
                    this.log(`同步下载失败：${action.rel}（${err && err.message ? err.message : err}）`);
                  });
                entry.promise = wait;
                // 先登记再释放名额，保证下一个 worker 拿到的名额不会超卖。
                task.downloadWaits.set(dl.id, entry);
                wait.finally(() => {
                  entry.done = true;
                  task.downloadWaits.delete(dl.id);
                });
                return;
              } finally {
                task.downloadReservations = Math.max(0, (task.downloadReservations || 1) - 1);
              }
            }
            if (action.type === 'deleteCloud') {
              await api.remove([action.id]);
              task.state.delete(action.rel);
              task.progress.deletedCloud += 1;
              this.scheduleSave(task, 1500);
              return;
            }
            if (action.type === 'deleteLocal') {
              const target = resolveLocal(settings.localDir, action.rel);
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

        // 队列是动态的：后台核对发现新动作会往里追加，失效的会被撤掉。
        const nextAction = async () => {
          for (;;) {
            if (task.cancelled) return null;
            while (task.queue.length) {
              const action = task.queue.shift();
              if (!action) continue;
              const key = task.actionKey ? task.actionKey(action) : `${action.type}|${action.rel}`;
              if (task.executed.has(key)) continue;
              // 缓存开工：动手前先确认这条动作现在还成立。
              if (cacheStart && !(await this.verifyCachedAction(task, action).catch(() => false))) {
                task.progress.staleDropped += 1;
                continue;
              }
              task.executed.add(key);
              return action;
            }
            // 队列见底：后台还在核对 / 还有延后的删除没放开，就等一会儿再拿。
            if (task.comparing || (task.deferred && task.deferred.length)) {
              await new Promise((resolve) => setTimeout(resolve, 300));
              continue;
            }
            return null;
          }
        };

        // 并发优先用任务自己的（新建任务默认 2）；任务没设置时再跟「下载与转存 → 同时下载数」。
        const globalLimit = Number(this.getConcurrency()) || 0;
        const taskLimit = Number(settings.concurrency) || 0;
        const workerCount = Math.max(1, Math.min(4, taskLimit || globalLimit || 1));
        const workers = Array.from({ length: workerCount }, async () => {
          for (;;) {
            const action = await nextAction();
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

      // 收尾前把还在路上的下载等完：它们的完成/失败要算进这次的统计，
      // 也不能让最后几个跑在任务收尾之后还偷偷改状态。
      if (task.downloadWaits && task.downloadWaits.size) {
        // 兜底定时器要 unref + 显式清掉：竞速赢了以后它还挂着，会把 node --test 的进程
        // 一直拖到 15 分钟后才退出。
        let settleTimer = null;
        const settleTimeout = new Promise((resolve) => {
          settleTimer = setTimeout(resolve, 15 * 60 * 1000);
          if (settleTimer.unref) settleTimer.unref();
        });
        try {
          await Promise.race([
            Promise.allSettled(
              [...task.downloadWaits.values()].filter((entry) => entry && entry.promise).map((entry) => entry.promise),
            ),
            settleTimeout,
          ]);
        } finally {
          if (settleTimer) clearTimeout(settleTimer);
        }
      }

      task.lastRunAt = Date.now();
      task.lastSummary = { ...stats, actions: planned.length, dryRun, at: task.lastRunAt };
      task.progress.phase = task.paused ? 'paused' : task.cancelled ? 'cancelled' : task.error ? 'error' : 'done';
      task.status = 'idle';
      task.cancelled = false;
      // 跑完这份计划就过期了：下次再点「开始」必须重新对比，不能复用旧结果。
      task.planCache = null;
      if (!dryRun) {
        // 把这次的进度落盘：正常收尾就是空清单（下次启动 0 动作直接结束 + 后台核对），
        // 被打断就带着剩下的动作，重启后接着干。
        await this.savePlan(task, {
          actions: [...(task.queue || []), ...(task.deferred || [])],
          stats: task.lastSummary,
        }).catch((err) => this.onError(err));
        await this.persist(task).catch((err) => this.onError(err));
        this.scheduleNext(task);
      }
      task.queue = [];
      task.deferred = [];
      task.executed = new Set();
      task.downloadWaits = new Map();
      return { ok: true, dryRun, stats, actions: planned.slice(0, 200), total: planned.length };
    })();

    return task.running;
  }

  /** 这个同步任务真正还在下载列表里跑的任务数（转存占位任务交出真实任务后也算）。 */
  activeDownloads(task) {
    if (typeof this.downloads.list !== 'function') return 0;
    const ids = task.downloadIds || new Set();
    const batches = task.downloadBatches || new Set();
    if (!ids.size && !batches.size) return 0;
    let count = 0;
    for (const item of this.downloads.list() || []) {
      if (!item) continue;
      if (!['queued', 'running', 'transferring'].includes(String(item.status || ''))) continue;
      const id = String(item.id || '');
      if (ids.has(id)) {
        count += 1;
        continue;
      }
      const batch = String(item.transferBatch || '');
      if (batch && batches.has(batch)) count += 1;
    }
    return count;
  }

  /** 在途下载数（只算还没结束的）。 */
  pendingDownloads(task) {
    if (!task.downloadWaits) return 0;
    let count = 0;
    for (const entry of task.downloadWaits.values()) {
      if (entry && entry.done === false) count += 1;
    }
    return count;
  }

  /**
   * 等一个下载名额：在途任务数（已登记的下载 + 正在登记的预留位）不能超过全局
   * 「同时下载数」。名额按「在途」算而不是「正在跑」，所以排队中的任务也占名额，
   * 一次同步不会把几百个任务全塞进下载队列。
   */
  async acquireDownloadSlot(task) {
    if (!task.downloadWaits) task.downloadWaits = new Map();
    if (!Number.isFinite(task.downloadReservations)) task.downloadReservations = 0;
    const deadline = Date.now() + 30 * 60 * 1000;
    const started = Date.now();
    let warned = false;
    for (;;) {
      const maxPending = Math.max(1, Math.round(Number(this.getConcurrency()) || 3));
      // 先清掉已经结束的条目：不能指望 finally 一定比这里先跑。
      for (const [key, entry] of task.downloadWaits) {
        if (!entry || entry.done !== false) task.downloadWaits.delete(key);
      }
      if (this.pendingDownloads(task) + task.downloadReservations < maxPending) {
        task.downloadReservations += 1;
        return;
      }
      if (!warned && Date.now() - started > 15000) {
        warned = true;
        this.log(`同步下载已到全局同时下载数 ${maxPending} 个的上限，等前面的下完再继续`);
      }
      if (task.cancelled) throw new Error('cancelled');
      // 兜底：在途任务 5 分钟一个都没动过（外部删了任务、转存批次丢了之类），
      // 不能就这么把整个同步卡死——放掉一批继续跑。
      const oldest = Math.min(
        ...[...task.downloadWaits.values()]
          .filter((entry) => entry && entry.done === false && entry.at)
          .map((entry) => entry.at),
      );
      if (Number.isFinite(oldest) && Date.now() - oldest > 5 * 60 * 1000) {
        this.log(`同步的下载任务 5 分钟没有进展，放掉一批继续`);
        task.downloadWaits.clear();
      }
      // 兜底：真有等不回来的（外部把任务删了之类），别让整个同步永远卡在这。
      if (Date.now() > deadline) {
        task.downloadWaits.clear();
        this.log('等待下载名额超过 30 分钟，强制放行一批');
        task.downloadReservations += 1;
        return;
      }
      const waits = [...task.downloadWaits.values()]
        .filter((entry) => entry && entry.done === false && entry.promise)
        .map((entry) => entry.promise);
      if (!waits.length) {
        // 名额全被「正在登记」的 worker 占着：等它们登记完再判断。
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      await Promise.race([...waits, new Promise((resolve) => setTimeout(resolve, 1000))]);
    }
  }

  /** 转存批次快照（转存模式下下载任务先是个占位任务 x<批次 id>）。 */
  transferBatch(batchId) {
    if (typeof this.getTransferSnapshot !== 'function') return null;
    let snap = null;
    try {
      snap = this.getTransferSnapshot();
    } catch {
      return null;
    }
    const list = (snap && snap.batches) || [];
    return list.find((batch) => batch && batch.id === batchId) || null;
  }

  async waitDownload(task, id, rel = '') {
    const started = Date.now();
    const limit = 60 * 60 * 1000;
    // 转存模式下 add() 返回的是占位任务（id = 'x' + 批次 id），真实下载任务要等
    // 秒传/转存完成才出现；这里要能等到批次收尾，而不是立刻报「任务丢失」。
    const batchId = String(id).startsWith('x') ? String(id).slice(1) : '';
    const findOwnTask = () => {
      const list = this.downloads.list() || [];
      // 先按批次号认，落不到就按「目标文件名」认（批次号丢了也能接上）。
      const byBatch = list.filter((t) => t && String(t.transferBatch || '') === batchId);
      if (byBatch.length) return byBatch[byBatch.length - 1];
      if (!rel) return null;
      const tail = path.sep + rel.split('/').join(path.sep);
      return list.find((t) => t && String(t.target || '').endsWith(tail)) || null;
    };
    for (;;) {
      if (task.cancelled) throw new Error('cancelled');
      const dl = this.downloads.get(id);
      if (dl) {
        const view = this.downloads.view(dl);
        task.progress.currentReceived = Number(view.received) || 0;
        if (view.status === 'done') return view;
        if (['error', 'cancelled', 'interrupted'].includes(view.status)) {
          throw new Error(view.error || `下载失败（${view.status}）`);
        }
      } else if (batchId) {
        const batch = this.transferBatch(batchId);
        if (batch && batch.state === 'failed') throw new Error(batch.error || '转存失败');
        if (batch && batch.state === 'done') return { status: 'done' };
        // 批次已经把真实任务交出来了：盯住那个任务。
        const item = ((batch && batch.items) || []).find((it) => it && it.taskId);
        if (item && item.taskId && item.taskId !== id) {
          return this.waitDownload(task, item.taskId, rel);
        }
        // 批次在快照里查不到（应用重启后历史批次被清掉）：看看下载列表里有没有它交出来的任务。
        if (!batch) {
          const own = findOwnTask();
          if (own) {
            return this.waitDownload(task, own.id, rel);
          }
          if (Date.now() - started > 120000) {
            throw new Error('转存批次查不到了（可能应用重启清空了队列）');
          }
        }
      } else {
        throw new Error('下载任务丢失');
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
    // 没跑完的动作也存下来：继续/重启时先接着处理，不用重新对比一遍。
    await this.savePlan(task, {
      actions: [...(task.queue || []), ...(task.deferred || [])],
      stats: task.lastSummary || {},
    }).catch((err) => this.onError(err));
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
