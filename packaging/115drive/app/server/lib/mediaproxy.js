'use strict';

/**
 * 媒体服务器 302 反代（可选）。
 *
 * 播放器把 Emby / 飞牛影音地址指向 NAS 的 8099 端口，本模块把请求转发给上游
 * 媒体服务器；只拦截“播放流”请求，用播放器自己的 UA 换 115 直链后 302。
 * 其它请求（页面、API、WebSocket、Range）原样转发；任何一步失败都回退转发，
 * 不返回 5xx，避免把媒体服务器自己的错误处理打乱。
 *
 * 为什么不直接改 STRM：STRM 里的 /p/ 地址可能由媒体服务器进程去 fetch，
 * 那个进程不一定带播放器 UA。302 必须发生在“播放器 -> 媒体服务器”这一层。
 */

const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const fsp = require('node:fs/promises');
const zlib = require('node:zlib');

const { sanitizeUserAgent } = require('./api115');

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
]);

const EMBY_STREAM_RE = /\/videos\/([^/]+)\/(?:stream|original)(?:\/|$)/i;
const OUR_P_RE = /(?:^|\/)p\/([^/]+)\/?$/;
const D_RE = /\/d\/([^/?#]+)/i;
const FNT_STREAM_RE = /\/stream\.[^/]+$/i;
const FNT_HLS_RE = /\/master\.m3u8$/i;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_STRM_BYTES = 8 * 1024;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX = 500;

function now() {
  return Date.now();
}

function upstreamUrl(base) {
  const raw = String(base || '').trim();
  if (!raw) throw new Error('上游地址为空');
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('上游地址必须是 http(s)');
  return url;
}

function joinPath(upstream, reqUrl) {
  const basePath = upstream.pathname.replace(/\/+$/, '');
  let pathname = reqUrl.pathname;
  // 上游填 http://ip:8096/emby 时，避免拼成 /emby/emby/...
  if (/\/emby$/i.test(basePath) && pathname.startsWith('/emby/')) pathname = pathname.slice(5);
  return `${basePath}${pathname}${reqUrl.search}`;
}

function forwardedHeaders(req, upstream) {
  const headers = {};
  for (const [key, value] of Object.entries(req.headers || {})) {
    if (HOP_BY_HOP.has(key.toLowerCase()) || key.toLowerCase() === 'host') continue;
    headers[key] = value;
  }
  headers.host = upstream.host;
  const previous = String(req.headers['x-forwarded-for'] || '').trim();
  headers['x-forwarded-for'] = previous
    ? `${previous}, ${req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : ''}`
    : String((req.socket && req.socket.remoteAddress) || '');
  headers['x-forwarded-proto'] = 'http';
  headers['x-forwarded-host'] = String(req.headers.host || '');
  return headers;
}

function sendError(res, status, message) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(message || '媒体反代不可用');
}

function sendRedirect(res, location) {
  if (res.headersSent) return;
  res.writeHead(302, {
    Location: String(location),
    'Content-Length': '0',
    'Cache-Control': 'no-store',
  });
  res.end();
}

function decodeBody(headers, body) {
  const encoding = String((headers && headers['content-encoding']) || '').toLowerCase();
  try {
    if (encoding === 'gzip') return zlib.gunzipSync(body);
    if (encoding === 'br') return zlib.brotliDecompressSync(body);
    if (encoding === 'deflate') return zlib.inflateSync(body);
  } catch {
    return null;
  }
  return body;
}

async function readStrmFile(file) {
  const raw = String(file || '').trim();
  if (!raw || !/\.strm$/i.test(raw)) return '';
  if (raw.includes('\0')) return '';
  try {
    const stat = await fsp.stat(raw);
    if (!stat.isFile() || stat.size > MAX_STRM_BYTES) return '';
    const text = await fsp.readFile(raw, 'utf8');
    return String(text || '').trim();
  } catch {
    return '';
  }
}

function createMediaProxy({ getConfig, getApi, getMainPort, logger = console } = {}) {
  const TARGETS = ['emby', 'fntv'];
  const sources = { emby: new Map(), fntv: new Map() }; // MediaSourceId / ItemId -> { path, itemId, ua, at }
  const linkCache = new Map(); // target|fileId|ua -> { url, at }
  // 302 页的统计只统计媒体反代这一层，避免和 /p/ 自己的 playStats 混在一起。
  const emptyStats = () => ({ redirect: 0, fallback: 0, error: 0, lastMode: '', lastError: '', lastAt: 0, lastItem: '' });
  const stats = { emby: emptyStats(), fntv: emptyStats() };
  const listeners = new Map(); // port -> { server, target }
  const errors = { emby: '', fntv: '' };

  function recordRedirect(target, itemId) {
    const item = stats[target];
    if (!item) return;
    item.redirect += 1;
    item.lastMode = 'redirect';
    item.lastItem = String(itemId || '');
    item.lastAt = now();
  }

  function recordFallback(target, itemId, reason) {
    const item = stats[target];
    if (!item) return;
    item.fallback += 1;
    item.lastMode = 'proxy';
    item.lastItem = String(itemId || '');
    item.lastError = String(reason || '');
    item.lastAt = now();
  }

  function getStats() {
    const aggregate = emptyStats();
    const targets = {};
    for (const name of TARGETS) {
      targets[name] = { ...stats[name] };
      aggregate.redirect += stats[name].redirect;
      aggregate.fallback += stats[name].fallback;
      aggregate.error += stats[name].error;
      if (stats[name].lastAt > aggregate.lastAt) {
        aggregate.lastMode = stats[name].lastMode;
        aggregate.lastError = stats[name].lastError;
        aggregate.lastAt = stats[name].lastAt;
        aggregate.lastItem = stats[name].lastItem;
      }
    }
    return { ...aggregate, targets };
  }

  function config() {
    return (getConfig && getConfig()) || {};
  }

  function mainPort() {
    const port = Number(getMainPort && getMainPort());
    return Number.isInteger(port) && port > 0 ? port : 8099;
  }

  /** 当前配置是否仍是 2.1.x 的单目标结构（主要给测试/兼容旧调用用）。 */
  function legacyTarget() {
    const cfg = config();
    return cfg && cfg.type === 'fntv' ? 'fntv' : 'emby';
  }

  function targetConfig(name) {
    const cfg = config();
    if (cfg && cfg[name] && typeof cfg[name] === 'object') return cfg[name];
    // 兼容旧结构 { enabled, type, upstream }。
    if (cfg && cfg.type) return { enabled: cfg.enabled === true, upstream: cfg.upstream || '', port: mainPort() };
    return { enabled: false, upstream: '', port: mainPort() };
  }

  function targetForPort(port) {
    const wanted = Number(port);
    if (!Number.isInteger(wanted)) return '';
    for (const name of TARGETS) {
      const target = targetConfig(name);
      if (target && target.enabled && target.upstream && Number(target.port) === wanted) return name;
    }
    return '';
  }

  function status() {
    return {
      listening: [...listeners.entries()].map(([port, item]) => ({ port, target: item.target })),
      errors: { ...errors },
      mainPort: mainPort(),
    };
  }

  function prune(target) {
    const map = sources[target];
    if (!map) return;
    const cutoff = now() - CACHE_TTL_MS;
    for (const [key, value] of map) {
      if (!value || value.at < cutoff) map.delete(key);
    }
    while (map.size > CACHE_MAX) map.delete(map.keys().next().value);
    for (const [key, value] of linkCache) {
      if (!value || value.at < now() - 120000) linkCache.delete(key);
    }
  }

  function rememberSource(target, itemId, sourceId, sourcePath, ua) {
    const map = sources[target];
    const raw = String(sourcePath || '').trim();
    if (!map || !raw) return;
    const entry = { path: raw, itemId: String(itemId || ''), ua: sanitizeUserAgent(ua), at: now() };
    if (sourceId) map.set(String(sourceId), entry);
    if (itemId) map.set(String(itemId), entry);
  }

  function rememberPlaybackInfo(target, body, req) {
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    const itemId = String(payload.ItemId || payload.ItemID || '');
    const list = Array.isArray(payload.MediaSources) ? payload.MediaSources : [];
    const ua = req && req.headers ? req.headers['user-agent'] : '';
    for (const source of list) {
      if (!source || typeof source !== 'object') continue;
      const sourcePath = String(source.Path || '');
      if (!isStrmSourcePath(sourcePath)) continue;
      rememberSource(target, itemId, source.Id, sourcePath, ua);
    }
    prune(target);
  }

  async function fetchEmbyPath(target, itemId, mediaSourceId, apiKey) {
    const base = upstreamUrl(targetConfig(target).upstream);
    const query = new URLSearchParams({
      Ids: String(itemId),
      Fields: 'Path,MediaSources',
      Limit: '1',
      api_key: String(apiKey),
    });
    const basePath = base.pathname.replace(/\/+$/, '');
    const apiPath = /\/emby$/i.test(basePath) ? `${basePath}/Items` : `${basePath}/emby/Items`;
    const url = `${base.origin}${apiPath}?${query}`;
    const response = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'X-Emby-Token': String(apiKey),
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return '';
    const payload = await response.json().catch(() => null);
    const item = payload && Array.isArray(payload.Items) ? payload.Items[0] : null;
    if (!item) return '';
    const list = Array.isArray(item.MediaSources) ? item.MediaSources : [];
    let chosen = null;
    if (mediaSourceId) {
      const wanted = String(mediaSourceId).toLowerCase();
      chosen = list.find((source) => source && String(source.Id || '').toLowerCase() === wanted) || null;
    }
    if (!chosen && list.length) chosen = list[0];
    return String((chosen && chosen.Path) || item.Path || '').trim();
  }

  async function resolvePath(target, mediaPath, ua) {
    let raw = String(mediaPath || '').trim();
    if (!raw) return null;
    if (!/^https?:\/\//i.test(raw) && /\.strm$/i.test(raw)) {
      raw = await readStrmFile(raw);
      if (!raw) return null;
    }
    if (!/^https?:\/\//i.test(raw)) return null;
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    const pathname = parsed.pathname || '';

    const our = OUR_P_RE.exec(pathname);
    if (our) {
      let fileId = our[1];
      try {
        fileId = decodeURIComponent(fileId);
      } catch {
        return null;
      }
      const key = `${target}|${fileId}|${ua}`;
      const cached = linkCache.get(key);
      if (cached && now() - cached.at < 120000) return cached.url;
      const api = getApi && getApi();
      if (!api || typeof api.downloadUrlByFileId !== 'function') return null;
      const info = await api.downloadUrlByFileId(fileId, { ua });
      if (!info || !/^https?:\/\//i.test(String(info.url || ''))) return null;
      linkCache.set(key, { url: String(info.url), at: now() });
      return String(info.url);
    }

    const d = D_RE.exec(pathname);
    if (d) {
      const pickCode = d[1];
      const key = `${target}|d:${pickCode}|${ua}`;
      const cached = linkCache.get(key);
      if (cached && now() - cached.at < 120000) return cached.url;
      const api = getApi && getApi();
      if (!api || typeof api.downloadUrl !== 'function') return null;
      const info = await api.downloadUrl(pickCode, { ua });
      if (!info || !/^https?:\/\//i.test(String(info.url || ''))) return null;
      linkCache.set(key, { url: String(info.url), at: now() });
      return String(info.url);
    }
    return null;
  }

  function playbackInfoItemId(reqUrl) {
    const match = /\/Items\/([^/]+)\/PlaybackInfo/i.exec(reqUrl.pathname || '');
    return match ? match[1] : '';
  }

  /**
   * Emby 客户端传 token 的方式不统一：Web/部分客户端用 X-Emby-Token，
   * Jellyfin/新版客户端用 Authorization / X-Emby-Authorization，还有的只带
   * api_key。这里统一取出来，PlaybackInfo 改写和 stream 拦截都用同一套。
   */
  function extractEmbyToken(req, reqUrl) {
    const fromQuery = reqUrl ? String(reqUrl.searchParams.get('api_key') || '') : '';
    if (fromQuery) return fromQuery;
    const headers = (req && req.headers) || {};
    for (const name of ['x-emby-token', 'x-mediabrowser-token']) {
      if (headers[name]) return String(headers[name]);
    }
    const auth = String(headers.authorization || headers['x-emby-authorization'] || '');
    if (auth) {
      const token = /(?:Token|token)\s*=\s*"?([^";,\s]+)"?/.exec(auth);
      if (token) return token[1];
      const bearer = /^Bearer\s+(.+)$/i.exec(auth.trim());
      if (bearer) return bearer[1].trim();
    }
    return '';
  }

  function isStrmSourcePath(value) {
    const raw = String(value || '').trim();
    if (!raw) return false;
    if (/\.strm$/i.test(raw)) return true;
    if (OUR_P_RE.test(raw)) return true;
    return /\/d\/[^/?#]+/i.test(raw);
  }

  /**
   * Emby 客户端是否会 302，取决于 PlaybackInfo 里 DirectStreamUrl / Path 是否指回
   * 我们这一层。Emby 默认会把 DirectStreamUrl 写成上游地址，客户端会绕过反代
   * 直连上游，于是 /p/ 仍由 Emby 服务进程去 fetch（没有播放器 UA）。
   * 这里把 strm 源改成“客户端 -> 本反代 -> 115”的链路。
   */
  function rewriteEmbyPlaybackInfo(target, text, { req, reqUrl, apiKey }) {
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return '';
    }
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.MediaSources)) return '';
    const itemId = playbackInfoItemId(reqUrl) || String(payload.ItemId || '');
    if (!itemId) return '';
    const sessionId = String(payload.PlaySessionId || '');
    const clientUa = req.headers['user-agent'];
    let changed = false;
    for (const source of payload.MediaSources) {
      if (!source || typeof source !== 'object') continue;
      if (!isStrmSourcePath(source.Path)) continue;
      const sourceId = String(source.Id || '');
      if (!sourceId) continue;
      // 先记住原始 Path（可能是本地 .strm，也可能是 Emby 解析后的播放 URL）。
      // stream 请求即使 token 丢了，也能靠这条缓存直接读 .strm，不必再问上游。
      rememberSource(target, itemId, sourceId, source.Path, clientUa);
      const query = new URLSearchParams();
      query.set('MediaSourceId', sourceId);
      query.set('Static', 'true');
      if (apiKey) query.set('api_key', apiKey);
      if (sessionId) query.set('PlaySessionId', sessionId);
      if (source.ETag) query.set('tag', String(source.ETag));
      // Emby 客户端会把 DirectStreamUrl 当作相对服务根路径（和 MediaWarp / Mi302
      // 的写法一致），不要再带 /emby 前缀，否则会拼成 /emby/emby/...
      const streamPath = `/Videos/${encodeURIComponent(itemId)}/stream?${query.toString()}`;
      source.SupportsDirectPlay = true;
      source.SupportsDirectStream = true;
      source.SupportsTranscoding = false;
      source.SupportsProbing = false;
      source.IsRemote = true;
      source.Protocol = 'Http';
      delete source.TranscodingUrl;
      delete source.TranscodingContainer;
      delete source.TranscodingSubProtocol;
      delete source.TrancodeLiveStartIndex;
      delete source.TranscodingReasons;
      source.DirectStreamUrl = streamPath;
      // 不要改 Path：Emby 服务端会拿 Path 去 fetch（HttpClient 没有播放器 UA），
      // 指回反代会让 Emby 自己产生“无 UA 的 /p/ 请求”。客户端直连走
      // DirectStreamUrl，Path 保持原样即可。
      changed = true;
    }
    if (changed) prune(target);
    return changed ? JSON.stringify(payload) : '';
  }

  function proxyRequest(target, req, res, { bufferPlaybackInfo = false, rewriteEmby = false } = {}) {
    const cfg = targetConfig(target);
    if (!cfg.enabled) return sendError(res, 503, '媒体反代未启用');
    let upstream;
    try {
      upstream = upstreamUrl(cfg.upstream);
    } catch (err) {
      return sendError(res, 503, err.message);
    }
    const targetPath = joinPath(upstream, new URL(req.url || '/', 'http://localhost'));
    const transport = upstream.protocol === 'https:' ? https : http;
    const options = {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: targetPath,
      headers: forwardedHeaders(req, upstream),
    };
    const request = transport.request(options, (response) => {
      const playbackInfo = bufferPlaybackInfo && /PlaybackInfo/i.test(String(req.url || ''));
      if (!playbackInfo || req.method === 'HEAD') {
        res.writeHead(response.statusCode || 502, response.headers);
        response.pipe(res);
        return;
      }
      const chunks = [];
      let size = 0;
      let overflow = false;
      const declared = Number(response.headers['content-length'] || 0);
      if (Number.isFinite(declared) && declared > MAX_JSON_BYTES) {
        overflow = true;
        res.writeHead(response.statusCode || 502, response.headers);
        response.pipe(res);
        return;
      }
      response.on('data', (chunk) => {
        if (overflow) return;
        size += chunk.length;
        if (size > MAX_JSON_BYTES) {
          overflow = true;
          res.writeHead(response.statusCode || 502, response.headers);
          res.write(Buffer.concat(chunks));
          response.pipe(res);
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (overflow) return;
        const body = Buffer.concat(chunks);
        const decoded = decodeBody(response.headers, body);
        if (decoded && rewriteEmby) {
          const reqUrl = new URL(req.url || '/', 'http://localhost');
          const apiKey = extractEmbyToken(req, reqUrl);
          const rewritten = rewriteEmbyPlaybackInfo(target, decoded.toString('utf8'), { req, reqUrl, apiKey });
          if (rewritten) {
            if (logger && logger.info) {
              logger.info(`[115drive] media-proxy: Emby PlaybackInfo 已改写 item=${playbackInfoItemId(reqUrl) || '-'}`);
            }
            const headers = { ...response.headers };
            delete headers['content-encoding'];
            delete headers['content-length'];
            delete headers['transfer-encoding'];
            headers['content-length'] = String(Buffer.byteLength(rewritten));
            headers['cache-control'] = 'no-store';
            res.writeHead(response.statusCode || 502, headers);
            res.end(rewritten);
            return;
          }
        }
        if (decoded) {
          try {
            rememberPlaybackInfo(target, decoded.toString('utf8'), req);
          } catch {
            // 缓存失败不影响转发
          }
        }
        res.writeHead(response.statusCode || 502, response.headers);
        res.end(body);
      });
      response.on('error', () => res.destroy());
    });
    request.setTimeout(60000, () => request.destroy(new Error('上游超时')));
    request.on('error', (err) => {
      if (logger && logger.warn) logger.warn(`[115drive] media-proxy: ${err.message}`);
      if (!res.headersSent) sendError(res, 502, `媒体服务器连接失败：${err.message}`);
      else res.destroy();
    });
    // 客户端提前断开时中止上游，避免连接泄漏；正常结束时 writableEnded 为 true。
    res.on('close', () => {
      if (!res.writableEnded) request.destroy();
    });
    req.pipe(request);
  }

  async function handleEmby(target, req, res, url) {
    const pathname = url.pathname || '';
    if (/PlaybackInfo/i.test(pathname) && (req.method === 'GET' || req.method === 'POST')) {
      return proxyRequest(target, req, res, { bufferPlaybackInfo: true, rewriteEmby: true });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return proxyRequest(target, req, res);
    const match = EMBY_STREAM_RE.exec(pathname);
    if (!match) return proxyRequest(target, req, res);
    const itemId = match[1];
    const mediaSourceId = url.searchParams.get('MediaSourceId');
    const map = sources[target];
    const cached = map.get(String(itemId)) || (mediaSourceId ? map.get(String(mediaSourceId)) : null);
    const apiKey = extractEmbyToken(req, url);
    let ua = sanitizeUserAgent(req.headers['user-agent']);
    // Emby 有的客户端/服务端探测请求不带 UA；用同一客户端 PlaybackInfo 里
    // 记录的 UA 兜底，仍然是“播放器自己的 UA”，不是固定的服务端 UA。
    if (!ua && cached && cached.ua) ua = cached.ua;
    if (!ua) {
      recordFallback(target, itemId, '播放请求没有 UA');
      if (logger && logger.info) logger.info('[115drive] media-proxy: Emby 播放请求缺少 UA，回退转发');
      return proxyRequest(target, req, res);
    }
    try {
      let mediaPath = cached ? cached.path : '';
      if (!mediaPath && apiKey) mediaPath = await fetchEmbyPath(target, itemId, mediaSourceId, apiKey);
      const location = mediaPath ? await resolvePath(target, mediaPath, ua) : null;
      if (location) {
        recordRedirect(target, itemId);
        if (logger && logger.info) logger.info(`[115drive] media-proxy: Emby 302 item=${itemId}`);
        return sendRedirect(res, location);
      }
      recordFallback(target, itemId, '没有取到播放地址');
      if (logger && logger.info) {
        logger.info(
          `[115drive] media-proxy: Emby 未取到播放地址 item=${itemId} token=${apiKey ? 'y' : 'n'} cached=${cached ? 'y' : 'n'}`,
        );
      }
    } catch (err) {
      stats[target].error += 1;
      recordFallback(target, itemId, err.message);
      if (logger && logger.warn) logger.warn(`[115drive] media-proxy: Emby 换链失败 ${err.message}`);
    }
    return proxyRequest(target, req, res);
  }

  async function handleFntvStream(target, req, res, url) {
    const mediaSourceId = String(url.searchParams.get('MediaSourceId') || '');
    const map = sources[target];
    let entry = mediaSourceId ? map.get(mediaSourceId) : null;
    if (!entry) {
      const itemMatch = /\/(?:videos|Items)\/([0-9a-f]{32})\//i.exec(url.pathname || '');
      if (itemMatch) entry = map.get(itemMatch[1]);
    }
    if (!entry) {
      recordFallback(target, '', '飞牛播放缓存未命中');
      if (logger && logger.info) logger.info('[115drive] media-proxy: 飞牛播放缓存未命中，回退转发');
      return proxyRequest(target, req, res);
    }
    const ua = sanitizeUserAgent(req.headers['user-agent']);
    if (!ua) {
      recordFallback(target, entry.itemId, '播放请求没有 UA');
      return proxyRequest(target, req, res);
    }
    try {
      const raw = await readStrmFile(entry.path);
      if (!raw) {
        recordFallback(target, entry.itemId, '没有读到 strm 文件');
        return proxyRequest(target, req, res);
      }
      const location = await resolvePath(target, raw, ua);
      if (location) {
        recordRedirect(target, entry.itemId);
        if (logger && logger.info) logger.info('[115drive] media-proxy: 飞牛影音 302');
        return sendRedirect(res, location);
      }
      recordFallback(target, entry.itemId, '没有取到播放地址');
    } catch (err) {
      stats[target].error += 1;
      recordFallback(target, entry.itemId, err.message);
      if (logger && logger.warn) logger.warn(`[115drive] media-proxy: 飞牛换链失败 ${err.message}`);
    }
    return proxyRequest(target, req, res);
  }

  async function handle(target, req, res, url) {
    // 兼容旧测试/旧调用：handle(req,res,url) 时按旧配置推断目标。
    if (typeof target !== 'string') {
      url = res;
      res = req;
      req = target;
      target = legacyTarget();
    }
    const cfg = targetConfig(target);
    if (!cfg.enabled) return sendError(res, 503, '媒体反代未启用');
    try {
      if (target === 'fntv') {
        const pathname = url.pathname || '';
        if ((FNT_STREAM_RE.test(pathname) || FNT_HLS_RE.test(pathname)) && (req.method === 'GET' || req.method === 'HEAD')) {
          return await handleFntvStream(target, req, res, url);
        }
        return proxyRequest(target, req, res, { bufferPlaybackInfo: /PlaybackInfo/i.test(pathname) });
      }
      return await handleEmby(target, req, res, url);
    } catch (err) {
      if (logger && logger.warn) logger.warn(`[115drive] media-proxy: ${err.message}`);
      if (!res.headersSent) sendError(res, 502, err.message);
      else res.destroy();
    }
  }

  function handleUpgrade(target, req, socket, head) {
    if (typeof target !== 'string') {
      head = socket;
      socket = req;
      req = target;
      target = legacyTarget();
    }
    const cfg = targetConfig(target);
    if (!cfg.enabled) {
      socket.destroy();
      return;
    }
    let upstream;
    try {
      upstream = upstreamUrl(cfg.upstream);
    } catch {
      socket.destroy();
      return;
    }
    const transport = upstream.protocol === 'https:' ? https : http;
    const targetPath = joinPath(upstream, new URL(req.url || '/', 'http://localhost'));
    const request = transport.request({
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: targetPath,
      headers: {
        ...forwardedHeaders(req, upstream),
        connection: 'Upgrade',
        upgrade: String(req.headers.upgrade || 'websocket'),
      },
    });
    request.on('upgrade', (response, upstreamSocket, upstreamHead) => {
      let raw = `HTTP/1.1 101 Switching Protocols\r\n`;
      const headers = response.rawHeaders || [];
      for (let i = 0; i + 1 < headers.length; i += 2) {
        raw += `${headers[i]}: ${headers[i + 1]}\r\n`;
      }
      raw += '\r\n';
      socket.write(raw);
      if (head && head.length) upstreamSocket.write(head);
      if (upstreamHead && upstreamHead.length) socket.write(upstreamHead);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
      upstreamSocket.on('error', () => socket.destroy());
      socket.on('error', () => upstreamSocket.destroy());
    });
    request.on('response', () => socket.destroy());
    request.on('error', () => socket.destroy());
    request.end();
  }

  function closeListeners() {
    const closing = [];
    for (const { server } of listeners.values()) {
      closing.push(
        new Promise((resolve) => {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          server.close(() => resolve());
          // close 回调在极老 Node 上可能不触发；最多等 800ms，不阻塞保存/退出。
          setTimeout(resolve, 800);
        }),
      );
    }
    listeners.clear();
    return Promise.all(closing).then(() => undefined);
  }

  /**
   * 按当前配置重建额外端口监听。8099 主端口由 server.js 自己处理，这里只监听
   * “分配给媒体反代且不是主端口”的目标。单个端口失败只记 error，不影响另一个。
   */
  async function sync() {
    await closeListeners();
    const cfg = config();
    const main = mainPort();
    for (const target of TARGETS) {
      errors[target] = '';
      const item = targetConfig(target);
      if (!cfg || !item.enabled || !item.upstream) continue;
      const port = Number(item.port);
      if (!Number.isInteger(port) || port === main) continue;
      const server = http.createServer((req, res) => {
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        let url;
        try {
          url = new URL(req.url || '/', 'http://localhost');
        } catch {
          res.writeHead(400);
          res.end();
          return;
        }
        handle(target, req, res, url).catch((err) => {
          if (logger && logger.warn) logger.warn(`[115drive] media-proxy(${target}): ${err.message}`);
          if (!res.headersSent) sendError(res, 502, `媒体反代失败：${err.message}`);
          else res.destroy();
        });
      });
      server.on('upgrade', (req, socket, head) => handleUpgrade(target, req, socket, head));
      server.on('clientError', (err, socket) => {
        if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      });
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, '0.0.0.0', resolve);
        });
        listeners.set(port, { server, target });
        if (logger && logger.info) logger.info(`[115drive] media-proxy(${target}): listening on ${port}`);
      } catch (err) {
        errors[target] = `端口 ${port} 监听失败：${err.code || err.message}`;
        try {
          server.close();
        } catch {
          // ignore
        }
      }
    }
    return status();
  }

  function close() {
    closeListeners().catch(() => {});
  }

  return {
    handle,
    handleUpgrade,
    targetForPort,
    sync,
    close,
    status,
    getStats,
    // 测试用
    _rememberPlaybackInfo: rememberPlaybackInfo,
    _sources: sources,
  };
}

module.exports = { createMediaProxy };
