// 临时预览服务：只用于本地截图检查首页状态栏，不参与打包。
const http = require('http');
const fs = require('fs');
const path = require('path');

const WEB = path.join(__dirname, '..', 'web');
const PORT = Number(process.env.PORT || 18111);

const STATUS = {
  loggedIn: true,
  version: '0.3.2',
  user: { userId: 343920771, userName: '胖啥胖', vip: 1, face: '' },
  space: { total: 28.01 * 1024 ** 4, used: 14.68 * 1024 ** 4, remain: 13.33 * 1024 ** 4, totalText: '28.01 TB', usedText: '14.68 TB', remainText: '13.33 TB' },
};

const DL_TASKS = [
  { id: 'd1', name: '沙丘2.2024.2160p.mkv', status: 'idle',
        paused: true, total: 22.4 * 1024 ** 3, received: 8.9 * 1024 ** 3, percent: 40, speed: 7.3 * 1024 ** 2, pickCode: 'p1', error: '' },
  { id: 'd2', name: 'S01E01.mkv', status: 'queued', total: 1.8 * 1024 ** 3, received: 0, percent: 0, speed: 0, pickCode: 'p2', error: '' },
  { id: 'd3', name: '纪录片.mkv', status: 'done', total: 3.2 * 1024 ** 3, received: 3.2 * 1024 ** 3, percent: 100, speed: 0, pickCode: 'p3', error: '' },
  { id: 'd4', name: '老友记.S02.rar', status: 'error', total: 900 * 1024 ** 2, received: 120 * 1024 ** 2, percent: 13, speed: 0, pickCode: 'p4', error: '无法获取下载地址（电脑端：登录超时；网页端：文件大小超出限制）' },
  { id: 'd5', name: '预告片.mp4', status: 'interrupted', total: 200 * 1024 ** 2, received: 88 * 1024 ** 2, percent: 44, speed: 0, pickCode: 'p5', error: '应用重启，下载已中断' },
];

const OVERVIEW = {
  loggedIn: true,
  version: '0.3.2',
  user: STATUS.user,
  space: STATUS.space,
  offline: { total: 3000, used: 0, remain: 3000, consistent: true, taskRemain: 3000, taskCount: 0, packages: [] },
  downloads: { dir: '/vol2/1000/下载', concurrency: 3, running: 2, queued: 1, total: 9 },
  index: { ready: true, total: 119964, state: 'idle' },
  transfer: {
    day: '2026-11-30',
    download: { today: 13.2 * 1024 ** 3, total: 486.4 * 1024 ** 3 },
    upload: { today: 0.8 * 1024 ** 3, total: 32.6 * 1024 ** 3 },
  },
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

http
  .createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (code, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    if (url.pathname === '/api/status') return send(200, STATUS);
    if (url.pathname === '/api/overview') return send(200, OVERVIEW);
    if (url.pathname === '/api/index') {
      return send(200, { ...OVERVIEW.index, schedule: { enabled: true, description: '每天 03:00', nextScanAt: Date.now() + 3600e3 }, scanLimits: { concurrency: 1, minIntervalMs: 800, maxPerMinute: 40 }, scanUsage: { stats: { requests: 0 } } });
    }
    if (url.pathname === '/api/index/tree') {
      return send(200, {
        source: 'index',
        cid: '0',
        total: 4,
        offset: 0,
        path: [{ id: '0', name: '全部文件' }],
        files: [
          { id: '1', name: '电影电视剧', isDir: true, size: 0, updatedAt: Date.now() / 1000, thumb: '' },
          { id: '2', name: '手机相册', isDir: true, size: 0, updatedAt: Date.now() / 1000, thumb: '' },
          { id: '3', name: '纪录片.mkv', isDir: false, size: 3.2 * 1024 ** 3, pickCode: 'pc1', updatedAt: Date.now() / 1000, thumb: '' },
        ],
      });
    }
    if (url.pathname === '/api/nas/downloads') return send(200, { tasks: DL_TASKS, status: OVERVIEW.downloads });

    if (url.pathname === '/api/strm') {
      return send(200, {
        dir: '/vol1/1000/影视/STRM',
        baseUrl: '192.168.1.10',
        mode: 'auto',
        concurrency: 3,
        total: 1284,
        lastRunAt: Date.now() - 5 * 60 * 1000,
        state: 'idle',
        progress: { running: false, done: 1284, totalFiles: 1284, created: 12, removed: 3, failed: 0, current: '' },
        lastDryRun: {
          at: Date.now() - 6 * 60 * 1000,
          stats: { total: 1284, create: 12, update: 2, remove: 3, unchanged: 1270, filtered: 4211 },
          sample: [{ id: 'x1', relPath: '电影 / 2024 / 沙丘2.strm' }, { id: 'x2', relPath: '剧集 / 三体 / S01E01.strm' }],
          removedSample: [],
        },
        settings: {
          dir: '/vol1/1000/影视/STRM',
          baseUrl: '192.168.1.10',
          mode: 'auto',
          concurrency: 3,
          minSizeMB: 100,
          extensions: [],
          excludes: ['sample', 'trailer', '预告'],
          hasSecret: true,
        },
        'playMode': 'auto',
        'playStats': { redirect: 812, proxy: 96, fallback: 78 },
        playUrl: '/app/115drive/p',
        samples: [
          { relPath: '电影 / 2024 / 沙丘2.strm', url: 'http://192.168.1.10:5666/app/115drive/p/101?sig=abc123' },
          { relPath: '剧集 / 三体 / S01E01.strm', url: 'http://192.168.1.10:5666/app/115drive/p/102?sig=def456' },
        ],
        schedule: {
          enabled: true,
          intervalMinutes: 30,
          fullIntervalHours: 24,
          nextIncrementalAt: Date.now() + 25 * 60 * 1000,
          nextFullAt: Date.now() + 5 * 3600 * 1000,
          nextRunAt: Date.now() + 25 * 60 * 1000,
        },
      });
    }
    if (url.pathname === '/api/storage') {
      return send(200, {
        dataDir: '/vol1/@appdata/115drive/data',
        indexDir: '/vol1/@appdata/115drive/data/index',
        indexFile: '/vol1/@appdata/115drive/data/index/index-343920771.json',
        cacheDir: '/vol1/@appdata/115drive/data/cache',
        downloadDir: '/vol1/1000/downloads',
        prefs: {},
        volumes: [
          { path: '/vol1', free: 3.2 * 1024 ** 4, total: 12 * 1024 ** 4 },
          { path: '/vol2', free: 18.6 * 1024 ** 4, total: 20 * 1024 ** 4 },
        ],
        movable: true,
      });
    }
    if (url.pathname === '/api/junk/rules') {
      return send(200, {
        rules: [
          { id: 'zero', title: '空文件（0 字节）', desc: '下载失败或占位留下的空壳，删掉不影响任何内容。', risk: 'low', keywords: [], extensions: [], maxSize: 0, sizeEquals: 0, builtin: true, enabled: true },
          { id: 'system', title: '系统与缩略图缓存', desc: 'Thumbs.db、.DS_Store、desktop.ini 等系统自动生成的文件。', risk: 'low', keywords: ['thumbs.db', '.ds_store', 'desktop.ini'], extensions: [], maxSize: 0, sizeEquals: null, builtin: true, enabled: true },
          { id: 'temp', title: '临时与备份文件', desc: '.tmp/.bak/.old/下载中断产物。', risk: 'low', keywords: ['~$', '!ut'], extensions: ['.tmp', '.bak', '.old', '.crdownload'], maxSize: 0, sizeEquals: null, builtin: true, enabled: true },
          { id: 'web-text', title: '小型网页与文本', desc: '网页存档、网址快捷方式、说明文本。', risk: 'medium', keywords: [], extensions: ['.htm', '.html', '.mht', '.txt', '.url'], maxSize: 5 * 1024 * 1024, sizeEquals: null, builtin: true, enabled: true },
          { id: 'promo', title: '推广与引流文案', desc: '影片资源里附带的广告、最新网址、加群等文案。', risk: 'medium', keywords: ['最新地址', '最新网址', '加群', '公众号', '广告', '推广'], extensions: [], maxSize: 0, sizeEquals: null, builtin: true, enabled: true },
          { id: 'promo-wide', title: '广泛推广关键词（谨慎）', desc: '覆盖更广，也容易误伤正常文件。', risk: 'high', keywords: ['美女裸聊', '澳门赌场', '皇冠赌场', '影视联盟'], extensions: [], maxSize: 0, sizeEquals: null, builtin: true, enabled: false },
        ],
        signature: 'a1b2c3d4',
        scannedSignature: 'a1b2c3d4',
        scannedAt: Date.now() - 3600 * 1000,
        indexed: { ready: true, total: 119964, files: 113887, dirs: 6077 },
      });
    }
    if (url.pathname === '/api/junk/scan') {
      return send(200, {
        scope: 'all',
        cids: [],
        candidates: [
          { id: 'f1', name: 'Thumbs.db', size: 24576, parentId: '11', path: '电影电视剧 / 2024', ruleId: 'system', ruleTitle: '系统与缩略图缓存', hit: 'thumbs.db', updatedAt: 0 },
          { id: 'f2', name: 'sample.mkv', size: 12582912, parentId: '12', path: '电影电视剧 / 2023', ruleId: 'temp', ruleTitle: '临时与备份文件', hit: '.part', updatedAt: 0 },
          { id: 'f3', name: '新建文本文档.txt', size: 0, parentId: '13', path: '手机相册', ruleId: 'zero', ruleTitle: '空文件（0 字节）', hit: '0 B', updatedAt: 0 },
          { id: 'f4', name: '最新地址.txt', size: 1024, parentId: '14', path: '备份', ruleId: 'promo', ruleTitle: '推广与引流文案', hit: '最新地址', updatedAt: 0 },
          { id: 'f5', name: 'Thumbs.db', size: 8192, parentId: '15', path: '备份 / 老照片', ruleId: 'system', ruleTitle: '系统与缩略图缓存', hit: 'thumbs.db', updatedAt: 0 },
        ],
        total: 5,
        byRule: { system: 2, temp: 1, zero: 1, promo: 1 },
        truncated: false,
        wastedBytes: 12615680,
        scannedFiles: 113887,
        signature: 'a1b2c3d4',
        scannedAt: Date.now(),
      });
    }
  if (url.pathname === '/api/limits') return send(200, { limits: { concurrency: 2, minIntervalMs: 400, maxPerMinute: 60, downloadConcurrency: 2, indexConcurrency: 1, indexIntervalMs: 800, indexPerMinute: 40 }, usage: { stats: {} }, indexUsage: { stats: {} }, cacheSize: 0, downloadConcurrency: 2 });
    if (url.pathname === '/api/sync') {
      return send(200, {
        running: 0,
        dirs: ['/vol1', '/vol2'],
        tasks: [
          {
            id: 'tk1',
            settings: {
              name: '照片备份',
              enabled: true,
              localDir: '/vol1/1000/照片',
              cloudCid: '123456',
              cloudPath: '全部文件/备份/照片',
              direction: 'both',
              deletePolicy: 'mirror',
              intervalMinutes: 30,
              concurrency: 2,
              maxFileMB: 0,
              excludes: ['.DS_Store'],
            },
            status: 'idle',
            paused: true,
            error: '',
            lastRunAt: Date.now() - 12 * 60 * 1000,
            lastSummary: { uploads: 3, downloads: 5, deletions: 0, conflicts: 1, skipped: 812 },
            progress: {
        phase: 'paused',
        done: 6,
        total: 8,
        uploaded: 3,
        downloaded: 3,
        deletedLocal: 0,
        deletedCloud: 0,
        skipped: 0,
        conflicts: 0,
        failed: 0,
        current: '照片/2024/IMG_0007.jpg',
        bytes: 104857600,
        totalBytes: 209715200,
        currentSize: 4194304,
        currentReceived: 2097152,
        speed: 3670016,
        percent: 50,
        etaSec: 29,
      },
            entries: 820,
            nextRunAt: Date.now() + 18 * 60 * 1000,
          },
          {
            id: 'tk2',
            settings: {
              name: '文档单向备份',
              enabled: false,
              localDir: '/vol2/1000/文档',
              cloudCid: '0',
              cloudPath: '全部文件',
              direction: 'up',
              deletePolicy: 'keep',
              intervalMinutes: 60,
              concurrency: 1,
              maxFileMB: 50,
              excludes: ['*.tmp'],
            },
            status: 'idle',
            error: '',
            lastRunAt: Date.now() - 3 * 3600 * 1000,
            lastSummary: { uploads: 12, downloads: 0, deletions: 0, conflicts: 0, skipped: 340 },
            progress: {},
            entries: 340,
            nextRunAt: 0,
          },
        ],
      });
    }
  if (/^\/api\/sync\/tasks\/[^/]+\/preview$/.test(url.pathname)) {
    return send(200, {
      taskId: 'tk1',
      taskName: '照片备份',
      total: 8,
      localFiles: 820,
      cloudFiles: 815,
      stats: { uploads: 3, downloads: 5, deleteLocal: 0, deleteCloud: 0, skipped: 812, conflicts: 1 },
      actions: [
        { type: 'upload', rel: '2024/春节/DSC_0001.jpg', size: 4_120_000, reason: 'new-local' },
        { type: 'upload', rel: '2024/春节/DSC_0002.jpg', size: 3_980_000, reason: 'new-local' },
        { type: 'download', rel: '2024/海边/IMG_2231.mov', size: 88_000_000, reason: 'new-cloud' },
        { type: 'download', rel: '2024/海边/IMG_2232.mov', size: 91_000_000, reason: 'new-cloud' },
        { type: 'upload', rel: '截图/1.png', size: 220_000, reason: 'local-newer', conflict: true },
      ],
    });
  }
  if (url.pathname === '/api/nas/settings') return send(200, { ...OVERVIEW.downloads, cacheDir: '/vol1/@appdata/115drive/cache', segments: 2, segmentMinBytes: 256 * 1024 * 1024, hostPicker: false });
    if (url.pathname.startsWith('/api/')) return send(200, {});

    const rel = url.pathname === '/' || url.pathname === '' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const file = path.join(WEB, rel);
    if (!file.startsWith(WEB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(404, 'not found', 'text/plain');
    send(200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
  })
  .listen(PORT, '127.0.0.1', () => console.log(`preview on http://127.0.0.1:${PORT}/`));
