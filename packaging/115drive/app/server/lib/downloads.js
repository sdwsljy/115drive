'use strict';

/**
 * NAS 端下载管理器：把 115 上的文件真正落盘到 NAS 的目录里。
 *
 * 设计：
 * - 任务只存元数据（pickCode / fileId、目标目录、进度），文件内容直接流式写盘，
 *   不在内存里攒整份文件。
 * - 先写 `<name>.part`，完成后 rename 成正式文件名；同名文件自动加「 (1)」后缀。
 * - 支持断点续传：重启后 `.part` 还在，就从已下载的字节数发 Range 继续。
 * - 直链有效期有限，传输中断时重新换一次直链再续传（最多 3 次）。
 * - 并发默认 2，排队任务显示为 queued，不占用风控预算（下载不打 115 的 API，
 *   只有换链那一次走 Api115 的限流）。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');

const { realpathLoose } = require('./safepath');

const { UA } = require('./api115');
const { Semaphore } = require('./ratelimit');

const MAX_ATTEMPTS = 3;

/**
 * 还没结束的任务状态。
 *
 * 同一文件命中这些状态时不能再建一个任务：同步每 30 分钟跑一次，正在下载的文件
 * 在磁盘上还不存在（数据在缓存目录的 .part 里），只按文件系统对比会把它当「网盘
 * 上有、本地没有」重新排一遍，结果同一个文件下两份（第二份还会变成「名字 (2)」）。
 */
const ACTIVE_STATUS = new Set(['queued', 'running']);

/** 任务并发夹到 1–6（1.5.0 起上限从 5 提到 6：以前设 6 实际只跑 5 个）。 */
function clampConcurrency(value) {
  const n = toNumber(value, 3) || 3;
  return Math.max(1, Math.min(6, n));
}

function sanitizeName(name) {
  const base = String(name || 'download')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return base.slice(0, 180) || 'download';
}

/** 目标目录下挑一个不冲突的文件名。
 *
 * 规则很简单：**文件名必须和网盘里那个文件的名字完全一致**。
 * 所以同名文件一律用原名（覆盖旧的），绝不自动加「名字 (1)」；
 * 只有「同名的是一个目录、没法覆盖」时才退到「名字 (1)」。
 *
 * 注：`expectedSize` 现在不再影响是否覆盖（老版本会「同大小才覆盖」，结果重新下载
 * 一个被 115 改过名的文件时会多出一份 `名字 (1).mkv`），保留形参只为兼容调用方。
 */
async function uniquePath(dir, name, expectedSize = 0) {
  const safe = sanitizeName(name);
  const ext = path.extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  const first = path.join(dir, safe);
  let stat = null;
  try {
    stat = await fsp.stat(first);
  } catch {
    return first;
  }
  if (!stat.isDirectory()) {
    // 同名文件（不管大小）：直接用原名覆盖，保证「最后的名字 = 网盘里的名字」。
    return first;
  }
  for (let i = 1; i < 500; i += 1) {
    const candidate = path.join(dir, `${stem} (${i})${ext}`);
    try {
      await fsp.stat(candidate);
    } catch {
      return candidate;
    }
  }
  return path.join(dir, `${stem}-${Date.now()}${ext}`);
}

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 115 的「登录失效」是换链接口返回的业务错误，不是 HTTP 401，所以只能按文案判断。
 * 这类失败重试没用，必须让用户重新登录。
 */
function isLoginError(err) {
  if (!err) return false;
  if (err.code === 'LOGIN_EXPIRED' || err.status === 401) return true;
  return /请重新登录|登录超时|登录已失效|未登录/.test(String(err.message || ''));
}

/**
 * 把路径限制在应用可访问的根目录内。
 *
 * 飞牛手册要求应用自己校验路径：只从预期目录提供文件、拒绝 `..` 目录穿越。
 * 下载目标目录来自前端输入，必须白名单化，否则等于把整个 NAS 目录树暴露出去。
 */
function confine(target, roots) {
  // 先解析符号链接做安全判断，但返回值保留调用方传入的原始路径：
  // 避免把 Windows 8.3 短路径（ADMINI~1）换成真实长路径，影响调用方和测试的路径比较。
  const resolved = path.resolve(String(target || '.'));
  const real = realpathLoose(resolved);
  const allowed = (roots || []).map((root) => realpathLoose(root)).filter(Boolean);
  if (!allowed.length) return resolved;
  const inside = allowed.some((root) => real === root || real.startsWith(root + path.sep));
  if (!inside) {
    throw Object.assign(new Error('只能访问应用授权的目录（数据共享盘或下载目录）'), {
      status: 403,
      code: 'OUT_OF_SCOPE',
    });
  }
  return resolved;
}

/**
 * 列出某个目录下的子目录（下载目标选择器用）。
 * 只看目录、不看文件；隐藏目录跳过，避免界面里一堆点不开的东西。
 */
async function listDirs(target, roots) {
  const dir = confine(target || '.', roots);
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') {
      // 默认下载目录允许还没建：顺手建出来，省得用户先去 NAS 里手动创建。
      try {
        await fsp.mkdir(dir, { recursive: true });
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch (mkErr) {
        throw Object.assign(new Error(`目录不存在：${dir}`), {
          status: mkErr.code === 'EACCES' || mkErr.code === 'EPERM' ? 403 : 404,
        });
      }
    } else if (err.code === 'EACCES' || err.code === 'EPERM') {
      throw Object.assign(new Error(`没有权限访问：${dir}`), { status: 403 });
    } else {
      throw err;
    }
  }
  const dirs = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => ({ name: entry.name, path: path.join(dir, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }));
  const parent = path.dirname(dir);
  return { path: dir, parent: parent === dir ? null : parent, dirs };
}

/** 在 parent 下新建一个子目录；已存在时直接返回它。 */
async function createDir(parent, name, roots) {
  const base = confine(parent || '.', roots);
  if (!String(name || '').trim()) {
    throw Object.assign(new Error('文件夹名称不能为空'), { status: 400 });
  }
  const safe = sanitizeName(name);
  const full = path.join(base, safe);
  await fsp.mkdir(full, { recursive: true });
  return { name: safe, path: full };
}

class DownloadManager {
  /**
   * @param {object} opts
   * @param {string} opts.dir        默认下载目录
   * @param {string} [opts.stateFile] 任务持久化文件
   * @param {() => object} opts.getApi
   * @param {number} [opts.concurrency]
   * @param {(err) => void} [opts.onError]
   */
  constructor({ dir, cacheDir, stateFile, getApi, getAccountApi, concurrency = 3, onError, roots, onTransfer, onAccountBytes, onLog, onTaskDone } = {}) {
    this.onLog = typeof onLog === 'function' ? onLog : null;
    this.onTransfer = typeof onTransfer === 'function' ? onTransfer : null;
    this.dir = dir || '';
    // 缓存目录：下载过程先写在这里，下完再移动到下载目录（避免用户看到半截文件）。
    this.cacheDir = cacheDir ? path.resolve(String(cacheDir)) : '';
    this.stateFile = stateFile || '';
    this.getApi = getApi || (() => null);
    // 多账号：辅助账号的任务用各自账号的客户端换链；拿不到就回退主账号。
    this.getAccountApi = typeof getAccountApi === 'function' ? getAccountApi : null;
    this.onAccountBytes = typeof onAccountBytes === 'function' ? onAccountBytes : null;
    this.onTaskDone = typeof onTaskDone === 'function' ? onTaskDone : null;
    this.concurrency = clampConcurrency(concurrency);
    // 多账号并行：同一个文件在主/辅账号各有一份记录（file_id 不同）时，
    // 每条来源各自换链、各自最多 2 条连接，最后拼成同一个文件。
    // 默认关闭：主账号被限速时并行会把一半连接分给限速的那条，反而不如整条走辅助账号。
    // 打开后才是「主账号 + 辅助账号同时下同一个文件」。
    this.multiSource = false;
    this.perSourceConnections = 2;
    // 分段上限：多来源时每条来源各 2 条连接，2 个来源就用 4 段，3 个来源 6 段。
    this.maxSegments = 8;
    // 夜间时段（如 "02:00"）：设置后任务只在此时段之后开始跑。
    this.nightStart = '';
    // 115 对单文件直链只稳定支持 2 条连接（第 3 条开始会被服务器掐断），
    // 所以默认 2 段；全局连接预算再按「同时运行的任务数」均分（见 run()）。
    this.segments = 2;
    this.segmentMinBytes = 256 * 1024 * 1024;
    // 全局连接预算：3 个任务 + 预算 6 → 每个任务 2 段；预算 4 → 每个任务 1 条。
    this.connBudget = 4;
    this.connLimit = new Semaphore(this.connBudget);
    this.nightTimer = null;
    this.onError = onError || ((err) => console.error('[downloads]', err && err.message));
    this.roots = (roots || []).map((root) => path.resolve(String(root))).filter(Boolean);
    this.tasks = new Map();
    this.queue = [];
    this.running = 0;
    this.loaded = false;
    this.saveTimer = null;
    this.seq = 0;
  }

  // ------------------------------------------------------------------ 存储

  async load() {
    if (this.loaded || !this.stateFile) return this;
    this.loaded = true;
    let raw;
    try {
      raw = await fsp.readFile(this.stateFile, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') this.onError(err);
      return this;
    }
    try {
      const data = JSON.parse(raw.replace(/^\uFEFF/, ''));
      for (const task of data.tasks || []) {
        if (!task || !task.id) continue;
        // 上次退出时还在跑的任务：标成中断，等用户点「继续」。
        if (task.status === 'running' || task.status === 'queued') {
          task.status = 'interrupted';
          task.error = '应用重启，下载已中断';
        }
        this.tasks.set(task.id, this.restore(task));
      }
    } catch (err) {
      this.onError(err);
    }
    // 上次没搬完就退出的任务（状态已经是 done、临时文件还在缓存里）：启动时补搬一次。
    this.reconcile().catch((err) => this.onError(err));
    return this;
  }

  restore(task) {
    const t = {
      id: String(task.id),
      name: String(task.name || ''),
      pickCode: String(task.pickCode || ''),
      fileId: String(task.fileId || ''),
      dir: String(task.dir || this.dir),
      target: String(task.target || ''),
      partPath: String(task.partPath || ''),
      total: toNumber(task.total),
      received: toNumber(task.received),
      status: task.status || 'queued',
      error: String(task.error || ''),
      createdAt: toNumber(task.createdAt),
      finishedAt: toNumber(task.finishedAt),
      // 分段模式下沿用上次的分段数，避免重启后分段文件对不上。
      mode: String(task.mode || ''),
      segments: toNumber(task.segments) || 0,
      segmentSize: toNumber(task.segmentSize) || 0,
      accountId: String(task.accountId || 'main'),
      transferBatch: String(task.transferBatch || ''),
      // 多账号并行：同一内容在主/辅账号各有一份记录时的来源清单
      sources: Array.isArray(task.sources)
        ? task.sources
            .filter((item) => item && item.pickCode)
            .map((item) => ({ accountId: String(item.accountId || 'main'), pickCode: String(item.pickCode) }))
        : [],
      speed: 0,
      sampleAt: Date.now(),
      sampleBytes: toNumber(task.received),
      attempts: 0,
    };
    return t;
  }

  scheduleSave(delay = 600) {
    if (!this.stateFile || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save().catch((err) => this.onError(err));
    }, delay);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  async save() {
    if (!this.stateFile) return;
    // 定时保存和显式保存可能同时触发；串行写，避免两个写手抢同一个 tmp 文件
    // 导致 rename 失败或落盘半个 JSON（重启后所有任务消失）。
    const run = () => this.saveNow();
    const prev = this.saveChain || Promise.resolve();
    this.saveChain = prev.then(run, run);
    return this.saveChain;
  }

  async saveNow() {
    if (!this.stateFile) return;
    const tasks = [...this.tasks.values()].map((t) => ({
      id: t.id,
      name: t.name,
      pickCode: t.pickCode,
      fileId: t.fileId,
      dir: t.dir,
      target: t.target,
      total: t.total,
      received: t.received,
      status: t.status,
      error: t.error,
      createdAt: t.createdAt,
      finishedAt: t.finishedAt,
      mode: t.mode || '',
      // 续传必需：临时文件位置 + 分段数 + 每段字节数
      partPath: t.partPath || '',
      segments: toNumber(t.segments) || 0,
      segmentSize: toNumber(t.segmentSize) || 0,
      accountId: t.accountId || 'main',
      transferBatch: t.transferBatch || '',
      sources: (Array.isArray(t.sources) ? t.sources : [])
        .filter((item) => item && item.pickCode)
        .map((item) => ({ accountId: String(item.accountId || 'main'), pickCode: String(item.pickCode) })),
    }));
    this.saveSeq = (this.saveSeq || 0) + 1;
    const tmp = `${this.stateFile}.${process.pid}.${this.saveSeq}.tmp`;
    await fsp.mkdir(path.dirname(this.stateFile), { recursive: true });
    await fsp.writeFile(tmp, JSON.stringify({ version: 1, tasks }), { mode: 0o600 });
    await fsp.rename(tmp, this.stateFile);
  }

  // ------------------------------------------------------------------ 任务

  /**
   * 找同目录同文件码、还没结束的任务：同一个文件已经在队列里/正在下/可续传时返回它。
   * @param {{target?: string, pickCode?: string, dir?: string, statuses?: string[]}} query
   */
  findActive({ target = '', pickCode = '', dir = '', statuses } = {}) {
    const wanted = statuses && statuses.length ? new Set(statuses) : ACTIVE_STATUS;
    const wantedTarget = target ? path.resolve(String(target)) : '';
    const wantedDir = dir ? path.resolve(String(dir)) : '';
    const wantedPick = String(pickCode || '');
    for (const task of this.tasks.values()) {
      if (!wanted.has(task.status)) continue;
      if (wantedTarget && task.target && path.resolve(task.target) === wantedTarget) {
        return this.view(task);
      }
      if (wantedPick && task.pickCode === wantedPick && (!wantedDir || path.resolve(task.dir) === wantedDir)) {
        return this.view(task);
      }
    }
    return null;
  }

  /**
   * 新建下载任务。
   * @param {{pickCode?: string, fileId?: string, name?: string, total?: number, dir?: string}} input
   */
  async add(input = {}) {
    let { pickCode = '', fileId = '', name = '', total = 0, dir } = input;
    const api = this.apiFor({ accountId: input.accountId });
    if (!pickCode && fileId) {
      const files = await api.getFileInfo(String(fileId));
      const file = (files || []).find((f) => String(f.id) === String(fileId)) || (files || [])[0];
      if (!file) throw Object.assign(new Error('文件不存在或已删除'), { status: 404 });
      if (file.isDir) throw Object.assign(new Error('文件夹不能直接下载'), { status: 400 });
      pickCode = file.pickCode;
      name = name || file.name;
      total = total || file.size;
    }
    if (!pickCode) throw Object.assign(new Error('缺少下载码'), { status: 400 });

    // 账号路由：主账号被限速时，server 注入的 beforeAdd 会把任务改成「转存到辅助账号」。
    // 所有建任务的入口（手动下载、目录同步、离线下载转 NAS）都会经过这里。
    if (!input.accountId && this.beforeAdd) {
      try {
        const routed = await this.beforeAdd({
          pickCode: String(pickCode),
          fileId: String(fileId || ''),
          name: name || String(pickCode),
          total: toNumber(total),
          dir: String(dir || this.dir || ''),
        });
        if (routed && routed.task) return routed.task;
        if (routed && routed.accountId) input.accountId = routed.accountId;
      } catch (err) {
        this.onError(err);
      }
    }
    const accountId = String(input.accountId || 'main');

    // 多账号并行：主来源 + 调用方给的镜像来源（辅助账号里同一份内容的副本）。
    // 关掉开关或没有镜像来源时，就只有一个来源，跟以前一样。
    const sources = [];
    if (this.multiSource) {
      const wanted = [{ accountId, pickCode: String(pickCode) }, ...(Array.isArray(input.sources) ? input.sources : [])];
      const seen = new Set();
      for (const item of wanted) {
        const code = String((item && item.pickCode) || '');
        if (!code) continue;
        const id = String((item && item.accountId) || 'main');
        const key = `${id}|${code}`;
        if (seen.has(key)) continue;
        seen.add(key);
        sources.push({ accountId: id, pickCode: code });
      }
    }

    const rawDir = String(dir || this.dir || '');
    if (!rawDir) throw Object.assign(new Error('未配置下载目录'), { status: 500 });
    const targetDir = confine(rawDir, this.roots);
    await fsp.mkdir(targetDir, { recursive: true });

    // 同一个文件已经在跑（或排队/可续传）就不再建新任务，直接复用；
    // 但如果这次带了新的来源（辅助账号里的副本），要把它并到已有任务上，
    // 否则「手动转存」会变成一个悄悄失败：任务还在，但只有一条来源、没有加速。
    const duplicate = this.findActive({ pickCode: String(pickCode), dir: targetDir });
    if (duplicate) {
      const merged = this.addSources(duplicate.id, sources);
      return merged || duplicate;
    }

    const id = `d${Date.now().toString(36)}${(this.seq += 1)}`;
    const target = await uniquePath(targetDir, name || pickCode, toNumber(total));
    const task = {
      id,
      name: sanitizeName(name || path.basename(target)),
      pickCode: String(pickCode),
      fileId: String(fileId || ''),
      dir: targetDir,
      target,
      total: toNumber(total),
      received: 0,
      status: 'queued',
      // 下载中的临时文件：默认放在缓存目录，完成后移动到 target。
      partPath: this.partPathFor(id, target),
      error: '',
      createdAt: Date.now(),
      finishedAt: 0,
      speed: 0,
      sampleAt: Date.now(),
      sampleBytes: 0,
      attempts: 0,
      accountId,
      transferBatch: String(input.transferBatch || ''),
      // 来源清单：第 1 条是主来源，其余是同一内容在别的账号里的副本（file_id 不同）。
      sources,
    };
    this.tasks.set(id, task);
    this.queue.push(id);
    this.scheduleSave(0);
    this.pump();
    return this.view(task);
  }

  /** 列表（含实时速度、进度百分比）。 */
  list() {
    const now = Date.now();
    const out = [...this.tasks.values()].map((task) => {
      if (task.status === 'running') {
        const dt = now - task.sampleAt;
        if (dt >= 500) {
          task.speed = Math.max(0, Math.round(((task.received - task.sampleBytes) * 1000) / dt));
          task.sampleAt = now;
          task.sampleBytes = task.received;
        }
      } else {
        task.speed = 0;
      }
      return this.view(task);
    });
    out.sort((a, b) => b.createdAt - a.createdAt);
    return out;
  }

  view(task) {
    const pct = task.total > 0 ? Math.min(100, Math.round((task.received / task.total) * 100)) : 0;
    return {
      id: task.id,
      name: task.name,
      dir: task.dir,
      target: task.target,
      partPath: task.partPath || '',
      total: task.total,
      received: task.received,
      percent: pct,
      mode: task.mode || 'single',
      segments: toNumber(task.segments) || 0,
      segmentSize: toNumber(task.segmentSize) || 0,
      speed: task.speed || 0,
      status: task.status,
      error: task.error,
      needLogin: Boolean(task.needLogin),
      fileId: task.fileId || '',
      migrated: Boolean(task.migrated),
      pickCode: task.pickCode || '',
      account: task.accountId || 'main',
      transferBatch: task.transferBatch || '',
      // 多来源：前端显示「N 个账号并行」，也方便排查是哪一条来源在拖
      sources: this.sourcesOf(task).map((item) => ({
        accountId: item.accountId,
        pickCode: item.pickCode,
        // 传入的已经是 view（比如对 get() 的结果再取一次）时，直接用它自己的计数
        received: toNumber((task.sourceStats || {})[`${item.accountId}|${item.pickCode}`]) || toNumber(item.received) || 0,
      })),
      multiSource: this.sourcesOf(task).length > 1,
      httpStatus: task.lastHttpStatus || 0,
      httpBody: task.lastHttpBody || '',
      attempts: task.attempts || 0,
      createdAt: task.createdAt,
      finishedAt: task.finishedAt,
    };
  }

  get(id) {
    const task = this.tasks.get(String(id));
    return task ? this.view(task) : null;
  }

  /** 磁盘上 .part 的实际大小；不存在算 0。 */
  async diskSize(partPath) {
    if (!partPath) return 0;
    try {
      const st = await fsp.stat(partPath);
      return Number(st.size) || 0;
    } catch {
      return 0;
    }
  }

  async cancel(id) {
    const task = this.tasks.get(String(id));
    if (!task) return null;
    const wasRunning = task.status === 'running';
    if (task.status === 'queued') {
      this.queue = this.queue.filter((x) => x !== task.id);
      task.status = 'cancelled';
      task.finishedAt = Date.now();
    } else if (wasRunning) {
      task.status = 'cancelled';
      task.finishedAt = Date.now();
      // 先正常结束写流（把缓冲里的数据落盘），再断开连接：否则续传起点会偏大。
      if (task.out) {
        try {
          task.out.end();
        } catch {
          /* 已经关掉了 */
        }
      }
      if (task.req) task.req.destroy(new Error('cancelled'));
    } else {
      task.status = 'cancelled';
      task.finishedAt = Date.now();
    }
    if (wasRunning) {
      // 等 flush 落盘（最多 300ms），把进度改成磁盘上的真实字节数
      await new Promise((resolve) => setTimeout(resolve, 60));
      const size = await this.diskSize(task.partPath);
      if (size > 0) task.received = size;
    }
    this.scheduleSave(0);
    return this.view(task);
  }

  /** 重新开始（中断/失败/取消的任务）。 */
  retry(id) {
    const task = this.tasks.get(String(id));
    if (!task) return null;
    if (task.status === 'running' || task.status === 'queued') return this.view(task);
    task.status = 'queued';
    task.error = '';
    task.needLogin = false;
    task.attempts = 0;
    task.finishedAt = 0;
    this.queue.push(task.id);
    this.scheduleSave(0);
    this.pump();
    return this.view(task);
  }

  /**
   * 限速换账号：把正在下的任务切到辅助账号的 pickCode 上继续。
   *
   * 关键点：文件内容一样，所以不用重下——先 cancel（flush 落盘），再换 pickCode/accountId，
   * 重新排回队列；runSingle 起手就按磁盘上的 .part 大小接着下。
   */
  async migrate(id, { pickCode, accountId, transferBatch = '', sources = null } = {}) {
    const task = this.tasks.get(String(id));
    if (!task) return null;
    if (!pickCode || !accountId) return this.view(task);
    if (task.status === 'done') return this.view(task);
    const before = task.accountId || 'main';
    const beforeSources = Array.isArray(task.sources) ? task.sources.slice() : [];
    await this.cancel(String(id));
    const fresh = this.tasks.get(String(id));
    if (!fresh) return null;
    fresh.pickCode = String(pickCode);
    fresh.accountId = String(accountId);
    fresh.sources = Array.isArray(sources) && sources.length ? sources.slice() : beforeSources;
    fresh.cookie = '';
    fresh.ua = '';
    fresh.attempts = 0;
    fresh.error = '';
    fresh.needLogin = false;
    fresh.finishedAt = 0;
    fresh.migrated = true;
    fresh.migratedFrom = before;
    if (transferBatch) fresh.transferBatch = String(transferBatch);
    fresh.status = 'queued';
    if (!this.queue.includes(fresh.id)) this.queue.push(fresh.id);
    this.scheduleSave(0);
    this.pump();
    return this.view(fresh);
  }

  /** 重新登录后调用：把因登录失效失败的任务自动排回队列，返回重排数量。 */
  retryLoginFailed() {
    let n = 0;
    for (const task of [...this.tasks.values()]) {
      if (!task.needLogin) continue;
      if (task.status !== 'error' && task.status !== 'interrupted') continue;
      this.retry(task.id);
      n += 1;
    }
    if (n) console.log(`[115drive] downloads: 重新登录后自动重试 ${n} 个任务`);
    return n;
  }

  /** 删除任务记录；unlink 时顺带删掉未完成的 .part。 */
  async remove(id, { file = false } = {}) {
    const task = this.tasks.get(String(id));
    if (!task) return false;
    if (task.status === 'running') this.cancel(id);
    this.tasks.delete(String(id));
    this.queue = this.queue.filter((x) => x !== String(id));
    if (file) {
      await fsp.unlink(this.partPathFor(task.id, task.target, task.partPath)).catch(() => {});
      await fsp.unlink(`${task.target}.part`).catch(() => {});
      if (task.status !== 'done') await fsp.unlink(task.target).catch(() => {});
    }
    this.scheduleSave(0);
    return true;
  }

  /** 清理已完成的任务记录（不删文件）。 */
  clearFinished() {
    let n = 0;
    for (const task of [...this.tasks.values()]) {
      if (task.status === 'done' || task.status === 'cancelled' || task.status === 'error') {
        this.tasks.delete(task.id);
        n += 1;
      }
    }
    this.scheduleSave(0);
    return n;
  }

  setDir(dir, roots) {
    // roots 显式传入时用它校验，并把白名单换成它：
    // 启动恢复目录时，授权目录可能还没进 this.roots（模块加载期 store 还没读），
    // 用旧白名单校验会把用户上次设置的目录误判成越界、退回默认值。
    const list = Array.isArray(roots) ? roots : null;
    if (dir) this.dir = confine(dir, list || this.roots);
    if (list) this.roots = list.map((item) => path.resolve(String(item)));
    return this.dir;
  }

  /** 设置缓存目录（留空则直接写在下载目录旁边）。 */
  async setCacheDir(dir) {
    const text = String(dir || '').trim();
    this.cacheDir = text ? path.resolve(text) : '';
    if (this.cacheDir) await fsp.mkdir(this.cacheDir, { recursive: true });
    return this.cacheDir;
  }

  /** 任务的临时文件路径：缓存目录优先，老任务沿用目标旁的 .part（续传不丢进度）。 */
  partPathFor(id, target, stored) {
    const value = String(stored || '');
    if (value) return value;
    if (this.cacheDir) return path.join(this.cacheDir, `${id}.part`);
    return `${target}.part`;
  }

  /** 允许的根目录（数据共享盘、下载目录、应用数据目录）。 */
  setRoots(roots) {
    const next = (roots || []).map((root) => path.resolve(String(root))).filter(Boolean);
    if (next.length) this.roots = next;
    return this.roots;
  }

  /** 浏览 NAS 上的目录（下载目标选择器）。 */
  async listDirs(target) {
    return listDirs(target || this.dir, this.roots);
  }

  /** 在选择器里新建子目录。 */
  async createDir(parent, name) {
    return createDir(parent || this.dir, name, this.roots);
  }

  /** 全局连接预算（同时下载多个任务时按任务数均分）。 */
  setConnBudget(value) {
    const n = Math.round(toNumber(value, 4) || 4);
    this.connBudget = Math.max(1, Math.min(8, n));
    this.connLimit = new Semaphore(this.connBudget);
    return this.connBudget;
  }

  setConcurrency(n) {
    const v = Math.round(toNumber(n));
    if (Number.isFinite(v) && v > 0) this.concurrency = Math.min(6, Math.max(1, v));
    this.pump();
    return this.concurrency;
  }

  status() {
    return {
      dir: this.dir,
      segments: this.segments,
      segmentMinBytes: this.segmentMinBytes,
      cacheDir: this.cacheDir,
      concurrency: this.concurrency,
      connBudget: this.connBudget,
      running: this.running,
      queued: this.queue.length,
      total: this.tasks.size,
      nightStart: this.nightStart,
      // 1.5.1：这个字段以前漏在设置接口的返回里，页面刷新时会把「并行下载」
      // 开关刷回关闭（后端明明开着，看起来像自己变回去了）。
      multiSource: this.multiSource,
    };
  }

  // ------------------------------------------------------------------ 执行

  pump() {
    // 设置了夜间时段时，时段外只排队不启动；到点后由 scheduleNight() 再触发。
    if (this.queue.length && !this.nightAllowed()) {
      this.scheduleNight();
      return;
    }
    while (this.running < this.concurrency && this.queue.length) {
      const id = this.queue.shift();
      const task = this.tasks.get(id);
      if (!task || task.status !== 'queued') continue;
      this.running += 1;
      this.onLog?.({
        level: 'info',
        message: `开始下载 ${task.name}：并发上限 ${this.concurrency}，当前运行 ${this.running}，排队 ${this.queue.length}`,
      });
      this.run(task)
        .catch((err) => this.onError(err))
        .finally(() => {
          this.running -= 1;
          try {
            if (this.onTaskDone) this.onTaskDone(this.view(task));
          } catch (err) {
            this.onError(err);
          }
          this.pump();
        });
    }
  }

  /** 按大小决定分段数：>1GB 分 4 段，>20GB 分 8 段，其余单连接。 */
  setNightStart(value) {
    const text = String(value || '').trim();
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
    this.nightStart = m ? `${m[1].padStart(2, '0')}:${m[2]}` : '';
    if (this.nightStart) this.scheduleNight();
    return this.nightStart;
  }

  /** 当前是否允许启动新任务（夜间时段外一律等待）。
   *  夜间窗口 = [nightStart, 次日 06:00)；nightStart 在 0–6 点时窗口不跨零点。 */
  nightAllowed(now = new Date()) {
    if (!this.nightStart) return true;
    const [h, m] = this.nightStart.split(':').map(Number);
    const startMinutes = h * 60 + m;
    const endMinutes = 6 * 60;
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    if (startMinutes < endMinutes) {
      return nowMinutes >= startMinutes && nowMinutes < endMinutes;
    }
    // 跨零点：22:00–06:00 这种。
    return nowMinutes >= startMinutes || nowMinutes < endMinutes;
  }

  scheduleNight() {
    if (this.nightTimer) clearTimeout(this.nightTimer);
    if (!this.nightStart) return;
    const [h, m] = this.nightStart.split(':').map(Number);
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
    this.nightTimer = setTimeout(() => {
      this.nightTimer = null;
      this.pump();
      this.scheduleNight();
    }, Math.min(next.getTime() - now.getTime(), 0x7fffffff));
    if (this.nightTimer.unref) this.nightTimer.unref();
  }

  async run(task) {
    const api = this.apiFor(task);
    task.status = 'running';
    task.error = '';
    task.sampleAt = Date.now();
    task.sampleBytes = task.received;
    this.scheduleSave(0);

    const partPath = this.partPathFor(task.id, task.target, task.partPath);
    task.partPath = partPath;
    if (partPath) await fsp.mkdir(path.dirname(partPath), { recursive: true });
    // 老版本把 .part 写在目标旁边：升级后第一次续传时搬进缓存目录，进度不丢。
    const legacy = `${task.target}.part`;
    if (legacy !== partPath) {
      const legacyStat = await fsp.stat(legacy).catch(() => null);
      const cacheStat = await fsp.stat(partPath).catch(() => null);
      if (legacyStat && !cacheStat) await fsp.rename(legacy, partPath).catch(() => {});
    }

    // 连接预算按「当前运行中的任务数」均分：预算 4 / 3 个任务 → 每任务 1 条（不分段）；
    // 预算 6 / 3 个任务 → 每任务 2 条。既能并发下载，又不会把连接抢光（第三个任务 0 速）。
    const perTask = Math.max(1, Math.floor(this.connBudget / Math.max(1, this.running)));
    // 多来源时每条来源各自能开 perSourceConnections 条连接：2 个来源 = 4 条连接。
    const sourceCount = Math.max(1, this.sourcesOf(task).length);
    const laneBudget = this.multiSource ? perTask * sourceCount : perTask;
    const cap = this.multiSource ? this.maxSegments : 4;
    const wanted = this.segmentCount(task.total, task.mode === 'segmented' ? task.segments : 0);
    // 续传时**不能中途改下载方式**：上次是单连接（进度都在 .part 里）就继续单连接，
    // 上次是分段就沿用原来的分段布局（只把并发连接数调小）。
    // 否则重启后第 2、3 个任务会被「升级」成分段，而它们的进度在 .part 里，
    // 分段续传只认 .seg 文件 → 从 0 重新下载。
    let segCount;
    if (task.mode === 'segmented' && toNumber(task.segments) > 1) {
      segCount = Math.min(cap, toNumber(task.segments));
    } else if ((await this.diskSize(partPath)) > 0) {
      segCount = 1;
    } else {
      segCount = Math.min(wanted, Math.max(1, Math.min(cap, laneBudget)));
    }
    if (segCount > 1) {
      task.mode = 'segmented';
      task.segments = segCount;
      this.scheduleSave(0);
      // 分段布局保持不变，但真正并发的连接数仍受预算限制（可能一次只跑 1 段）。
      const parallel = Math.max(1, Math.min(segCount, laneBudget));
      const result = await this.runSegmented(task, partPath, segCount, parallel).catch((err) => {
        console.error(`[115drive] 分段下载失败，改单连接：${task.name} -> ${err.message}`);
        return 'fallback';
      });
      if (result === 'cancelled') return;
      if (result === 'ok') {
        const st = await fsp.stat(partPath).catch(() => null);
        if (st && task.total > 0 && st.size === task.total) {
          await this.moveIntoPlace(task, partPath);
          task.partPath = '';
          task.status = 'done';
          task.finishedAt = Date.now();
          task.speed = 0;
          this.scheduleSave(0);
          return;
        }
        console.error(`[115drive] 分段结果大小不符（${st ? st.size : 0}/${task.total}），改单连接：${task.name}`);
      }
      task.mode = 'single';
    } else {
      task.mode = 'single';
    }
    this.scheduleSave(0);

    await this.runSingle(task, partPath);
  }

  /** 任务用哪个账号的客户端：辅助账号走账号池，主账号走 server 注入的实例。 */
  apiFor(task) {
    const accountId = String((task && task.accountId) || 'main');
    if (accountId !== 'main' && this.getAccountApi) {
      const api = this.getAccountApi(accountId);
      if (api) return api;
    }
    return this.getApi();
  }

  /**
   * 取这个任务可用的下载来源：主来源 + 镜像来源（同一内容在别的账号里的副本）。
   * 没有配来源时退回任务自己的 accountId/pickCode，行为和以前完全一致。
   */
  sourcesOf(task) {
    const raw = Array.isArray(task && task.sources) && task.sources.length
      ? task.sources
      : [{ accountId: (task && task.accountId) || 'main', pickCode: (task && task.pickCode) || '' }];
    const seen = new Set();
    const list = [];
    for (const item of raw) {
      const pickCode = String((item && item.pickCode) || '');
      if (!pickCode) continue;
      const accountId = String((item && item.accountId) || 'main');
      const key = `${accountId}|${pickCode}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ accountId, pickCode });
    }
    return list;
  }

  /**
   * 给已有任务补来源（辅助账号副本）：手动转存时目标文件已经在队列里，
   * 只需要把第二条来源挂上去，下一轮换链就会两条来源一起下。
   */
  addSources(id, extra = []) {
    const task = this.tasks.get(String(id));
    if (!task) return null;
    const before = this.sourcesOf(task).length;
    const seen = new Set();
    const merged = [];
    for (const item of [...this.sourcesOf(task), ...(Array.isArray(extra) ? extra : [])]) {
      const pickCode = String((item && item.pickCode) || '');
      if (!pickCode) continue;
      const accountId = String((item && item.accountId) || 'main');
      const key = `${accountId}|${pickCode}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ accountId, pickCode });
    }
    task.sources = merged;
    // 已经有来源在新清单里了，说明这次补上了镜像：要重新起跑才会用上。
    if (merged.length > before && task.status === 'running') {
      this.scheduleSave(0);
      this.onLog?.({
        level: 'info',
        message: `补充来源 ${task.name}：现在 ${merged.length} 个账号并行（下一次换链生效）`,
      });
      task.restartForSources = true;
      this.cancel(task.id)
        .then(() => this.retry(task.id))
        .catch((err) => this.onError(err));
    } else {
      this.scheduleSave(0);
    }
    return this.view(task);
  }

  /** 记一次真实传输的字节数（含重试与失败前已传的部分），同时记到账号头上。 */
  recordWire(kind, bytes, accountId = 'main') {
    const size = Number(bytes) || 0;
    if (size <= 0) return;
    try {
      if (this.onAccountBytes) this.onAccountBytes(String(accountId || 'main'), kind, size);
      if (this.onTransfer) this.onTransfer(kind, size);
    } catch (err) {
      console.error('[115drive] 记录流量失败：' + (err && err.message ? err.message : err));
    }
  }

  /**
   * 把下完的临时文件移动到下载目录；缓存目录和下载目录不在同一块盘时退化成复制+删除。
   * 每一步都写日志：真机上「下完了但文件还在缓存里」的时候，115drive.log 里能直接看到卡在哪。
   */
  async moveIntoPlace(task, partPath) {
    await fsp.mkdir(path.dirname(task.target), { recursive: true });
    // 目标同名文件先删掉：rename / copyFile 在 Windows 与部分网络盘上不保证能覆盖，
    // 而这里的规则是「文件名和网盘里的一模一样」，所以必须覆盖而不是绕开。
    await fsp.unlink(task.target).catch(() => {});
    let lastErr = null;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      let copied = false;
      try {
        await fsp.rename(partPath, task.target);
      } catch (err) {
        if (err.code === 'EXDEV') {
          // 跨存储空间：复制过去再删缓存里的临时文件（删失败也要把文件留下，不能丢数据）。
          await fsp.copyFile(partPath, task.target);
          copied = true;
          await fsp.unlink(partPath).catch((unlinkErr) => {
            console.error(
              `[115drive] 缓存文件删除失败：${partPath} -> ${unlinkErr.message}（文件已复制到下载目录）`,
            );
          });
        } else if (err.code === 'ENOENT') {
          throw new Error(`缓存里的临时文件不见了（${partPath}），无法移动到下载目录`);
        } else {
          lastErr = err;
          console.error(`[115drive] 移动到下载目录失败（第 ${attempt} 次）：${task.target} -> ${err.message}`);
          await fsp.unlink(task.target).catch(() => {});
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
      }

      const st = await fsp.stat(task.target).catch(() => null);
      if (!st) throw new Error(`移动到下载目录后找不到文件：${task.target}`);
      if (task.total > 0 && st.size !== task.total) {
        throw new Error(`移动到下载目录后大小不符（${st.size}/${task.total}）：${task.target}`);
      }
      console.info(
        `[115drive] 下载完成并${copied ? '复制' : '移动'}到下载目录：${task.name} -> ${task.target}（${st.size} 字节）`,
      );
      return;
    }

    throw lastErr || new Error(`无法移动到下载目录：${task.target}`);
  }

  /**
   * 自愈：已经完成、但缓存里还留着临时文件的任务，重新搬到下载目录。
   * 启动时和「整理缓存」按钮都会调它，用来兜住升级前/异常中断留下的残留。
   */
  async reconcile() {
    let moved = 0;
    let failed = 0;
    let cleaned = 0;
    for (const task of this.tasks.values()) {
      if (task.status !== 'done') continue;
      const part = task.partPath || this.partPathFor(task.id, task.target, '');
      const partStat = await fsp.stat(part).catch(() => null);
      if (!partStat) continue;

      // 下载目录里已经有同样大小的成品：缓存里这份只是残留，删掉即可。
      const targetStat = await fsp.stat(task.target).catch(() => null);
      if (targetStat && targetStat.size === partStat.size) {
        await fsp.unlink(part).catch(() => {});
        task.partPath = '';
        cleaned += 1;
        continue;
      }

      try {
        await this.moveIntoPlace(task, part);
        task.partPath = '';
        moved += 1;
      } catch (err) {
        failed += 1;
        console.error(`[115drive] 整理缓存失败：${task.name} -> ${err.message}`);
      }
    }
    if (moved || cleaned) this.scheduleSave(0);
    return { moved, failed, cleaned };
  }

  failTask(task, err) {
    if (task.status === 'cancelled') {
      task.error = '已取消';
      return;
    }
    task.status = 'error';
    task.needLogin = isLoginError(err);
    task.error = task.needLogin
      ? '115 登录状态已失效：请到「设置 → 账号」退出后重新登录，再点「继续」（已下载的部分会接着下）'
      : err.message || String(err);
    // 写进 115drive.log，用户从应用中心下载日志时能看到具体原因。
    console.error(
      `[115drive] download failed: ${task.name} -> ${task.error} (code=${(err && err.code) || '-'}, http=${task.lastHttpStatus || 0})`,
    );
  }

  async runSingle(task, partPath) {
    const api = this.apiFor(task);
    // 断点续传：以磁盘上 .part 的实际大小为准。每次尝试都重新取，
    // 不能用 task.received —— 它统计的是写入缓冲区的字节，暂停时可能还没落盘。
    let start = await this.diskSize(partPath);
    task.received = start;

    try {
      while (task.attempts < MAX_ATTEMPTS) {
        task.attempts += 1;
        const info = await api.downloadUrl(task.pickCode);
        // 记下换链用的 UA：同一个直链用同一 UA 下载，CDN 才不会 403。
        task.ua = info.ua || '';
        // 换链响应里 Set-Cookie 下发的 CDN Cookie（900 秒），缺它 CDN 回 403。
        task.cookie = info.cookie || '';

        // 本地已经确认和远端一样大：不用再发 Range（发了就是 416）。
        if (task.remoteSize > 0 && start >= task.remoteSize) break;
        const ok = await this.transfer(task, info.url, partPath, start);
        if (ok) break;
        // 失败多半是直链过期：重新换链后从「已经落盘的字节」续传。
        start = await this.diskSize(partPath);
        if (task.rangeRejected) {
          task.rangeRejected = false;
          if (task.remoteSize > 0) {
            // 416 告诉我们远端对象只有 remoteSize 字节，本地 .part 比它大：多出来的是
            // 上次迁移/中断留下的脏尾巴，截掉就是完整文件，不用重下。
            await fsp.truncate(partPath, task.remoteSize).catch(() => {});
            task.total = task.remoteSize;
            start = task.remoteSize;
            task.received = start;
            if (start >= task.total) break;
          } else {
            // 远端大小未知：只能从头再来。
            await fsp.truncate(partPath, 0).catch(() => {});
            start = 0;
            task.received = 0;
          }
        }
        task.received = start;
        if (task.status !== 'running') return;
      }
      if (task.status !== 'running') return;
      // 收尾前对齐一次：以磁盘为准，避免缓冲区计数偏差被当作「下载完整」。
      start = await this.diskSize(partPath);
      task.received = start;
      if (task.total > 0 && task.received < task.total) {
        throw new Error(`下载不完整（${task.received}/${task.total} 字节）`);
      }
      await this.moveIntoPlace(task, partPath);
      task.partPath = '';
      task.status = 'done';
      task.finishedAt = Date.now();
      task.speed = 0;
    } catch (err) {
      if (task.status === 'running' || task.status === 'cancelled') this.failTask(task, err);
    } finally {
      delete task.req;
      delete task.out;
      this.scheduleSave(0);
    }
  }

  transfer(task, url, partPath, start) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let stallTimer = null;
      const clearStall = () => {
        if (stallTimer) clearInterval(stallTimer);
        stallTimer = null;
      };
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearStall();
        resolve(value);
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearStall();
        reject(err);
      };

      // CDN 有的节点会「接上但不吐数据」：25 秒没新数据就当作这条连接废了，
      // 结束本次传输让上层换一条直链继续（已下载部分不丢）。
      const STALL_MS = 25000;
      let lastBeat = Date.now();
      const beat = () => {
        lastBeat = Date.now();
      };
      stallTimer = setInterval(() => {
        if (settled) {
          clearStall();
          return;
        }
        if (Date.now() - lastBeat < STALL_MS) return;
        task.stalled = true;
        done(false);
        try {
          if (task.req) task.req.destroy(new Error('stalled'));
        } catch {
          /* 已断开 */
        }
      }, 5000);

      const follow = (target, redirects = 0) => {
        let parsed;
        try {
          parsed = new URL(target);
        } catch {
          fail(new Error('下载地址无效'));
          return;
        }
        const lib = parsed.protocol === 'http:' ? http : https;
        const headers = {
          // 直链是用某个 UA 换出来的，下载时用同一个更稳（CDN 会校验签发时的 UA）。
          'User-Agent': task.ua || UA.desktop,
          // 必须是「登录 Cookie + 换链下发的 CDN Cookie」，只带登录 Cookie 会被 CDN 403。
          Cookie: task.cookie || this.apiFor(task).cookieHeader || '',
          Referer: 'https://115.com/',
        };
        if (start > 0) headers.Range = `bytes=${start}-`;
        const req = lib.request(
          {
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port,
            path: `${parsed.pathname}${parsed.search}`,
            method: 'GET',
            headers,
            timeout: 60000,
          },
          (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 5) {
              res.resume();
              follow(new URL(res.headers.location, target).toString(), redirects + 1);
              return;
            }
            // 416 = 这个 Range 服务端不接受（本地 .part 比远端对象还大、或对象换了）。
            // 不能直接判失败：把远端真实大小记下来，交给 runSingle 对齐后重下。
            if (res.statusCode === 416) {
              task.lastHttpStatus = 416;
              task.rangeRejected = true;
              const range = /bytes\s+\*\/(\d+)/i.exec(String(res.headers['content-range'] || ''));
              if (range) task.remoteSize = toNumber(range[1]);
              res.resume();
              res.on('end', () => {
                const m = /<ActualObjectSize>(\d+)<\/ActualObjectSize>/i.exec(String(task.lastHttpBody || ''));
                if (m) task.remoteSize = toNumber(m[1]);
              });
              done(false);
              return;
            }
            if (res.statusCode !== 200 && res.statusCode !== 206) {
              // 记下状态码与正文片段：CDN 拒绝时正文通常能说明原因（链接过期/UA 不匹配）。
              task.lastHttpStatus = res.statusCode;
              let snippet = '';
              res.on('data', (chunk) => {
                if (snippet.length < 200) snippet += chunk.toString('utf8');
              });
              res.on('end', () => {
                if (snippet) task.lastHttpBody = snippet.slice(0, 200);
                if (res.statusCode === 403 || res.statusCode === 404) {
                  done(false); // 直链过期/失效 → 换链重试
                } else {
                  fail(new Error(`下载失败：HTTP ${res.statusCode}${snippet ? ` ${snippet.slice(0, 120)}` : ''}`));
                }
              });
              return;
            }
            // 有的 CDN 节点忽略 Range 直接回 200 全量：此时**跳过**已下载的那段再写，
            // 既不会把文件写坏，也不会把已经下好的部分丢掉（旧实现是从头重写，看着像“无法续传”）。
            const ignoredRange = res.statusCode === 200 && start > 0;
            const from = res.statusCode === 200 ? 0 : start;
            if (res.statusCode === 206 && res.headers['content-range']) {
              const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(res.headers['content-range']);
              if (m) task.total = toNumber(m[1]);
            } else if (res.headers['content-length']) {
              const len = toNumber(res.headers['content-length']);
              task.total = res.statusCode === 200 ? len : start + len;
            }
            if (!ignoredRange && from !== start) task.received = 0;
            beat();
            task.req = req;
            const out = fs.createWriteStream(partPath, { flags: ignoredRange || from > 0 ? 'a' : 'w' });
            task.out = out;

            if (ignoredRange) {
              // 跳过服务端已经重发的前 start 字节。
              let skip = start;
              res.on('data', (chunk) => {
                let piece = chunk;
                if (skip > 0) {
                  const cut = Math.min(skip, piece.length);
                  skip -= cut;
                  piece = piece.subarray(cut);
                }
                if (!piece.length) return;
                beat();
                task.received += piece.length;
                this.recordWire('download', piece.length, task.accountId);
                out.write(piece);
              });
              res.on('end', () => out.end());
            } else {
              res.on('data', (chunk) => {
                beat();
                task.received += chunk.length;
                this.recordWire('download', chunk.length, task.accountId);
              });
              res.pipe(out);
            }
            out.on('error', fail);
            res.on('error', fail);
            // 连接被掐断：还没下完就回去续传（收到 false 会重新换链再续），
            // 已经收满则当成功收尾。
            res.on('aborted', () => done(task.total > 0 && task.received >= task.total));
            out.on('finish', () => done(true));
          }
        );
        req.on('timeout', () => req.destroy(new Error('下载超时')));
        req.on('error', (err) => {
          if (task.status === 'cancelled') done(true);
          else fail(err);
        });
        req.end();
      };

      follow(url);
    });
  }

  /** 分段数：小于阈值不分段；115 单文件最多稳定 2 条连接，所以上限 4 且默认 2。 */
  segmentCount(total, stored = 0) {
    const size = toNumber(total, 0);
    if (!size || size < this.segmentMinBytes) return 1;
    if (this.segments <= 1) return 1;
    // 重启后沿用上次的分段数（用户把分段数改小/改大也以磁盘上的为准）
    const want = Number(stored) > 0 ? stored : this.segments;
    return Math.max(1, Math.min(this.maxSegments, want));
  }

  setSegments(value) {
    this.segments = Math.max(1, Math.min(this.maxSegments, Math.round(toNumber(value, 2) || 2)));
    return this.segments;
  }

  /** 多账号并行开关：关掉就只用主来源（排查风控/兼容问题时用）。 */
  setMultiSource(value) {
    // 默认关：转存加速（整条走辅助账号）；打开后主账号 + 辅助账号并行下同一个文件。
    this.multiSource = value === undefined ? false : Boolean(value);
    return this.multiSource;
  }

  setSegmentThreshold(bytes) {
    this.segmentMinBytes = Math.max(0, Math.min(1024 * 1024 * 1024 * 100, toNumber(bytes, 256 * 1024 * 1024)));
    return this.segmentMinBytes;
  }

  /**
   * 分段下载：把文件切成 N 段，各自 Range 写进 .seg 文件，最后顺序拼接。
   *
   * 实测（115 社区/aria2 用户反馈）：单文件超过 2 条连接时，115 会在 10% 左右
   * 掐断多线程、只允许单连接继续。所以这里默认 2 段，并且：
   * - 任一分段收到 200/403/416 → 判定服务端不支持分段，清掉临时文件退回单连接；
   * - 下载完校验总字节数，对不上也退回单连接（宁可慢，不要坏文件）。
   */
  async runSegmented(task, partPath, count, parallel = count) {
    const api = this.apiFor(task);
    const total = toNumber(task.total, 0);
    if (!total) return 'fallback';

    // 逐个来源换链：主账号和辅助账号各有一份独立记录 → 两条独立签名直链。
    // 115 限制的是「一条下载会话最多 2 条连接」，换一条来源就是换一个会话，
    // 所以 2 主 + 2 辅 = 4 条连接同时跑同一个文件的四个分段，拼回同一个文件。
    const lanes = [];
    for (const item of this.sourcesOf(task)) {
      try {
        const laneApi = this.apiFor({ accountId: item.accountId });
        const info = await laneApi.downloadUrl(item.pickCode);
        lanes.push({
          accountId: item.accountId,
          pickCode: item.pickCode,
          url: info.url,
          ua: info.ua || '',
          cookie: info.cookie || '',
          dead: false,
        });
      } catch (err) {
        // 这条来源换链失败（被删了 / 辅助账号登录态失效）：只用其它来源
        if (this.onLog) this.onLog({ level: 'warn', message: `换链失败（${item.accountId}）：${err && err.message ? err.message : err}` });
      }
    }
    if (!lanes.length) return 'fallback';
    task.ua = lanes[0].ua;
    task.cookie = lanes[0].cookie;
    if (!task.sourceStats) task.sourceStats = {};

    const chunk = Math.ceil(total / count);
    if (task.segmentSize && task.segmentSize !== chunk) {
      // 分段方式变了，旧分段对不上号，清掉重来（否则会拼出错文件）
      for (let i = 0; i < this.maxSegments; i += 1) await fsp.unlink(`${partPath}.seg${i}`).catch(() => {});
      task.received = 0;
    }
    task.segmentSize = chunk;
    const segs = [];
    for (let i = 0; i < count; i += 1) {
      const from = i * chunk;
      const to = Math.min(total - 1, from + chunk - 1);
      if (from > to) break;
      segs.push({ index: i, from, to, done: 0, file: `${partPath}.seg${i}` });
    }

    // 断点续传：分段文件已经存在时，按文件大小接着下（不再从 0 覆盖）。
    let resumed = 0;
    for (const seg of segs) {
      const st = await fsp.stat(seg.file).catch(() => null);
      if (!st || !st.size) continue;
      const len = seg.to - seg.from + 1;
      seg.done = Math.min(st.size, len);
      if (st.size > len) await fsp.truncate(seg.file, seg.to - seg.from + 1).catch(() => {});
      if (seg.done > 0) resumed += 1;
    }
    if (resumed > 0) {
      task.received = segs.reduce((sum, item) => sum + item.done, 0);
      this.scheduleSave(0);
    }

    // 注意：中断时**不删**分段文件，否则重启后续传就没了。
    const cleanup = async () => {
      for (const seg of segs) await fsp.unlink(seg.file).catch(() => {});
    };

    // 多来源时按「来源轮流」分配分段：每条来源最多 perSourceConnections 条连接，
    // 这样 2 个来源 = 4 条连接同时跑，而不是都挤在一条签名链接上被 115 掐断。
    const lanesCount = lanes.length;
    for (const seg of segs) seg.source = seg.index % lanesCount;
    const gates = lanes.map((_, laneIndex) =>
      new Semaphore(
        lanesCount > 1
          ? Math.max(1, Math.min(this.perSourceConnections, segs.length))
          : Math.max(1, Math.min(parallel, segs.length)),
      ),
    );
    const progress = () => {
      task.received = segs.reduce((sum, item) => sum + item.done, 0);
    };
    const runSeg = async (seg) => {
      const laneIndex = seg.source;
      const lane = lanes[laneIndex];
      if (!lane || lane.dead) return false;
      let ok = false;
      try {
        ok = await gates[laneIndex].run(() =>
          this.connLimit.run(() => this.fetchRange(task, lane.url, seg, progress, lane)),
        );
      } catch {
        ok = false;
      }
      if (!ok) {
        lane.dead = true; // 这条来源被掐断/不给分段：把这个分段交给别的来源
      }
      return ok;
    };

    await Promise.all(segs.map((seg) => runSeg(seg)));

    // 某条来源中途失效（115 常在第 3 条连接上动手）时，把没下完的分段改投存活来源。
    for (let round = 0; round < 2; round += 1) {
      if (task.status !== 'running') return 'cancelled';
      const pending = segs.filter((seg) => seg.done < seg.to - seg.from + 1);
      const alive = lanes.map((lane, index) => ({ lane, index })).filter((item) => !item.lane.dead);
      if (!pending.length || !alive.length) break;
      pending.forEach((seg, index) => {
        seg.source = alive[index % alive.length].index;
      });
      const roundResults = await Promise.all(pending.map((seg) => runSeg(seg)));
      if (roundResults.every(Boolean)) break;
    }

    if (task.status !== 'running') return 'cancelled';
    const short = segs.find((seg) => seg.done < seg.to - seg.from + 1);
    if (short) {
      // 保留已下载的分段（下次接着续），只放弃这一轮
      return 'fallback';
    }

    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(partPath, { flags: 'w' });
      let index = 0;
      const next = () => {
        if (index >= segs.length) {
          out.end();
          return;
        }
        const input = fs.createReadStream(segs[index].file);
        index += 1;
        input.pipe(out, { end: false });
        input.on('end', next);
        input.on('error', reject);
      };
      out.on('finish', resolve);
      out.on('error', reject);
      next();
    });
    await cleanup();
    return 'ok';
  }

  /** 取一段 Range 写入 seg 文件；返回 false 表示服务端不支持分段或断流。 */
  fetchRange(task, url, seg, onBytes, lane = null) {
    return new Promise((resolve) => {
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        resolve(false);
        return;
      }
      const lib = parsed.protocol === 'http:' ? http : https;
      const headers = {
        'User-Agent': (lane && lane.ua) || task.ua || UA.desktop,
        Cookie: (lane && lane.cookie) || task.cookie || this.apiFor(task).cookieHeader || '',
        Referer: 'https://115.com/',
        Range: `bytes=${seg.from + seg.done}-${seg.to}`,
      };
      const req = lib.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port,
          path: `${parsed.pathname}${parsed.search}`,
          method: 'GET',
          headers,
          timeout: 60000,
        },
        (res) => {
          if (res.statusCode === 200 || res.statusCode === 403 || res.statusCode === 416) {
            // 200 = 服务端忽略 Range；403/416 = 这个 CDN 节点不给分段。
            task.lastHttpStatus = res.statusCode;
            res.resume();
            resolve(false);
            return;
          }
          if (res.statusCode !== 206) {
            task.lastHttpStatus = res.statusCode;
            res.resume();
            resolve(false);
            return;
          }
          const out = fs.createWriteStream(seg.file, { flags: seg.done > 0 ? 'a' : 'w' });
          res.on('data', (chunk) => {
            if (task.status !== 'running') {
              try {
                req.destroy(new Error('cancelled'));
              } catch {
                /* 已断开 */
              }
              return;
            }
            seg.done += chunk.length;
            onBytes(chunk.length);
            {
              const accountId = (lane && lane.accountId) || task.accountId;
              const sourceKey = lane ? `${lane.accountId}|${lane.pickCode}` : String(accountId || 'main');
              if (!task.sourceStats) task.sourceStats = {};
              task.sourceStats[sourceKey] = (toNumber(task.sourceStats[sourceKey]) || 0) + chunk.length;
              this.recordWire('download', chunk.length, accountId);
            }
          });
          res.pipe(out);
          out.on('finish', () => resolve(true));
          out.on('error', () => resolve(false));
          res.on('aborted', () => resolve(false));
          res.on('error', () => resolve(false));
        },
      );
      req.on('timeout', () => req.destroy(new Error('分段下载超时')));
      req.on('error', () => resolve(false));
      req.end();
    });
  }
}

module.exports = { DownloadManager, sanitizeName, uniquePath, listDirs, createDir, confine };
