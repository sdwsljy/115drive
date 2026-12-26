'use strict';

/**
 * 本地目录索引。
 *
 * 浏览目录树与搜索默认走本地索引，不再每次请求 115；只有在用户主动点
 * “更新索引”或目录发生写操作时才回源。
 *
 * 索引是一个 JSON 文件（`index-<UID>.json`），结构尽量紧凑：
 *   { version, uid, scannedAt, nodes: [[id, pid, name, isDir, size, sha1, updatedAt], ...] }
 * 载入后展开成 Map，并按 pid 建反向索引，供目录树/搜索/路径使用。
 *
 * 设计取舍：
 * - 不引第三方数据库（保持零依赖、便于随 fpk 分发）。
 * - 扫描是一条 BFS，走 Api115 的限流器，天然与风控保护共用预算。
 * - 扫描过程中周期性落盘，进程被杀也只丢最近一批目录，重启可继续。
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const { RateLimiter } = require('./ratelimit');
const { nextRunAt, normalizeSchedule, describeSchedule } = require('./schedule');

const PAGE_LIMIT = 1150; // 115 webapi 单页上限
const SAVE_EVERY_DIRS = 60;
// 2: 修正文件夹 id（用 cid 而不是 fid）与 isDir 判定；旧格式一律作废重建。
const FILE_VERSION = 2;
// 扫描自己再套一层“温和”限流：全局风控保护是给日常操作的上限，建索引是长任务，
// 默认更慢，避免一次性把一分钟预算用光、把用户操作挤到排队里。
const DEFAULT_SCAN_LIMITS = { concurrency: 1, minIntervalMs: 800, maxPerMinute: 40 };

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function toNode(file, pid) {
  const isDir = Boolean(file.isDir);
  return {
    // 文件夹在 115 里没有 fid，自身 id 在 cid 字段；normalizeFile 已经归一过，
    // 这里再兜一次，避免旧数据把目录 id 变成空串。
    id: String(file.id || file.cid || file.fid || ''),
    pid: String(pid ?? file.pid ?? '0'),
    name: String(file.name ?? ''),
    isDir,
    size: isDir ? 0 : num(file.size),
    sha1: isDir ? '' : String(file.sha1 || ''),
    updatedAt: num(file.updatedAt),
    thumb: isDir ? '' : String(file.thumb || ''),
  };
}

class DriveIndex {
  /**
   * @param {object} opts
   * @param {string} opts.dir           存放索引文件的目录
   * @param {() => object} opts.getApi  返回当前 Api115
   */
  constructor({ dir, getApi, onError, onLog, limits } = {}) {
    this.dir = dir || '';
    this.getApi = getApi || (() => null);
    this.onError = onError || ((err) => console.error('[index]', err && err.message));
    this.onLog = onLog || ((msg) => console.log('[index]', msg));
    this.scanLimiter = new RateLimiter({ ...DEFAULT_SCAN_LIMITS, ...(limits || {}) });
    this.nodes = new Map();
    this.children = new Map(); // pid -> [childId]
    // 已经“完整列举过”的目录：只有这些目录可以直接读本地，
    // 没展开过（如受深度限制、刚安装）的目录要回源一次，否则会被误判成空文件夹。
    this.expanded = new Set();
    this.file = '';
    this.loaded = false;
    this.built = false; // 是否建立过索引（与“恰好有节点”区分）
    this.state = 'idle'; // idle | scanning | error
    this.error = '';
    this.progress = { dirs: 0, files: 0, queue: 0, current: '' };
    this.scannedAt = 0;
    this.durationMs = 0;
    this.cancelled = false;
    this.task = null;
    this.saveTimer = null;
    this.saveChain = Promise.resolve();
    this.saveSeq = 0;
    this.dirtyDirs = new Set();
    // 目录级元信息：这个目录最后一次被完整列举的时间（增量更新按“最久没扫”排序）。
    this.dirMeta = new Map(); // cid -> { scannedAt, count }
    this.lastFullAt = 0;
    this.scanMode = ''; // rebuild | full | incremental
    // 增量更新：默认关闭（还要配合设置页两档定时，下个版本再开）；
    // 打开后每 hours 小时扫 dirs 个「最久没扫」的目录。
    this.incremental = { enabled: false, hours: 2, dirs: 200 };
    this.incNextAt = 0;
    this.incTimer = null;
    // 定时更新：schedule 由设置页下发，实际生效靠 schedTimer。
    this.schedule = normalizeSchedule({ enabled: false });
    this.nextScanAt = 0;
    this.schedTimer = null;
    this.maxDepth = 20; // 0 表示不限；对齐 115PRO 的「采集设置 · 索引到第 N 层」
    // 旧格式/损坏索引被丢弃时给出原因，设置页显示“需要重建”。
    this.staleReason = '';
    // 这份索引是从哪个文件读来的（本账号文件 / .bak / 镜像），设置页可展示。
    this.loadedFrom = '';
    this.sourceUid = '';
  }

  // ------------------------------------------------------------------ 存储

  /** 与账号无关的镜像文件：换号/退出登录/升级后都能拿回上一次建好的索引。 */
  get mirrorFile() {
    return this.dir ? path.join(this.dir, 'index.json') : '';
  }

  bindAccount(cookie) {
    const uid = cookie && cookie.UID ? String(cookie.UID) : '';
    const next = path.join(this.dir, uid ? `index-${uid}.json` : 'index.json');
    if (next !== this.file) {
      this.file = next;
      this.uid = uid;
      this.reset({ keepFile: true });
    }
    this.uid = uid;
    return this;
  }

  async setDir(dir) {
    const next = path.resolve(String(dir || ''));
    if (!next || next === this.dir) return this.status();
    const uid = this.uid || '';
    this.dir = next;
    this.reset();
    this.loaded = false;
    this.bindAccount({ UID: uid });
    await fsp.mkdir(this.dir, { recursive: true });
    await this.load();
    return this.status();
  }

  reset({ keepFile = false } = {}) {
    this.nodes.clear();
    this.children.clear();
    this.expanded.clear();
    this.dirMeta.clear();
    this.lastFullAt = 0;
    this.scanMode = '';
    this.loaded = keepFile ? false : true;
    this.built = false;
    this.state = 'idle';
    this.error = '';
    this.scannedAt = 0;
    this.durationMs = 0;
    this.loadedFrom = '';
    this.sourceUid = '';
    this.dirtyDirs.clear();
    this.progress = { dirs: 0, files: 0, queue: 0, current: '' };
    if (!keepFile) {
      this.file = '';
      this.clearTimer();
    }
  }

  async load() {
    if (this.loaded || !this.file) return this;
    this.loaded = true;
    // 依次尝试：本账号文件 → 它的备份 → 与账号无关的镜像。
    // 换号、退出登录、升级后本账号文件不在时，不至于「看起来从没建过索引」。
    const candidates = [this.file, `${this.file}.bak`, this.mirrorFile].filter(Boolean);
    const tried = new Set();
    for (const file of candidates) {
      if (tried.has(file)) continue;
      tried.add(file);
      let raw;
      try {
        raw = await fsp.readFile(file, 'utf8');
      } catch (err) {
        if (err.code !== 'ENOENT') this.onError(err);
        continue;
      }
      if (this.parsePayload(raw, file)) {
        // 不是本账号那份文件时说明是「沿用」：升级、换号、重新登录都可能走到这里。
        if (file !== this.file) {
          const when = this.scannedAt ? new Date(this.scannedAt).toLocaleString('zh-CN') : '未知';
          this.onLog(`沿用 ${path.basename(file)} 的索引（${this.nodes.size} 项，采集于 ${when}），不用重建`);
        }
        return this;
      }
    }
    return this;
  }

  /**
   * 解析一份索引文件内容；解析成功返回 true。
   * 旧版本/损坏的内容会被丢弃并记 staleReason（让设置页提示重建）。
   */
  parsePayload(raw, source = '') {
    try {
      const data = JSON.parse(raw.replace(/^\uFEFF/, ''));
      // 0.1.7 及以前的索引用 fid 当 id、靠 ico 猜目录，把文件夹记成了空 id/文件，
      // 这类旧索引不可用，直接丢弃让用户重建（否则会继续把目录当文件）。
      if (num(data.version) !== FILE_VERSION) {
        this.reset({ keepFile: true });
        this.staleReason = '索引由旧版本建立，需要重建';
        return false;
      }
      const seen = new Set();
      let broken = false;
      if (Array.isArray(data.nodes)) {
        for (const row of data.nodes) {
          if (!Array.isArray(row) || row.length < 3) continue;
          const node = {
            id: String(row[0]),
            pid: String(row[1]),
            name: String(row[2]),
            isDir: Boolean(row[3]),
            size: num(row[4]),
            sha1: String(row[5] || ''),
            updatedAt: num(row[6]),
            thumb: String(row[7] || ''),
          };
          if (!node.id || seen.has(node.id)) { broken = true; break; }
          seen.add(node.id);
          this.nodes.set(node.id, node);
        }
      }
      if (broken) {
        this.nodes.clear();
        this.reset({ keepFile: true });
        this.staleReason = '索引数据损坏（存在空 id 或重复 id），需要重建';
        return false;
      }
      this.loadedFrom = source;
      this.sourceUid = String(data.uid || '');
      this.built = this.nodes.size > 0;
      this.scannedAt = num(data.scannedAt);
      this.lastFullAt = num(data.lastFullAt);
      this.dirMeta.clear();
      if (Array.isArray(data.dirMeta)) {
        for (const row of data.dirMeta) {
          if (!Array.isArray(row) || !row.length) continue;
          // 第 4 列是「这个目录有没有列全」。老索引没存这一列：complete 留空表示
          // 不知道，不能当成完整（否则上次没列全的目录重启后会被当完整目录读）。
          const complete = row.length > 3 ? (num(row[3]) === 0 ? 0 : 1) : undefined;
          this.dirMeta.set(String(row[0]), { scannedAt: num(row[1]), count: num(row[2]), complete });
        }
      }
      this.progress = { dirs: 0, files: this.nodes.size, queue: 0, current: '' };
      this.rebuildChildren();
      // 展开状态：新版直接存 dirs；旧文件按“有子节点的目录视为已展开”兜底。
      this.expanded.clear();
      if (Array.isArray(data.dirs)) {
        for (const id of data.dirs) this.expanded.add(String(id));
      } else {
        for (const [pid, list] of this.children) if (list.length) this.expanded.add(pid);
      }
      // 明确没列全（分页被截断）的目录一律不算已展开：重启后浏览要回源，
      // 不能拿半截本地列表冒充完整目录。这一条必须放在旧格式兜底之后。
      for (const [cid, meta] of this.dirMeta) {
        if (meta && meta.complete === 0) this.expanded.delete(cid);
      }
      return true;
    } catch (err) {
      this.onError(err);
      this.nodes.clear();
      this.children.clear();
      return false;
    }
  }

  rebuildChildren() {
    this.children.clear();
    for (const node of this.nodes.values()) {
      let list = this.children.get(node.pid);
      if (!list) {
        list = [];
        this.children.set(node.pid, list);
      }
      list.push(node.id);
    }
    for (const list of this.children.values()) list.sort();
    // 没有子节点的目录不在这里出现，展开状态由 expanded 显式记录（空文件夹也算已展开）。
  }

  /** 该目录是否已经完整列举过（决定浏览时能否直接读本地）。 */
  isExpanded(cid) {
    return this.expanded.has(String(cid));
  }

  /**
   * 规范化 STRM 生成范围：去重、父子同时选中时只保留父级、稳定排序。
   * 前端选择器已尽量合并父子；后端仍要兜底，避免直接调 API 或旧数据里
   * 同时带父/子 cid 时重复遍历，并让 scopeChanged 比较与顺序无关。
   * 无效/不存在的 cid 原样保留，由 resolveScope 报错，不在这里静默丢弃。
   */
  normalizeScopeCids(cids) {
    const list = Array.isArray(cids)
      ? [...new Set(cids.map((id) => String(id || '').trim()).filter(Boolean))]
      : [];
    const all = new Set(list);
    const keep = new Set(list);
    for (const id of list) {
      let node = this.nodes.get(id);
      if (!node) continue;
      let pid = String(node.pid || '');
      const guard = new Set([id]);
      while (pid && pid !== '0') {
        if (all.has(pid)) {
          keep.delete(id);
          break;
        }
        if (guard.has(pid)) break;
        guard.add(pid);
        const parent = this.nodes.get(pid);
        if (!parent) break;
        pid = String(parent.pid || '');
      }
    }
    return [...keep].sort((a, b) => {
      const na = Number(a);
      const nb = Number(b);
      if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
      return a.localeCompare(b);
    });
  }

  /**
   * 校验一组文件夹 cids 能否作为 STRM/整理范围安全解析。
   *
   * 2.5.1 的 P0 修复：不能把「目录不存在 / 索引正在扫描 / 目录没展开」静默当成
   * 空范围。空范围会让 STRM plan 把旧条目全部算成 removed，重建时甚至会清空输出目录。
   * 这里把问题显式返回给调用方，由调用方中止生成/删除。
   *
   * @param {string[]} cids 为空表示全部已索引视频
   * @returns {{ok:boolean, all?:boolean, roots?:string[], code?:string, message?:string, missing?:string[], unexpanded?:string[]}}
   */
  resolveScope(cids) {
    const given = Array.isArray(cids)
      ? [...new Set(cids.map((id) => String(id || '').trim()).filter(Boolean))]
      : [];
    if (!this.built || !this.ready || this.state === 'scanning') {
      return {
        ok: false,
        code: 'INDEX_NOT_READY',
        message: this.state === 'scanning'
          ? '本地索引正在更新，请等索引更新完成后再生成 STRM'
          : '本地索引尚未就绪，请先更新索引后再生成 STRM',
      };
    }
    const missing = [];
    const unexpanded = [];
    const roots = [];
    if (!given.length) {
      // 全部范围：任何未展开的目录都可能导致漏文件，进而把旧 .strm 误算成待删除。
      const bad = [];
      for (const node of this.nodes.values()) {
        if (!node.isDir) continue;
        if (!this.expanded.has(String(node.id))) bad.push(node.name || String(node.id));
      }
      if (bad.length) {
        const sample = bad.slice(0, 3).join('、');
        return {
          ok: false,
          code: 'SCOPE_UNEXPANDED',
          unexpanded: bad,
          message: `索引中有 ${bad.length} 个文件夹尚未完整展开${sample ? `（如：${sample}）` : ''}，请先更新索引或提高扫描深度后再生成 STRM`,
        };
      }
      return { ok: true, all: true, roots: [] };
    }
    for (const id of given) {
      const node = this.nodes.get(id);
      if (!node || node.isDir === false) {
        missing.push(id);
        continue;
      }
      if (!this.expanded.has(id)) {
        unexpanded.push(node.name || id);
        continue;
      }
      roots.push(id);
    }
    if (missing.length) {
      return {
        ok: false,
        code: 'SCOPE_INVALID',
        missing,
        message: `所选文件夹中有 ${missing.length} 个已不在索引里（可能已删除/改名或切换了账号），请重新选择范围`,
      };
    }
    if (unexpanded.length) {
      return {
        ok: false,
        code: 'SCOPE_UNEXPANDED',
        unexpanded,
        message: `所选文件夹尚未完整展开：${unexpanded.slice(0, 3).join('、')}，请先更新索引或提高扫描深度`,
      };
    }
    // 根目录已展开不代表子树全部展开（如 maxDepth 截断或分页不完整）。
    const stack = roots.slice();
    const seen = new Set(stack);
    while (stack.length) {
      const id = stack.pop();
      if (!this.expanded.has(id)) {
        const node = this.nodes.get(id);
        unexpanded.push((node && node.name) || id);
        continue;
      }
      for (const kid of this.children.get(id) || []) {
        const node = this.nodes.get(kid);
        if (!node || !node.isDir) continue;
        if (seen.has(kid)) continue;
        seen.add(kid);
        stack.push(kid);
      }
    }
    if (unexpanded.length) {
      return {
        ok: false,
        code: 'SCOPE_UNEXPANDED',
        unexpanded,
        message: `所选范围中有 ${unexpanded.length} 个文件夹尚未完整展开（如：${unexpanded.slice(0, 3).join('、')}），请先更新索引或提高扫描深度`,
      };
    }
    return { ok: true, all: false, roots };
  }

  clearTimer() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  scheduleSave(delay = 800) {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save().catch((err) => this.onError(err));
    }, delay);
  }

  async save() {
    if (!this.file) return;
    // 串行化：扫描中途的定时保存与显式保存可能重叠，共用临时名会互相覆盖。
    this.saveChain = (this.saveChain || Promise.resolve()).then(async () => {
      const nodes = [];
      for (const node of this.nodes.values()) {
        nodes.push([node.id, node.pid, node.name, node.isDir ? 1 : 0, node.size, node.sha1, node.updatedAt, node.thumb || '']);
      }
      const payload = JSON.stringify({
        version: FILE_VERSION,
        uid: this.uid || '',
        scannedAt: this.scannedAt,
        lastFullAt: this.lastFullAt,
        dirs: [...this.expanded],
        // 第 4 列 complete：0 = 上次没列全。必须落盘，否则重启后又当成完整目录读。
        dirMeta: [...this.dirMeta.entries()].map(([cid, meta]) => [
          cid,
          num(meta.scannedAt),
          num(meta.count),
          meta.complete === 0 ? 0 : 1,
        ]),
        nodes,
      });
      await fsp.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.${++this.saveSeq}.tmp`;
      await fsp.writeFile(tmp, payload, { mode: 0o600 });
      // 先留一份 .bak：写到一半断电/磁盘满时，下次启动还能退回上一份完整索引。
      await fsp.rename(this.file, `${this.file}.bak`).catch((err) => {
        if (err && err.code !== 'ENOENT') throw err;
      });
      await fsp.rename(tmp, this.file);
      // 再写一份与账号无关的镜像：换号、退出登录、重装后都还能沿用上次的索引。
      const mirror = this.mirrorFile;
      if (mirror && mirror !== this.file) {
        const mirrorTmp = `${mirror}.${process.pid}.${this.saveSeq}.tmp`;
        await fsp.writeFile(mirrorTmp, payload, { mode: 0o600 });
        await fsp.rename(mirrorTmp, mirror);
      }
    }).catch(async (err) => {
      // 目录被清空/删除时的竞态（rename ENOENT）不算错误，其余交给 onError。
      if (err && err.code !== 'ENOENT') this.onError(err);
    });
    return this.saveChain;
  }

  /** 立刻把索引落盘（升级、退出登录、进程退出时调用，不等 800ms 防抖）。 */
  async flush() {
    this.clearTimer();
    return this.save();
  }

  // -------------------------------------------------------------- 查询接口

  get ready() {
    return this.built && this.nodes.size > 0;
  }

  status() {
    let dirs = 0;
    for (const node of this.nodes.values()) if (node.isDir) dirs += 1;
    return {
      ready: this.ready,
      state: this.state,
      error: this.error,
      scannedAt: this.scannedAt,
      durationMs: this.durationMs,
      total: this.nodes.size,
      dirs,
      files: this.nodes.size - dirs,
      progress: { ...this.progress },
      scanLimits: this.scanLimiter.options,
      scanUsage: this.scanLimiter.snapshot(),
      schedule: this.scheduleStatus(),
      staleReason: this.staleReason || '',
      file: this.file || '',
      mirrorFile: this.mirrorFile || '',
      loadedFrom: this.loadedFrom || '',
      sourceUid: this.sourceUid || '',
    };
  }

  node(id) {
    return this.nodes.get(String(id));
  }

  /** 某个目录下已知的子项数量（不含排序分页）。 */
  /**
   * 目录子树（含自身）。
   * @param {string[]} rootIds
   * @returns {string[]}
   */
  descendantIds(rootIds) {
    const out = [];
    const seen = new Set();
    const stack = (rootIds || []).map(String);
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      const kids = this.children.get(id);
      if (!kids) continue;
      for (const kid of kids) {
        // 收集完整子树：文件也要返回（collectFiles 自己会过滤目录），
        // 只压目录会让按文件夹收集的结果变成空数组。
        stack.push(kid);
      }
    }
    return out;
  }

  /**
   * 按范围收集索引里的文件。
   * cids 为空时返回整棵索引；否则只返回这些目录及其子目录下的文件。
   * 不传路径片段，只把可读路径拼在 path 里，方便界面展示。
   */
  collectFiles({ cids } = {}) {
    // 2.5.0：cids 非空但全部无效时必须返回空数组，不能再退化成“全部文件”。
    // 否则文件夹范围失效（目录被删/索引未就绪）时 STRM 会把整库当成范围，
    // 预览/全量就会把范围外条目当成要删除的旧文件。
    const given = Array.isArray(cids) ? cids.map((id) => String(id)).filter(Boolean) : [];
    let ids;
    if (given.length) {
      // 空文件夹也可能已展开（children 中没有 key，但 expanded 有记录），
      // 不能再用 children.has 过滤，否则空目录会被当成无效范围。
      const roots = given.filter((id) => {
        const node = this.nodes.get(id);
        return node && node.isDir && this.expanded.has(id);
      });
      if (!roots.length) return [];
      ids = this.descendantIds(roots);
    } else {
      ids = [...this.nodes.keys()];
    }
    const files = [];
    for (const id of ids) {
      const node = this.nodes.get(id);
      if (!node || node.isDir) continue;
      const parents = this.pathOf(node.pid);
      files.push({
        ...node,
        path: parents.map((p) => p.name).join(' / '),
        // STRM 生成需要逐段路径（path 是拼给人看的字符串，含分隔符）
        segments: parents.map((p) => p.name),
      });
    }
    return files;
  }

  childCount(cid) {
    return (this.children.get(String(cid)) || []).length;
  }

  /**
   * 这个目录本地快照的指纹：自动核对时和云端一页列表比，内容没变就不用刷新。
   * 只读内存，不发请求。
   */
  snapshotFingerprint(cid) {
    // 直接取子节点交给指纹函数排序：childrenOf 会先按文件名排一遍，
    // fingerprintFiles 再排一遍，大目录每 15 秒白算一次。
    const ids = this.children.get(String(cid)) || [];
    const nodes = ids.map((id) => this.nodes.get(id)).filter(Boolean);
    return fingerprintFiles(nodes);
  }

  childrenOf(cid, { offset = 0, limit = 100, order = '', asc = false } = {}) {
    const ids = this.children.get(String(cid)) || [];
    const items = ids.map((id) => this.nodes.get(id)).filter(Boolean);
    sortFiles(items, order, asc);
    return items.slice(offset, offset + limit);
  }

  /** 目录树路径（从根到 cid，含根节点），用于面包屑。 */
  pathOf(cid) {
    const out = [];
    const seen = new Set();
    let current = String(cid);
    while (current && current !== '0' && !seen.has(current)) {
      seen.add(current);
      const node = this.nodes.get(current);
      if (!node) break;
      out.push({ id: node.id, name: node.name, isDir: true });
      current = node.pid;
    }
    out.reverse();
    return [{ id: '0', name: '全部文件', isDir: true }, ...out];
  }

  search(query, { limit = 200, kind = '' } = {}) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const out = [];
    for (const node of this.nodes.values()) {
      if (node.id === '0') continue;
      if (kind === 'dir' && !node.isDir) continue;
      if (kind === 'file' && node.isDir) continue;
      if (!node.name.toLowerCase().includes(q)) continue;
      out.push(node);
      if (out.length >= limit * 4) break; // 先收集一批再排序，避免全量大排序
    }
    out.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, 'zh-CN'));
    return out.slice(0, limit);
  }

  toFileView(node) {
    return {
      id: node.id,
      pid: node.pid,
      name: node.name,
      size: node.size,
      isDir: node.isDir,
      sha1: node.sha1,
      updatedAt: node.updatedAt,
      thumb: node.thumb || '',
      pickCode: '', // 索引里不存下载码：换直链本来就要带 Cookie 回源
      parentId: node.pid,
      parentName: '',
      local: true,
    };
  }

  // -------------------------------------------------------------- 定时更新

  /** 索引深度：1..50（只索引前 N 层），0 表示不限。 */
  setOptions(options = {}) {
    const depth = Number(options.maxDepth);
    if (Number.isFinite(depth)) this.maxDepth = depth <= 0 ? 0 : Math.min(50, Math.max(1, Math.round(depth)));
    return { maxDepth: this.maxDepth };
  }

  /** 下发定时更新配置；拿到下一次运行时间并启动计时器。 */
  setSchedule(schedule = {}) {
    // 增量：{ enabled, hours, dirs }；全量沿用扁平字段 { enabled, mode, time, hours }
    if (schedule.incremental && typeof schedule.incremental === 'object') {
      const inc = schedule.incremental;
      const hours = Number(inc.hours);
      const dirs = Number(inc.dirs);
      this.incremental = {
        enabled: inc.enabled === undefined ? this.incremental.enabled : Boolean(inc.enabled),
        hours: Number.isFinite(hours) ? Math.min(72, Math.max(1, Math.round(hours))) : this.incremental.hours,
        dirs: Number.isFinite(dirs) ? Math.min(5000, Math.max(10, Math.round(dirs))) : this.incremental.dirs,
      };
    }
    this.schedule = normalizeSchedule({ ...this.schedule, ...schedule });
    this.scheduleNext();
    return this.scheduleStatus();
  }

  scheduleStatus() {
    return {
      ...this.schedule,
      incremental: { ...this.incremental, nextAt: this.incNextAt },
      nextScanAt: this.nextScanAt,
      description: describeSchedule(this.schedule),
      maxDepth: this.maxDepth,
      lastFullAt: this.lastFullAt,
      dirsTracked: this.dirMeta.size,
    };
  }

  /** 计算下一次运行时间并重置计时器（扫描结束后也会调用）。 */
  scheduleNext() {
    this.stopScheduler();
    if (!this.incremental.enabled) {
      this.incNextAt = 0;
    } else {
      const at = Date.now() + this.incremental.hours * 3600 * 1000;
      this.incNextAt = at;
      const delay = Math.max(1000, Math.min(at - Date.now(), 0x7fffffff));
      this.incTimer = setTimeout(() => {
        this.incTimer = null;
        this.runScheduled('incremental');
      }, delay);
      if (this.incTimer.unref) this.incTimer.unref();
    }
    if (!this.schedule.enabled) {
      this.nextScanAt = 0;
      return this.incNextAt;
    }
    const at = nextRunAt(this.schedule, Date.now());
    this.nextScanAt = at;
    const delay = Math.max(1000, Math.min(at - Date.now(), 0x7fffffff));
    this.schedTimer = setTimeout(() => {
      this.schedTimer = null;
      this.runScheduled('full');
    }, delay);
    if (this.schedTimer.unref) this.schedTimer.unref();
    return at;
  }

  stopScheduler() {
    if (this.schedTimer) {
      clearTimeout(this.schedTimer);
      this.schedTimer = null;
    }
    if (this.incTimer) {
      clearTimeout(this.incTimer);
      this.incTimer = null;
    }
  }

  /** 定时触发：没登录、正在扫描或没有索引时跳过，但要把下一次排上。 */
  runScheduled(kind = 'incremental') {
    const api = this.getApi();
    if (!api || !api.loggedIn || this.state === 'scanning' || this.task) {
      this.scheduleNext();
      return null;
    }
    const task = this.scan({ start: '0', mode: kind });
    task.finally(() => this.scheduleNext());
    return task;
  }

  // -------------------------------------------------------------- 扫描/同步

  /**
   * 扫描入口。
   * @param {'incremental'|'full'|'rebuild'} opts.mode
   *   incremental：只挑最久没扫的一批目录，逐个比对补丁（默认）
   *   full：遍历所有目录做比对补丁，成功后清掉孤儿节点（兜底，低频）
   *   rebuild：与 full 相同，但强制从根重新遍历（「重建索引」按钮）
   */
  scan({ start = '0', mode = 'incremental' } = {}) {
    if (this.task) return this.task;
    this.cancelled = false;
    this.built = true;
    this.staleReason = '';
    this.scanMode = String(mode || 'incremental');
    this.state = 'scanning';
    this.error = '';
    this.progress = { dirs: 0, files: this.nodes.size, queue: 1, current: '', speed: 0, etaSec: 0, failedDirs: 0 };
    const startedAt = Date.now();
    this.task = this.doScan(String(start || '0'))
      .catch((err) => {
        this.state = 'error';
        this.error = err.message || String(err);
        this.onError(err);
      })
      .finally(() => {
        this.durationMs = Date.now() - startedAt;
        this.task = null;
        if (this.state === 'scanning') this.state = 'idle';
        this.scheduleSave(0);
      });
    return this.task;
  }

  async doScan(start) {
    const api = this.getApi();
    if (!api) throw new Error('尚未登录');

    // 并发扫描：同时处理 worker 个目录，每个目录内部的翻页再并行 pageWorkers 个。
    // 之前是一个目录一个目录串行 + 每请求 800ms 间隔，6,000 个目录要一个多小时；
    // 现在并发度由限流器的 concurrency 决定，速率由 maxPerMinute 决定（默认 120/分 ≈ 2 次/秒）。
    const workers = Math.max(1, Number(this.scanLimiter.options.concurrency) || 4);
    const pageWorkers = Math.min(4, workers);
    const queue = [{ cid: String(start), depth: 0 }];
    const visited = new Set([String(start)]);
    const inflight = new Set();
    let lastSave = Date.now();
    let skippedDeep = 0;
    const startedAt = Date.now();

    const grow = (cid) => {
      const node = this.nodes.get(cid);
      return node ? node.name : cid === '0' ? '根目录' : cid;
    };

    const task = async (item) => {
      if (this.cancelled) return;
      this.progress.current = grow(item.cid);
      const { files, complete } = await this.fetchAll(api, item.cid);
      if (this.cancelled) return;
      const kept = new Set();
      for (const file of files) {
        const child = toNode(file, item.cid);
        if (!child.id) continue;
        kept.add(child.id);
        this.nodes.set(child.id, child);
        if (child.isDir && !visited.has(child.id)) {
          visited.add(child.id);
          if (this.maxDepth > 0 && item.depth + 1 >= this.maxDepth) {
            skippedDeep += 1;
          } else {
            queue.push({ cid: child.id, depth: item.depth + 1 });
          }
        }
      }
      // 列表不完整（分页被截断）时只补不删，也不标「已展开」，
      // 否则浏览这个目录会读到半截、还会把没扫到的子项删掉。
      if (complete) {
        this.replaceChildren(item.cid, kept);
      } else {
        this.mergeChildren(item.cid, kept);
        this.progress.partialDirs = (this.progress.partialDirs || 0) + 1;
      }
      this.dirMeta.set(String(item.cid), {
        scannedAt: Date.now(),
        count: kept.size,
        complete: complete ? 1 : 0,
      });
      // 这个目录刚被重新列过，扫描期间记下的「脏」已经没意义了。
      this.dirtyDirs.delete(String(item.cid));
      this.progress.dirs += 1;
      this.progress.files = this.nodes.size;
      this.progress.skippedDeep = skippedDeep;
      const elapsed = Date.now() - startedAt;
      if (elapsed > 0) {
        this.progress.speed = Math.round((this.progress.dirs / elapsed) * 1000 * 10) / 10;
        this.progress.etaSec = this.progress.speed > 0
          ? Math.round((queue.length + inflight.size) / this.progress.speed)
          : 0;
      }
      this.progress.queue = queue.length + inflight.size;
      if (Date.now() - lastSave > 3000) {
        lastSave = Date.now();
        await this.save().catch((err) => this.onError(err));
      }
    };

    for (;;) {
      if (this.cancelled) break;
      while (!this.cancelled && queue.length && inflight.size < workers) {
        const item = queue.shift();
        const p = task(item)
          .catch((err) => {
            // 单个目录失败不该中断整棵树：记一笔，继续扫其他目录。
            this.progress.failedDirs = (this.progress.failedDirs || 0) + 1;
            this.onError(err);
          })
          .finally(() => inflight.delete(p));
        inflight.add(p);
      }
      if (!inflight.size) break;
      await Promise.race(inflight);
    }
    await Promise.allSettled(Array.from(inflight));

    if (!this.cancelled) {
      this.scannedAt = Date.now();
      this.state = 'idle';
    }
    await this.save().catch((err) => this.onError(err));
    this.progress.queue = 0;
    this.progress.current = '';

    // 扫描期间的上传/改名/删除只记了目录号（refreshDir 直接返回 false），
    // 扫描结束时这些目录已经空闲，补一次刷新，别让它们一直脏到下次全量扫描。
    const dirty = [...this.dirtyDirs];
    this.dirtyDirs.clear();
    for (const cid of dirty) {
      if (this.cancelled) break;
      try {
        await this.refreshDir(cid);
      } catch (err) {
        this.onError(err);
      }
    }
  }

  /**
   * 拉完一个目录的所有分页。
   * 关键：下一页的 offset 用「实际已经拿到的条数」推进，不能按请求的 limit 跳步——
   * 115 有时会返回比 limit 少得多的条数（风控/上限/分页服务端限流），
   * 按 limit 跳步会漏掉中间的整段，索引里就会「少一截」。
   * @returns {{files: object[], total: number, complete: boolean}}
   */
  async fetchAll(api, cid) {
    const out = [];
    let total = 0;
    let complete = false;
    let lastLen = -1;
    for (let guard = 0; guard < 500; guard += 1) {
      const page = await this.readPage(api, cid, out.length);
      const files = (page && page.files) || [];
      const pageTotal = num(page && page.total);
      if (pageTotal > total) total = pageTotal;
      if (!files.length) {
        complete = total === 0 || out.length >= total;
        break;
      }
      out.push(...files);
      if (this.cancelled) break;
      if (total > 0 && out.length >= total) {
        complete = true;
        break;
      }
      // 服务端没给 total，或给的 total 偏小：靠「拿到空页」判断结束。
      // 连续两页条数不增说明服务端在返回重复页，直接停，别再耗请求。
      if (out.length === lastLen) break;
      lastLen = out.length;
    }
    if (total === 0) complete = true; // 没给 total 时按「翻到空页」算完整
    return { files: out, total: total || out.length, complete };
  }

  /** 只补不删：拿到的是不完整列表时用，避免把没扫到的子项误删。 */
  mergeChildren(pid, ids) {
    const current = new Set(this.children.get(String(pid)) || []);
    for (const id of ids) current.add(id);
    this.children.set(String(pid), Array.from(current));
  }

  /** 单页请求走扫描专用限流（叠加在全局风控限流之上）。 */
  readPage(api, cid, offset) {
    return this.scanLimiter.run(() =>
      api.listDir(cid, { offset, limit: PAGE_LIMIT, order: 'user_ptime', asc: false })
    );
  }

  replaceChildren(pid, keptIds) {
    const old = this.children.get(pid) || [];
    for (const id of old) {
      if (keptIds.has(id)) continue;
      this.removeNode(id);
    }
    this.children.set(pid, Array.from(keptIds));
    this.expanded.add(String(pid));
  }

  /** 递归删除一个节点及其子树。 */
  removeNode(id) {
    const node = this.nodes.get(id);
    if (!node) return;
    const kids = this.children.get(id) || [];
    this.nodes.delete(id);
    this.children.delete(id);
    this.expanded.delete(id);
    const siblings = this.children.get(node.pid);
    if (siblings) {
      const idx = siblings.indexOf(id);
      if (idx >= 0) siblings.splice(idx, 1);
    }
    for (const childId of kids) this.removeNode(childId);
  }

  /** 只刷新一个目录的直接子项（写操作后调用）。 */
  async refreshDir(cid) {
    const api = this.getApi();
    if (!api || !this.ready) return false;
    if (this.state === 'scanning') {
      this.dirtyDirs.add(String(cid));
      return false;
    }
    const files = await this.fetchAll(api, String(cid));
    const kept = new Set();
    for (const file of files.files) {
      const child = toNode(file, cid);
      if (!child.id) continue;
      kept.add(child.id);
      this.nodes.set(child.id, child);
    }
    if (files.complete) this.replaceChildren(String(cid), kept);
    else {
      this.mergeChildren(String(cid), kept);
      // 本次没列全：撤销「已展开」，之后浏览这个目录会回源，而不是读半截本地列表。
      this.expanded.delete(String(cid));
    }
    this.dirMeta.set(String(cid), {
      scannedAt: Date.now(),
      count: kept.size,
      complete: files.complete ? 1 : 0,
    });
    this.progress.files = this.nodes.size;
    this.scannedAt = Date.now();
    this.scheduleSave(400);
    return true;
  }

  // ------------------------------------------------------- 写操作的本地维护

  /** mkdir：本地插入，免一次回源。 */
  insertDir({ id, name, pid = '0', updatedAt = Date.now() }) {
    if (!id || !this.ready) return;
    const node = { id: String(id), pid: String(pid), name: String(name), isDir: true, size: 0, sha1: '', updatedAt };
    this.nodes.set(node.id, node);
    const kids = this.children.get(node.pid) || [];
    if (!kids.includes(node.id)) kids.push(node.id);
    this.children.set(node.pid, kids);
    this.progress.files = this.nodes.size;
    this.scheduleSave(400);
  }

  renameNode(id, name) {
    const node = this.nodes.get(String(id));
    if (!node || !this.ready) return;
    node.name = String(name);
    node.updatedAt = Date.now();
    this.scheduleSave(400);
  }

  removeNodes(ids) {
    if (!this.ready) return;
    for (const id of ids) this.removeNode(String(id));
    this.progress.files = this.nodes.size;
    this.scheduleSave(400);
  }

  /** 移动：先从旧父目录摘掉，再挂到新父目录，最后让新父目录回源校正顺序/重名后缀。 */
  moveNodes(ids, pid) {
    if (!this.ready) return;
    const target = String(pid);
    let changed = false;
    for (const id of ids) {
      const node = this.nodes.get(String(id));
      if (!node) continue;
      if (node.pid === target) continue; // 同目录移动是空操作
      const kids = this.children.get(node.pid);
      if (kids) {
        const idx = kids.indexOf(node.id);
        if (idx >= 0) kids.splice(idx, 1);
      }
      node.pid = target;
      const next = this.children.get(target) || [];
      if (!next.includes(node.id)) next.push(node.id);
      this.children.set(target, next);
      changed = true;
    }
    if (!changed) return;
    this.scheduleSave(400);
    this.refreshDir(target).catch((err) => this.onError(err));
  }

  cancel() {
    this.cancelled = true;
    return { ok: true };
  }

  /** 调整扫描限流（来自「设置 → 索引扫描限流」）。 */
  setScanLimits(limits = {}) {
    this.scanLimiter.configure(limits);
    return this.scanLimiter.snapshot();
  }

  scanUsage() {
    return this.scanLimiter.snapshot();
  }

  async clear() {
    this.cancelled = true;
    this.clearTimer();
    this.nodes.clear();
    this.children.clear();
    this.built = false;
    this.scannedAt = 0;
    this.durationMs = 0;
    this.state = 'idle';
    this.error = '';
    this.staleReason = '';
    this.progress = { dirs: 0, files: 0, queue: 0, current: '' };
    this.expanded.clear();
    this.loadedFrom = '';
    this.sourceUid = '';
    // 用户主动「清空索引」时，主文件、备份、镜像都要删掉，
    // 否则重启后会从镜像里把刚清掉的索引又读回来。
    const files = [this.file, `${this.file}.bak`, this.mirrorFile].filter(Boolean);
    for (const file of new Set(files)) await fsp.unlink(file).catch(() => {});
  }
}

// 中文名按拼音序、数字按大小（file10 排在 file2 之后），和 115 网页端的 o=file_name 一致。
const nameCollator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });

/**
 * 目录列表指纹：按 id 排序后把「名字 + 大小 + 修改时间」拼起来做 SHA1。
 * 只用来判断「有没有变」，不是安全校验。
 */
function fingerprintFiles(files) {
  const rows = (Array.isArray(files) ? files : [])
    .filter((file) => file && file.id)
    .map((file) => `${String(file.id)}\u0001${String(file.name || '')}\u0001${num(file.size)}\u0001${num(file.updatedAt)}`)
    .sort();
  return crypto.createHash('sha1').update(rows.join('\n')).digest('hex').slice(0, 16);
}

function sortFiles(files, order, asc) {
  const dir = asc ? 1 : -1;
  const compare = (a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1; // 目录恒在前
    if (order === 'file_size') return (a.size - b.size) * dir;
    if (order === 'file_name') return nameCollator.compare(a.name, b.name) * dir;
    return ((a.updatedAt || 0) - (b.updatedAt || 0)) * dir;
  };
  files.sort(compare);
  return files;
}

module.exports = { DriveIndex, toNode, fingerprintFiles };
