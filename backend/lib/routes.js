'use strict';

/**
 * HTTP routing for the 115 drive app. Mounted under the fnOS gateway prefix
 * (e.g. /app/115drive) and also directly for local development.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { LinkProbe, probeAnonymous } = require('./linkprobe');
const { mimeFor } = require('./util');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { ApiError, UA, sanitizeUserAgent } = require('./api115');
const login = require('./login');
const { request } = require('./http');
const { Semaphore } = require('./ratelimit');
const junk = require('./junk');
const { CHANGELOG } = require('./changelog');
const { verify, normalizeBase, currentPlayPort } = require('./strm');
const { fingerprintFiles } = require('./index');
const { registerOrganizeRoutes } = require('./organize/routes');
const { registerRecycleRoutes } = require('./recycle');
const { createNasUploadManager } = require('./nasupload');

const MAX_JSON_BODY = 2 * 1024 * 1024;
// 代理播放的上游超时：磁盘慢/大文件首包慢时可调大，默认 60 秒。
const PROXY_TIMEOUT_MS = Math.min(
  300000,
  Math.max(5000, Number(process.env.DRIVE_PLAY_PROXY_TIMEOUT_MS) || 60000),
);
// 单文件上传上限：默认 115GB（与 115 单文件上传上限一致）；仍可用 DRIVE_MAX_UPLOAD_BYTES 调低。
const MAX_UPLOAD_BYTES = Math.max(
  1024 * 1024,
  Number(process.env.DRIVE_MAX_UPLOAD_BYTES) || 115 * 1024 * 1024 * 1024,
);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
};

// 首页概览要查 115 的账号/空间/离线配额。这些接口在风控或网络抖动时可能长时间不返回；
// 概览只是首屏的锦上添花，不能拖住启动页和文件页，所以每项都有独立预算。
const OVERVIEW_TIMEOUT_MS = 5000;
const OVERVIEW_CALL_SLACK_MS = 150;

function settleWithin(promise, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve({ status: 'timeout' });
    }, Math.max(50, Number(timeoutMs) || 0));
    Promise.resolve(promise).then(
      (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ status: 'fulfilled', value });
      },
      (reason) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ status: 'rejected', reason });
      },
    );
  });
}

function sendJson(res, status, payload) {
  // 长轮询（扫码状态）在客户端断开后仍可能走到这里，写头会抛 WRITE_AFTER_END。
  if (res.headersSent || res.writableEnded || res.destroyed) {
    res.destroy();
    return;
  }
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, err) {
  // 响应已经发出去了（例如下载代理已开始 pipe、客户端又中途断开）时再写头会
  // 抛 ERR_STREAM_WRITE_AFTER_END；这里直接断开，避免把进程日志刷满。
  if (res.headersSent || res.writableEnded || res.destroyed) {
    res.destroy();
    return;
  }
  // 上游的 429/5xx 要原样透出：前端据此区分“被限流/115 故障”与普通业务错误。
  const upstream = Number(err.status) >= 400 ? Number(err.status) : 0;
  const status = upstream || (err instanceof ApiError ? (err.code === 401 ? 401 : 400) : 500);
  // 下载是在 iframe/新标签里直接导航的，回 JSON 用户只会看到一坨文本：
  // 这类请求回一个能看懂的错误页（带返回按钮）。
  if (res.__wantsHtml) {
    const message = escapeHtml(err.message || 'internal error');
    const body = `<!doctype html><meta charset="utf-8"><title>下载失败</title>
<style>body{font:15px/1.7 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:48px;background:#f6f7fb;color:#1f2430}
.box{max-width:560px;margin:0 auto;background:#fff;border-radius:14px;padding:28px 32px;box-shadow:0 8px 30px rgba(20,30,60,.08)}
h1{font-size:18px;margin:0 0 12px}p{color:#4a5266}a{display:inline-block;margin-top:16px;color:#2f6fed;text-decoration:none}</style>
<div class="box"><h1>下载失败</h1><p>${message}</p><a href="javascript:history.back()">返回</a></div>`;
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return;
  }
  sendJson(res, status, {
    error: err.message || 'internal error',
    code: err.code || 0,
    needLogin: Boolean(err.needLogin),
  });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_JSON_BODY) {
        failed = true;
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        // 不能 destroy：连接一炸客户端只会看到 ECONNRESET，收不到 413。
        // 排空剩余 body 后由响应正常结束。
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('invalid json body'), { status: 400 }));
      }
    });
    req.on('error', (err) => {
      if (!failed) reject(err);
    });
  });
}

function idList(value) {
  if (!value) return [];
  return (Array.isArray(value) ? value : [value]).map((v) => String(v)).filter(Boolean);
}

function contentDisposition(name, inline) {
  const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(name);
  return `${inline ? 'inline' : 'attachment'}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/** 打开一个到 115 CDN 的 GET，返回未消费的 IncomingMessage（Range 等由调用方决定）。 */
async function openProxyUpstream(req, url, { cookie = '', ua = '' } = {}) {
  const headers = {
    'User-Agent': ua || UA.desktop,
    Referer: 'https://115.com/',
  };
  // 115 的下载 CDN 会用签发直链时的登录态校验，缺 Cookie 时偶发 403。
  if (cookie) headers.Cookie = cookie;
  // 透传 Range：浏览器/下载器续传、部分播放器都靠它，丢掉就只能整文件重下。
  if (req.headers.range) headers.Range = req.headers.range;
  // 续传/条件请求相关的头也透传，避免播放器拖动后拿到整文件 200。
  for (const key of ['if-range', 'if-none-match']) {
    if (req.headers[key]) headers[key] = req.headers[key];
  }

  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === 'http:' ? require('node:http') : require('node:https');
    const r = transport.request(
      target,
      { method: 'GET', headers, timeout: PROXY_TIMEOUT_MS },
      (response) => resolve(response)
    );
    r.on('timeout', () => r.destroy(new Error('upstream timeout')));
    r.on('error', reject);
    r.end();
  });
}

/** Streams a remote 115 url to the client as a file download. */
async function proxyStream(req, res, url, { fileName = '', cookie = '', ua = '', onAuthError = null } = {}) {
  let link = { url, cookie, ua };
  let upstream = await openProxyUpstream(req, link.url, link);
  let retried = false;

  // 115 直链可能比缓存更早失效：代理时第一次遇到 403/410，清缓存换一条新链再试一次。
  if ((upstream.statusCode === 403 || upstream.statusCode === 410) && typeof onAuthError === 'function') {
    upstream.resume();
    const fresh = await Promise.resolve(onAuthError(upstream.statusCode)).catch(() => null);
    if (fresh && fresh.url) {
      retried = true;
      link = { url: fresh.url, cookie: fresh.cookie || link.cookie, ua: fresh.ua || link.ua };
      upstream = await openProxyUpstream(req, link.url, link);
    }
  }

  const passthrough = ['content-type', 'content-length', 'last-modified', 'etag', 'content-range', 'accept-ranges'];
  const outHeaders = {};
  for (const key of passthrough) {
    if (upstream.headers[key]) outHeaders[key] = upstream.headers[key];
  }
  if (fileName) outHeaders['Content-Disposition'] = contentDisposition(fileName, false);
  outHeaders['Cache-Control'] = 'private, max-age=0';
  if (!outHeaders['accept-ranges']) outHeaders['accept-ranges'] = 'bytes';

  if (upstream.statusCode >= 400) {
    // 把上游的原因带给上层，方便前端提示“直链过期/无权限”，而不是空白页
    res.writeHead(upstream.statusCode, { 'Content-Type': 'text/plain; charset=utf-8' });
    upstream.resume();
    res.end(`upstream error ${upstream.statusCode}`);
    return;
  }
  res.writeHead(upstream.statusCode === 206 ? 206 : 200, outHeaders);
  try {
    await pipeline(upstream, res);
  } catch (err) {
    if (!res.headersSent) res.writeHead(502);
    res.destroy(err);
  }
  return { retried, status: upstream.statusCode };
}

/** 115 的缩略图/CDN 域名白名单（含子域）。
 *  不收 aliyuncs.com / qbox.me / qiniucdn.com 这种“对象存储公共域”：任何人的
 *  bucket 都在里面，等于把代理开放给任意 URL。 */
const TRUSTED_THUMB_DOMAINS = [
  '115.com',
  '115cdn.com',
  '115cloud.net',
  '115vod.com',
  '115img.com',
  '115zip.com',
];

function isTrustedHost(host) {
  if (!host) return false;
  const lower = host.toLowerCase();
  return TRUSTED_THUMB_DOMAINS.some((domain) => lower === domain || lower.endsWith(`.${domain}`));
}

function makeRouter(ctx) {
  const {
    config,
    store,
    listVolumes,
    moveStorage,
    getApi,
    getUploader,
    accounts,
    transfer,
    saveCookie,
    clearCookie,
    applyLimits,
    applyIndexSettings,
    index,
    downloads,
    applyDownloads,
    strm,
    applyStrmSettings,
    sync,
    stats,
    allowedSyncDirs,
    addGrantedDownloadDir,
    grantedDownloadDirs,
    fnos,
  } = ctx;

  // 同时进行的下载代理数量：NAS 出口带宽有限，115 CDN 也讨厌并发拉流
  const downloadSlots = new Semaphore((config.limits && config.limits.downloadConcurrency) || 2);
  // 启动时 store 里的限流值在路由创建之后才恢复：把生效值同步进来，别等第一次打开设置页。
  ctx.applyDownloadSlots = (value) => downloadSlots.setLimit(Math.max(1, Math.round(Number(value) || 1)));
  // 缩略图与上传各自限并发：缩略图走 CDN 但一次一屏可能有几十张，上传初始化接口更敏感
  const thumbSlots = new Semaphore(4);
  const uploadSlots = new Semaphore(2);
  // 3.1.0：NAS 本机文件上传。复用浏览器上传的并发槽，避免两条上传通道叠加压垮 115。
  const nasUpload = createNasUploadManager({
    getRoots: () => (typeof ctx.nasRoots === 'function' ? ctx.nasRoots() : []),
    getUploader: () => getUploader(),
    getIndex: () => index,
    getSlots: () => uploadSlots,
    onUploaded: ({ dirId, fileId }) => {
      try {
        broadcastFiles({ action: 'upload', cids: [dirId], ids: [fileId].filter(Boolean) });
      } catch { /* ignore */ }
    },
  });

  const routes = [];
  const add = (method, pattern, handler) => routes.push({ method, pattern, handler });

  /** 校验上传/离线下载的目标文件夹：只接受数字 cid；索引里找不到的非 0 目录直接拒绝。 */
  function validateTargetDir(dirId) {
    const id = String(dirId ?? '0').trim() || '0';
    if (!/^\d+$/.test(id)) {
      throw Object.assign(new Error('目标文件夹不合法'), { status: 400, code: 'TARGET_DIR_INVALID' });
    }
    if (id !== '0' && index && typeof index.node === 'function' && index.ready) {
      const node = index.node(id);
      if (!node || !node.isDir) {
        throw Object.assign(new Error('目标文件夹不存在，请重新选择'), { status: 400, code: 'TARGET_DIR_NOT_FOUND' });
      }
    }
    return id;
  }

  // ------------------------------------------------------------ 实时文件列表
  // 自己的上传/删除/改名/移动/复制完成后，通过 SSE 通知所有已打开页面刷新当前目录。
  // 只是「本地索引已经变了」的信号：页面刷新读本地索引，不额外请求 115。
  const eventClients = new Set();
  // 无上限的 SSE 连接会被浏览器/脚本拖垮，也会把内存耗在排队的事件上。
  const MAX_SSE_CLIENTS = Math.max(1, Number(process.env.DRIVE_MAX_SSE_CLIENTS) || 20);
  const SSE_MAX_BUFFERED = 1024 * 1024;

  function ssePush(res, event, payload) {
    try {
      // 慢客户端：内核发送缓冲已经堆了 1MB 还没写出去，继续写只会越堆越多。
      if (res.writableLength > SSE_MAX_BUFFERED) {
        eventClients.delete(res);
        try {
          res.destroy();
        } catch {
          /* 已经断了 */
        }
        return false;
      }
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      return true;
    } catch {
      eventClients.delete(res);
      return false;
    }
  }

  function broadcastFiles({ action = '', cids = [], ids = [] } = {}) {
    if (!eventClients.size) return 0;
    const payload = {
      type: 'files',
      action,
      cids: [...new Set(cids.map((id) => String(id)).filter(Boolean))],
      ids: [...new Set(ids.map((id) => String(id)).filter(Boolean))],
      at: Date.now(),
    };
    let sent = 0;
    for (const client of [...eventClients]) {
      if (client.writableEnded || client.destroyed) {
        eventClients.delete(client);
        continue;
      }
      if (ssePush(client, 'files', payload)) sent += 1;
    }
    return sent;
  }

  add('GET', /^\/api\/events$/, async (req, res) => {
    if (eventClients.size >= MAX_SSE_CLIENTS) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '60' });
      res.end('too many event connections');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      // 反代（nginx）默认会缓冲响应，不关掉的话事件要等很久才到浏览器。
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    ssePush(res, 'ready', { at: Date.now() });
    eventClients.add(res);
    const ping = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(': ping\n\n');
      } catch {
        eventClients.delete(res);
      }
    }, 25000);
    if (ping.unref) ping.unref();
    const cleanup = () => {
      clearInterval(ping);
      eventClients.delete(res);
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('close', cleanup);
    // 故意不 end：连接保持打开，等 broadcastFiles 推送。
  });

  /** 某个节点所在的父目录（发事件时告诉前端该刷新哪一层）。 */
  function parentOf(id) {
    const node = index && typeof index.node === 'function' ? index.node(id) : null;
    return node ? String(node.pid) : '';
  }


  // ---------------------------------------------------------------- session

  add('GET', /^\/api\/status$/, async (req, res) => {
    const api = getApi();
    if (!api.loggedIn) {
      sendJson(res, 200, { loggedIn: false, version: config.version, transfer: stats ? stats.snapshot() : null });
      return;
    }
    try {
      const user = await api.getUser();
      const space = await api.getSpace().catch(() => null);
      sendJson(res, 200, { loggedIn: true, user, space, version: config.version });
    } catch (err) {
      if (isAuthError(err)) {
        sendJson(res, 200, { loggedIn: false, version: config.version, reason: err.message });
        return;
      }
      throw err;
    }
  });

  // ---------------------------------------------------------------- 首页状态栏

  // 登录态诊断：下载报「请重新登录」时，先看这里——cookie 缺哪个键、哪一步开始失败。
  // 只回布尔值与脱敏 UID，不涉及 cookie 内容。
  add('GET', /^\/api\/diag\/login$/, async (req, res) => {
    const api = getApi();
    const check = async (fn) => {
      try {
        return { ok: true, value: await fn() };
      } catch (err) {
        return { ok: false, code: (err && err.code) || 0, status: (err && err.status) || 0, message: (err && err.message) || String(err) };
      }
    };
    const cookie = api.cookieInfo();
    const out = {
      version: config.version,
      cookie,
      checks: {
        login: await check(() => api.checkLogin()),
        dir: await check(async () => ({ count: (await api.listDir(0, { refresh: true, limit: 10 })).length })),
        user: await check(async () => {
          const user = await api.getUser();
          return { userId: user && user.userId, userName: user && user.userName };
        }),
      },
      hint: '',
    };
    if (!cookie.uid) out.hint = '还没登录：用扫码或粘贴 Cookie 登录一次';
    else if (!cookie.seid || !cookie.kid) out.hint = 'cookie 不完整（缺 SEID 或 KID）：请在设置页退出后重新登录';
    else if (!out.checks.dir.ok) out.hint = '登录态已经失效：115 拒绝了这个 cookie，请重新登录';
    sendJson(res, 200, out);
  });

  /** 版本号 + 更新说明：设置页「关于」用，未登录也能看。 */
  add('GET', /^\/api\/about$/, async (req, res) => {
    sendJson(res, 200, {
      name: '115drive',
      version: config.version,
      repo: config.repo || 'https://github.com/sdwsljy/115drive',
      changelog: CHANGELOG,
    });
  });

  add('GET', /^\/api\/overview$/, async (req, res) => {
    const api = getApi();
    if (!api.loggedIn) {
      sendJson(res, 200, { loggedIn: false, version: config.version });
      return;
    }
    const startedAt = Date.now();
    const timeoutMs = Math.max(
      100,
      Number(ctx.overviewTimeoutMs) ||
        Number(process.env.DRIVE_OVERVIEW_TIMEOUT_MS) ||
        OVERVIEW_TIMEOUT_MS,
    );
    const callTimeout = Math.max(50, timeoutMs - OVERVIEW_CALL_SLACK_MS);
    const deadline = startedAt + timeoutMs;
    // 总预算到点后中止底层 115 请求，避免超时后仍在限流队列/重试里空转（review P1-5）。
    const overviewAbort = new AbortController();
    const abortTimer = setTimeout(() => {
      try { overviewAbort.abort(); } catch { /* 忽略 */ }
    }, timeoutMs);
    // 三个请求互相独立：任意一个慢/失败/超时，都不能让账号/空间/配额整块空白或接口挂住。
    // 每项既传 HTTP 超时（让底层请求尽快释放），也套一层总预算（防止排队/测试替身不守时）。
    let results;
    try {
      results = await Promise.all([
        settleWithin(Promise.resolve().then(() => api.getUser({ timeout: callTimeout, signal: overviewAbort.signal })), timeoutMs),
        settleWithin(Promise.resolve().then(() => api.getSpace({ timeout: callTimeout, signal: overviewAbort.signal })), timeoutMs),
        settleWithin(Promise.resolve().then(() => api.getOfflineQuota({ timeout: callTimeout, deadline, signal: overviewAbort.signal })), timeoutMs),
      ]);
    } finally {
      clearTimeout(abortTimer);
    }
    const [userR, spaceR, quotaR] = results;
    const degraded = [];
    const user = userR.status === 'fulfilled' ? userR.value : null;
    if (userR.status !== 'fulfilled') degraded.push('user');
    const space = spaceR.status === 'fulfilled' ? spaceR.value : null;
    if (spaceR.status !== 'fulfilled') degraded.push('space');
    const offline = quotaR.status === 'fulfilled' ? quotaR.value : null;
    // 离线配额内部会吞掉部分接口错误并降级返回（partial/unavailable）；这同样是"部分获取"，
    // 必须进 degraded，让首页提示而不是静默展示不完整配额。
    if (quotaR.status !== 'fulfilled' || !offline || offline.unavailable || offline.partial) degraded.push('offline');
    const overviewMs = Date.now() - startedAt;
    if (degraded.length || overviewMs >= 2000) {
      const timedOut = [userR, spaceR, quotaR]
        .map((item, i) => (item.status === 'timeout' ? ['user', 'space', 'offline'][i] : ''))
        .filter(Boolean);
      console.warn(
        `[115drive] overview ${degraded.length ? 'partial' : 'slow'} ${overviewMs}ms` +
          ` degraded=${degraded.join(',') || '-'} timeout=${timedOut.join(',') || '-'} budget=${timeoutMs}ms`,
      );
    }
    sendJson(res, 200, {
      loggedIn: true,
      version: config.version,
      user,
      space,
      offline,
      degraded,
      overviewMs,
      downloads: downloads ? downloads.status() : null,
      index: index ? index.status() : null,
      transfer: stats ? stats.snapshot() : null,
      account: accounts ? accounts.statusOf('main') : null,
    });
  });

  // ---------------------------------------------------------------- 多账号（辅助账号）

  /** 账号池快照：主账号 + 辅助账号 + 今日用量 + 转存批次。cookie 只留在后端。 */
  add('GET', /^\/api\/accounts$/, async (req, res) => {
    if (!accounts) throw Object.assign(new Error('账号池未启用'), { status: 500 });
    await accounts.refreshAll().catch(() => {});
    sendJson(res, 200, {
      ...accounts.snapshot(),
      transfer: transfer ? transfer.snapshot() : null,
      main: {
        ...accounts.snapshotEntry(accounts.entries.get('main') || { id: 'main', cookie: {}, isMain: true }),
        loggedIn: Boolean(getApi().loggedIn),
      },
    });
  });

  /** 添加辅助账号：粘贴辅助账号的 Cookie，后端验证通过才入库。 */
  add('POST', /^\/api\/accounts$/, async (req, res) => {
    if (!accounts) throw Object.assign(new Error('账号池未启用'), { status: 500 });
    const body = await readJson(req);
    const entry = await accounts.add(body.cookie || body.raw || '', body.name);
    sendJson(res, 200, { ok: true, account: entry });
  });

  /** 限速策略（模式、每日上限、速度阈值、冷却、转存目录）。 */
  add('POST', /^\/api\/accounts\/policy$/, async (req, res) => {
    if (!accounts) throw Object.assign(new Error('账号池未启用'), { status: 500 });
    const body = await readJson(req);
    const policy = accounts.setPolicy(body || {});
    sendJson(res, 200, { ok: true, policy });
  });

  /** 手动转存：{taskId} 把现有任务切到辅助账号（已下部分续传）或 {items:[...]} 批量秒传。 */
  add('POST', /^\/api\/accounts\/transfer$/, async (req, res) => {
    if (!accounts || !transfer) throw Object.assign(new Error('账号池未启用'), { status: 500 });
    const body = await readJson(req);
    const accountId = body.accountId ? String(body.accountId) : '';
    if (body.taskId) {
      const task = downloads.get(String(body.taskId));
      if (!task) throw Object.assign(new Error('没有这个下载任务'), { status: 404 });
      if (!task.fileId) {
        throw Object.assign(
          new Error('这个任务没有 file_id（老版本留下的），没法秒传；重新添加一次下载再转存'),
          { status: 400 }
        );
      }
      const result = transfer.enqueue(
        [
          {
            fileId: task.fileId,
            pickCode: task.pickCode,
            name: task.name,
            size: task.total,
            targetDir: task.target ? path.dirname(task.target) : downloads.status().dir,
            migrateTaskId: task.id,
          },
        ],
        { accountId, reason: '手动转存' }
      );
      sendJson(res, 200, { ok: true, ...result, transfer: transfer.snapshot() });
      return;
    }
    const list = Array.isArray(body.items) ? body.items : [];
    const items = list
      .map((item) => ({
        fileId: String(item.fileId || item.id || ''),
        pickCode: String(item.pickCode || ''),
        name: String(item.name || ''),
        size: Number(item.size) || 0,
        sha1: String(item.sha1 || ''),
        targetDir: String(item.dir || body.dir || downloads.status().dir || ''),
      }))
      .filter((item) => item.fileId || item.pickCode);
    if (!items.length) throw Object.assign(new Error('没有要转存的文件'), { status: 400 });
    const result = transfer.enqueue(items, { accountId, reason: '手动转存' });
    sendJson(res, 200, { ok: true, ...result, transfer: transfer.snapshot() });
  });

  /** 秒传自检：把一个文件从取 SHA1 到「目录里查结果」全跑一遍，用于排查「辅助账号里没有文件」。 */
  add('POST', /^\/api\/accounts\/diag-rapid$/, async (req, res) => {
    if (!accounts || !transfer) throw Object.assign(new Error('账号池未启用'), { status: 500 });
    const body = await readJson(req);
    let fileId = String(body.fileId || '');
    let name = String(body.name || '');
    let size = Number(body.size) || 0;
    if (!fileId && body.taskId) {
      const task = downloads.get(String(body.taskId));
      if (!task) throw Object.assign(new Error('没有这个下载任务'), { status: 404 });
      fileId = String(task.fileId || '');
      name = name || String(task.name || '');
      size = size || Number(task.total) || 0;
    }
    if (!fileId) throw Object.assign(new Error('缺少 fileId（或在用的下载任务）'), { status: 400 });
    const result = await transfer.diagnose(fileId, { name, size });
    sendJson(res, 200, { ok: Boolean(result.ok), ...result, policy: accounts.policy });
  });

  /** 测试登录 / 修改名称或启用状态 / 删除 / 解除限速。 */
  add('POST', /^\/api\/accounts\/([^/]+)\/test$/, async (req, res, url, match) => {
    if (!accounts) throw Object.assign(new Error('账号池未启用'), { status: 500 });
    const account = await accounts.test(decodeURIComponent(match[1]));
    sendJson(res, 200, { ok: true, account });
  });

  add('POST', /^\/api\/accounts\/([^/]+)\/reset$/, async (req, res, url, match) => {
    if (!accounts) throw Object.assign(new Error('账号池未启用'), { status: 500 });
    const state = await accounts.reset(decodeURIComponent(match[1]));
    sendJson(res, 200, { ok: true, state });
  });

  add('PATCH', /^\/api\/accounts\/([^/]+)$/, async (req, res, url, match) => {
    if (!accounts) throw Object.assign(new Error('账号池未启用'), { status: 500 });
    const body = await readJson(req);
    const account = await accounts.update(decodeURIComponent(match[1]), body || {});
    sendJson(res, 200, { ok: true, account });
  });

  add('DELETE', /^\/api\/accounts\/([^/]+)$/, async (req, res, url, match) => {
    if (!accounts) throw Object.assign(new Error('账号池未启用'), { status: 500 });
    await accounts.remove(decodeURIComponent(match[1]));
    sendJson(res, 200, { ok: true, ...accounts.snapshot() });
  });

  add('GET', /^\/api\/debug\/quota$/, async (req, res) => {
    const api = getApi();
    if (!api.loggedIn) {
      sendJson(res, 401, { error: '未登录', needLogin: true });
      return;
    }
    sendJson(res, 200, await api.debugOfflineQuota());
  });

  add('POST', /^\/api\/login\/cookie$/, async (req, res) => {
    const body = await readJson(req);
    const raw = body.cookie || body;
    const api = getApi();
    api.setCookie(raw);
    const ok = await api.checkLogin().catch(() => false);
    if (!ok) {
      api.setCookie({});
      const err = new ApiError('Cookie 无效或已过期', { code: 401 });
      err.needLogin = true;
      throw err;
    }
    await saveCookie(api.cookie);
    const user = await api.getUser();
    sendJson(res, 200, { loggedIn: true, user });
  });

  add('GET', /^\/api\/login\/qrcode$/, async (req, res) => {
    const data = await login.token();
    sendJson(res, 200, data);
  });

  add('GET', /^\/api\/login\/qrcode\/status$/, async (req, res, url) => {
    const { uid, time, sign } = Object.fromEntries(url.searchParams);
    const data = await login.status(uid, time, sign);
    if (data.state === 2) {
      const cookie = await login.confirm(uid);
      getApi().setCookie(cookie);
      await saveCookie(cookie);
      const user = await getApi().getUser();
      sendJson(res, 200, { ...data, loggedIn: true, user });
      return;
    }
    sendJson(res, 200, data);
  });

  add('GET', /^\/api\/login\/qrcode\/image$/, async (req, res, url) => {
    const uid = url.searchParams.get('uid') || '';
    const img = await login.image(uid);
    res.writeHead(200, { 'Content-Type': img.contentType, 'Cache-Control': 'no-store' });
    res.end(img.body);
  });

  add('POST', /^\/api\/logout$/, async (req, res) => {
    await clearCookie();
    getApi().setCookie({});
    sendJson(res, 200, { ok: true });
  });

  add('GET', /^\/api\/space$/, async (req, res) => {
    sendJson(res, 200, await getApi().getSpace());
  });

  // -------------------------------------------------------- 风控保护/限流

  // /api/limits 免登录可访问；snapshot().stats.lastThrottle 是 115 原始限流错误文本，
  // 可能带账号/接口细节，不能随未登录接口外泄（review P1-2）。内部诊断字段保留在 limiter 上。
  function publicLimiterUsage(api) {
    const snapshot = api.limiter.snapshot();
    if (!snapshot || !snapshot.stats || !Object.prototype.hasOwnProperty.call(snapshot.stats, 'lastThrottle')) {
      return snapshot;
    }
    const stats = { ...snapshot.stats };
    delete stats.lastThrottle;
    return { ...snapshot, stats };
  }

  add('GET', /^\/api\/limits$/, async (req, res) => {
    const api = getApi();
    // 启动时 store 里的 limits 可能在 routes 之后才加载，这里顺手对齐一次。
    downloadSlots.setLimit(config.limits.downloadConcurrency);
    sendJson(res, 200, {
      limits: { ...config.limits },
      usage: publicLimiterUsage(api),
      cacheSize: api.cache.size,
      downloadConcurrency: downloadSlots.limit,
      // 下载管理器实际生效的并发（下载与转存 → 同时下载数），排查「第三个任务 0 速」时看这个
      downloadsConcurrency: downloads ? downloads.status().concurrency : 0,
      downloadsRunning: downloads ? downloads.status().running : 0,
      indexUsage: index.scanUsage(),
    });
  });

  add('POST', /^\/api\/limits$/, async (req, res) => {
    const body = await readJson(req);
    // 只接受已知字段：拼错的键以前会被静默并入 config.limits 再落盘。
    const LIMIT_FIELDS = ['concurrency', 'minIntervalMs', 'maxPerMinute', 'downloadConcurrency', 'indexConcurrency', 'indexIntervalMs', 'indexPerMinute'];
    const unknown = Object.keys(body || {}).filter((key) => !LIMIT_FIELDS.includes(key));
    if (unknown.length) {
      throw Object.assign(new Error(`不支持的限流字段：${unknown.join('、')}`), { status: 400, code: 'BAD_LIMITS' });
    }
    const limits = await applyLimits(body, { persist: true });
    downloadSlots.setLimit(limits.downloadConcurrency);
    sendJson(res, 200, { ok: true, limits, usage: publicLimiterUsage(getApi()), indexUsage: index.scanUsage() });
  });

  // -------------------------------------------------------------- 本地索引

  add('GET', /^\/api\/index$/, async (req, res) => {
    sendJson(res, 200, {
      ...index.status(),
      uid: getApi().cookie.UID || '',
      // 自动核对间隔（0 = 关闭，默认 15 秒）：前端按它轮询当前目录。
      watchSeconds: Number(config.indexSettings && config.indexSettings.watchSeconds) || 0,
    });
  });

  add('POST', /^\/api\/index\/scan$/, async (req, res) => {
    const body = await readJson(req).catch(() => ({}));
    if (!getApi().loggedIn) throw Object.assign(new Error('请先登录'), { code: 401, needLogin: true });
    const status = index.status();
    if (status.state === 'scanning') {
      sendJson(res, 200, { ok: true, already: true, ...index.status() });
      return;
    }
    index.scan({ start: body.cid ? String(body.cid) : '0' });
    sendJson(res, 200, { ok: true, ...index.status() });
  });

  add('POST', /^\/api\/index\/cancel$/, async (req, res) => {
    sendJson(res, 200, { ok: true, ...index.cancel(), ...index.status() });
  });

  add('DELETE', /^\/api\/index$/, async (req, res) => {
    await index.clear();
    sendJson(res, 200, { ok: true, ...index.status() });
  });

  /** 索引设置：深度 + 定时更新（扫描节奏本身仍由 /api/limits 的 index* 控制）。 */
  add('POST', /^\/api\/index\/settings$/, async (req, res) => {
    const body = await readJson(req);
    const patch = {};
    for (const key of ['enabled', 'mode', 'time', 'hours', 'maxDepth', 'watchSeconds']) {
      if (body[key] !== undefined && body[key] !== '') patch[key] = body[key];
    }
    if (patch.enabled !== undefined) patch.enabled = Boolean(patch.enabled);
    const schedule = await applyIndexSettings(patch, { persist: true });
    sendJson(res, 200, { ok: true, schedule, ...index.status(), watchSeconds: schedule.watchSeconds });
  });

  /** 目录树：索引就绪且该目录已收录时走本地，否则回源一次。 */
  add('GET', /^\/api\/index\/tree$/, async (req, res, url) => {
    const cid = url.searchParams.get('cid') || '0';
    const offset = Number(url.searchParams.get('offset') || 0);
    const limit = Number(url.searchParams.get('limit') || 100);
    const order = url.searchParams.get('order') || '';
    const asc = url.searchParams.get('asc') === '1';
    // 只有“完整列举过”的目录才能直接读本地：深度限制/刚安装时未展开的目录
    // 在索引里没有子项，直接返回会被误当成空文件夹。
    // 另外，上次扫描分页被截断的目录（dirMeta.complete === 0）要回源，
    // 否则会一直显示半截列表，看起来像「网盘里少了文件」。
    const meta = index.dirMeta ? index.dirMeta.get(String(cid)) : null;
    const partial = Boolean(meta && meta.complete === 0);
    if (index.ready && index.isExpanded(cid) && !partial) {
      const files = index.childrenOf(cid, { offset, limit, order, asc }).map((n) => index.toFileView(n));
      const total = index.childCount(cid);
      sendJson(res, 200, {
        source: 'index',
        cid: String(cid),
        total,
        offset,
        files,
        path: index.pathOf(cid),
      });
      return;
    }
    const page = await getApi().listDir(cid, { offset, limit, order: order || undefined, asc });
    // 顺手把这个目录补进索引（后台进行，不阻塞本次浏览）。
    if (index.ready) index.refreshDir(cid).catch(() => {});
    sendJson(res, 200, { ...page, source: 'live', path: [] });
  });

  /** 主动刷新一个目录（少量回源，供“刷新”按钮/索引增量更新用）。 */
  add('POST', /^\/api\/index\/refresh$/, async (req, res) => {
    const { cid = '0' } = await readJson(req);
    await index.refreshDir(String(cid));
    sendJson(res, 200, { ok: true, ...index.status() });
  });

  /** 对比一个目录：本地索引有几项、云端有几项（只发 1 个请求，取 total）。 */
  add('GET', /^\/api\/index\/check$/, async (req, res, url) => {
    const cid = url.searchParams.get('cid') || '0';
    const local = index.childCount(cid);
    const meta = index.dirMeta ? index.dirMeta.get(String(cid)) : null;
    const expanded = index.isExpanded(cid);
    let cloud = 0;
    let error = '';
    try {
      const page = await getApi().listDir(cid, { offset: 0, limit: 1, refresh: true });
      cloud = Number(page.total) || 0;
    } catch (err) {
      error = err.message || String(err);
    }
    sendJson(res, 200, {
      cid: String(cid),
      local,
      cloud,
      same: !error && local === cloud,
      expanded,
      complete: meta ? meta.complete !== 0 : null,
      scannedAt: meta ? meta.scannedAt : 0,
      error,
    });
  });

  /**
   * 自动核对：只查当前正在看的这个目录，每次 1 个请求。
   * 拿云端的列表（一页）和本地索引比指纹：没变就直接返回 changed=false，不写盘、不再请求。
   *
   * 5 秒内同一目录只真正打一次 115：多个标签页、连点刷新都复用同一个结果，
   * 并发的请求共用同一个 promise（单飞），避免自动核对把风控预算吃掉。
   */
  const watchCache = new Map(); // cid -> { at, promise }
  const WATCH_TTL_MS = 5000;

  async function computeWatch(cid) {
    const local = index.childCount(cid);
    const expanded = index.isExpanded(cid);
    const localFp = expanded ? index.snapshotFingerprint(cid) : '';
    // refresh=true 绕开目录列表缓存：核对要的是「现在」的云端状态。
    const page = await getApi().listDir(cid, { offset: 0, limit: 1150, refresh: true });
    const files = Array.isArray(page.files) ? page.files : [];
    const cloud = Number(page.total) || files.length;
    // 超过一页时只比数量（拿不全，指纹必然对不上，不能因此每 15 秒刷一次）。
    const truncated = cloud > files.length;
    const changed = !expanded || local !== cloud || (!truncated && localFp !== fingerprintFiles(files));
    return {
      cid,
      changed,
      local,
      cloud,
      expanded,
      truncated,
      checkedAt: Date.now(),
    };
  }

  add('GET', /^\/api\/index\/watch$/, async (req, res, url) => {
    const cid = String(url.searchParams.get('cid') || '0');
    // 没有本地索引时列表本来就走云端，这里直接跳过（一次请求都不发）。
    if (!index.ready) {
      sendJson(res, 200, { cid, changed: false, skipped: true, checkedAt: Date.now() });
      return;
    }
    const now = Date.now();
    const hit = watchCache.get(cid);
    if (hit && now - hit.at < WATCH_TTL_MS) {
      sendJson(res, 200, { ...(await hit.promise), cached: true });
      return;
    }
    const promise = computeWatch(cid);
    watchCache.set(cid, { at: now, promise });
    // 失败不缓存：下一轮重新试；这个 catch 也顺手避免 unhandled rejection。
    promise.catch(() => {
      const current = watchCache.get(cid);
      if (current && current.promise === promise) watchCache.delete(cid);
    });
    if (watchCache.size > 50) {
      for (const key of watchCache.keys()) {
        if (watchCache.size <= 50) break;
        if (key !== cid) watchCache.delete(key);
      }
    }
    sendJson(res, 200, await promise);
  });

  /** 搜索：本地索引就绪时即时返回，否则回源 115 搜索。 */
  add('GET', /^\/api\/index\/search$/, async (req, res, url) => {
    const q = (url.searchParams.get('q') || '').trim();
    const limit = Number(url.searchParams.get('limit') || 200);
    const kind = url.searchParams.get('kind') || '';
    if (!q) {
      sendJson(res, 200, { source: 'index', total: 0, files: [] });
      return;
    }
    if (index.ready) {
      const nodes = index.search(q, { limit, kind });
      sendJson(res, 200, {
        source: 'index',
        total: nodes.length,
        files: nodes.map((n) => {
          const view = index.toFileView(n);
          view.path = index.pathOf(n.pid);
          return view;
        }),
      });
      return;
    }
    const result = await getApi().search(q, { limit });
    sendJson(res, 200, { ...result, source: 'live' });
  });

  add('GET', /^\/api\/index\/path$/, async (req, res, url) => {
    const cid = url.searchParams.get('cid') || '0';
    sendJson(res, 200, { path: index.pathOf(cid) });
  });

  // ------------------------------------------------------------------ files

  add('GET', /^\/api\/files$/, async (req, res, url) => {
    const cid = url.searchParams.get('cid') || '0';
    const page = await getApi().listDir(cid, {
      offset: Number(url.searchParams.get('offset') || 0),
      limit: Number(url.searchParams.get('limit') || 100),
      order: url.searchParams.get('order') || undefined,
      asc: url.searchParams.get('asc') === '1',
    });
    sendJson(res, 200, page);
  });

  add('GET', /^\/api\/dir\/([^/]+)$/, async (req, res, _url, m) => {
    sendJson(res, 200, await getApi().getDirInfo(m[1]));
  });

  add('GET', /^\/api\/file\/([^/]+)$/, async (req, res, _url, m) => {
    sendJson(res, 200, { files: await getApi().getFileInfo(m[1]) });
  });

  add('GET', /^\/api\/search$/, async (req, res, url) => {
    const q = url.searchParams.get('q') || '';
    if (!q.trim()) {
      sendJson(res, 200, { total: 0, files: [] });
      return;
    }
    sendJson(res, 200, await getApi().search(q, { limit: Number(url.searchParams.get('limit') || 100) }));
  });

  add('POST', /^\/api\/mkdir$/, async (req, res) => {
    const { pid = '0', name } = await readJson(req);
    if (!name) throw Object.assign(new Error('缺少名称'), { status: 400 });
    const created = await getApi().mkdir(String(pid), String(name));
    // 本地索引直接插入，省一次目录回源。
    if (created.id) index.insertDir({ id: created.id, name: created.name || String(name), pid: String(pid) });
    broadcastFiles({ action: 'mkdir', cids: [pid], ids: [created.id] });
    sendJson(res, 200, created);
  });

  add('POST', /^\/api\/rename$/, async (req, res) => {
    const { id, name } = await readJson(req);
    if (!id || !name) throw Object.assign(new Error('参数不完整'), { status: 400 });
    const pid = parentOf(id);
    await getApi().rename(String(id), String(name));
    index.renameNode(id, name);
    broadcastFiles({ action: 'rename', cids: [pid], ids: [id] });
    sendJson(res, 200, { ok: true });
  });

  add('POST', /^\/api\/remove$/, async (req, res) => {
    const { ids } = await readJson(req);
    const list = idList(ids);
    if (!list.length) throw Object.assign(new Error('没有要删除的文件'), { status: 400 });
    const pids = list.map(parentOf).filter(Boolean);
    await getApi().remove(list);
    index.removeNodes(list);
    broadcastFiles({ action: 'remove', cids: pids, ids: list });
    sendJson(res, 200, { ok: true, count: list.length });
  });

  add('POST', /^\/api\/move$/, async (req, res) => {
    const { ids, pid } = await readJson(req);
    const list = idList(ids);
    const pids = list.map(parentOf).filter(Boolean);
    await getApi().move(list, String(pid ?? '0'));
    index.moveNodes(list, String(pid ?? '0'));
    broadcastFiles({ action: 'move', cids: [...pids, String(pid ?? '0')], ids: list });
    sendJson(res, 200, { ok: true });
  });

  add('POST', /^\/api\/copy$/, async (req, res) => {
    const { ids, pid } = await readJson(req);
    const list = idList(ids);
    const target = String(pid ?? '0');
    await getApi().copy(list, target);
    // 复制接口不返回新文件 id：刷新目标目录后把整层的变化推给页面。
    index
      .refreshDir(target)
      .catch(() => {})
      .finally(() => broadcastFiles({ action: 'copy', cids: [target], ids: [] }));
    sendJson(res, 200, { ok: true });
  });

  add('POST', /^\/api\/star$/, async (req, res) => {
    const { id, star } = await readJson(req);
    await getApi().setStar(String(id), Boolean(star));
    sendJson(res, 200, { ok: true });
  });

  // --------------------------------------------------------------- download

  async function resolveDownload(pickCode) {
    return getApi().downloadUrl(pickCode);
  }

  /** 把直链直接回给浏览器（302）或经 NAS 代理（受下载并发闸保护）。 */
  async function sendDownload(req, res, url, info) {
    if (!info || !info.url) throw Object.assign(new Error('取不到下载地址'), { status: 502 });
    // 默认走 NAS 代理：115 直链会校验签发时的 UA/Cookie，浏览器直接 302 过去
    // 经常拿到 403（用户看到的就是“下载不了”）。需要直链时加 ?direct=1。
    if (url.searchParams.get('direct') !== '1') {
      await downloadSlots.run(() =>
        proxyStream(req, res, info.url, { fileName: info.fileName, cookie: info.cookie || getApi().cookieHeader, ua: info.ua })
      );
      return;
    }
    res.writeHead(302, {
      Location: info.url,
      'Content-Disposition': contentDisposition(info.fileName || 'download', false),
      'Cache-Control': 'no-store',
    });
    res.end();
  }

  /**
   * 按文件 id 下载：本地索引不保存 pickCode，索引里的条目走这里按需换链。
   * 换链本身受风控限流，且 get_file_info 有 15s 缓存，连点不会重复打接口。
   */
  add('GET', /^\/api\/download\/id\/([^/]+)$/, async (req, res, url, m) => {
    let fileId = m[1];
    try {
      fileId = decodeURIComponent(fileId);
    } catch {
      /* 非法转义就按原样用 */
    }
    if (!fileId || fileId === '0') {
      throw Object.assign(new Error('缺少文件 id（文件夹不能直接下载，请进入文件夹选择文件）'), { status: 400 });
    }
    const files = await getApi().getFileInfo(fileId);
    const file = (files || []).find((f) => String(f.id) === String(fileId)) || (files || [])[0];
    if (!file) throw Object.assign(new Error('文件不存在或已删除'), { status: 404 });
    if (file.isDir) throw Object.assign(new Error('文件夹不能直接下载，请进入文件夹选择文件'), { status: 400 });
    if (!file.pickCode) throw Object.assign(new Error('该文件缺少下载码，请刷新目录后重试'), { status: 409 });
    const info = await resolveDownload(file.pickCode);
    // 换链响应里的文件名可能是转义过的旧名，优先用刚查到的最新文件名。
    await sendDownload(req, res, url, { ...info, fileName: file.name || info.fileName });
  });

  add('GET', /^\/api\/download\/([^/]+)$/, async (req, res, url, m) => {
    await sendDownload(req, res, url, await resolveDownload(m[1]));
  });

  // ------------------------------------------------------ NAS 下载（落盘）

  /**
   * 把「下载文件夹」展开成文件清单。
   *
   * 索引里已经列举过的目录直接读本地（一次接口都不发）；没列举过的目录回源
   * 翻页列一次，并且顺手不写索引（下载不该改索引，索引有自己的扫描/刷新逻辑）。
   * 返回 [{ id, name, size, pickCode, rel: ['子目录', ...] }]。
   */
  /**
   * 计算 dirId 相对于 cwd 的子路径（只用于「保留网盘原结构」）。
   * 返回 null 表示两者没有祖孙关系，调用方应按平铺处理。
   */
  function relBelow(cwd, dirId) {
    if (!index || !index.ready || !cwd || !dirId) return null;
    try {
      const from = index.pathOf(String(cwd)) || [];
      const to = index.pathOf(String(dirId)) || [];
      if (from.length > to.length) return null;
      for (let i = 0; i < from.length; i += 1) {
        if (String(from[i].id) !== String(to[i].id)) return null;
      }
      // 目录名里可能有 `/`、`:` 之类字符，落盘前先清洗成安全名字。
      return to.slice(from.length).map((n) => String(n.name || n.id).replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_"));
    } catch {
      return null;
    }
  }

  async function collectFolderFiles(cid, { maxFiles = 500, maxDirs = 2000 } = {}) {
    const out = [];
    const visited = new Set();
    let dirs = 0;

    const listChildren = async (id) => {
      const known = index && index.ready && index.isExpanded(id);
      if (known) {
        const nodes = index.childrenOf(id, { offset: 0, limit: 200000, order: 'user_ptime', asc: false });
        if (nodes.length) return nodes.map((n) => ({ id: n.id, name: n.name, size: n.size, isDir: n.isDir, pickCode: '' }));
      }
      const files = [];
      let offset = 0;
      for (;;) {
        const page = await getApi().listDir(id, { offset, limit: 1150 });
        files.push(...(page.files || []));
        offset += (page.files || []).length;
        if (!page.files || page.files.length === 0) break;
        if (page.total && offset >= page.total) break;
        if (offset >= 200000) break;
      }
      return files;
    };

    const walk = async (id, rel) => {
      if (dirs >= maxDirs) return;
      if (visited.has(id)) return; // 防御异常数据里的环
      visited.add(id);
      dirs += 1;
      const children = await listChildren(id);
      for (const child of children) {
        if (out.length >= maxFiles) return;
        if (child.isDir) {
          await walk(String(child.id), rel.concat(String(child.name || child.id)));
          if (out.length >= maxFiles) return;
          continue;
        }
        out.push({
          id: String(child.id),
          name: String(child.name || ''),
          size: Number(child.size) || 0,
          pickCode: String(child.pickCode || ''),
          rel,
        });
      }
    };

    await walk(String(cid), []);
    return { files: out, truncated: out.length >= maxFiles };
  }

  /**
   * NAS 端下载：把文件真正下载到 NAS 的目录里（可断点续传、可看进度）。
   * 和上面的 /api/download/* 不同，这条链路不把文件流给浏览器。
   *
   * 传文件夹 id 时自动展开：每个文件落在「所选目录/文件夹名/相对子目录」下，
   * 目录结构保持和网盘一致。
   */
  add('POST', /^\/api\/nas\/download$/, async (req, res) => {
    const body = await readJson(req);
    if (!downloads) throw Object.assign(new Error('下载管理器未启用'), { status: 500 });
    if (!getApi().loggedIn) throw Object.assign(new Error('请先登录'), { code: 401, needLogin: true });

    const fileId = body.id ? String(body.id) : '';
    let isFolder = Boolean(fileId && index && index.node(fileId) && index.node(fileId).isDir);
    if (fileId && !isFolder && !body.pickCode) {
      // 索引里没有这个节点（云端列表、或索引未建）：直接问 115 这个 id 是不是目录。
      try {
        const info = await getApi().getFileInfo(fileId);
        const hit = (info || []).find((f) => String(f.id) === fileId) || (info || [])[0];
        if (hit && hit.isDir) isFolder = true;
      } catch {
        /* 查不到就按文件处理，走原来的错误提示 */
      }
    }
    const cwd = String(body.cwd || '').trim();

    if (!isFolder) {
      let fileDir = String(body.dir || '').trim();
      // 批量下载时按网盘原结构落盘：从当前目录到文件所在目录的那几层都保留下来，
      // 这样不同子目录里的同名文件不会互相覆盖，也不会把目录拍平。
      if (body.keepPath && fileDir && cwd) {
        const node = index && index.ready ? index.node(fileId) : null;
        const rel = node ? relBelow(cwd, node.pid) : null;
        if (rel && rel.length) fileDir = path.join(fileDir, ...rel);
      }
      const task = await downloads.add({
        pickCode: body.pickCode ? String(body.pickCode) : '',
        fileId,
        name: body.name ? String(body.name) : '',
        total: Number(body.size) || 0,
        dir: fileDir,
      });
      return sendJson(res, 200, { ok: true, task, status: downloads.status() });
    }

    // 文件夹：展开成文件清单，逐个入队。
    const baseDir = String(body.dir || '').trim() || downloads.status().dir;
    if (!baseDir) throw Object.assign(new Error('未配置下载目录'), { status: 500 });
    const folderName = String(body.name || '').trim() || String(index.node(fileId).name || fileId);
    const { files, truncated } = await collectFolderFiles(fileId);
    if (!files.length) {
      throw Object.assign(new Error('这个文件夹里没有可下载的文件'), { status: 400, code: 'EMPTY_FOLDER' });
    }

    // 文件夹本身也按「相对当前目录」的路径落盘：在根目录下载「电影」得到 电影/…，
    // 在「电影」里下载「2024」得到 2024/…，与网盘里看到的结构一致。
    const folderRel = relBelow(cwd, fileId);
    const rootSegs = folderRel && folderRel.length ? folderRel : [folderName.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")];
    const root = path.join(baseDir, ...rootSegs);
    let added = 0;
    for (const file of files) {
      try {
        await downloads.add({
          pickCode: file.pickCode,
          fileId: file.id,
          name: file.name,
          total: file.size,
          dir: file.rel.length ? path.join(root, ...file.rel) : root,
        });
        added += 1;
      } catch (err) {
        // 单个文件失败（例如已被删除）不该让整个文件夹失败
        if (added === 0) throw err;
      }
    }

    sendJson(res, 200, {
      ok: true,
      folder: folderName,
      added,
      truncated,
      dir: root,
      status: downloads.status(),
    });
  });

  // ------------------------------------------------------------- 垃圾清理
  // 规则与指纹都放在 store 的 junkRules 里：{ rules, signature, scannedAt }
  function junkSaved() {
    const stored = store.get('junkRules') || {};
    return {
      rules: Array.isArray(stored.rules) && stored.rules.length ? junk.normalizeRules(stored.rules) : junk.defaultRules(),
      signature: typeof stored.signature === 'string' ? stored.signature : '',
      scannedAt: Number(stored.scannedAt) || 0,
    };
  }

  add('GET', /^\/api\/junk\/rules$/, async (req, res) => {
    const saved = junkSaved();
    sendJson(res, 200, {
      rules: saved.rules,
      signature: junk.rulesSignature(saved.rules),
      scannedSignature: saved.signature,
      scannedAt: saved.scannedAt,
      indexed: index.status(),
    });
  });

  // 恢复内置规则：只返回默认值，前端拿到后仍走 POST /api/junk/rules 保存，
  // 这样「恢复」和「编辑」是同一条写路径，持久化逻辑只有一份。
  add('GET', /^\/api\/junk\/rules\/defaults$/, async (req, res) => {
    const rules = junk.defaultRules();
    sendJson(res, 200, { rules, signature: junk.rulesSignature(rules) });
  });

  // 保存整份规则（前端编辑后点确定就整体覆盖，逻辑简单、不会残留旧规则）
  add('POST', /^\/api\/junk\/rules$/, async (req, res) => {
    const body = await readJson(req);
    if (!Array.isArray(body.rules)) {
      throw Object.assign(new Error('rules 必须是数组'), { status: 400, code: 'BAD_RULES' });
    }
    const rules = junk.normalizeRules(body.rules);
    if (!rules.length) {
      throw Object.assign(new Error('至少要保留一条规则，否则没法扫描'), { status: 400, code: 'EMPTY_RULES' });
    }
    const saved = junkSaved();
    // 规则变了就清掉旧的扫描时间：界面据此提示“需要重新扫描”
    await store.set({
      junkRules: { rules, signature: saved.signature, scannedAt: saved.scannedAt },
    });
    await store.save();
    sendJson(res, 200, { ok: true, rules, signature: junk.rulesSignature(rules) });
  });

  add('POST', /^\/api\/junk\/scan$/, async (req, res) => {
    const body = await readJson(req);
    if (!index.ready) {
      throw Object.assign(new Error('本地索引还没建立，先到「设置 → 本地索引」点「建立索引」'), {
        status: 409,
        code: 'INDEX_NOT_READY',
      });
    }
    const saved = junkSaved();
    // 允许带着规则扫描（编辑器里刚改完还没保存也能试），扫描一并保存
    const rules = Array.isArray(body.rules) && body.rules.length ? junk.normalizeRules(body.rules) : saved.rules;
    const cids = Array.isArray(body.cids) ? body.cids.map(String).filter(Boolean).slice(0, 50) : [];
    const limit = body.limit;

    const files = index.collectFiles({ cids: cids.length ? cids : undefined });
    const result = junk.findCandidates(files, { rules, limit });
    const signature = junk.rulesSignature(rules);
    const scannedAt = Date.now();

    await store.set({ junkRules: { rules, signature, scannedAt } });
    await store.save();

    sendJson(res, 200, {
      scope: cids.length ? 'folders' : 'all',
      cids,
      candidates: result.candidates,
      total: result.total,
      byRule: result.byRule,
      truncated: result.truncated,
      wastedBytes: result.wastedBytes,
      scannedFiles: files.length,
      signature,
      scannedAt,
    });
  });

  add('POST', /^\/api\/junk\/delete$/, async (req, res) => {
    const body = await readJson(req);
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).filter(Boolean).slice(0, 2000);
    if (!ids.length) {
      throw Object.assign(new Error('没有选择要清理的文件'), { status: 400, code: 'EMPTY_SELECTION' });
    }

    const api = getApi();
    // 先记住每个文件所在的目录：索引删除后就查不到父目录了（页面要靠它判断刷新哪层）。
    const pids = ids.map(parentOf).filter(Boolean);
    const deleted = [];
    const failed = [];
    // 115 的删除接口一次可以带多个 fid；按 100 一批，便于定位是哪个失败
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      try {
        await api.remove(chunk);
        deleted.push(...chunk);
      } catch (err) {
        for (const id of chunk) failed.push({ id, error: err.message });
      }
    }

    if (deleted.length) {
      index.removeNodes(deleted);
      index.scheduleSave(200);
      broadcastFiles({ action: 'remove', cids: pids, ids: deleted });
    }

    sendJson(res, 200, {
      ok: failed.length === 0,
      deleted: deleted.length,
      failed,
      message: failed.length
        ? `清理 ${deleted.length} 个，失败 ${failed.length} 个`
        : `已把 ${deleted.length} 个文件移入回收站`,
    });
  });

  add('GET', /^\/api\/nas\/downloads$/, async (req, res) => {
    sendJson(res, 200, { tasks: downloads.list(), status: downloads.status(), transfer: transfer ? transfer.snapshot() : null });
  });

  /**
   * 整理缓存：把「已完成但临时文件还在缓存目录」的任务补搬到下载目录。
   * 正常流程下每个任务下载完就立即搬走，这里只是兜底（升级前留下的、手动挪过文件的）。
   */
  add('POST', /^\/api\/nas\/downloads\/reconcile$/, async (req, res) => {
    const result = await downloads.reconcile();
    sendJson(res, 200, { ok: true, ...result, tasks: downloads.list(), status: downloads.status() });
  });

  /**
   * 下载诊断：换一次直链，再对直链发一个 1KB 的 Range 请求。
   * 用来区分「换链失败（登录态/风控）」和「CDN 拒绝（链接过期/UA 不匹配）」。
   */
  add('GET', /^\/api\/debug\/download\/([^/]+)$/, async (req, res, params) => {
    const pickCode = decodeURIComponent(params[0] || '');
    if (!pickCode) throw Object.assign(new Error('缺少 pickCode'), { status: 400 });
    if (!getApi().loggedIn) throw Object.assign(new Error('请先登录'), { code: 401, needLogin: true });
    const result = await getApi().probeDownload(pickCode);
    sendJson(res, 200, { ok: result.linkOk && result.status >= 200 && result.status < 400, ...result });
  });

  add('GET', /^\/api\/nas\/settings$/, async (req, res) => {
    sendJson(res, 200, {
      ...downloads.status(),
      defaultDir: config.downloadDir || '',
      // 前端据此决定用飞牛自带的目录选择器，还是退回到内置目录浏览。
      hostPicker: Boolean(fnos && fnos.available && fnos.available()),
    });
  });

  add('POST', /^\/api\/nas\/settings$/, async (req, res) => {
    const body = await readJson(req).catch(() => ({}));
    const patch = {};
    if (body.dir !== undefined) patch.dir = String(body.dir || '').trim();
    if (body.cacheDir !== undefined) patch.cacheDir = String(body.cacheDir || '').trim();
    // concurrency 已统一到「下载与转存 → 同时下载数」（limits.downloadConcurrency），
    // 这里的旧字段忽略，避免两处设置打架导致任务排队。
    if (body.nightStart !== undefined) patch.nightStart = String(body.nightStart || '').trim();
    if (body.segments !== undefined) patch.segments = Number(body.segments);
    if (body.segmentMinMB !== undefined) patch.segmentMinMB = Number(body.segmentMinMB);
    // 全局连接预算：同时下载 N 个任务时每个任务分到 floor(预算/N) 条连接。
    if (body.connBudget !== undefined) patch.connBudget = Number(body.connBudget);
    // 多账号并行：主账号与辅助账号各有这份文件的记录时，两边同时下不同分段。
    if (body.multiSource !== undefined) patch.multiSource = Boolean(body.multiSource);
    const settings = await applyDownloads(patch, { persist: true });
    sendJson(res, 200, { ok: true, ...settings, status: downloads.status() });
  });

  /**
   * 用户在飞牛自带的目录选择器里选了目录之后，把结果交给后端校验并记住。
   *
   * 选择器（JS SDK pickUserFile）已经完成系统级授权，但目录路径是前端传回来的，
   * 所以这里再用后端开放接口 trim.file.getUserAccessibleFolders 复核一次：
   * 只有确实出现在「当前用户授权目录」里的路径才允许作为下载目标。
   */
  add('POST', /^\/api\/nas\/grant$/, async (req, res) => {
    const body = await readJson(req);
    const target = String(body.path || '').trim();
    if (!target) throw Object.assign(new Error('缺少目录路径'), { status: 400 });
    if (!path.isAbsolute(target)) {
      throw Object.assign(new Error('目录必须是绝对路径'), { status: 400 });
    }
    if (!fnos || !fnos.available()) {
      throw Object.assign(new Error('飞牛系统接口不可用，无法授权目录'), {
        status: 503,
        code: 'SYSTEM_API_UNAVAILABLE',
      });
    }
    // 统一网关会注入当前登录用户，按这个 uid 校验授权关系。
    const uid = Number(req.headers['x-trim-userid'] || 0);
    const authorized = await fnos.getUserAccessibleFolders(uid);
    if (!fnos.isInside(authorized, target)) {
      throw Object.assign(new Error('该目录未获得授权，请在应用内重新选择'), {
        status: 403,
        code: 'NOT_AUTHORIZED',
      });
    }
    const dir = await addGrantedDownloadDir(target);
    sendJson(res, 200, { ok: true, dir, granted: grantedDownloadDirs() });
  });

  /** 浏览 NAS 目录：下载前选保存位置用（只看目录）。 */
  add('GET', /^\/api\/nas\/dirs$/, async (req, res, url) => {
    const target = url.searchParams.get('path') || downloads.status().dir || '';
    const listing = await downloads.listDirs(target);
    sendJson(res, 200, { ...listing, defaultDir: downloads.status().dir });
  });

  /** 在选择器里新建子目录。 */
  add('POST', /^\/api\/nas\/dirs$/, async (req, res) => {
    const body = await readJson(req).catch(() => ({}));
    const created = await downloads.createDir(String(body.parent || ''), String(body.name || ''));
    sendJson(res, 200, { ok: true, ...created });
  });

  // ------------------------------------------------------------ NAS 本机上传
  // 浏览授权目录内的 NAS 文件（内置选择器与系统选择器失败时的兜底）。
  add('GET', /^\/api\/nas\/files$/, async (req, res, url) => {
    const target = url.searchParams.get('path') || '';
    sendJson(res, 200, await nasUpload.browse(target));
  });

  // 选择 NAS 文件上传到指定网盘目录：立即返回任务，前端轮询进度。
  add('POST', /^\/api\/upload\/nas$/, async (req, res) => {
    const body = await readJson(req);
    const dirId = validateTargetDir(body.dirId);
    const jobs = await nasUpload.createJobs({ paths: body.paths, dirId });
    sendJson(res, 200, { ok: true, jobs });
  });

  add('GET', /^\/api\/upload\/nas\/([^/]+)$/, async (req, res, url, m) => {
    const job = nasUpload.getJob(m[1]);
    if (!job) throw Object.assign(new Error('上传任务不存在'), { status: 404, code: 'UPLOAD_JOB_NOT_FOUND' });
    sendJson(res, 200, job);
  });

  add('POST', /^\/api\/nas\/downloads\/clear$/, async (req, res) => {
    const removed = downloads.clearFinished();
    sendJson(res, 200, { ok: true, removed, status: downloads.status() });
  });

  add('POST', /^\/api\/nas\/downloads\/([^/]+)\/(cancel|retry)$/, async (req, res, url, m) => {
    const id = m[1];
    const action = m[2];
    const task = action === 'cancel' ? await downloads.cancel(id) : downloads.retry(id);
    if (!task) throw Object.assign(new Error('任务不存在'), { status: 404 });
    sendJson(res, 200, { ok: true, task, status: downloads.status() });
  });

  add('DELETE', /^\/api\/nas\/downloads\/([^/]+)$/, async (req, res, url, m) => {
    const removed = await downloads.remove(m[1], { file: url.searchParams.get('file') === '1' });
    sendJson(res, 200, { ok: true, removed, status: downloads.status() });
  });

  // ---------------------------------------------------------------- 存储空间
  add('GET', /^\/api\/storage$/, async (req, res) => {
    const st = downloads.status();
    const prefs = store.get('storage') || {};
    sendJson(res, 200, {
      dataDir: config.dataDir,
      indexDir: index.dir,
      indexFile: index.file,
      cacheDir: st.cacheDir || '',
      downloadDir: st.dir || '',
      prefs,
      volumes: await listVolumes(),
      movable: process.platform !== 'win32',
    });
  });

  add('POST', /^\/api\/storage\/move$/, async (req, res) => {
    const body = await readJson(req);
    const what = body.what === 'cache' ? 'cache' : 'index';
    const moved = await moveStorage(what, body.path);
    sendJson(res, 200, {
      ...moved,
      storage: { indexDir: index.dir, cacheDir: downloads.status().cacheDir || '' },
    });
  });

  // ---------------------------------------------------------------- offline

  add('GET', /^\/api\/offline$/, async (req, res, url) => {
    sendJson(res, 200, await getApi().listOffline(Number(url.searchParams.get('page') || 1)));
  });

  add('POST', /^\/api\/offline$/, async (req, res) => {
    const { urls, dirId = '0' } = await readJson(req);
    const targetDir = validateTargetDir(dirId);
    const list = (Array.isArray(urls) ? urls : String(urls || '').split('\n'))
      .map((u) => String(u).trim())
      .filter(Boolean);
    if (!list.length) throw Object.assign(new Error('没有有效的链接'), { status: 400 });
    sendJson(res, 200, { tasks: await getApi().addOfflineUrls(list, targetDir) });
  });

  add('POST', /^\/api\/offline\/delete$/, async (req, res) => {
    const { hashes, delFiles } = await readJson(req);
    await getApi().deleteOffline(idList(hashes), Boolean(delFiles));
    sendJson(res, 200, { ok: true });
  });

  add('POST', /^\/api\/offline\/clear$/, async (req, res) => {
    const { flag = 0 } = await readJson(req);
    await getApi().clearOffline(Number(flag));
    sendJson(res, 200, { ok: true });
  });

  // ------------------------------------------------------------------ share

  add('GET', /^\/api\/share$/, async (req, res, url) => {
    const code = url.searchParams.get('code') || '';
    const password = url.searchParams.get('password') || '';
    if (!code) throw Object.assign(new Error('缺少分享码'), { status: 400 });
    sendJson(res, 200, await getApi().shareSnap({ shareCode: code, receiveCode: password, cid: url.searchParams.get('cid') || '' }));
  });

  add('GET', /^\/api\/share\/download$/, async (req, res, url) => {
    const info = await getApi().shareDownloadUrl({
      shareCode: url.searchParams.get('code') || '',
      receiveCode: url.searchParams.get('password') || '',
      fileId: url.searchParams.get('fileId') || '',
    });
    if (url.searchParams.get('proxy') === '1') {
      await downloadSlots.run(() =>
        proxyStream(req, res, info.url, { fileName: info.fileName, cookie: info.cookie || getApi().cookieHeader, ua: info.ua })
      );
      return;
    }
    res.writeHead(302, { Location: info.url, 'Cache-Control': 'no-store' });
    res.end();
  });

  // ----------------------------------------------------------------- upload

  add('PUT', /^\/api\/upload$/, async (req, res, url) => {
    const name = url.searchParams.get('name') || 'unnamed';
    const dirId = url.searchParams.get('dirId') || '0';
    const declared = Number(req.headers['content-length'] || 0);
    if (declared && declared > MAX_UPLOAD_BYTES) {
      throw Object.assign(new Error('文件超过单次上传上限'), { status: 413, code: 'UPLOAD_TOO_LARGE' });
    }
    const tmpDir = config.tmpDir;
    await fsp.mkdir(tmpDir, { recursive: true });
    const tmpPath = path.join(tmpDir, `upload-${crypto.randomBytes(8).toString('hex')}`);
    // 先把并发槽拿到手再读 body：否则 20 个文件同时上传时，磁盘/带宽早已被写满，
    // 限流只保护了后面的 115 调用，起不到保护作用。
    const release = await uploadSlots.acquire();
    try {
      let received = 0;
      const limiter = new Transform({
        transform(chunk, _enc, cb) {
          received += chunk.length;
          if (received > MAX_UPLOAD_BYTES) {
            cb(Object.assign(new Error('文件超过单次上传上限'), { status: 413, code: 'UPLOAD_TOO_LARGE' }));
            return;
          }
          cb(null, chunk);
        },
      });
      await pipeline(req, limiter, fs.createWriteStream(tmpPath));
      const stat = await fsp.stat(tmpPath);
      if (!stat.size) throw Object.assign(new Error('空文件'), { status: 400 });
      const result = await getUploader().uploadFile({ path: tmpPath, dirId, name });
      // 上传返回的是 pickCode 不是 cid，无法本地拼节点；让索引增量刷新该目录。
      // 刷新完再推事件：页面收到时本地索引里已经有这个文件了，读到的是完整列表。
      index
        .refreshDir(String(dirId))
        .catch(() => {})
        .finally(() => broadcastFiles({ action: 'upload', cids: [dirId], ids: [result && result.fileId].filter(Boolean) }));
      sendJson(res, 200, { ok: true, ...result });
    } finally {
      release();
      fsp.unlink(tmpPath).catch(() => {});
    }
  });

  /** Browser preview of a remote thumbnail (avoids mixed-content/CORS issues). */
  add('GET', /^\/api\/thumb$/, async (req, res, url) => {
    const target = url.searchParams.get('u') || '';
    // 只代理 115 的图片域名，避免这个接口被当成任意地址的出口（SSRF）。
    let host = '';
    try {
      host = new URL(target).hostname;
    } catch {
      host = '';
    }
    if (!/^https?:\/\//i.test(target) || !isTrustedHost(host)) {
      throw Object.assign(new Error('bad url'), { status: 400 });
    }
    // 缩略图 CDN 会校验 Referer（115PRO 也是带 referer 拉的），顺手带上 115 的 UA。
    let upstream;
    try {
      upstream = await thumbSlots.run(() =>
        request(target, {
          parseJson: false,
          timeout: 15000,
          headers: {
            Referer: 'https://115.com/',
            'User-Agent': 'Mozilla/5.0 115Browser/27.0.5.7',
            Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          },
        }),
      );
    } catch (err) {
      // 单张缩略图失败不该让页面报错：回 502，前端 onerror 会回退成图标。
      throw Object.assign(new Error(`thumb failed: ${err.message}`), { status: 502 });
    }
    if (!upstream.raw || !upstream.raw.length) {
      throw Object.assign(new Error('thumb empty'), { status: 502 });
    }
    res.writeHead(200, {
      'Content-Type': upstream.headers['content-type'] || 'image/jpeg',
      'Content-Length': upstream.raw.length,
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(upstream.raw);
  });

  // ------------------------------------------------------------ STRM 媒体库

  // 播放时同时换链的并发：115 CDN 对同一出口的并发拉流敏感，压一下更稳。
  const strmSlots = new Semaphore((config.strm && config.strm.concurrency) || 3);

  /**
   * 默认播放地址：用请求里的主机名 + fnOS 安装端口。
   * 这样用户什么都不填，strm 里写的就是 http://<本机IP>:<安装端口>/p/<文件id>?sig=...
   * （即使当前是从网关地址 /app/115drive 打开的也一样，播放器直连应用端口更省事。）
   */
  function playBaseFromRequest(req) {
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
    if (!host) return '';
    const hostname = host.replace(/:\d+$/, '');
    if (!hostname) return '';
    return `http://${hostname}:${currentPlayPort()}`;
  }

  /** 请求自己的对外地址：生成 strm 时如果没配 access 地址，就用它兜底。 */
  function requestBaseUrl(req) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
    const prefix = config.prefix || '';
    return host ? `${proto}://${host}${prefix}` : '';
  }

  function publicStrmSettings() {
    const s = config.strm || {};
    const cids = Array.isArray(s.cids) ? s.cids.map(String).filter(Boolean) : [];
    const folders = cids.map((cid) => {
      const node = index && typeof index.node === 'function' ? index.node(cid) : null;
      const pathParts = index && typeof index.pathOf === 'function'
        ? index.pathOf(cid).filter((p) => p && String(p.id) !== '0').map((p) => p.name)
        : [];
      return {
        cid,
        name: (node && node.name) || cid,
        path: Array.isArray(pathParts) ? pathParts.join('/') : '',
      };
    });
    return {
      dir: s.dir || '',
      baseUrl: s.baseUrl || '',
      // 2.3.0：端口由 fnOS 安装向导决定，页面只读展示，不再让用户填 8099。
      port: Number(config.port) || 8099,
      migrationRequired: Boolean(s.migration && s.migration.required),
      mode: ['auto', 'redirect', 'proxy'].includes(s.mode) ? s.mode : 'auto',
      concurrency: Number(s.concurrency) || 3,
      minSizeMB: Number(s.minSizeMB) || 0,
      extensions: Array.isArray(s.extensions) ? s.extensions : [],
      excludes: Array.isArray(s.excludes) ? s.excludes : [],
      probeEnabled: s.probeEnabled !== false,
      probeTimeoutMs: Number(s.probeTimeoutMs) || 4000,
      linkCacheSeconds: Number(s.linkCacheSeconds) || 120,
      allowServerUaFallback: s.allowServerUaFallback !== false,
      hasSecret: Boolean(s.secret),
      // 2.5.0：仅增加「选择文件夹」能力；cids 为空表示全部已索引视频（沿用原有生成逻辑）。
      cids,
      folders,
      scope: cids.length ? 'folders' : 'all',
    };
  }

  /** 当前已保存范围是否能安全解析（空范围/未展开/索引扫描中都会返回错误）。 */
  function currentStrmScopeCheck() {
    const cids = Array.isArray(config.strm && config.strm.cids) ? config.strm.cids : [];
    if (index && typeof index.resolveScope === 'function') return index.resolveScope(cids);
    return { ok: true };
  }

  function strmScopeRouteError(resolved) {
    const raw = (resolved && resolved.code) || 'SCOPE_UNRESOLVED';
    const code = raw === 'SCOPE_INVALID'
      ? 'STRM_SCOPE_INVALID'
      : raw === 'SCOPE_UNEXPANDED'
        ? 'STRM_SCOPE_UNEXPANDED'
        : raw === 'INDEX_NOT_READY'
          ? 'INDEX_NOT_READY'
          : 'STRM_SCOPE_UNRESOLVED';
    const status = raw === 'SCOPE_INVALID' ? 400 : 409;
    return Object.assign(new Error((resolved && resolved.message) || 'STRM 生成范围不可用，请先更新索引后重试'), { status, code });
  }

  /** 生成/预览/重建前校验范围；失败时抛 4xx，不进入删除或重置流程。 */
  function assertStrmScope() {
    const check = currentStrmScopeCheck();
    if (!check.ok) throw strmScopeRouteError(check);
    return check;
  }

  function playerBaseForPort(req, port) {
    const base = playBaseFromRequest(req);
    if (!base) return '';
    try {
      const url = new URL(base);
      url.port = String(port);
      return url.origin;
    } catch {
      return '';
    }
  }

  function publicMediaProxySettings(req) {
    const item = (config.mediaProxy && config.mediaProxy.emby) || {};
    const mainPort = Number(config.port) || 8099;
    return {
      emby: {
        enabled: Boolean(item.enabled),
        upstream: item.upstream || '',
        // 只读：端口永远等于 fnOS 安装时选择的端口，应用内不能改。
        port: mainPort,
        playerUrl: playerBaseForPort(req, mainPort),
      },
      mainPort,
      port: mainPort,
      available: config.tcpMode !== 'off',
      tcpMode: config.tcpMode,
      // 旧字段保留，避免旧页面/脚本读取时崩。
      enabled: Boolean(item.enabled),
      type: 'emby',
      upstream: item.upstream || '',
    };
  }

  function mediaProxyStatus() {
    if (ctx.mediaProxy && typeof ctx.mediaProxy.status === 'function') {
      const status = ctx.mediaProxy.status();
      return {
        ...status,
        errors: { emby: (status.errors && status.errors.emby) || '' },
        mainPort: Number(config.port) || 8099,
      };
    }
    return { listening: [], errors: { emby: '' }, mainPort: Number(config.port) || 8099 };
  }

  add('GET', /^\/api\/media-proxy\/settings$/, async (req, res) => {
    sendJson(res, 200, {
      ...publicMediaProxySettings(req),
      playerUrl: playBaseFromRequest(req) || '',
      status: mediaProxyStatus(),
    });
  });

  add('POST', /^\/api\/media-proxy\/settings$/, async (req, res) => {
    const body = await readJson(req);
    // 2.3.0：只接受 Emby/Jellyfin，端口固定用安装端口；旧页面的 port 字段直接忽略。
    const patch = body.emby && typeof body.emby === 'object'
      ? { emby: body.emby }
      : { enabled: body.enabled, upstream: body.upstream };
    await ctx.applyMediaProxySettings(patch, { persist: true });
    let status = mediaProxyStatus();
    if (ctx.mediaProxy && typeof ctx.mediaProxy.sync === 'function') {
      status = await ctx.mediaProxy.sync();
    }
    sendJson(res, 200, {
      ok: true,
      ...publicMediaProxySettings(req),
      playerUrl: playBaseFromRequest(req) || '',
      status,
    });
  });

  add('GET', /^\/api\/strm$/, async (req, res) => {
    // 播放地址前缀：优先用户配的（端口固定安装端口），没配就用请求主机名兜底。
    const playBase = normalizeBase((config.strm && config.strm.baseUrl) || playBaseFromRequest(req));
    const strmSettings = publicStrmSettings();
    const scopeCheck = currentStrmScopeCheck();
    sendJson(res, 200, {
      ...strm.status(),
      settings: strmSettings,
      // 2.5.0：文件夹范围；顶层也给出，前端刷新范围时不必再读 settings。
      scope: strmSettings.scope,
      cids: strmSettings.cids,
      folders: strmSettings.folders,
      // 2.5.3：范围失效/未展开/索引扫描中时明确回传，前端据此禁用生成并提示，不再静默当空。
      scopeError: scopeCheck.ok ? '' : String(scopeCheck.message || '生成范围无效，请先更新索引并重新选择范围'),
      scopeCode: scopeCheck.ok ? '' : String(scopeCheck.code || 'SCOPE_UNRESOLVED'),
      playUrl: playBase ? `${playBase}/p` : `${config.prefix}/p`,
      // 播放走的是 302 还是代理，以及自动模式里有多少次“直链不能匿名访问”的降级。
      playMode: (config.strm && config.strm.mode) || 'auto',
      playStats: { ...playStats },
      // 媒体反代这一层的 302/回退统计，和直接请求 /p/ 的 playStats 分开显示。
      mediaPlayStats: ctx.mediaProxy && typeof ctx.mediaProxy.getStats === 'function' ? ctx.mediaProxy.getStats() : null,
    });
  });

  add('POST', /^\/api\/strm\/settings$/, async (req, res) => {
    const body = await readJson(req);
    const before = publicStrmSettings();
    let nextCids = body.scope === 'all'
      ? []
      : Array.isArray(body.cids)
        ? [...new Set(body.cids.map((cid) => String(cid || '').trim()).filter(Boolean))]
        : body.cids;
    if (Array.isArray(nextCids) && index && typeof index.normalizeScopeCids === 'function') {
      nextCids = index.normalizeScopeCids(nextCids);
    }
    if (body.scope === 'folders' && (!Array.isArray(nextCids) || nextCids.length === 0)) {
      throw Object.assign(new Error('请至少选择一个文件夹作为生成范围'), { status: 400, code: 'STRM_SCOPE_EMPTY' });
    }
    if (Array.isArray(nextCids)) {
      if (nextCids.length > 30) {
        throw Object.assign(new Error('生成范围最多选择 30 个文件夹'), { status: 400, code: 'STRM_SCOPE_TOO_MANY' });
      }
      if (nextCids.length) {
        // 只允许索引中真实存在且已完整展开的目录；否则旧的“空 cids 回退全部”语义
        // 或未展开目录被当成空范围，都会在生成/重建时误删范围外旧 STRM。
        if (index && typeof index.resolveScope === 'function') {
          const resolved = index.resolveScope(nextCids);
          if (!resolved || resolved.ok === false) throw strmScopeRouteError(resolved || { code: 'SCOPE_INVALID' });
        } else {
          const bad = nextCids.filter((cid) => {
            if (!index || typeof index.node !== 'function') return true;
            const node = index.node(String(cid));
            return !node || node.isDir === false;
          });
          if (bad.length) {
            throw Object.assign(new Error('所选文件夹不在本地索引中，请刷新索引后重试'), { status: 400, code: 'STRM_SCOPE_INVALID' });
          }
        }
      }
    }
    const settings = await applyStrmSettings(
      {
        dir: body.dir,
        baseUrl: body.baseUrl,
        mode: body.mode,
        concurrency: body.concurrency,
        minSizeMB: body.minSizeMB,
        extensions: body.extensions,
        excludes: body.excludes,
        probeEnabled: body.probeEnabled,
        probeTimeoutMs: body.probeTimeoutMs,
        linkCacheSeconds: body.linkCacheSeconds,
        allowServerUaFallback: body.allowServerUaFallback,
        cids: nextCids,
      },
      { persist: true },
    );
    // 访问地址变了：已生成的 strm 里写的是旧地址，必须按新地址重写一遍，
    // 否则播放器打开的还是老链接（用户看到的现象就是「改了地址，strm 没更新」）。
    const baseChanged = String(before.baseUrl || '') !== String(settings.baseUrl || '');
    const beforeScope = new Set(Array.isArray(before.cids) ? before.cids.map(String) : []);
    const afterScope = new Set(Array.isArray(settings.cids) ? settings.cids.map(String) : []);
    const scopeChanged = beforeScope.size !== afterScope.size || [...beforeScope].some((cid) => !afterScope.has(cid));
    let regenerating = false;
    const scopeCheck = currentStrmScopeCheck();
    if (baseChanged && settings.dir && strm.status().state !== 'running' && scopeCheck.ok) {
      const baseUrl = normalizeBase(settings.baseUrl || playBaseFromRequest(req) || requestBaseUrl(req));
      strm.scan({ baseUrl, mode: 'incremental' }).catch((err) => {
        console.error('[115drive] 播放地址变更后重写 STRM 失败：', err.message);
      });
      regenerating = true;
    }
    sendJson(res, 200, {
      ok: true,
      settings,
      status: strm.status(),
      baseChanged,
      scopeChanged,
      regenerating,
      scopeError: scopeCheck.ok ? '' : String(scopeCheck.message || '生成范围无效，请先更新索引并重新选择范围'),
      scopeCode: scopeCheck.ok ? '' : String(scopeCheck.code || 'SCOPE_UNRESOLVED'),
    });
  });

  // 预览：只算不写盘，前端用它展示"会创建多少/删除多少"，避免手滑。
  add('POST', /^\/api\/strm\/preview$/, async (req, res) => {
    assertStrmScope();
    const body = await readJson(req);
    const baseUrl = normalizeBase(body.baseUrl || (config.strm && config.strm.baseUrl) || playBaseFromRequest(req) || requestBaseUrl(req));
    const plan = await strm.plan(baseUrl);
    sendJson(res, 200, {
      ...plan,
      baseUrl,
      items: [...plan.created, ...plan.updated].slice(0, 200),
    });
  });

  add('POST', /^\/api\/strm\/scan$/, async (req, res) => {
    assertStrmScope();
    const body = await readJson(req);
    const baseUrl = normalizeBase(body.baseUrl || (config.strm && config.strm.baseUrl) || playBaseFromRequest(req) || requestBaseUrl(req));
    if (strm.status().state === 'running') {
      throw Object.assign(new Error('正在生成中，先取消或等它跑完'), { status: 409, code: 'ALREADY_RUNNING' });
    }
    // 不 await：生成可能要几分钟，接口立刻返回，进度走 GET /api/strm 轮询。
    strm.scan({ dryRun: Boolean(body.dryRun), baseUrl, mode: body.mode === 'full' ? 'full' : body.mode === 'incremental' ? 'incremental' : 'auto' }).catch((err) => {
      if (ctx.onError) ctx.onError(err);
    });
    sendJson(res, 200, { ok: true, baseUrl, status: strm.status() });
  });

  add('POST', /^\/api\/strm\/cancel$/, async (req, res) => {
    sendJson(res, 200, { ok: true, cancelled: strm.cancel() });
  });

  add('POST', /^\/api\/strm\/rebuild$/, async (req, res) => {
    if (strm.status().state === 'running') {
      throw Object.assign(new Error('正在生成中，先取消再重建'), { status: 409, code: 'ALREADY_RUNNING' });
    }
    // 必须在 reset 之前校验：范围失效/未展开时不能清空清单，否则重建会把输出目录清空。
    assertStrmScope();
    await strm.reset();
    const baseUrl = normalizeBase(playBaseFromRequest(req) || requestBaseUrl(req) || (config.strm && config.strm.baseUrl));
    strm.scan({ mode: 'full', baseUrl }).catch((err) => {
      if (ctx.onError) ctx.onError(err);
    });
    sendJson(res, 200, { ok: true, status: strm.status() });
  });

  // 换密钥：老的播放地址立即失效，用户需要重新生成 strm。
  add('POST', /^\/api\/strm\/rotate$/, async (req, res) => {
    const secret = crypto.randomBytes(24).toString('hex');
    await applyStrmSettings({ secret }, { persist: true });
    sendJson(res, 200, { ok: true, rotated: true });
  });

  // ---------------------------------------------------------------- sync
  // 本地目录 ↔ 115 目录双向同步：支持多个任务，每个任务独立基线。

  const syncTaskView = (id) => {
    const task = sync.get(id);
    if (!task) throw Object.assign(new Error('同步任务不存在'), { status: 404, code: 'TASK_NOT_FOUND' });
    return task;
  };

  add('GET', /^\/api\/sync$/, async (req, res) => {
    sendJson(res, 200, {
      tasks: sync.list(),
      running: sync.runningCount,
      dirs: allowedSyncDirs(),
    });
  });

  add('POST', /^\/api\/sync\/tasks$/, async (req, res) => {
    const body = await readJson(req);
    const task = sync.create({
      name: body.name,
      localDir: body.localDir,
      cloudCid: body.cloudCid,
      cloudPath: body.cloudPath,
      direction: body.direction,
      deletePolicy: body.deletePolicy,
      intervalMinutes: body.intervalMinutes,
      concurrency: body.concurrency,
      maxFileMB: body.maxFileMB,
      excludes: body.excludes,
      enabled: body.enabled,
    });
    await sync.persist(sync.get(task.id));
    console.log(`[115drive] sync task created id=${task.id} local=${task.settings.localDir} cloud=${task.settings.cloudPath || task.settings.cloudCid}`);
    sendJson(res, 200, { ok: true, task, tasks: sync.list() });
  });

  add('PATCH', /^\/api\/sync\/tasks\/([^/]+)$/, async (req, res, _url, m) => {
    const body = await readJson(req);
    syncTaskView(m[1]);
    const task = sync.update(m[1], body);
    console.log(`[115drive] sync task updated id=${task.id} local=${task.settings.localDir}`);
    sendJson(res, 200, { ok: true, task, tasks: sync.list() });
  });

  add('DELETE', /^\/api\/sync\/tasks\/([^/]+)$/, async (req, res, _url, m) => {
    syncTaskView(m[1]);
    await sync.remove(m[1]);
    sendJson(res, 200, { ok: true, tasks: sync.list() });
  });

  // preview / run / cancel / reset 都挂在具体任务下
  add('POST', /^\/api\/sync\/tasks\/([^/]+)\/(preview|run|cancel|pause|resume|reset)$/, async (req, res, url, m) => {
    const task = syncTaskView(m[1]);
    const action = m[2];
    if (action === 'preview') {
      await readJson(req);
      const plan = await sync.plan(task.id);
      sendJson(res, 200, {
        ok: true,
        taskId: task.id,
        settings: plan.settings,
        stats: plan.stats,
        total: plan.actions.length,
        localFiles: plan.localFiles,
        cloudFiles: plan.cloudFiles,
        localTruncated: plan.localTruncated,
        cloudTruncated: plan.cloudTruncated,
        actions: plan.actions.slice(0, 200).map((item) => ({
          type: item.type,
          rel: item.rel,
          size: item.size || 0,
          reason: item.reason || '',
          conflict: Boolean(item.conflict),
        })),
      });
      return;
    }
    if (action === 'run') {
      const body = await readJson(req);
      if (task.status === 'running') {
        throw Object.assign(new Error('这个任务正在同步中'), { status: 409, code: 'ALREADY_RUNNING' });
      }
      // 不 await：大目录可能要跑很久，接口立即返回，进度走 GET /api/sync 轮询。
      sync.run(task.id, { dryRun: Boolean(body.dryRun) }).catch((err) => {
        if (ctx.onError) ctx.onError(err);
      });
      sendJson(res, 200, { ok: true, dryRun: Boolean(body.dryRun), task: sync.view(task) });
      return;
    }
    if (action === 'cancel') {
      sendJson(res, 200, { ok: true, cancelled: sync.cancel(task.id) });
      return;
    }
    if (action === 'pause') {
      sendJson(res, 200, { ok: true, task: await sync.pause(task.id) });
      return;
    }
    if (action === 'resume') {
      sendJson(res, 200, { ok: true, task: await sync.resume(task.id) });
      return;
    }
    // reset
    if (task.status === 'running') {
      throw Object.assign(new Error('同步进行中，先取消再清空记录'), { status: 409, code: 'ALREADY_RUNNING' });
    }
    await sync.reset(task.id);
    sendJson(res, 200, { ok: true, tasks: sync.list() });
  });

  // 播放端点：/app/115drive/p/<fileId>?sig=...&v=2
  // 只信任自己签出来的 sig；换链结果按「文件 + 播放器 UA」缓存 2 分钟，Range 分段不会每段都打 115。
  const PLAY_RE = /^\/p\/([^/]+)$/;
  // 换链缓存时长可在「302 播放」页配置，默认 120 秒。
  const playLinkTtlMs = () => Math.min(600, Math.max(10, Number(config.strm && config.strm.linkCacheSeconds) || 120)) * 1000;
  // redirect 模式可跳过 CDN 探测（用户明确接受 403 风险时用），默认仍然探测。
  const SKIP_REDIRECT_PROBE = /^(1|true|yes)$/i.test(String(process.env.DRIVE_PLAY_SKIP_PROBE || ''));
  // 个别播放器要求 HEAD 与 GET 返回同一状态码；默认关闭，避免破坏依赖 HEAD 取长度的客户端。
  const HEAD_REDIRECT = /^(1|true|yes)$/i.test(String(process.env.DRIVE_PLAY_HEAD_302 || ''));
  // 探测超时可在「302 播放」页配置；环境变量作为旧安装的兜底默认值。
  const playProbeTimeoutMs = () => Math.min(
    15000,
    Math.max(1000, Number(config.strm && config.strm.probeTimeoutMs) || Number(process.env.DRIVE_PLAY_PROBE_TIMEOUT_MS) || 4000),
  );
  const playLinkCache = new Map();
  const playLinkPending = new Map();
  const playLinkFailures = new Map();
  const PLAY_LINK_FAILURE_TTL_MS = 30 * 1000;
  // 直链可用性探测（302 能不能用），按「文件 + UA」缓存；失败只缓存 30 秒。
  const playProbe = new LinkProbe({ ttlMs: 5 * 60 * 1000, failureTtlMs: 30 * 1000 });
  // 播放方式统计，给「STRM 媒体库」状态卡展示，也方便排查 Emby 那边到底走的是哪种。
  const playStats = {
    redirect: 0,
    proxy: 0,
    fallback: 0,
    retry: 0,
    error: 0,
    lastMode: '',
    lastError: '',
    lastAt: 0,
  };

  const playNoUaLogged = new Map();

  /** Emby/Jellyfin 的媒体服务进程经常不带 UA 来请求 /p/，同一条请求 30 秒内只提示一次。 */
  function logNoPlayerUa(req, fileId) {
    const key = `${fileId}|${req.method}|${(req.socket && req.socket.remoteAddress) || ''}`;
    const last = playNoUaLogged.get(key) || 0;
    if (Date.now() - last < 30000) return;
    playNoUaLogged.set(key, Date.now());
    if (playNoUaLogged.size > 200) {
      const oldest = playNoUaLogged.keys().next().value;
      if (oldest !== undefined) playNoUaLogged.delete(oldest);
    }
    const referer = String(req.headers.referer || '-').slice(0, 120);
    const forwarded = String(req.headers['x-forwarded-for'] || '-').slice(0, 80);
    console.warn(
      `[115drive] STRM 播放请求没有 User-Agent：file=${fileId} method=${req.method} referer=${referer} xff=${forwarded} remote=${(req.socket && req.socket.remoteAddress) || '-'}；` +
      '如果来自 Emby/Jellyfin，通常是媒体服务器进程代请求，建议把播放策略设为「自动回退代理」。',
    );
  }

  /** 日志里不打印完整 UA（可能很长/带设备信息），只留前 8 位 + 长度方便对照。 */
  function uaTag(ua) {
    if (!ua) return '-';
    return `${ua.slice(0, 8)}…(${ua.length})`;
  }

  function rememberPlayLink(key, value) {
    playLinkFailures.delete(key);
    playLinkCache.delete(key);
    playLinkCache.set(key, { at: Date.now(), value });
    if (playLinkCache.size > 300) {
      const oldest = playLinkCache.keys().next().value;
      if (oldest !== undefined) playLinkCache.delete(oldest);
    }
  }

  function rememberPlayFailure(key, value) {
    playLinkFailures.delete(key);
    playLinkFailures.set(key, { at: Date.now(), value });
    if (playLinkFailures.size > 300) {
      const oldest = playLinkFailures.keys().next().value;
      if (oldest !== undefined) playLinkFailures.delete(oldest);
    }
  }

  function forgetPlayLink(fileId, ua) {
    const key = `${fileId}\0${ua}`;
    playLinkCache.delete(key);
    playLinkFailures.delete(key);
  }

  /**
   * 同一个文件 + 同一个播放器 UA 的换链只做一次。
   * 115 的 CDN 签名绑定取链 UA（f=1），所以 key 必须带 UA，不能跨播放器复用。
   */
  function resolvePlayLink(fileId, ua, { force = false } = {}) {
    const key = `${fileId}\0${ua}`;
    if (!force) {
      const hit = playLinkCache.get(key);
      if (hit && Date.now() - hit.at < playLinkTtlMs()) return Promise.resolve(hit.value);
      const failed = playLinkFailures.get(key);
      if (failed && Date.now() - failed.at < PLAY_LINK_FAILURE_TTL_MS) return Promise.resolve(failed.value);
      if (playLinkPending.has(key)) return playLinkPending.get(key);
    }
    const pending = getApi()
      .explainLink(fileId, ua ? { ua } : {})
      .then((value) => {
        if (value && value.ok) rememberPlayLink(key, value);
        else if (!force) rememberPlayFailure(key, value || { ok: false, error: '换链失败' });
        return value;
      })
      .catch((err) => {
        const failure = { ok: false, error: err.message, attempts: [] };
        if (!force) rememberPlayFailure(key, failure);
        return failure;
      })
      .finally(() => {
        if (playLinkPending.get(key) === pending) playLinkPending.delete(key);
      });
    playLinkPending.set(key, pending);
    return pending;
  }

  async function playStrm(req, res, url, match) {
    let fileId;
    try {
      fileId = decodeURIComponent(match[1]);
    } catch {
      throw Object.assign(new Error('文件 id 不合法'), { status: 400, code: 'BAD_ID' });
    }
    const sig = String(url.searchParams.get('sig') || '');
    const secret = config.strm && config.strm.secret;
    if (!secret || !verify(secret, fileId, sig, url.searchParams.get('exp'))) {
      throw Object.assign(new Error('播放地址无效或已失效，请重新生成 STRM'), { status: 403, code: 'BAD_SIGNATURE' });
    }

    const mode = ['auto', 'redirect', 'proxy'].includes(config.strm && config.strm.mode)
      ? config.strm.mode
      : 'auto';
    const wantsRedirect = mode === 'redirect' || mode === 'auto';
    // 302 必须是播放器自己的 UA 去取链；代理模式用服务端 UA，避免把播放器 UA 写进服务端下载缓存。
    const playerUa = wantsRedirect ? sanitizeUserAgent(req.headers['user-agent']) : '';
    if (!playerUa && req.method !== 'HEAD' && wantsRedirect) logNoPlayerUa(req, fileId);
    const probeEnabled = !(config.strm && config.strm.probeEnabled === false);
    // 严格 302 不允许任何降级；自动模式可由用户决定是否允许服务端 UA 兜底。
    const allowServerFallback = mode !== 'redirect' && !(config.strm && config.strm.allowServerUaFallback === false);
    const resolve = async (ua, opts) => {
      try {
        return await resolvePlayLink(fileId, ua, opts);
      } catch (err) {
        return { ok: false, error: err.message, attempts: [] };
      }
    };
    const sendFailure = (message) => {
      playStats.error += 1;
      playStats.lastError = message;
      playStats.lastAt = Date.now();
      console.error(`[115drive] STRM 播放失败：${fileId} ${message}`);
      res.writeHead(502, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-115Drive-Play-Mode': mode,
      });
      res.end(`STRM 播放失败（${mode}）\n\n${message}\n\n如果文件确实还在网盘里，请到「STRM 媒体库」点「全量重建」再试；文件被删除或封禁时只能重新下一次。`);
    };

    // HEAD 是播放器/媒体服务器探活，不是真正取流。Emby/Jellyfin 会先用无 UA 的 HEAD
    // 取文件大小，这里必须放行；真正 GET 流时再执行严格 302 检查。
    if (mode === 'redirect' && !playerUa && req.method !== 'HEAD') {
      sendFailure('严格 302 需要播放器自己的 User-Agent，但这次请求没有带；严格模式不会降级代理。' +
        '如果这是 Emby/Jellyfin 在代请求，请把播放策略改成「自动回退代理」，或启用「媒体服务器反代」。');
      return;
    }

    let resolveUa = playerUa;
    let resolved = await resolve(resolveUa);
    let usedServerFallback = false;
    if (!resolved.ok && wantsRedirect && playerUa && allowServerFallback) {
      // 部分播放器 UA 不是 115 能识别的客户端标识：换链会失败。
      // 这时退回服务端 UA 换链，但只能走代理，不能再 302（CDN 签名对不上播放器 UA）。
      usedServerFallback = true;
      resolveUa = '';
      playStats.fallback += 1;
      console.log(`[115drive] STRM 播放器 UA 换链失败，改用服务端 UA 兜底并走代理：${fileId} ${resolved.error || ''}`);
      resolved = await resolve(resolveUa);
    }
    if (!resolved.ok) {
      // HEAD 只是探活：换链失败也不要回 502，否则 Emby/Jellyfin 会直接判定文件不可播。
      if (req.method === 'HEAD') {
        console.log(`[115drive] STRM：HEAD 探活换链失败，返回空 200 让播放器继续：${fileId}`);
        res.writeHead(200, { 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      const why = (resolved.attempts || [])
        .map((it) => `${it.name}：${it.message || '失败'}`)
        .join('；');
      const message = resolved.error || `无法为这个文件换取播放地址（${why}）`;
      sendFailure(mode === 'redirect' ? `${message}（严格 302 不会降级代理）` : message);
      return;
    }
    const info = resolved.info;
    // 上游不一定给 content-type：用文件名猜一个，播放器识别更快。
    if (!info.contentType && typeof mimeFor === 'function') {
      try { info.contentType = mimeFor(info.fileName || (resolved.file && resolved.file.name) || ''); } catch {}
    }

    const signedUa = sanitizeUserAgent(info.ua);
    // 只有「用播放器 UA 换链成功、且没有回退服务端 UA」才允许 302：
    // 115 CDN 的签名绑定取链 UA，UA 对不上 302 出去就是 403。
    const canRedirect = Boolean(wantsRedirect && playerUa && !usedServerFallback && signedUa === playerUa);
    // HEAD 仍要能拿到大小；严格 302 的“不允许降级”约束只针对真正的取流请求。
    if (mode === 'redirect' && !canRedirect && req.method !== 'HEAD') {
      sendFailure('严格 302 没能用播放器自己的 UA 完成换链（播放器 UA 与 115 返回的签名 UA 不一致）；严格模式不会降级代理。');
      return;
    }
    const probeRedirect = () => (typeof ctx.probePlayLink === 'function'
      ? ctx.probePlayLink(fileId, info.url, playerUa)
      : playProbe.inspect(fileId, info.url, {
        ua: playerUa,
        timeoutMs: playProbeTimeoutMs(),
      }));

    if (req.method === 'HEAD' && HEAD_REDIRECT && canRedirect) {
      const headProbe = await probeRedirect();
      if (headProbe && headProbe.ok) {
        playStats.redirect += 1;
        playStats.lastMode = 'redirect';
        playStats.lastAt = Date.now();
        res.writeHead(302, {
          Location: String(info.url),
          'Content-Length': '0',
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
    }

    if (req.method === 'HEAD') {
      // Emby/Jellyfin 会先 HEAD 拿长度再决定能不能拖进度：长度必须给真实的文件大小。
      // 换链响应里通常已经带 size，直接用它，避免每次 HEAD 都去 CDN 探测一次。
      const knownLen = Number(info.size) || Number(resolved.file && resolved.file.size) || 0;
      let size = knownLen;
      let h = {};
      if (!size) {
        // 未知大小时才探测；有播放器 UA 用播放器 UA，没有就用探测默认 UA。
        const head = await probeAnonymous(info.url, {
          ...(playerUa ? { ua: playerUa } : {}),
          timeoutMs: playProbeTimeoutMs(),
        }).catch(() => null);
        h = (head && head.headers) || {};
        if (head && head.ok) size = Number(h['content-length']) || 0;
      }
      res.writeHead(200, {
        'Content-Type': info.contentType || h['content-type'] || 'application/octet-stream',
        ...(size > 0 ? { 'Content-Length': String(size) } : {}),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    let useRedirect = false;
    if (canRedirect && (!probeEnabled || (mode === 'redirect' && SKIP_REDIRECT_PROBE))) {
      // 用户关闭匿名探测（或显式跳过）：直接 302，403 风险由调用方承担。
      useRedirect = true;
      console.log(`[115drive] STRM：${fileId} 302（mode=${mode}，跳过探测，ua=${uaTag(playerUa)}）`);
    } else if (canRedirect) {
      // 只有 CDN 允许匿名取（播放器没有我们的 Cookie/Referer）时才敢 302，
      // 否则 302 出去 Emby 那边就是 403。严格模式直接失败，自动模式退回代理。
      const probeStarted = Date.now();
      const probe = await probeRedirect();
      const probeMs = Date.now() - probeStarted;
      useRedirect = Boolean(probe && probe.ok);
      if (!useRedirect && mode === 'redirect') {
        sendFailure(
          `严格 302 探测失败：CDN 返回 HTTP ${(probe && probe.status) || '无响应'}（${probeMs}ms），这条直链不能被播放器匿名访问；严格模式不会降级代理。`,
        );
        return;
      }
      if (!useRedirect) {
        playStats.fallback += 1;
        console.log(
          `[115drive] STRM：${fileId} 播放器 UA 不可匿名访问（HTTP ${probe && probe.status}，${probeMs}ms），改用代理`,
        );
      } else {
        console.log(
          `[115drive] STRM：${fileId} 302（mode=${mode}，ua=${uaTag(playerUa)}，探测 ${probeMs}ms）`,
        );
      }
    }
    if (useRedirect) {
      playStats.redirect += 1;
      playStats.lastMode = 'redirect';
      playStats.lastAt = Date.now();
      // 不要擅自把 http 升成 https：115 的 CDN 节点不一定支持 https，原样 302 最稳。
      res.writeHead(302, {
        Location: String(info.url),
        'Content-Length': '0',
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }
    playStats.proxy += 1;
    playStats.lastMode = 'proxy';
    playStats.lastAt = Date.now();
    await strmSlots.run(async () => {
      await proxyStream(req, res, info.url, {
        fileName: info.fileName,
        cookie: info.cookie,
        ua: info.ua,
        // 缓存直链提前失效：清掉「文件 + UA」的换链缓存，强制换一条新链再代理一次。
        onAuthError: async (status) => {
          playStats.retry += 1;
          console.log(`[115drive] STRM：${fileId} 直链返回 HTTP ${status}，清缓存重新换链后重试`);
          forgetPlayLink(fileId, resolveUa);
          const fresh = await resolve(resolveUa, { force: true });
          if (fresh && fresh.ok && fresh.info && fresh.info.url) {
            playStats.lastError = '';
            return fresh.info;
          }
          playStats.error += 1;
          playStats.lastError = (fresh && fresh.error) || `重新换链失败（HTTP ${status}）`;
          playStats.lastAt = Date.now();
          return null;
        },
      });
    });
  }

  add('GET', PLAY_RE, playStrm);
  add('HEAD', PLAY_RE, playStrm);

  // 影视整理（2.4.0）：独立模块注册，避免 routes.js 继续膨胀。
  registerOrganizeRoutes({ ctx, add, readJson, sendJson });
  // 回收站（2.5.0）：同样独立注册；只新增接口，不改动现有 STRM/下载等逻辑。
  registerRecycleRoutes({ ctx, add, readJson, sendJson, broadcastFiles });

  return { routes };
}

function isAuthError(err) {
  return err instanceof ApiError && (err.code === 401 || /登录|token|cookie|未登录/i.test(err.message));
}

function wrap(handler, ctx) {
  return async (req, res, url, match) => {
    // 浏览器直接导航到下载地址（iframe/新标签）时，失败提示用 HTML 更像人会看的东西。
    if (url.pathname.startsWith('/api/download/') && /text\/html/i.test(req.headers.accept || '')) {
      res.__wantsHtml = true;
    }
    try {
      await handler(req, res, url, match);
    } catch (err) {
      if (isAuthError(err)) err.needLogin = true;
      if (ctx.onError) ctx.onError(err);
      sendError(res, err);
    }
  };
}

function createHandler(ctx) {
  const { routes } = ctx.router;
  const { config } = ctx;
  const prefix = config.prefix;

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');

    // CSRF：浏览器发起的写请求必须来自同源。无 Origin 的 curl/播放器/服务间调用不受影响。
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      // 前端自己的 fetch/XHR 会带这个头。跨站表单带不了自定义头，跨站 fetch 带它要
      // 先过 CORS 预检（本服务不回应预检），所以它能可靠区分「应用内请求」和「跨站伪造」。
      const appRequest = String(req.headers['x-requested-with'] || '') === '115drive';
      const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      const origin = String(req.headers.origin || '');
      // 同源/同站由浏览器写进 Sec-Fetch-Site，页面脚本无法伪造。经飞牛网关转发时
      // Host 可能是内部 socket 名，和浏览器看到的 Origin 不一致，所以有该头时以它为准；
      // 老浏览器没有这个头，才回退到 Origin/Host 比对。
      let same = site === 'same-origin' || site === 'same-site' || site === 'none';
      if (!same && origin && origin !== 'null') {
        const hosts = [req.headers.host, req.headers['x-forwarded-host']]
          .filter(Boolean)
          .flatMap((value) => String(value).split(','))
          .map((value) => value.trim())
          .filter(Boolean);
        try {
          same = hosts.includes(new URL(origin).host);
        } catch {
          same = false;
        }
      }
      if (!appRequest && (site === 'cross-site' || (origin && !same))) {
        console.warn(
          `[csrf] 拒绝 ${req.method} ${url.pathname} origin=${origin || '-'} site=${site || '-'} host=${req.headers.host || '-'} xfh=${req.headers['x-forwarded-host'] || '-'} xrw=${req.headers['x-requested-with'] || '-'} ct=${req.headers['content-type'] || '-'}`,
        );
        sendJson(res, 403, { error: '跨站请求被拒绝', code: 'BAD_ORIGIN' });
        return;
      }
    }

    // The fnOS gateway may open "/app/115drive" without a trailing slash; the
    // page uses relative asset URLs, so redirect once to the canonical form.
    if (prefix && url.pathname === prefix && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(302, { Location: `${prefix}/${url.search}` });
      res.end();
      return;
    }
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      sendJson(res, 400, { error: '非法的请求路径' });
      return;
    }
    if (prefix && pathname.startsWith(prefix)) {
      pathname = pathname.slice(prefix.length) || '/';
      if (!pathname.startsWith('/')) pathname = `/${pathname}`;
    }

    // 没登录就直接打 115 会拿到 405，这里提前拦成 401，前端好跳登录页。
    // diag/login 例外：cookie 不完整时正是它最该能打开的时候。
    const LOGIN_FREE = /^\/api\/(status|about$|diag\/login$|login(\/|$)|limits$)/;
    if (pathname.startsWith('/api/') && !LOGIN_FREE.test(pathname) && ctx.hasCookie && !ctx.hasCookie()) {
      // 浏览器直接导航下载时给可读页面，否则就是 {"error":"未登录"}。
      if (pathname.startsWith('/api/download/') && /text\/html/i.test(req.headers.accept || '')) {
        const body = `<!doctype html><meta charset="utf-8"><title>未登录</title>
<style>body{font:15px/1.7 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:48px;background:#f6f7fb;color:#1f2430}
.box{max-width:560px;margin:0 auto;background:#fff;border-radius:14px;padding:28px 32px;box-shadow:0 8px 30px rgba(20,30,60,.08)}
h1{font-size:18px;margin:0 0 12px}p{color:#4a5266}a{display:inline-block;margin-top:16px;color:#2f6fed;text-decoration:none}</style>
<div class="box"><h1>未登录</h1><p>请先在 115 网盘应用里登录，再回来点下载。</p><a href="/">返回应用</a></div>`;
        res.writeHead(401, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
      sendJson(res, 401, { error: '未登录', needLogin: true });
      return;
    }

    for (const route of routes) {
      if (route.method !== req.method) continue;
      const match = route.pattern.exec(pathname);
      if (!match) continue;
      await wrap(route.handler, ctx)(req, res, url, match);
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      // 未匹配的 /api/* 不应落到 SPA 兜底页面，否则前端会把 HTML 当 JSON 解析
      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: '接口不存在', code: 'NO_ROUTE' });
        return;
      }
      await serveStatic(req, res, pathname, config.webDir);
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  };
}

async function serveStatic(req, res, pathname, webDir) {
  const root = path.resolve(webDir);
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolved = path.resolve(root, rel);
  // 用 path.relative 判断越界：前缀比较会让 web2/ 这类同级目录漏过去。
  const inside = path.relative(root, resolved);
  if (inside.startsWith('..') || path.isAbsolute(inside)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  let file = resolved;
  try {
    const stat = await fsp.stat(file);
    if (stat.isDirectory()) file = path.join(file, 'index.html');
  } catch {
    file = path.join(root, 'index.html');
  }
  try {
    const stat = await fsp.stat(file);
    const ext = path.extname(file).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' || ext === '.js' ? 'no-cache' : 'public, max-age=300',
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    await pipeline(fs.createReadStream(file), res);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
  }
}

module.exports = { makeRouter, createHandler, sendJson, sendError, readJson, MAX_UPLOAD_BYTES };
