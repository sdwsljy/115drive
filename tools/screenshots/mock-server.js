'use strict';

// 截图专用 mock 后端：只服务 web/ 静态文件并返回固定的演示数据。
// 不参与打包，也不改生产代码；用途是给应用商店截图提供稳定的界面内容。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const WEB = path.resolve(__dirname, '..', '..', 'web');
const PORT = Number(process.env.SHOT_PORT || 18086);

const now = Date.now();
const GB = 1024 ** 3;

const user = { userName: '林小满', userId: '8823571', vip: 1 };
const space = {
  total: 10 * 1024 * GB,
  used: 6.42 * 1024 * GB,
  remain: 3.58 * 1024 * GB,
  usedText: '6.42 TB',
  totalText: '10.00 TB',
  remainText: '3.58 TB',
};

const files = [
  { id: 'f01', name: '电影', isDir: true, size: 0, updatedAt: now / 1000 - 3600 },
  { id: 'f02', name: '剧集', isDir: true, size: 0, updatedAt: now / 1000 - 7200 },
  { id: 'f03', name: '照片与家庭录像', isDir: true, size: 0, updatedAt: now / 1000 - 86400 },
  { id: 'f04', name: '音乐', isDir: true, size: 0, updatedAt: now / 1000 - 172800 },
  { id: 'f05', name: '工作文档', isDir: true, size: 0, updatedAt: now / 1000 - 259200 },
  { id: 'f06', name: '软件与镜像', isDir: true, size: 0, updatedAt: now / 1000 - 345600 },
  { id: 'f07', name: '山海之间.2026.2160p.HDR.mkv', isDir: false, size: 18.6 * GB, updatedAt: now / 1000 - 1800 },
  { id: 'f08', name: '城市漫游.2025.1080p.mp4', isDir: false, size: 4.2 * GB, updatedAt: now / 1000 - 5400 },
  { id: 'f09', name: '周末露营照片.zip', isDir: false, size: 862 * 1024 * 1024, updatedAt: now / 1000 - 9000 },
  { id: 'f10', name: '项目资料汇总.pdf', isDir: false, size: 12.4 * 1024 * 1024, updatedAt: now / 1000 - 12000 },
  { id: 'f11', name: '轻音乐合辑.flac', isDir: false, size: 486 * 1024 * 1024, updatedAt: now / 1000 - 20000 },
  { id: 'f12', name: 'fnOS-2.0-安装镜像.iso', isDir: false, size: 2.1 * GB, updatedAt: now / 1000 - 30000 },
];

const downloads = [
  {
    id: 'd1', name: '山海之间.2026.2160p.HDR.mkv', status: 'running', total: 18.6 * GB,
    received: 11.8 * GB, percent: 63, speed: 42 * 1024 * 1024, target: '/vol1/1000/下载/电影',
    account: 'main', multiSource: true, sources: [{ accountId: 'main' }, { accountId: 'a8821001' }],
  },
  {
    id: 'd2', name: '城市漫游.2025.1080p.mp4', status: 'running', total: 4.2 * GB,
    received: 2.7 * GB, percent: 64, speed: 18 * 1024 * 1024, target: '/vol1/1000/下载/电影',
    account: 'a8821001',
  },
  {
    id: 'd3', name: '轻音乐合辑.flac', status: 'queued', total: 486 * 1024 * 1024,
    received: 0, percent: 0, target: '/vol1/1000/下载/音乐', account: 'main',
  },
  {
    id: 'd4', name: '周末露营照片.zip', status: 'done', total: 862 * 1024 * 1024,
    received: 862 * 1024 * 1024, percent: 100, target: '/vol1/1000/下载/照片', account: 'main',
  },
  {
    id: 'd5', name: '项目资料汇总.pdf', status: 'done', total: 12.4 * 1024 * 1024,
    received: 12.4 * 1024 * 1024, percent: 100, target: '/vol1/1000/下载/文档', account: 'main',
  },
  {
    id: 'd6', name: '旧剧集合集.2018.mkv', status: 'error', total: 6.8 * GB,
    received: 1.2 * GB, percent: 17, error: '源文件已被删除，请重新选择', account: 'main',
  },
];

const syncTasks = [
  {
    id: 's1',
    settings: {
      name: '电影库', localDir: '/vol1/1000/影视/电影', cloudPath: '/影视/电影',
      direction: 'both', deletePolicy: 'mirror', intervalMinutes: 30, concurrency: 2,
      enabled: true,
    },
    status: 'running', lastRunAt: now - 12 * 60 * 1000,
    progress: {
      percent: 62, total: 184, done: 114, failed: 0, pending: 3,
      bytes: 48.6 * GB, totalBytes: 78.2 * GB, speed: 36 * 1024 * 1024, etaSec: 840,
      current: '山海之间.2026.2160p.HDR.mkv', phase: 'transfer',
    },
  },
  {
    id: 's2',
    settings: {
      name: '照片自动备份', localDir: '/vol1/1000/照片', cloudPath: '/家庭照片',
      direction: 'up', deletePolicy: 'keep', intervalMinutes: 60, concurrency: 2,
      enabled: true,
    },
    status: 'done', lastRunAt: now - 26 * 60 * 1000,
    progress: { percent: 100, total: 326, done: 326, failed: 0 },
  },
  {
    id: 's3',
    settings: {
      name: '工作文档', localDir: '/vol1/1000/文档', cloudPath: '/工作',
      direction: 'both', deletePolicy: 'keep', intervalMinutes: 15, concurrency: 1,
      enabled: false,
    },
    status: 'paused', paused: true, lastRunAt: now - 3 * 60 * 60 * 1000,
    progress: { percent: 38, total: 92, done: 35, failed: 1, pending: 0, bytes: 1.2 * GB, totalBytes: 3.1 * GB },
  },
];

const offlineTasks = [
  { infoHash: 'h1', name: '山海之间.2026.2160p.HDR.mkv', status: 1, percent: 78, size: 18.6 * GB },
  { infoHash: 'h2', name: '城市漫游.2025.1080p.mp4', status: 1, percent: 41, size: 4.2 * GB },
  { infoHash: 'h3', name: '纪录片合集.2024', status: 0, percent: 0, size: 32.1 * GB },
  { infoHash: 'h4', name: '轻音乐合辑.flac', status: 2, percent: 100, size: 486 * 1024 * 1024 },
  { infoHash: 'h5', name: '老电影修复版.mkv', status: 2, percent: 100, size: 8.3 * GB },
  { infoHash: 'h6', name: '旅行纪录片.2025.4K', status: 1, percent: 96, size: 26.4 * GB },
  { infoHash: 'h7', name: '摄影素材包.zip', status: 2, percent: 100, size: 1.7 * GB },
  { infoHash: 'h8', name: '家宴录像.mp4', status: 0, percent: 0, size: 3.8 * GB },
];

const junkRules = [
  { id: 'zero', title: '空文件（0 字节）', builtin: true, enabled: true, risk: 'low', sizeEquals: 0, keywords: [], extensions: [], desc: '上传中断或占位产生的 0 字节文件，删除不会丢内容' },
  { id: 'thumb', title: '缩略图与系统缓存', builtin: true, enabled: true, risk: 'low', keywords: ['Thumbs.db', '.DS_Store', 'desktop.ini'], extensions: [], desc: 'Windows / macOS 自动生成的目录缓存' },
  { id: 'temp', title: '临时文件与下载残留', builtin: true, enabled: true, risk: 'medium', keywords: ['.tmp', '.part', '.crdownload'], extensions: [], desc: '下载器没来得及清理的半成品' },
  { id: 'oldpkg', title: '旧安装包', builtin: false, enabled: true, risk: 'medium', keywords: [], extensions: ['iso', 'dmg'], maxSize: 2 * GB, desc: '按后缀匹配，建议先确认没有还在用的系统镜像' },
];

const junkCandidates = [
  { id: 'j1', name: 'Thumbs.db', path: '/照片与家庭录像/2025/Thumbs.db', size: 128 * 1024, ruleId: 'thumb', ruleTitle: '缩略图与系统缓存', hit: '文件名命中 Thumbs.db' },
  { id: 'j2', name: '.DS_Store', path: '/工作文档/.DS_Store', size: 6 * 1024, ruleId: 'thumb', ruleTitle: '缩略图与系统缓存', hit: '文件名命中 .DS_Store' },
  { id: 'j3', name: '山海之间.2026.mkv.part', path: '/下载/山海之间.2026.mkv.part', size: 4.8 * GB, ruleId: 'temp', ruleTitle: '临时文件与下载残留', hit: '后缀命中 .part' },
  { id: 'j4', name: '项目资料.zip.crdownload', path: '/下载/项目资料.zip.crdownload', size: 762 * 1024 * 1024, ruleId: 'temp', ruleTitle: '临时文件与下载残留', hit: '关键词命中 .crdownload' },
  { id: 'j5', name: 'fnOS-1.9-安装镜像.iso', path: '/软件与镜像/fnOS-1.9-安装镜像.iso', size: 1.8 * GB, ruleId: 'oldpkg', ruleTitle: '旧安装包', hit: '后缀命中 iso' },
  { id: 'j6', name: '旧版系统.dmg', path: '/软件与镜像/旧版系统.dmg', size: 1.2 * GB, ruleId: 'oldpkg', ruleTitle: '旧安装包', hit: '后缀命中 dmg' },
  { id: 'j7', name: '新建文本文档.txt', path: '/工作文档/新建文本文档.txt', size: 0, ruleId: 'zero', ruleTitle: '空文件（0 字节）', hit: '大小 = 0 B' },
  { id: 'j8', name: 'desktop.ini', path: '/音乐/desktop.ini', size: 3 * 1024, ruleId: 'thumb', ruleTitle: '缩略图与系统缓存', hit: '文件名命中 desktop.ini' },
];

const junkResult = {
  ruleCount: 4,
  scope: 'all',
  scannedFiles: 18234,
  total: junkCandidates.length,
  wastedBytes: junkCandidates.reduce((sum, item) => sum + item.size, 0),
  truncated: false,
  signature: 'shot-signature',
  scannedAt: now,
  candidates: junkCandidates,
};

function strmPayload() {
  return {
    settings: {
      dir: '/vol1/1000/影视/STRM', baseUrl: '192.168.1.20', mode: 'auto', concurrency: 3,
      minSizeMB: 200, extensions: ['mkv', 'mp4', 'ts', 'm2ts'], excludes: ['sample', 'trailer', '预告'],
      enabled: true, intervalMinutes: 30, fullIntervalHours: 24, hasSecret: true,
      probeEnabled: true, probeTimeoutMs: 4000, linkCacheSeconds: 120, allowServerUaFallback: true,
    },
    state: 'idle',
    total: 1286,
    lastRunAt: now - 22 * 60 * 1000,
    lastMode: 'incremental',
    schedule: {
      enabled: true,
      nextIncrementalAt: now + 8 * 60 * 1000,
      nextFullAt: now + 23 * 3600 * 1000,
    },
    progress: { totalFiles: 1286, done: 1286, created: 12, removed: 0, failed: 0 },
    playUrl: 'http://192.168.1.20:8099/p',
    playStats: { redirect: 864, proxy: 402, fallback: 20, retry: 7, error: 3, lastMode: 'redirect', lastAt: now - 45 * 1000, lastError: '' },
    mediaPlayStats: {
      redirect: 184, fallback: 4, error: 1, lastMode: 'redirect', lastAt: now - 18 * 1000, lastItem: '60269', lastError: '',
      targets: {
        emby: { redirect: 126, fallback: 3, error: 0 },
        fntv: { redirect: 58, fallback: 1, error: 1 },
      },
    },
    playMode: 'auto',
    samples: [
      { relPath: '电影/山海之间.2026.2160p.HDR.strm', url: 'http://192.168.1.20:8099/p/f07?sig=demo' },
      { relPath: '剧集/城市漫游.S01E03.1080p.strm', url: 'http://192.168.1.20:8099/p/f21?sig=demo' },
      { relPath: '纪录片/蓝色星球.S01E01.strm', url: 'http://192.168.1.20:8099/p/f33?sig=demo' },
    ],
  };
}

function mediaProxyPayload(base = '192.168.1.20') {
  return {
    emby: {
      enabled: true, upstream: 'http://127.0.0.1:8096', port: 8099,
      playerUrl: `http://${base}:8099`,
    },
    fntv: {
      enabled: true, upstream: 'http://127.0.0.1:8005', port: 8098,
      playerUrl: `http://${base}:8098`,
    },
    mainPort: 8099, port: 8099, available: true, tcpMode: 'play',
    status: { listening: [{ port: 8099, target: 'emby' }, { port: 8098, target: 'fntv' }], errors: {}, mainPort: 8099 },
    enabled: true, type: 'emby', upstream: 'http://127.0.0.1:8096',
  };
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

function api(url) {
  const p = url.pathname;
  if (p === '/api/status') return { loggedIn: true, version: '2.0.3', user, space };
  if (p === '/api/overview') {
    return {
      user,
      space,
      offline: { used: 13, total: 50, remain: 37, consistent: true, taskCount: 3, unavailable: false },
      downloads: { running: 2, queued: 1, total: 6, concurrency: 3, dir: '/vol1/1000/下载', cacheDir: '/vol1/1000/下载/.cache' },
      index: { ready: true, total: 18234, scannedAt: now - 6 * 60 * 1000 },
      transfer: {
        download: { today: 3.42 * GB, total: 268.7 * GB },
        upload: { today: 1.18 * GB, total: 96.4 * GB },
      },
    };
  }
  if (p === '/api/index/tree') {
    const cid = url.searchParams.get('cid') || '0';
    if (cid !== '0') return { source: 'index', cid, path: [{ id: '0', name: '全部文件' }, { id: cid, name: '电影' }], files: [], total: 0 };
    return {
      source: 'index', cid: '0', path: [{ id: '0', name: '全部文件' }],
      files, total: files.length,
    };
  }
  if (p === '/api/nas/downloads') {
    return {
      tasks: downloads,
      status: {
        dir: '/vol1/1000/下载', cacheDir: '/vol1/1000/下载/.cache', concurrency: 3,
        running: 2, queued: 1,
      },
      transfer: { download: { today: 3.42 * GB, total: 268.7 * GB }, upload: { today: 1.18 * GB, total: 96.4 * GB } },
    };
  }
  if (p === '/api/sync') return { tasks: syncTasks, dirs: ['/vol1/1000/影视', '/vol1/1000/照片', '/vol1/1000/文档'] };
  if (p === '/api/strm') return strmPayload();
  if (p === '/api/media-proxy/settings') return mediaProxyPayload();
  if (p === '/api/offline') {
    return { tasks: offlineTasks, total: 18, quotaTotal: 50, quota: 37 };
  }
  if (p === '/api/share') {
    return {
      files: [
        { id: 'sh1', name: '山海之间.2026.2160p.HDR.mkv', isDir: false, size: 18.6 * GB },
        { id: 'sh2', name: '城市漫游.2025.1080p.mp4', isDir: false, size: 4.2 * GB },
        { id: 'sh3', name: '幕后花絮', isDir: true, size: 0 },
        { id: 'sh4', name: '字幕', isDir: true, size: 0 },
      ],
      share: { code: 'kz9ft9', password: '8f2a' },
    };
  }
  if (p === '/api/limits') {
    return {
      limits: { concurrency: 2, minIntervalMs: 400, maxPerMinute: 60, indexConcurrency: 1, indexIntervalMs: 800, indexPerMinute: 30 },
      usage: { pending: 0, stats: { requests: 1284, cacheHits: 312, retries: 4, throttled: 0 } },
      indexUsage: { pending: 0, stats: { requests: 86, retries: 1, throttled: 0 } },
      cacheSize: 421,
    };
  }
  if (p === '/api/accounts') {
    return {
      main: { userName: '林小满', uid: '8823571', vip: 1, status: { state: 'normal' }, usage: { today: 26.4 * GB, limit: 600 * GB } },
      accounts: [
        { id: 'a8821001', userName: '备用号', uid: '8821001', vip: 0, status: { state: 'normal' }, usage: { today: 18.2 * GB, limit: 600 * GB } },
        { id: 'a8821002', userName: '家人号', uid: '8821002', vip: 0, status: { state: 'cooling', reason: '限速冷却中，约 12 分钟后恢复' }, usage: { today: 42.8 * GB, limit: 600 * GB } },
      ],
      policy: { mode: 'always', limitGB: 600, minSpeedMB: 20, cooldownMinutes: 30, deleteAfterTransfer: false, shareFallback: true },
    };
  }
  if (p === '/api/index') {
    return {
      ready: true, state: 'ready', total: 18234, files: 16931, dirs: 1303,
      scannedAt: now - 6 * 60 * 1000, dirtyDirs: 0, schedule: { enabled: true, intervalMinutes: 30 },
    };
  }
  if (p === '/api/index/watch') return { settings: { watchSeconds: 15 } };
  if (p === '/api/nas/settings') {
    return {
      settings: {
        dir: '/vol1/1000/下载', cacheDir: '/vol1/1000/下载/.cache', multiSource: true,
        downloadConcurrency: 3, indexSettings: { watchSeconds: 15 },
      },
    };
  }
  if (p === '/api/storage') {
    return {
      indexDir: '/vol1/1000/115drive/index', cacheDir: '/vol1/1000/115drive/cache',
      volumes: [
        { path: '/vol1/1000', label: '存储空间 1', total: 8 * 1024 * GB, free: 2.1 * 1024 * GB },
        { path: '/vol2/1000', label: '存储空间 2', total: 4 * 1024 * GB, free: 3.2 * 1024 * GB },
      ],
    };
  }
  if (p === '/api/about') {
    return {
      version: '2.0.3', repo: 'github.com/sdwsljy/115drive',
      changelog: [
        { version: '2.0.3', date: '2026-12-05', items: ['应用更名为「115 网盘助手」', '应用介绍与截图更新'] },
        { version: '2.0.2', date: '2026-12-05', items: ['修复网关环境下预览/重建被误判跨站的问题'] },
        { version: '2.0.0', date: '2026-12-05', items: ['符号链接逃逸修复', '端口响应头与令牌失败退避'] },
      ],
    };
  }
  if (p === '/api/junk/rules') {
    return { rules: junkRules, signature: 'shot-signature', scannedSignature: 'shot-signature', scannedAt: now };
  }
  if (p === '/api/junk/scan') return junkResult;
  return {};
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  if (url.pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write('event: ready\ndata: {"ok":true}\n\n');
    const timer = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => clearInterval(timer));
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      // 截图时不产生写操作，直接成功，避免界面弹错；扫描返回固定结果。
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (url.pathname === '/api/junk/scan') sendJson(res, 200, junkResult);
        else sendJson(res, 200, { ok: true });
      });
      return;
    }
    try {
      sendJson(res, 200, api(url));
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const target = path.resolve(WEB, `.${rel}`);
  if (!target.startsWith(WEB + path.sep) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  const data = fs.readFileSync(target);
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'Content-Length': data.length,
  });
  res.end(data);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock server on http://127.0.0.1:${PORT}`);
});
