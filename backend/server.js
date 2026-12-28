'use strict';

/**
 * Entry point of the 115 drive backend.
 *
 * In fnOS this process is started by cmd/main and listens on a unix socket
 * inside the package directory; the system gateway forwards /app/115drive/* to
 * it after authenticating the NAS user. For local development it can listen on
 * a TCP port instead (PORT env).
 */
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const path = require('node:path');
const fsp = require('node:fs/promises');
const { Store } = require('./lib/store');
const { Api115 } = require('./lib/api115');
const { Uploader } = require('./lib/upload');
const { DriveIndex } = require('./lib/index');
const { DownloadManager } = require('./lib/downloads');
const { StrmLibrary, normalizeBase, basePortOf } = require('./lib/strm');
const { TransferStats } = require('./lib/stats');
const { AccountPool } = require('./lib/accounts');
const { TransferPipeline } = require('./lib/transfer');
const { SyncManager } = require('./lib/sync');
const { createMediaProxy } = require('./lib/mediaproxy');
const { createOrganizeStore } = require('./lib/organize/store');
const { createOrganizeManager } = require('./lib/organize/manager');
const fnos = require('./lib/fnos');
const { makeRouter, createHandler } = require('./lib/routes');

const APP_NAME = process.env.TRIM_APPNAME || '115drive';
const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');

/** 风控保护默认值：保守但可用。设置页可改，改完立即生效。 */
const DEFAULT_LIMITS = Object.freeze({
  concurrency: 2,
  minIntervalMs: 400,
  maxPerMinute: 60,
  // 同时下载数：默认 3 个任务并行（下载任务本身不再单独设置，统一走这里）。
  downloadConcurrency: 3,
  // 本地索引扫描单独一套更慢的节奏：长任务不该吃光用户的请求预算。
  indexConcurrency: 4,
  indexIntervalMs: 0,
  indexPerMinute: 120,
});

const config = {
  version: '3.1.1',
  prefix: (process.env.GATEWAY_PREFIX || '').replace(/\/+$/, ''),
  dataDir,
  webDir: process.env.WEB_DIR || path.join(__dirname, '..', 'web'),
  tmpDir: path.join(dataDir, 'tmp'),
  socketPath: process.env.SOCKET_PATH || '',
  // fnOS 通过 manifest 的 service_port=${wizard_port} 注入 TRIM_SERVICE_PORT；
  // PORT 只用于本地开发和测试。两者都没有时才回退 8099。
  port: Number(process.env.TRIM_SERVICE_PORT || process.env.PORT || 8099),
  // 上架安全边界：端口模式默认只放行 STRM 播放与健康检查。
  //   play  -> 只放行 /p/、/api/status、/api/about（管理 API 只能走统一网关）
  //   full  -> 端口模式提供完整界面，但必须带 DRIVE_TCP_TOKEN
  //   off   -> 不监听 TCP，只走统一网关
  tcpMode: String(process.env.DRIVE_TCP_MODE || 'play').toLowerCase(),
  tcpToken: String(process.env.DRIVE_TCP_TOKEN || ''),
  // 单文件上传上限：默认 10GB，可用 DRIVE_MAX_UPLOAD_BYTES 调整。
  maxUploadBytes: Math.max(1024 * 1024, Number(process.env.DRIVE_MAX_UPLOAD_BYTES) || 10 * 1024 * 1024 * 1024),
  // NAS 下载的默认落地目录（可在设置页改）。空表示按数据共享盘/数据目录推导。
  downloadDir: process.env.DOWNLOAD_DIR || '',
  limits: { ...DEFAULT_LIMITS },
};

if (!['play', 'full', 'off'].includes(config.tcpMode)) {
  console.error(`[115drive] DRIVE_TCP_MODE 只能是 play / full / off，收到 ${config.tcpMode}`);
  process.exit(1);
}
if (config.tcpMode === 'full' && !config.tcpToken) {
  console.error('[115drive] DRIVE_TCP_MODE=full 必须同时设置 DRIVE_TCP_TOKEN，否则端口模式等于无鉴权');
  process.exit(1);
}
if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) {
  console.error(`[115drive] 应用端口非法：${config.port}，应由 fnOS 安装向导传入 1024-65535 的端口`);
  process.exit(1);
}

const store = new Store(path.join(dataDir, 'config.json'));

/** 定长字符串比较，避免 token 校验被计时侧信道利用。 */
function safeEqualText(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/** 端口模式下去掉网关前缀，统一按应用内路径判断。 */
function tcpPathname(url) {
  let pathname = url.pathname;
  if (config.prefix && pathname.startsWith(config.prefix)) {
    pathname = pathname.slice(config.prefix.length) || '/';
  }
  return pathname;
}

/** 端口模式允许匿名访问的路径：STRM 播放和两个健康检查。 */
function tcpPublicPath(pathname) {
  return /^\/p\/[^/]+$/.test(pathname) || pathname === '/api/status' || pathname === '/api/about';
}

/** full 模式：Bearer、X-Drive-Token、?token= 或登录后写入的 cookie 都认。 */
function tcpAuthorized(req, url) {
  const token = config.tcpToken;
  if (!token) return false;
  const auth = String(req.headers.authorization || '');
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const header = String(req.headers['x-drive-token'] || '');
  const query = String(url.searchParams.get('token') || '');
  const cookieMatch = /(?:^|;\s*)drive_tcp_token=([^;]+)/.exec(String(req.headers.cookie || ''));
  let cookie = '';
  if (cookieMatch) {
    try {
      cookie = decodeURIComponent(cookieMatch[1]);
    } catch {
      cookie = '';
    }
  }
  return [bearer, header, query, cookie].some((value) => value && safeEqualText(value, token));
}

/** ?token= 首次访问后种 cookie，后续静态资源/接口就不用一直带查询串。 */
function tcpRemember(req, res, url) {
  if (!tcpAuthorized(req, url)) return;
  if (!url.searchParams.get('token')) return;
  res.setHeader(
    'Set-Cookie',
    `drive_tcp_token=${encodeURIComponent(config.tcpToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`,
  );
}

/**
 * 能放数据的存储空间。
 * fnOS 上应用的安装位置由安装向导决定（TRIM_APPDEST_VOL），数据默认在 TRIM_PKGVAR；
 * 运行期想换盘就只能在 /volN 之间挑，所以这里直接扫 /vol* 并用 statfs 报剩余空间。
 */
/**
 * 列出可用的存储空间。
 *
 * 只认 /proc/mounts 里的真实挂载点；取不到时退回旧逻辑，但只接受 /vol1、/vol2…
 * （排除 /vol0、/vol00 这类非数据盘的占位目录——之前就是把它识别成了存储空间）。
 */
async function listVolumes() {
  if (process.platform === 'win32') return [];
  const found = new Set();

  try {
    const mounts = await fsp.readFile('/proc/mounts', 'utf8');
    for (const line of mounts.split('\n')) {
      const raw = line.split(' ')[1] || '';
      if (!raw) continue;
      const mountPoint = raw.replace(/\\040/g, ' ').replace(/\\011/g, '\t');
      if (/^\/vol[1-9]\d*$/.test(mountPoint)) found.add(mountPoint);
    }
  } catch {
    // 某些精简系统没有 /proc/mounts，走下面的兜底
  }

  if (!found.size) {
    const names = await fsp.readdir('/').catch(() => []);
    for (const name of names) {
      if (!/^vol[1-9]\d*$/.test(name)) continue;
      const dir = `/${name}`;
      const st = await fsp.lstat(dir).catch(() => null);
      if (!st || !st.isDirectory()) continue;
      found.add(dir);
    }
  }

  const out = [];
  for (const dir of [...found].sort((a, b) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, '')))) {
    try {
      const st = await fsp.statfs(dir);
      out.push({ path: dir, free: st.bsize * st.bavail, total: st.bsize * st.blocks });
    } catch {
      out.push({ path: dir, free: 0, total: 0 });
    }
  }
  return out;
}

/** 目录能不能写：真正建一次再删掉，避免只看权限位。 */
async function canWriteDir(dir) {
  try {
    await fsp.mkdir(dir, { recursive: true });
    const probe = path.join(dir, '.115drive-write-test');
    await fsp.writeFile(probe, 'ok');
    await fsp.unlink(probe);
    return true;
  } catch {
    return false;
  }
}

/**
 * 迁移目标候选：/volN 根目录一般只有 root 能写，应用（package 用户）直接
 * mkdir /vol1/115drive 会 EACCES。所以按「共享盘 → 应用数据目录 → 应用共享目录」
 * 的顺序挑第一个真的能写的。
 */
function storageTargets(volume, what) {
  const leaf = what === 'cache' ? 'cache' : 'index';
  const roots = [];
  const shares = String(process.env.TRIM_DATA_SHARE_PATHS || '')
    .split(':')
    .filter(Boolean);
  for (const share of shares) {
    if (share === volume || share.startsWith(volume + path.sep)) roots.push(share);
  }
  roots.push(path.join(volume, '@appdata', APP_NAME));
  roots.push(path.join(volume, APP_NAME));
  roots.push(path.join(volume, '115drive'));
  return [...new Set(roots.map((root) => path.join(root, leaf)))];
}

/** 把目录整体搬到另一个盘：cp 完再删源，失败就保留源。 */
async function moveDir(from, to) {
  const src = path.resolve(from);
  const dst = path.resolve(to);
  if (src === dst) return dst;
  if (dst.startsWith(src + path.sep)) {
    throw Object.assign(new Error('目标目录不能放在源目录里面'), { status: 400 });
  }
  await fsp.mkdir(dst, { recursive: true });
  await fsp.cp(src, dst, { recursive: true, force: true });
  await fsp.rm(src, { recursive: true, force: true });
  return dst;
}

let api = null;
// 账号池：主账号 + 辅助账号（主账号被限速时转存到辅助账号再下载）。
let accounts = null;
let transfer = null;

/**
 * 取某个账号的客户端。不传 = 主账号；辅助账号由账号池按需创建。
 */
function getApi(accountId = 'main') {
  if (accountId && accountId !== 'main' && accounts) {
    const aux = accounts.api(accountId);
    if (aux) return aux;
  }
  if (!api) {
    api = new Api115({ cookie: store.get('cookie') || {}, limits: config.limits });
  }
  return api;
}

/** 应用设置里的限流参数（store 里的值覆盖默认值）。 */
async function applyLimits(patch = {}, { persist = false } = {}) {
  const next = { ...config.limits, ...patch };
  // 和前端/限流器保持同一套边界，避免 UI 显示值与实际生效值不一致。
  const ranges = {
    concurrency: [1, 8],
    minIntervalMs: [0, 10000],
    maxPerMinute: [6, 3000],
    downloadConcurrency: [1, 6],
    indexConcurrency: [1, 8],
    indexIntervalMs: [0, 5000],
    indexPerMinute: [6, 600],
  };
  for (const [key, [min, max]] of Object.entries(ranges)) {
    const n = Number(next[key]);
    if (Number.isFinite(n)) config.limits[key] = Math.min(max, Math.max(min, Math.round(n)));
  }
  getApi().configureLimits(config.limits);
  // 辅助账号也是 115 的账号，限流参数要一起生效，否则会把风控额度打满。
  if (accounts) {
    for (const entry of accounts.auxList()) {
      try {
        accounts.api(entry.id).configureLimits(config.limits);
      } catch (err) {
        console.error(`[115drive] 辅助账号限流设置失败（${entry.name}）：${err.message}`);
      }
    }
  }
  // 下载并发只认这里（下载与转存 → 同时下载数），不再由「下载到 NAS」单独设置。
  downloads.setConcurrency(config.limits.downloadConcurrency);
  // 路由里的下载代理信号量也立刻跟上（否则要等第一次打开设置页才对齐）。
  if (ctx && typeof ctx.applyDownloadSlots === 'function') {
    ctx.applyDownloadSlots(config.limits.downloadConcurrency);
  }
  // 索引扫描限流独立生效（只有扫描/单目录刷新走它）。
  index.setScanLimits({
    concurrency: config.limits.indexConcurrency,
    minIntervalMs: config.limits.indexIntervalMs,
    maxPerMinute: config.limits.indexPerMinute,
  });
  if (persist) await store.set({ limits: { ...config.limits } });
  return { ...config.limits };
}

// 注意：Uploader 必须在 store.load() 之后创建，否则 getApi() 会用一个
// 还没有 cookie 的 Api115 实例并把它缓存下来（重启后登录态“消失”就是这个原因）。
// 每个账号一个 Uploader：uploadinfo 的 userkey 是按账号签名的，混用会全部 sign 失败。
const uploaders = new Map();
function getUploader(accountId = 'main') {
  const id = String(accountId || 'main');
  let uploader = uploaders.get(id);
  if (uploader) return uploader;
  uploader = new Uploader(getApi(id), { onTransfer: (kind, bytes) => stats.add(kind, bytes) });
  uploaders.set(id, uploader);
  return uploader;
}

// 传输量统计：首页展示「今日/累计下载、今日/累计上传」（单位 GB）。
const stats = new TransferStats({
  file: path.join(dataDir, 'stats.json'),
  onError: (err) => console.error(`[115drive] stats: ${err.message}`),
});

// 本地索引：浏览/搜索默认走它，只有主动刷新或写操作才回源 115。
const index = new DriveIndex({
  dir: path.join(dataDir, 'index'),
  getApi,
  onError: (err) => console.error(`[115drive] index: ${err.message}`),
  onLog: (msg) => console.log(`[115drive] index: ${msg}`),
});

// NAS 端下载：把 115 上的文件真正落到 NAS 的目录里，浏览器只负责发起和看进度。
const downloads = new DownloadManager({
  dir: config.downloadDir,
  stateFile: path.join(dataDir, 'downloads.json'),
  getApi,
  getAccountApi: (id) => getApi(id),
  concurrency: 2,
  roots: allowedDownloadRoots(config.downloadDir),
  onTransfer: (kind, bytes) => stats.add(kind, bytes),
  onAccountBytes: (accountId, kind, bytes) => {
    if (kind === 'download' && accounts) accounts.record(accountId, bytes);
  },
  onTaskDone: (task) => {
    if (transfer) transfer.onTaskDone(task);
  },
  onLog: (entry) => console.log(`[115drive] downloads: ${entry.message}`),
  onError: (err) => console.error(`[115drive] downloads: ${err.message}`),
});

// 账号池与转存流水线的构造只依赖 store/下载器，真正的 cookie 在 main() 里 load 时读取。
accounts = new AccountPool({
  store,
  getMainApi: () => getApi(),
  onError: (err) => console.error(`[115drive] accounts: ${err.message}`),
});
transfer = new TransferPipeline({
  accounts,
  downloads,
  store,
  index,
  getUploader: (id) => getUploader(id),
  onError: (err) => console.error(`[115drive] transfer: ${err.message}`),
  onLog: (entry) => console.log(`[115drive] transfer: ${entry.message}`),
});

/**
 * 下载任务的账号路由：所有入口（手动下载 / 目录同步 / 文件夹批量）都走
 * DownloadManager.add()，这里决定「用主账号下」还是「转存到辅助账号再下」。
 *
 * 返回 { accountId } = 换账号直接下；
 * 返回 { task } = 已经转存、先用一个占位任务给界面看（状态「转存中」）；
 * 返回 null = 主账号下（或转存失败，回退慢速主账号）。
 */
downloads.beforeAdd = async (job) => {
  if (!accounts || !transfer) return null;
  if (accounts.policy.mode === 'off' || accounts.policy.mode === 'manual') return null;
  const route = accounts.route({ size: job.total });
  if (!route.viaTransfer) {
    return route.accountId && route.accountId !== 'main' ? { accountId: route.accountId } : null;
  }
  if (!job.fileId) return null; // 没有 file_id 就没法秒传，只能主账号下
  try {
    const info = transfer.enqueue(
      [{ fileId: job.fileId, pickCode: job.pickCode, name: job.name, size: job.total, targetDir: job.dir }],
      { accountId: route.accountId, reason: route.reason === 'always' ? '转存加速（默认）' : '主账号额度/速度受限' },
    );
    console.log(`[115drive] transfer: 转存批次 ${info.batchId}（${info.accountId}）${job.name}`);
    return {
      task: {
        id: `x${info.batchId}`,
        name: job.name,
        dir: job.dir,
        target: '',
        total: job.total,
        received: 0,
        percent: 0,
        mode: 'transfer',
        segments: 0,
        segmentSize: 0,
        speed: 0,
        status: 'transferring',
        error: '',
        pickCode: job.pickCode,
        account: info.accountId,
        transferBatch: info.batchId,
        httpStatus: 0,
        httpBody: '',
        attempts: 0,
        createdAt: Date.now(),
        finishedAt: 0,
      },
    };
  } catch (err) {
    console.error(`[115drive] transfer: 转存失败，回退主账号：${err.message}`);
    return null;
  }
};

/**
 * STRM 媒体库：把索引里的视频写成 .strm，播放交给 /p/<fileId> 现场换链。
 * 目录、过滤规则、播放模式都在设置页里配（见 applyStrmSettings）。
 */
const strm = new StrmLibrary({
  stateFile: path.join(dataDir, 'strm', 'state.json'),
  index,
  getSettings: () => config.strm,
  onError: (err) => console.error(`[115drive] strm: ${err.message}`),
});

const DEFAULT_STRM_SETTINGS = Object.freeze({
  dir: '',
  baseUrl: '',
  // 默认 302：把 115 直链交给外部播放器；播不动可以在设置里切回代理。
  // auto：先探测 CDN 是否允许匿名取，能匿名就 302（省带宽），否则代理（稳）。
  mode: 'auto',
  concurrency: 3,
  minSizeMB: 100,
  extensions: [],
  excludes: [],
  // 302 播放策略：探测直链能否匿名访问；探测超时；换链缓存时长；
  // 自动模式下播放器 UA 换链失败时是否允许退回服务端 UA 再代理。
  probeEnabled: true,
  probeTimeoutMs: 4000,
  linkCacheSeconds: 120,
  allowServerUaFallback: true,
  cids: [],
  secret: '',
  // 自动同步：每 30 分钟扫一次增量，每 24 小时做一次全量
  enabled: true,
  intervalMinutes: 30,
  fullIntervalHours: 24,
});

// 先用默认值占位：任何人在 applyStrmSettings 之前读 config.strm.dir 都不会炸。
config.strm = { ...DEFAULT_STRM_SETTINGS };

/** STRM 输出目录允许的根：和下载一致（共享盘 + 已授权目录 + 应用数据目录）。 */
function allowedStrmRoots(dir) {
  const current = String(dir || (config.strm && config.strm.dir) || '');
  return [...new Set([...allowedDownloadRoots(current), path.join(dataDir, 'strm')])];
}

/** STRM 设置落盘并立即生效。 */
async function applyStrmSettings(patch = {}, { persist = false } = {}) {
  const current = { ...DEFAULT_STRM_SETTINGS, ...(store.get('strmSettings') || {}), ...config.strm };
  // 允许只提交部分字段（STRM 页只保存生成设置、302 页只保存播放设置），
  // 不要把 undefined 当成“清空”覆盖掉已有值。
  const changes = Object.fromEntries(Object.entries(patch || {}).filter(([, value]) => value !== undefined));
  const next = { ...current, ...changes };
  const mode = ['auto', 'proxy', 'redirect'].includes(next.mode) ? next.mode : 'auto';
  const concurrency = Math.min(8, Math.max(1, Math.round(Number(next.concurrency) || 3)));
  const minSizeMB = Math.min(1024 * 100, Math.max(0, Math.round(Number(next.minSizeMB) || 0)));
  const extensions = Array.isArray(next.extensions)
    ? next.extensions
        .map((ext) => String(ext || '').toLowerCase().replace(/^\./, '').trim())
        .filter(Boolean)
    : String(next.extensions || '')
        .split(/[,，\s]+/)
        .map((ext) => ext.toLowerCase().replace(/^\./, '').trim())
        .filter(Boolean);
  const excludes = Array.isArray(next.excludes)
    ? next.excludes.map((item) => String(item || '').trim()).filter(Boolean)
    : String(next.excludes || '')
        .split(/[,，\s]+/)
        .map((item) => item.trim())
        .filter(Boolean);

  let dir = String(next.dir || '').trim();
  if (dir) {
    dir = path.resolve(dir);
    if (!fnos.isInside(allowedStrmRoots(), dir)) {
      const err = Object.assign(new Error('STRM 输出目录必须在数据共享盘或已授权的目录里'), { status: 403, code: 'OUT_OF_SCOPE' });
      throw err;
    }
  }

  // 2.3.0：端口由 fnOS 安装向导分配，STRM 地址必须始终显式带当前安装端口。
  // 旧版本保存的完整 URL 只保留主机名；如果旧端口和现在安装端口不同，
  // 已生成的 STRM 全部失效，必须整批重建（不能只改 UI）。
  const installPort = Number(config.port) || 8099;
  const storedSettings = { ...DEFAULT_STRM_SETTINGS, ...(store.get('strmSettings') || {}) };
  const previousBase = String(storedSettings.baseUrl || '').trim();
  const previousInstallPort = Number(storedSettings.installPort) || basePortOf(previousBase) || null;
  const normalizedBase = normalizeBase(next.baseUrl);
  const portChanged = Boolean(previousBase && previousInstallPort && previousInstallPort !== installPort);
  const baseChanged = Boolean(previousBase) && normalizedBase !== previousBase;
  const migrationRequired = Boolean(normalizedBase && dir && (portChanged || baseChanged));
  const migration = {
    required: migrationRequired,
    fullRebuild: portChanged,
    previousPort: previousInstallPort,
    installPort,
  };
  // 密钥用于给 /p/<fileId> 生成签名；没有就生成一个，并且只在“轮换”时才覆盖。
  const secret = String(next.secret || '') || crypto.randomBytes(24).toString('hex');
  const enabled = next.enabled !== false;
  const intervalMinutes = Math.min(1440, Math.max(5, Math.round(Number(next.intervalMinutes) || 30)));
  const fullIntervalHours = Math.min(168, Math.max(1, Math.round(Number(next.fullIntervalHours) || 24)));
  const probeEnabled = next.probeEnabled !== false;
  const probeTimeoutMs = Math.min(15000, Math.max(1000, Math.round(Number(next.probeTimeoutMs) || 4000)));
  const linkCacheSeconds = Math.min(600, Math.max(10, Math.round(Number(next.linkCacheSeconds) || 120)));
  const allowServerUaFallback = next.allowServerUaFallback !== false;
  config.strm = {
    dir,
    // 用户只填本机 IP；端口固定用 fnOS 分配的安装端口，并且在 STRM 里显式写出。
    baseUrl: normalizedBase,
    installPort,
    migration,
    mode,
    concurrency,
    minSizeMB,
    extensions,
    excludes,
    probeEnabled,
    probeTimeoutMs,
    linkCacheSeconds,
    allowServerUaFallback,
    // 父子同时选中只保留父级并稳定排序；旧配置/直接调用 server 函数时也兜底。
    cids: Array.isArray(next.cids) ? index.normalizeScopeCids(next.cids) : [],
    secret,
    enabled,
    intervalMinutes,
    fullIntervalHours,
  };
  strm.setSchedule({ enabled, intervalMinutes, fullIntervalHours });
  if (persist) {
    await store.set({
      strmSettings: {
        dir: config.strm.dir,
        baseUrl: config.strm.baseUrl,
        installPort: config.strm.installPort,
        mode: config.strm.mode,
        concurrency: config.strm.concurrency,
        minSizeMB: config.strm.minSizeMB,
        extensions: config.strm.extensions,
        excludes: config.strm.excludes,
        probeEnabled: config.strm.probeEnabled,
        probeTimeoutMs: config.strm.probeTimeoutMs,
        linkCacheSeconds: config.strm.linkCacheSeconds,
        allowServerUaFallback: config.strm.allowServerUaFallback,
        cids: config.strm.cids,
        secret: config.strm.secret,
        enabled: config.strm.enabled,
        intervalMinutes: config.strm.intervalMinutes,
        fullIntervalHours: config.strm.fullIntervalHours,
      },
    });
  }
  return { ...config.strm, secret: undefined, hasSecret: Boolean(config.strm.secret) };
}

/**
 * 媒体服务器 302 反代（可选）：把播放器指向 NAS 的安装端口，302 必须发生在这一层才能拿到播放器 UA。
 * 2.3.0 起只保留 Emby / Jellyfin，并且强制复用应用安装端口；不再单独监听 8098 等端口。
 * 管理接口仍只走飞牛统一网关，不会因为媒体反代暴露在端口上。
 */
const MEDIA_PROXY_TARGETS = ['emby'];
const MEDIA_PROXY_NAMES = { emby: 'Emby / Jellyfin' };

function mediaProxyMainPort() {
  return Number(config.port) || 8099;
}

function normalizeProxyTarget(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: source.enabled === true,
    upstream: String(source.upstream || '').trim().replace(/\/+$/, ''),
    // 端口不允许应用内修改：永久等于 fnOS 安装时分配的端口。
    port: mediaProxyMainPort(),
  };
}

function defaultMediaProxySettings() {
  return {
    emby: { enabled: false, upstream: '', port: mediaProxyMainPort() },
  };
}

/** 兼容 2.1.x/2.2.x 的旧配置；飞牛影音目标统一关闭，端口统一改成安装端口。 */
function normalizeMediaProxySettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  // 旧的飞牛影音目标不再支持，不能把它的上游当成 Emby 上游启用。
  const legacy = source.emby || (source.type === 'fntv' ? {} : source);
  return {
    emby: normalizeProxyTarget({
      enabled: legacy.enabled,
      upstream: legacy.upstream,
    }),
  };
}

function cleanProxyUpstream(value) {
  let upstream = String(value || '').trim().replace(/\/+$/, '');
  if (!upstream) return '';
  let parsed;
  try {
    parsed = new URL(upstream);
  } catch {
    throw Object.assign(new Error('上游地址必须是 http(s):// 开头的完整地址'), { status: 400, code: 'BAD_UPSTREAM' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error('上游地址只支持 http 或 https'), { status: 400, code: 'BAD_UPSTREAM' });
  }
  upstream = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  return upstream;
}

function mediaProxyAvailable() {
  // 媒体反代使用主端口；端口模式关闭时没有 TCP 入口，自然不可用。
  return config.tcpMode !== 'off';
}

async function applyMediaProxySettings(patch = {}, { persist = false } = {}) {
  const current = normalizeMediaProxySettings({ ...(store.get('mediaProxy') || {}), ...(config.mediaProxy || {}) });
  const body = patch && typeof patch === 'object' ? patch : {};
  const incoming =
    body.emby && typeof body.emby === 'object'
      ? body.emby
      : { enabled: body.enabled, upstream: body.upstream };
  const next = {
    ...current.emby,
    ...(incoming.enabled !== undefined ? { enabled: incoming.enabled === true } : {}),
    ...(incoming.upstream !== undefined ? { upstream: incoming.upstream } : {}),
  };
  const target = normalizeProxyTarget(next);
  target.upstream = cleanProxyUpstream(target.upstream);
  if (target.enabled && !target.upstream) {
    throw Object.assign(new Error('启用 Emby / Jellyfin 反代前要先填写上游地址'), { status: 400, code: 'BAD_UPSTREAM' });
  }
  if (target.enabled && config.tcpMode === 'off') {
    throw Object.assign(new Error(`端口模式已关闭，无法在 ${mediaProxyMainPort()} 安装端口提供媒体反代`), { status: 400, code: 'TCP_OFF' });
  }
  const normalized = { emby: target };
  config.mediaProxy = normalized;
  if (persist) await store.set({ mediaProxy: { emby: { ...target } } });
  return {
    ...normalized,
    available: mediaProxyAvailable(),
    mainPort: mediaProxyMainPort(),
    port: mediaProxyMainPort(),
  };
}

/**
 * 本地目录 ↔ 115 目录双向同步：支持多个任务。
 * 每个任务的同步基线存在 `sync/<id>.state.json`，任务清单在 `sync/tasks.json`。
 * 删除策略、方向等规则见 lib/sync.js 里的 diff()。
 */
const sync = new SyncManager({
  dir: path.join(dataDir, 'sync'),
  getApi,
  getUploader,
  downloads,
  // 只认「真实挂载的数据盘 + 共享盘 + 应用数据」，避免 /vol0、/vol00 这类占位目录被当成同步根
  roots: () => allowedSyncRoots(''),
  // 网盘侧对比优先读本机索引，只有没被完整列举的目录才回源 115
  getIndex: () => index,
  // 同步的下载并发同样跟随全局（下载与转存 → 同时下载数）
  getConcurrency: () => config.limits.downloadConcurrency,
  // 转存模式下同步的下载先是个占位任务：同步要能看到批次进度，才能等它真正交出下载任务
  getTransferSnapshot: () => (transfer && typeof transfer.snapshot === 'function' ? transfer.snapshot() : null),
  onError: (err) => console.error(`[115drive] sync: ${err.message}`),
});

/** 同步允许的本地根：数据盘、共享盘、已授权目录、应用数据目录。 */
function allowedSyncRoots(current) {
  const dir = String(current || '');
  const roots = new Set([...allowedDownloadRoots(dir), path.join(dataDir, 'sync')]);

  // 数据盘根：优先用 listVolumes 的结果（读挂载表），再退一步从路径里提取 /volN。
  for (const item of config.volumes || []) roots.add(String(item && item.path ? item.path : item));

  const candidates = [dir, ...(store.get('grantedDownloadDirs') || []), ...(config.shares || [])];
  const sharePaths = String(process.env.TRIM_DATA_SHARE_PATHS || '').split(path.delimiter);
  for (const candidate of [...candidates, ...sharePaths, dataDir]) {
    const match = /^(\/vol[1-9]\d*)/.exec(String(candidate || ''));
    if (match) roots.add(match[1]);
  }

  return [...roots].filter(Boolean);
}

/** 1.4.1 调整默认值：老安装里存下来的「同时下载 2 / 连接预算 4」升级到「3 / 6」。只做一次。 */
async function migrateConcurrencyDefaults() {
  if (store.get('concurrencyDefaultsV141')) return;
  const limits = { ...(store.get('limits') || {}) };
  const settings = { ...(store.get('downloadSettings') || {}) };
  let limitsChanged = false;
  let settingsChanged = false;
  if (Number(limits.downloadConcurrency) === 2) {
    limits.downloadConcurrency = 3;
    limitsChanged = true;
  }
  if (Number(settings.connBudget) === 4) {
    settings.connBudget = 6;
    settingsChanged = true;
  }
  if (limitsChanged) await applyLimits(limits, { persist: true });
  if (settingsChanged) await applyDownloads(settings, { persist: true });
  store.set({ concurrencyDefaultsV141: true });
  await store.save().catch(() => {});
  if (limitsChanged || settingsChanged) {
    console.log('[115drive] 默认值升级：同时下载 3 个任务、连接预算 6 条（旧值可在设置里改回）');
  }
}

/** 早期版本把同步设置存在 store.syncSettings 里：启动时迁移成第一个任务。 */
async function migrateSyncSettings() {
  const old = store.get('syncSettings');
  if (!old || !old.localDir) return null;
  if (sync.tasks.size) return null;
  try {
    const created = sync.create({
      name: '默认同步',
      localDir: old.localDir,
      cloudCid: old.cloudCid,
      direction: old.direction,
      deletePolicy: old.deletePolicy,
      intervalMinutes: old.intervalMinutes,
      concurrency: old.concurrency,
      maxFileMB: old.maxFileMB,
      excludes: old.excludes,
      enabled: old.enabled,
    });
    await sync.persist(sync.get(created.id));
    console.log(`[115drive] sync: 已把旧的单目录设置迁移为任务 ${created.id}`);
    return created;
  } catch (err) {
    console.error(`[115drive] sync: 迁移旧设置失败：${err.message}`);
    return null;
  }
}

/** 下载设置默认值：默认落在数据共享盘里（fnOS 的 TRIM_DATA_SHARE_PATHS 是冒号分隔的路径）。 */const DEFAULT_DOWNLOAD_SETTINGS = Object.freeze({
  dir: '',
  cacheDir: '',
  concurrency: 3,
  // 115 单文件直链只稳定支持 2 条连接，再多会被服务器在第 3 条连接上掐断。
  segments: 2,
  segmentMinMB: 256,
  // 全局连接预算：同时下载 N 个任务时每个任务分到 floor(connBudget / N) 条连接。
  // 默认 6 条 = 同时下 3 个任务时每个任务 2 条（115 单会话的稳定上限）。
  connBudget: 6,
  // 多账号并行下载：默认关闭。关着时是「转存加速」——秒传/转存到辅助账号后
  // 整条连接只走辅助账号（主账号被限速时这样才快）；打开后主账号也出一半连接，
  // 两边同时下同一个文件的不同分段（两个账号都没限速时才更快）。
  multiSource: false,
  nightStart: '',
});

/** 缓存目录默认放在应用数据目录里：先下到这里，下完再移动到下载目录。 */
function defaultCacheDir() {
  return path.join(dataDir, 'cache');
}

function defaultDownloadDir() {
  const shares = (process.env.TRIM_DATA_SHARE_PATHS || '').split(':').filter(Boolean);
  if (shares.length) return path.join(shares[0], '115drive', 'downloads');
  return path.join(dataDir, 'downloads');
}

/**
 * 应用允许读写的目录根。
 *
 * 飞牛手册要求应用自己限制文件访问范围；下载目标目录来自前端输入，
 * 所以只允许数据共享盘、显式配置的下载目录和应用自己的下载目录。
 * 注意不含 dataDir 本身：里面是 config.json（Cookie），不能出现在目录浏览里。
 */
function allowedDownloadRoots(currentDir) {
  const roots = (process.env.TRIM_DATA_SHARE_PATHS || '')
    .split(':')
    .map((item) => item.trim())
    .filter(Boolean);
  if (config.downloadDir) roots.push(config.downloadDir);
  if (currentDir) roots.push(currentDir);
  // 用户在系统选择器（JS SDK pickUserFile）里授权的目录。
  roots.push(...grantedDownloadDirs());
  roots.push(path.join(dataDir, 'downloads'));
  return [...new Set(roots.map((item) => path.resolve(item)))];
}

/** 通过飞牛目录选择器授权过的目录（跨重启保留）。 */
function grantedDownloadDirs() {
  const list = store.get('grantedDownloadDirs');
  return Array.isArray(list) ? list.map((item) => String(item || '')).filter(Boolean) : [];
}

/**
 * 记住一个用户授权的目录，并立刻把它加进允许写入的根目录。
 * 系统选择器已经让用户明确选过一次，这里只负责持久化，不重复询问。
 */
async function addGrantedDownloadDir(target) {
  const dir = path.resolve(String(target || ''));
  if (!dir || dir === path.parse(dir).root) {
    throw Object.assign(new Error('目录不合法'), { status: 400 });
  }
  const list = grantedDownloadDirs();
  if (!list.includes(dir)) {
    list.push(dir);
    // 授权目录只是“曾经用过”，保留最近 20 个足够，避免配置无限增长。
    while (list.length > 20) list.shift();
    await store.set({ grantedDownloadDirs: list });
    await store.save();
  }
  downloads.setRoots(allowedDownloadRoots(downloads.dir));
  return dir;
}

/** 下载设置（目录 + 并发）落盘并立即生效。 */
async function applyDownloads(patch = {}, { persist = false } = {}) {
  const current = { ...DEFAULT_DOWNLOAD_SETTINGS, ...(store.get('downloadSettings') || {}) };
  const next = { ...current, ...patch };
  const wanted = String(next.dir || '').trim() || config.downloadDir || defaultDownloadDir();
  // 缓存目录：留空 = 应用数据目录下的 cache；只允许应用数据目录或已授权的目录范围。
  const wantCache = String(next.cacheDir || '').trim();
  const cacheWanted = wantCache ? path.resolve(wantCache) : defaultCacheDir();
  // 并发统一由「下载与转存 → 同时下载数」决定（limits.downloadConcurrency），这里只为兼容旧配置保留字段。
  const concurrency = config.limits.downloadConcurrency;
  // 目录可能来自旧配置/被删掉的授权目录：越界时退回默认目录，绝不让启动失败。
  // 注意不能把候选目录塞进白名单，否则白名单就形同虚设。
  let dir = wanted;
  // 先按「共享盘 + 已授权目录 + 应用下载目录」算白名单，再校验要恢复的目录：
  // 否则模块加载期算出的旧白名单里没有授权目录，重启后会把用户设置的目录误判成越界。
  const rootsForRestore = allowedDownloadRoots();
  try {
    downloads.setDir(dir, rootsForRestore);
  } catch (err) {
    const fallback = path.join(dataDir, 'downloads');
    console.error(`[115drive] download dir ${wanted} rejected (${err.message}), fallback to ${fallback}`);
    dir = fallback;
    downloads.setDir(dir, rootsForRestore);
  }
  downloads.setRoots(allowedDownloadRoots(downloads.dir));

  const cacheRoots = [dataDir, ...rootsForRestore];
  let cacheDir = cacheWanted;
  if (!fnos.isInside(cacheRoots, cacheDir)) {
    // 用户主动改设置时报错说清楚；启动恢复（persist=false）才静默回退，避免起不来。
    if (persist && wantCache) {
      throw Object.assign(
        new Error(
          `缓存目录必须在应用数据目录或已授权的共享目录里。` +
            `建议先到「保存目录」用「选择目录…」选中目标文件夹，再把缓存放在它的子目录里，例如 <下载目录>/cache。` +
            `当前允许的根目录：${cacheRoots.join('、')}`,
        ),
        { status: 400, code: 'CACHE_OUT_OF_SCOPE', roots: cacheRoots },
      );
    }
    console.error(`[115drive] cache dir ${cacheWanted} rejected (只能放在应用数据目录或已授权的目录里), fallback to ${defaultCacheDir()}`);
    cacheDir = defaultCacheDir();
  }
  await downloads.setCacheDir(cacheDir);
  downloads.setConcurrency(config.limits.downloadConcurrency);
  const segments = downloads.setSegments(next.segments);
  const connBudget = downloads.setConnBudget(next.connBudget);
  const multiSource = downloads.setMultiSource(next.multiSource);
  const segmentMinMB = Math.max(0, Math.min(102400, Math.round(Number(next.segmentMinMB) || 0)));
  downloads.setSegmentThreshold(segmentMinMB * 1024 * 1024);
  // 夜间时段：设置后在此时段之外只排队、到点再启动新任务。
  const nightStart = downloads.setNightStart(next.nightStart);
  if (persist) {
    await store.set({
      downloadSettings: {
        dir: downloads.dir,
        cacheDir: downloads.cacheDir,
        concurrency: downloads.concurrency,
        nightStart,
        segments,
        segmentMinMB,
        connBudget,
        multiSource,
      },
    });
  }
  return {
    dir: downloads.dir,
    cacheDir: downloads.cacheDir,
    concurrency: downloads.concurrency,
    nightStart,
    segments,
    segmentMinMB,
    connBudget,
    multiSource,
  };
}

async function saveCookie(cookie) {
  // 先落盘再切内存态：写失败时抛给调用方，避免“提示登录成功但重启就丢”。
  await store.set({ cookie });
  await store.save();
  getApi().setCookie(cookie);
  if (accounts) accounts.syncMainCookie();
  index.bindAccount(cookie);
  await index.load();
  // 统计只在启动时加载一次；切账号不影响本机流量累计，重复 load 还会把未落盘的增量丢掉。
  if (!stats.loaded) await stats.load();
  // 重新登录后，把因为「登录失效」失败的任务自动排回队列（已下载的部分会续传）。
  downloads.retryLoginFailed();
}

async function clearCookie() {
  await store.set({ cookie: {} });
  await store.save();
  getApi().setCookie({});
  // 退出登录不动本地索引：下次登录（哪怕是别的账号）还能沿用，省掉一遍全量扫描。
  await index.flush().catch(() => {});
}

/** 索引设置默认值：默认每天 03:00 增量更新一次，只索引前 20 层（对齐 115PRO 的采集设置）。
 *  watchSeconds：正在浏览的目录多久自动核对一次（0 = 关闭，默认 15 秒）。 */
const DEFAULT_INDEX_SETTINGS = Object.freeze({
  enabled: true,
  mode: 'daily',
  time: '03:00',
  hours: 24,
  maxDepth: 20,
  watchSeconds: 15,
});

// 内存里的当前索引设置（启动恢复前先用默认值；/api/index 会把它带给前端）。
config.indexSettings = { ...DEFAULT_INDEX_SETTINGS };

/** 索引设置（深度 + 定时更新 + 自动核对间隔）落盘并立即生效。 */
async function applyIndexSettings(patch = {}, { persist = false } = {}) {
  const current = { ...DEFAULT_INDEX_SETTINGS, ...(store.get('index') || {}) };
  const next = { ...current, ...patch };
  // 自动核对：0 关闭；否则夹到 5–600 秒（太密会白白消耗 115 的请求预算）。
  const watchRaw = Number(next.watchSeconds);
  next.watchSeconds = Number.isFinite(watchRaw)
    ? watchRaw <= 0
      ? 0
      : Math.min(600, Math.max(5, Math.round(watchRaw)))
    : DEFAULT_INDEX_SETTINGS.watchSeconds;
  config.indexSettings = { ...next };
  index.setOptions({ maxDepth: next.maxDepth });
  index.setSchedule(next);
  if (persist) {
    const snap = index.scheduleStatus();
    await store.set({
      index: {
        enabled: snap.enabled,
        mode: snap.mode,
        time: snap.time,
        hours: snap.hours,
        maxDepth: snap.maxDepth,
        watchSeconds: next.watchSeconds,
      },
    });
  }
  return { ...index.scheduleStatus(), watchSeconds: next.watchSeconds };
}

/** 探测 unix socket 上是否已有进程在 listen。 */
function canConnect(socketPath) {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(1000, () => done(false));
  });
}

/** 把索引或缓存目录迁到指定存储空间，成功后写进配置（重启也记得）。 */
async function moveStorage(what, target) {
  const kind = what === 'cache' ? 'cache' : 'index';
  const volume = path.resolve(String(target || ''));
  if (process.platform !== 'win32' && !/^\/vol[1-9]\d*$/.test(volume)) {
    throw Object.assign(new Error('只能迁到 /volN 存储空间（N 从 1 开始）'), { status: 400 });
  }

  // 迁移会整目录搬走，跑到一半搬会把半截文件也搬过去，所以先要求停下手上的活。
  if (kind === 'index' && index.status().state === 'scanning') {
    throw Object.assign(new Error('索引正在扫描，等它结束或先取消再迁移'), {
      status: 409,
      code: 'INDEX_BUSY',
    });
  }
  if (kind === 'cache') {
    const busy = downloads.status();
    if (busy.running > 0 || busy.queued > 0) {
      throw Object.assign(new Error('还有下载任务在进行，全部暂停或完成后再迁移缓存目录'), {
        status: 409,
        code: 'DOWNLOADS_BUSY',
      });
    }
  }

  const candidates = process.platform === 'win32' ? [] : storageTargets(volume, kind);
  let dest = '';
  const tried = [];
  for (const candidate of candidates) {
    if (await canWriteDir(candidate)) {
      dest = candidate;
      break;
    }
    tried.push(candidate);
  }
  if (!dest) {
    throw Object.assign(
      new Error(
        `没有可写的目标目录（已尝试：${tried.join('、') || volume}）。` +
          '请在飞牛里给该存储空间建一个共享文件夹，或先把「保存目录」设到该盘上的共享目录再迁移。',
      ),
      { status: 403, code: 'NO_WRITABLE_TARGET', tried },
    );
  }

  const prefs = { ...(store.get('storage') || {}) };
  if (kind === 'index') {
    const from = index.dir;
    if (path.resolve(from) !== path.resolve(dest)) {
      await moveDir(from, dest);
      await index.setDir(dest);
    }
    prefs.indexDir = dest;
    await store.set({ storage: prefs });
    return { ok: true, what: kind, dir: dest, files: index.nodes.size, tried };
  }

  const from = downloads.status().cacheDir || path.join(dataDir, 'cache');
  if (path.resolve(from) !== path.resolve(dest)) {
    await moveDir(from, dest);
    await downloads.setCacheDir(dest);
  }
  prefs.cacheDir = dest;
  await store.set({ storage: prefs });
  return { ok: true, what: kind, dir: dest, tried };
}

const ctx = {
  config,
  store,
  getApi,
  getUploader,
  accounts,
  transfer,
  index,
  downloads,
  strm,
  sync,
  stats,
  saveCookie,
  clearCookie,
  hasCookie: () => Boolean(getApi().cookie && getApi().cookie.UID),
  applyLimits,
  applyIndexSettings,
  applyDownloads,
  applyStrmSettings,
  applyMediaProxySettings,
  allowedSyncDirs: () => allowedSyncRoots(''),
  // 3.1.0：NAS 上传可读取的目录，与「下载到 NAS」共用同一份授权白名单。
  nasRoots: () => allowedDownloadRoots(downloads.dir),
  addGrantedDownloadDir,
  grantedDownloadDirs,
  fnos,
  listVolumes,
  moveStorage,
  onError(err) {
    const line = `[${new Date().toISOString()}] ${err.name || 'Error'}: ${err.message}`;
    console.error(line);
  },
};

ctx.mediaProxy = createMediaProxy({ getConfig: () => config.mediaProxy, getApi, getMainPort: mediaProxyMainPort });

// 影视整理（2.4.0）：独立数据目录 data/organize，计划/历史/分类策略/自动状态各自落盘。
const organizeStore = createOrganizeStore({ dataDir, logger: console });
ctx.organize = createOrganizeManager({
  store: organizeStore,
  settingsStore: store,
  dataDir,
  getApi,
  getLimits: () => config.limits,
  getStrmConfig: () => config.strm,
  getStrmBaseUrl: () => config.strm.baseUrl,
  index,
  strm,
  mediaProxy: ctx.mediaProxy,
  logger: console,
});

ctx.router = makeRouter(ctx);
const handler = createHandler(ctx);

/**
 * 启动时恢复设置：任何一项失败都只记日志并继续，不能让应用起不来
 * （历史教训：一个空的 STRM 目录配置曾让整个进程在 main 里直接退出）。
 */
async function safeRestore(label, fn, fallback) {
  try {
    return await fn();
  } catch (err) {
    console.error(`[115drive] ${label} 恢复失败（${err.message}），已退回默认值`);
    try {
      return await fallback();
    } catch (err2) {
      console.error(`[115drive] ${label} 默认值也应用失败：${err2.message}`);
      return null;
    }
  }
}

/**
 * 每 30 秒采样一次下载速度，做两件事：
 *   1. 按账号汇总：连续两次低于阈值 → 该账号标记「限速中」，之后的新任务直接转存到辅助账号；
 *   2. 按任务看：某个主账号任务持续低于阈值（默认 10MB/s，约 2 分钟）→ 就地把这个任务转存到辅助账号、
 *      从已下载的字节继续下（同步任务的下载同样适用）。
 * 只对「有任务在跑、且总量 > 200MB」的账号判定，避免刚起速或小文件误判。
 */
function startThrottleWatch() {
  let lastAt = Date.now();
  const lastBytes = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    const dt = Math.max(1, (now - lastAt) / 1000);
    lastAt = now;
    let running = [];
    try {
      running = downloads.list().filter((task) => task.status === 'running');
    } catch {
      return;
    }
    const perAccount = new Map();
    for (const task of running) {
      const id = String(task.account || 'main');
      const item = perAccount.get(id) || { bytes: 0, total: 0 };
      item.bytes += Number(task.received || 0);
      item.total += Number(task.total || 0);
      perAccount.set(id, item);
    }
    for (const [id, item] of perAccount) {
      const prev = lastBytes.get(id) || item.bytes;
      const speed = Math.max(0, (item.bytes - prev) / dt);
      lastBytes.set(id, item.bytes);
      if (item.total > 200 * 1024 * 1024 && speed > 0) {
        accounts.observeSpeed(id, speed);
      }
    }
    for (const id of [...lastBytes.keys()]) {
      if (!perAccount.has(id)) lastBytes.delete(id);
    }
    // 按任务看速度：主账号某个任务持续低于阈值时，单独把它转存到辅助账号继续下。
    // 同步任务也是走 downloads.add，所以同样适用。
    if (transfer) {
      try {
        transfer.watchSpeeds(running);
      } catch (err) {
        console.error('[115drive] transfer watch:', (err && err.message) || err);
      }
    }
  }, 30000);
  if (timer.unref) timer.unref();
  return timer;
}

async function main() {
  await fsp.mkdir(config.dataDir, { recursive: true });
  await fsp.mkdir(config.tmpDir, { recursive: true });
  await store.load();
  // store 里的 cookie 必须回填给 Api115：模块加载期还没读到配置。
  getApi().setCookie(store.get('cookie') || {});
  // 流量统计必须在这里读盘：否则每次重启/升级后内存从 0 开始，
  // 下一个任务落盘时会用 0 覆盖 stats.json（历史「更新后统计清零」就是这个）。
  await stats.load();
  console.log(`[115drive] stats: download total=${stats.snapshot().download.total} upload total=${stats.snapshot().upload.total}`);
  // 登录态自检：换链接口对 cookie 的完整性比浏览更敏感（缺 KID 也会回「请重新登录」），
  // 启动时打一行脱敏信息，出问题能对着日志判断是登录过期还是别的。
  const cookieInfo = getApi().cookieInfo();
  console.log(
    `[115drive] cookie: uid=${cookieInfo.uid ? cookieInfo.uidMasked : '-'} cid=${cookieInfo.cid ? 'y' : 'n'} ` +
      `seid=${cookieInfo.seid ? 'y' : 'n'} kid=${cookieInfo.kid ? 'y' : 'n'}`,
  );
  if (cookieInfo.uid && (!cookieInfo.seid || !cookieInfo.kid)) {
    console.warn('[115drive] cookie 不完整（缺 SEID 或 KID）：浏览可能靠本地索引看不出来，但下载换链会报「请重新登录」');
  }
  await accounts.load();
  // 1.4.5：默认改成「始终转存加速」——老安装里存着的 auto（等检测到限速才转）升一次。
  if (!store.get('transferFirstV145')) {
    if (accounts.policy.mode === 'auto') {
      accounts.setPolicy({ mode: 'always' });
      console.log('[115drive] 默认策略调整：多账号模式改为「始终转存加速」（不等限速检测，可在设置里改回自动）');
    }
    store.set({ transferFirstV145: true });
    await store.save().catch(() => {});
  }
  await accounts.refreshAll().catch(() => {});
  await transfer.load();
  startThrottleWatch();
  console.log(
    `[115drive] accounts: aux=${accounts.auxList().length} mode=${accounts.policy.mode} ` +
      `limit=${accounts.policy.dailyLimitGB}GB/day`,
  );
  index.bindAccount(store.get('cookie') || {});
  await index.load();
  // 上次在设置页把索引/缓存挪到别的盘，这里按保存的路径恢复。
  const storagePrefs = store.get('storage') || {};
  if (storagePrefs.indexDir) {
    try {
      await index.setDir(storagePrefs.indexDir);
    } catch (err) {
      console.error(`[115drive] index dir ${storagePrefs.indexDir} rejected (${err.message}), fallback to ${index.dir}`);
    }
  }
  if (storagePrefs.cacheDir) {
    try {
      await downloads.setCacheDir(storagePrefs.cacheDir);
    } catch (err) {
      console.error(`[115drive] cache dir ${storagePrefs.cacheDir} rejected (${err.message})`);
    }
  }
  await safeRestore('限流设置', () => applyLimits(store.get('limits') || {}), () => applyLimits({}));
  // 恢复上次保存的索引设置，并开始计算下一次定时更新。
  const schedule = await safeRestore(
    '索引设置',
    () => applyIndexSettings(store.get('index') || {}, { persist: false }),
    () => applyIndexSettings({}, { persist: false }),
  );
  console.log(`[115drive] index: depth=${schedule ? schedule.maxDepth : '-'} schedule=${schedule ? schedule.description : '-'}`);

  // 恢复下载设置与未完成的任务（重启后中断的任务会显示为“已中断”，可点继续续传）。
  const dl = await safeRestore(
    '下载设置',
    () => applyDownloads(store.get('downloadSettings') || {}, { persist: false }),
    () => applyDownloads({}, { persist: false }),
  );
  await downloads.load();
  console.log(`[115drive] downloads: dir=${dl ? dl.dir : '-'} cache=${(dl && dl.cacheDir) || '-'} concurrency=${dl ? dl.concurrency : '-'}`);

  // STRM 媒体库：恢复设置和已生成的清单（不自动开始生成）。
  const st = await safeRestore(
    'STRM 设置',
    () => applyStrmSettings(store.get('strmSettings') || {}, { persist: false }),
    () => applyStrmSettings({}, { persist: false }),
  );
  await strm.load();
  // 启动后按保存的设置排第一次自动同步（默认 30 分钟增量 / 24 小时全量）。
  strm.setSchedule({ ...config.strm, ...(store.get('strmSettings') || {}) });
  const strmSchedule = strm.scheduleStatus();
  console.log(
    `[115drive] strm: dir=${(st && st.dir) || '-'} mode=${st ? st.mode : '-'} files=${strm.entries.size} ` +
      `auto=${strmSchedule.enabled ? `每 ${strmSchedule.intervalMinutes} 分钟增量 / 每 ${strmSchedule.fullIntervalHours} 小时全量` : 'off'}`,
  );
  // 安装端口变了（例如升级时把 8099 改成 8100）：旧 STRM 里的端口全部失效。
  // 启动后自动重建一次；失败就先保留旧配置，下次启动继续重试，页面也会显示待重建。
  if (st && st.migration && st.migration.required) {
    console.log(
      `[115drive] strm: 安装端口 ${st.migration.previousPort || '?'} -> ${st.migration.installPort}，` +
        `启动后按${st.migration.fullRebuild ? '全量' : '增量'}重建 STRM`,
    );
    const timer = setTimeout(async () => {
      if (!config.strm.dir || strm.status().state === 'running') return;
      try {
        await strm.scan({
          baseUrl: config.strm.baseUrl,
          mode: st.migration.fullRebuild ? 'full' : 'incremental',
        });
        await applyStrmSettings({ baseUrl: config.strm.baseUrl, dir: config.strm.dir }, { persist: true });
        // 落盘成功后清掉待迁移标记，页面不再提示；下次启动也不会重复重建。
        config.strm.migration = { required: false, fullRebuild: false, previousPort: null, installPort: config.strm.installPort };
        console.log('[115drive] strm: 安装端口/播放地址迁移重建完成');
      } catch (err) {
        console.error('[115drive] strm: 安装端口迁移重建失败，下次启动重试：', err.message);
      }
    }, 8000);
    if (timer.unref) timer.unref();
  }
  const mp = await safeRestore(
    '媒体反代设置',
    // 2.3.0 起只保留 Emby，并且强制使用 fnOS 安装端口；旧 fntv/独立端口配置在这里被归一化。
    () => applyMediaProxySettings(store.get('mediaProxy') || {}, { persist: false }),
    () => applyMediaProxySettings({}, { persist: false }),
  );
  if (mp) {
    const enabled = MEDIA_PROXY_TARGETS.filter((name) => mp[name] && mp[name].enabled);
    console.log(
      `[115drive] media proxy: ${
        enabled.length
          ? enabled.map((name) => `${name}(${mp[name].port}) -> ${mp[name].upstream}`).join(', ')
          : 'off'
      }`,
    );
  }
  // 影视整理：恢复设置、计划与自动整理调度；失败只记日志，不能让主服务起不来。
  if (ctx.organize) {
    await safeRestore('影视整理设置', () => ctx.organize.load(), async () => null);
    try {
      ctx.organize.start();
    } catch (err) {
      console.error(`[115drive] organize: 启动自动整理调度失败：${err.message}`);
    }
  }
  // 同步：先拿到数据盘列表（作为可选根），再加载任务与基线。
  try {
    config.volumes = await listVolumes();
  } catch (err) {
    config.volumes = [];
    console.error(`[115drive] sync: 读取数据盘失败：${err.message}`);
  }
  await sync.load();
  await migrateSyncSettings();
  await migrateConcurrencyDefaults();
  // 1.5.1：不再强制老安装关闭「并行下载」。以前这里有一条一次性迁移会把开关
  // 改回关闭，导致用户自己打开后升级又被关掉；现在只认设置里保存的值。
  const syncTasks = [...sync.tasks.values()];
  console.log(
    `[115drive] sync: tasks=${syncTasks.length} running=${sync.runningCount} ` +
      `dirs=${(config.volumes || []).length} auto=${syncTasks.some((t) => t.settings.enabled) ? 'on' : 'off'}`,
  );
  console.log(`[115drive] fnos system api: ${fnos.available() ? 'available' : 'unavailable'}`);

  // 两个监听共用一个 handler：
  //   · socket：飞牛网关转发（系统已鉴权），放行全部接口
  //   · TCP：仅用于 STRM 播放/反向代理；管理接口默认不允许从这里进
  const setSecurityHeaders = (res) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  };

  // full 模式 token 失败退避：同一 IP 10 分钟内失败 10 次后直接 429，避免被在线爆破。
  const tcpFailures = new Map();
  const TCP_FAIL_LIMIT = 10;
  const TCP_FAIL_WINDOW = 10 * 60 * 1000;
  const tcpClientKey = (req) => String(req.socket.remoteAddress || 'unknown');
  const tcpBlocked = (ip) => {
    const entry = tcpFailures.get(ip);
    return Boolean(entry) && Date.now() - entry.first <= TCP_FAIL_WINDOW && entry.count >= TCP_FAIL_LIMIT;
  };
  const tcpFail = (ip) => {
    const now = Date.now();
    const entry = tcpFailures.get(ip);
    if (!entry || now - entry.first > TCP_FAIL_WINDOW) {
      tcpFailures.set(ip, { first: now, count: 1 });
    } else {
      entry.count += 1;
    }
    if (tcpFailures.size > 200) {
      for (const [key, value] of tcpFailures) {
        if (now - value.first > TCP_FAIL_WINDOW) tcpFailures.delete(key);
      }
    }
  };

  const onRequest = (req, res) => {
    setSecurityHeaders(res);
    handler(req, res).catch((err) => {
      ctx.onError(err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
      }
      res.end(JSON.stringify({ error: err.message }));
    });
  };

  const makeServer = (transport) => {
    const srv = http.createServer((req, res) => {
      setSecurityHeaders(res);
      if (transport === 'tcp') {
        const url = new URL(req.url, 'http://localhost');
        const pathname = tcpPathname(url);
        const mediaTarget =
          !tcpPublicPath(pathname) && ctx.mediaProxy && typeof ctx.mediaProxy.targetForPort === 'function'
            ? ctx.mediaProxy.targetForPort(config.port)
            : null;
        if (mediaTarget) {
          // 主端口分配给哪个媒体目标，非 /p/ 请求就转发给哪个；
          // 管理接口不会因此暴露：它们只走网关 socket。
          ctx.mediaProxy.handle(mediaTarget, req, res, url).catch((err) => {
            ctx.onError(err);
            if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(`媒体反代失败：${err.message}`);
          });
          return;
        }
        if (!tcpPublicPath(pathname)) {
          if (config.tcpMode === 'play') {
            res.writeHead(403, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            });
            res.end(JSON.stringify({
              error: '端口模式只提供 STRM 播放；管理接口请使用飞牛应用入口',
              code: 'TCP_PLAY_ONLY',
            }));
            return;
          }
          if (config.tcpMode === 'full') {
            const ip = tcpClientKey(req);
            if (tcpBlocked(ip)) {
              res.writeHead(429, {
                'Content-Type': 'application/json; charset=utf-8',
                'Retry-After': '600',
                'Cache-Control': 'no-store',
              });
              res.end(JSON.stringify({ error: '访问令牌错误次数过多，请 10 分钟后再试', code: 'TCP_TOO_MANY_TRIES' }));
              return;
            }
            if (!tcpAuthorized(req, url)) {
              tcpFail(ip);
              res.writeHead(401, {
                'Content-Type': 'application/json; charset=utf-8',
                'WWW-Authenticate': 'Bearer realm="115drive"',
                'Cache-Control': 'no-store',
              });
              res.end(JSON.stringify({ error: '端口模式需要访问令牌', code: 'TCP_UNAUTHORIZED' }));
              return;
            }
            tcpFailures.delete(ip);
          }
        }
        tcpRemember(req, res, url);
      }
      onRequest(req, res);
    });
    srv.on('upgrade', (req, socket, head) => {
      const mediaTarget =
        transport === 'tcp' && ctx.mediaProxy && typeof ctx.mediaProxy.targetForPort === 'function'
          ? ctx.mediaProxy.targetForPort(config.port)
          : null;
      if (mediaTarget) {
        ctx.mediaProxy.handleUpgrade(mediaTarget, req, socket, head);
        return;
      }
      socket.destroy();
    });
    srv.on('clientError', (err, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });
    return srv;
  };

  const servers = [];

  const listenTcp = (port) =>
    new Promise((resolve, reject) => {
      const srv = makeServer('tcp');
      srv.once('error', reject);
      srv.listen(port, '0.0.0.0', () => {
        console.log(`[115drive] listening on http://0.0.0.0:${port}（端口模式 ${config.tcpMode}）`);
        servers.push(srv);
        resolve(srv);
      });
    });

  const listenSocket = (sockPath) =>
    new Promise((resolve, reject) => {
      const srv = makeServer('socket');
      srv.once('error', (err) => reject(err));
      srv.listen(sockPath, () => {
        console.log(`[115drive] listening on unix socket ${sockPath}（网关模式 ${config.prefix || '/app/115drive'}）`);
        fsp.chmod(sockPath, 0o660).catch(() => {});
        servers.push(srv);
        resolve(srv);
      });
    });

  if (config.socketPath) {
    await fsp.mkdir(path.dirname(config.socketPath), { recursive: true });
    // 先探测：如果已经有实例在 listen，删掉 socket 会把正在服务的进程“踢下线”。
    if (await canConnect(config.socketPath)) {
      throw new Error(`socket ${config.socketPath} is in use by another instance`);
    }
    await fsp.unlink(config.socketPath).catch(() => {});
    // 网关是主入口，socket 建不起来就不要再假装启动成功。
    await listenSocket(config.socketPath);
  } else if (config.tcpMode === 'off') {
    throw new Error('DRIVE_TCP_MODE=off 需要 SOCKET_PATH，否则应用没有任何入口');
  }

  if (config.tcpMode !== 'off' && config.port) {
    await listenTcp(config.port);
  }

  // 2.3.0 媒体反代只复用主安装端口，不再额外监听端口；sync 保留为空操作兼容。
  // 额外端口若因旧配置残留而失败，只记状态，不影响主应用。
  if (ctx.mediaProxy && typeof ctx.mediaProxy.sync === 'function') {
    const mediaStatus = await ctx.mediaProxy.sync();
    for (const item of mediaStatus.listening) {
      console.log(`[115drive] media proxy ${item.target}: listening on http://0.0.0.0:${item.port}`);
    }
    for (const name of MEDIA_PROXY_TARGETS) {
      if (mediaStatus.errors[name]) console.error(`[115drive] media proxy ${name}: ${mediaStatus.errors[name]}`);
    }
  }

  const shutdown = async (signal) => {
    console.log(`[115drive] ${signal} received, shutting down`);
    for (const srv of servers) srv.close();
    if (ctx.mediaProxy && typeof ctx.mediaProxy.close === 'function') ctx.mediaProxy.close();
    if (ctx.organize && typeof ctx.organize.close === 'function') {
      await Promise.race([
        Promise.resolve(ctx.organize.close()).catch((err) => console.error(`[115drive] organize close failed: ${err.message}`)),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
    }
    // 升级 = 停进程再起新版：这里必须把内存里的索引/任务落到磁盘，
    // 否则「刚扫完还没到 800ms 防抖」的那部分会丢（表现为升级后索引回到旧状态）。
    const flushAll = Promise.all([
      index.flush().catch((err) => console.error(`[115drive] index flush failed: ${err.message}`)),
      downloads.save().catch((err) => console.error(`[115drive] downloads flush failed: ${err.message}`)),
      store.save().catch((err) => console.error(`[115drive] store flush failed: ${err.message}`)),
      // 同步任务也要落盘「停机时正在运行」这个状态：重启后要自动接着跑。
      sync && typeof sync.flush === 'function'
        ? sync.flush().catch((err) => console.error(`[115drive] sync flush failed: ${err.message}`))
        : Promise.resolve(),
    ]);
    await Promise.race([flushAll, new Promise((r) => setTimeout(r, 2500))]);
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[115drive] fatal:', err);
    process.exit(1);
  });
}

module.exports = { normalizeMediaProxySettings, defaultMediaProxySettings, mediaProxyAvailable };
