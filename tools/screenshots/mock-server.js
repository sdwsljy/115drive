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

const recycleItems = [
  { id: 'r1', name: '旧版电影合集', type: 'folder', size: 0, deletedAt: now / 1000 - 24 * 3600, cid: 'f1', parentName: '电影/动作', status: 'normal' },
  { id: 'r2', name: '流浪地球.2019.2160p.mkv', type: 'file', size: 18.6 * GB, deletedAt: now / 1000 - 26 * 3600, cid: 'f1', parentName: '电影/科幻', status: 'normal' },
  { id: 'r3', name: '三体.S01E01.2160p.mkv', type: 'file', size: 6.8 * GB, deletedAt: now / 1000 - 29 * 3600, cid: 'f2', parentName: '电视剧/三体/Season 01', status: 'normal' },
  { id: 'r4', name: 'sample.mkv', type: 'file', size: 12.4 * 1024 * 1024, deletedAt: now / 1000 - 2 * 3600, cid: 'f2', parentName: '电视剧/三体/Season 01', status: 'normal' },
  { id: 'r5', name: '进击的巨人', type: 'folder', size: 0, deletedAt: now / 1000 - 3 * 3600, cid: 'f2', parentName: '电视剧/日番', status: 'restoring' },
  { id: 'r6', name: '预告片.mp4', type: 'file', size: 88.2 * 1024 * 1024, deletedAt: now / 1000 - 4 * 3600, cid: 'f1', parentName: '电影/预告', status: 'normal' },
  { id: 'r7', name: '新建文本文档.txt', type: 'file', size: 1.2 * 1024, deletedAt: now / 1000 - 5 * 3600, cid: 'f1', parentName: '备份', status: 'normal' },
].map((it) => ({ ...it, expireAt: it.deletedAt + 30 * 24 * 3600 }));

function recycleList(url) {
  const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
  const limit = Math.max(1, Math.min(115, Number(url.searchParams.get('limit')) || 115));
  const items = recycleItems.slice(offset, offset + limit);
  return {
    items,
    total: recycleItems.length,
    offset,
    limit,
    hasMore: offset + items.length < recycleItems.length,
  };
}

function strmPayload() {
  return {
    settings: {
      dir: '/vol1/1000/影视/STRM', baseUrl: '192.168.1.20', mode: 'auto', concurrency: 3,
      minSizeMB: 200, extensions: ['mkv', 'mp4', 'ts', 'm2ts'], excludes: ['sample', 'trailer', '预告'],
      enabled: true, intervalMinutes: 30, fullIntervalHours: 24, hasSecret: true,
      port: 8099, migrationRequired: false,
      probeEnabled: true, probeTimeoutMs: 4000, linkCacheSeconds: 120, allowServerUaFallback: true,
      scope: 'folders', cids: ['f1', 'f2'],
    },
    scope: 'folders',
    cids: ['f1', 'f2'],
    folders: [
      { cid: 'f1', name: '电影', path: '电影' },
      { cid: 'f2', name: '剧集', path: '剧集' },
    ],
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
      redirect: 126, fallback: 3, error: 0, lastMode: 'redirect', lastAt: now - 18 * 1000, lastItem: '60269', lastError: '',
      targets: {
        emby: { redirect: 126, fallback: 3, error: 0 },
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
    mainPort: 8099, port: 8099, available: true, tcpMode: 'play',
    status: { listening: [{ port: 8099, target: 'emby' }], errors: {}, mainPort: 8099 },
    enabled: true, type: 'emby', upstream: 'http://127.0.0.1:8096',
  };
}

// ---------------------------------------------------------------- 影视整理（2.4.0）演示数据
// 仅用于截图：所有写操作都返回成功，不产生任何真实修改，也不访问真实后端 / 115 / TMDB。

const orgStrategyYaml = [
  '# 二级分类策略示例：movie / tv 下按顺序匹配，命中第一条即停止',
  'movie:',
  '  - 动作',
  '  - 科幻',
  '  - 悬疑',
  '  - 剧情',
  '  - 喜剧',
  '  - 动画',
  '  - 纪录片',
  '  - 其他',
  'tv:',
  '  - 国产剧',
  '  - 美剧',
  '  - 日剧',
  '  - 韩剧',
  '  - 动画',
  '  - 纪录片',
  '  - 综艺',
  '  - 其他',
].join('\n');

function orgStrategyPayload() {
  return {
    source: 'builtin', effective: 'builtin', ok: true, hash: 'demo-strategy-hash',
    errors: [], warnings: [],
    categories: {
      movie: ['动作', '科幻', '悬疑', '剧情', '喜剧', '动画', '纪录片', '其他'],
      tv: ['国产剧', '美剧', '日剧', '韩剧', '动画', '纪录片', '综艺', '其他'],
    },
    yaml: orgStrategyYaml,
  };
}

function orgSettingsPayload() {
  return {
    sourceFolders: [{ cid: 'd3', name: '下载', path: '/下载' }],
    targetRoot: { cid: '0', name: '网盘根目录', path: '/' },
    mode: 'move',
    mediaTypes: 'all',
    categoryEnabled: true,
    movieTemplate: '{{title}}{% if year %} ({{year}}){% endif %}/{{title}}{% if year %} ({{year}}){% endif %}{% if part %}-{{part}}{% endif %}{% if videoFormat %} - {{videoFormat}}{% endif %}{{fileExt}}',
    tvTemplate: '{{title}}{% if year %} ({{year}}){% endif %}/Season {{season}}/{{title}} - {{season_episode}}{% if part %}-{{part}}{% endif %}{% if episode %} - 第 {{episode}} 集{% endif %}{{fileExt}}',
    overwrite: false,
    extensions: ['mkv', 'mp4', 'ts', 'm2ts', 'avi', 'mov', 'wmv', 'flv', 'rmvb', 'webm'],
    excludeWords: ['sample', 'trailer', '预告', '花絮'],
    minSizeMB: 50,
    maxDepth: 8,
    maxItems: 500,
    metadata: {
      tmdbEnabled: true, tmdbKeyConfigured: true, tmdbKeyMasked: '••••••••3f9a',
      tmdbBase: 'https://api.themoviedb.org/3', tmdbProxyConfigured: true,
      tmdbProxy: 'http://127.0.0.1:7890',
      language: 'zh-CN',
    },
    auto: {
      enabled: true, mode: 'preview',
      schedule: { mode: 'daily', time: '03:30', hours: 6, enabled: true },
    },
  };
}

function orgBaseItem(o) {
  return Object.assign({
    id: '', fileId: '', sourceCid: 'd3', sourcePid: '', sourceName: '', sourceRelPath: '', size: 0, fileExt: '',
    mediaType: 'movie', title: '', originalTitle: '', year: null, season: null, episode: null, episodeEnd: null, episodeTitle: '',
    category: '其他', targetDirPath: '/电影/其他', targetName: '', status: 'ready', confidence: 'high',
    reasons: [], conflict: null, overwrite: false, selected: false, excluded: false, extra: false, attachments: [],
    result: null, overridden: false, _needsConfirm: false,
  }, o);
}

function orgPreviewItems() {
  return [
    orgBaseItem({
      id: 'o-m1', fileId: 'f-o1', sourceName: '山海之间.2026.2160p.HDR.mkv',
      sourceRelPath: '下载/电影/山海之间.2026.2160p.HDR.mkv', size: 18.6 * GB, fileExt: '.mkv',
      mediaType: 'movie', title: '山海之间', year: 2026, category: '科幻',
      targetDirPath: '/电影/科幻', targetName: '山海之间 (2026).mkv', status: 'ready', confidence: 'high',
      selected: true, reasons: ['文件名解析：标题「山海之间」/ 年份 2026', 'TMDB 匹配：山海之间 (2026)'],
      tmdbId: 800001,
    }),
    orgBaseItem({
      id: 'o-m2', fileId: 'f-o2', sourceName: '城市漫游.2025.1080p.mp4',
      sourceRelPath: '下载/电影/城市漫游.2025.1080p.mp4', size: 4.2 * GB, fileExt: '.mp4',
      mediaType: 'movie', title: '城市漫游', year: 2025, category: '剧情',
      targetDirPath: '/电影/剧情', targetName: '城市漫游 (2025).mp4', status: 'ready', confidence: 'high',
      selected: true, reasons: ['文件名解析：标题「城市漫游」/ 年份 2025', 'TMDB 匹配：城市漫游 (2025)'],
      tmdbId: 800002,
    }),
    orgBaseItem({
      id: 'o-t1', fileId: 'f-o3', sourceName: '蓝色星球.S01E01.1080p.mkv',
      sourceRelPath: '下载/剧集/蓝色星球/蓝色星球.S01E01.1080p.mkv', size: 2.8 * GB, fileExt: '.mkv',
      mediaType: 'tv', title: '蓝色星球', year: 2006, season: 1, episode: 1, episodeEnd: 1,
      category: '纪录片', targetDirPath: '/电视剧/纪录片', targetName: '蓝色星球 - S01E01.mkv',
      status: 'ready', confidence: 'high', selected: true,
      reasons: ['剧集识别：S01E01', 'TMDB 匹配：蓝色星球 (2006)'],
      tmdbId: 900001,
    }),
    orgBaseItem({
      id: 'o-t2', fileId: 'f-o4', sourceName: '蓝色星球.S01E02.1080p.mkv',
      sourceRelPath: '下载/剧集/蓝色星球/蓝色星球.S01E02.1080p.mkv', size: 2.9 * GB, fileExt: '.mkv',
      mediaType: 'tv', title: '蓝色星球', year: 2006, season: 1, episode: 2, episodeEnd: 2,
      category: '纪录片', targetDirPath: '/电视剧/纪录片', targetName: '蓝色星球 - S01E02.mkv',
      status: 'ready', confidence: 'high', selected: true,
      reasons: ['剧集识别：S01E02', 'TMDB 匹配：蓝色星球 (2006)'],
      tmdbId: 900001,
    }),
    orgBaseItem({
      id: 'o-w1', fileId: 'f-o5', sourceName: '蓝色星球.S01E03.1080p.mkv',
      sourceRelPath: '下载/剧集/蓝色星球/蓝色星球.S01E03.1080p.mkv', size: 2.7 * GB, fileExt: '.mkv',
      mediaType: 'tv', title: '蓝色星球', year: 2006, season: 1, episode: 3, episodeEnd: 3,
      category: '纪录片', targetDirPath: '/电视剧/纪录片', targetName: '蓝色星球 - S01E03.mkv',
      status: 'ready', confidence: 'high', overwrite: true, selected: false,
      reasons: ['剧集识别：S01E03', '目标位置已存在同名文件，执行时将覆盖（旧文件进入回收站）'],
      tmdbId: 900001,
    }),
    orgBaseItem({
      id: 'o-m3', fileId: 'f-o6', sourceName: '老电影修复版.mkv',
      sourceRelPath: '下载/电影/老电影修复版.mkv', size: 8.3 * GB, fileExt: '.mkv',
      mediaType: 'movie', title: '老电影修复版', year: null, category: '其他',
      targetDirPath: '/电影/其他', targetName: '老电影修复版.mkv', status: 'needs-confirm', confidence: 'low',
      selected: false, _needsConfirm: true,
      reasons: ['缺少年份信息，标题可能不准确', 'TMDB 未找到精确匹配，请确认或手动修正'],
    }),
    orgBaseItem({
      id: 'o-c1', fileId: 'f-o7', sourceName: '纪录片合集.2024.mkv',
      sourceRelPath: '下载/电影/纪录片合集.2024.mkv', size: 6.8 * GB, fileExt: '.mkv',
      mediaType: 'movie', title: '纪录片合集', year: 2024, category: '纪录片',
      targetDirPath: '/电影/纪录片', targetName: '纪录片合集 (2024).mkv', status: 'conflict', confidence: 'medium',
      selected: false,
      reasons: ['文件名解析：标题「纪录片合集」/ 年份 2024'],
      conflict: { type: 'target-exists', message: '目标已存在同名文件：/电影/纪录片/纪录片合集 (2024).mkv' },
    }),
    orgBaseItem({
      id: 'o-x1', fileId: 'f-o8', sourceName: '预告片-山海之间.mp4',
      sourceRelPath: '下载/电影/预告片-山海之间.mp4', size: 86 * 1024 * 1024, fileExt: '.mp4',
      mediaType: 'movie', title: '预告片-山海之间', year: 2026, category: '其他', excluded: true,
      targetDirPath: '/电影/其他', targetName: '预告片-山海之间.mp4', status: 'excluded', confidence: 'low',
      selected: false, reasons: ['命中排除词「预告」，已排除'],
    }),
  ];
}

function orgCountsOf(items) {
  const c = { videos: items.length, ready: 0, needsConfirm: 0, conflicts: 0, excluded: 0, done: 0, partial: 0, failed: 0, skipped: 0, unknown: 0 };
  for (const it of items) {
    if (it.excluded) c.excluded += 1;
    else if (it.conflict) c.conflicts += 1;
    else if (it.status === 'needs-confirm') c.needsConfirm += 1;
    else if (it.status === 'ready') c.ready += 1;
    else if (it.status === 'done') c.done += 1;
    else if (it.status === 'partial') c.partial += 1;
    else if (it.status === 'failed') c.failed += 1;
    else if (it.status === 'skipped') c.skipped += 1;
    else if (it.status === 'unknown') c.unknown += 1;
  }
  return c;
}

// 行内修正的 mock 覆盖：键为 item id，值为 patch 合并结果；restoreAuto 时移除。
const orgOverrides = new Map();

function orgPreviewPlan() {
  const items = orgPreviewItems().map((it) => {
    const ov = orgOverrides.get(String(it.id));
    if (!ov) return it;
    const next = { ...it, ...ov, overridden: true };
    if ('category' in ov) next.categoryOverridden = true;
    if ('targetDirPath' in ov || 'targetName' in ov) next.targetOverridden = true;
    if ('excluded' in ov) {
      next.excluded = !!ov.excluded;
      next.status = ov.excluded ? 'excluded' : 'ready';
      next.selected = false;
    }
    return next;
  });
  const counts = orgCountsOf(items);
  const updatedAt = now - 3 * 60 * 1000;
  return {
    jobId: 'job-demo-preview', createdAt: updatedAt - 20 * 1000, updatedAt, version: 5,
    auto: false, state: 'preview', phase: 'preview', stale: false, staleReason: '',
    counts, items, batches: [],
    estimated: { batches: 2, requests: 8, seconds: 60 },
    linkage: {
      index: { ready: true }, strm: { configured: true, dir: '/vol1/1000/影视/STRM' },
      mediaProxy: { enabled: true, type: 'emby' },
      details: ['执行后将刷新索引并同步 STRM / 媒体反代缓存（若已启用）'],
    },
    warnings: ['「老电影修复版.mkv」缺少年份信息，已归入「其他」分类，请人工确认'],
    sourceFolders: [{ cid: 'd3', name: '下载', path: '/下载' }],
    targetRoot: { cid: '0', name: '网盘根目录', path: '/' },
    error: '', lastThrottleError: null, pauseReason: '', cancelRequested: false, pauseRequested: false,
  };
}

function orgTaskSummary(plan) {
  return {
    jobId: plan.jobId, state: plan.state, phase: plan.phase, auto: !!plan.auto,
    counts: plan.counts, progress: { done: 0, total: plan.items.length, batches: 0, totalBatches: 2 },
    updatedAt: plan.updatedAt, stale: !!plan.stale, pauseReason: '', lastThrottleError: null,
  };
}

function organizeHistory() {
  const done = now - 25 * 3600 * 1000;
  const donePlan = {
    jobId: 'job-demo-auto-1', createdAt: done - 3600 * 1000, updatedAt: done, finishedAt: done,
    auto: true, state: 'completed', phase: 'done', stale: false, staleReason: '', error: '',
    counts: { videos: 8, ready: 0, needsConfirm: 0, conflicts: 0, excluded: 1, done: 6, partial: 0, failed: 1, skipped: 0, unknown: 0 },
    items: [], batches: [], estimated: { batches: 2, requests: 8, seconds: 60 },
    linkage: { index: { ready: true }, strm: { configured: true, dir: '/vol1/1000/影视/STRM' }, mediaProxy: { enabled: true, type: 'emby' }, details: ['索引已更新；STRM 新增 6 个文件'] },
    warnings: [], sourceFolders: [{ cid: 'd3', name: '下载', path: '/下载' }],
    targetRoot: { cid: '0', name: '网盘根目录', path: '/' },
  };
  const failedPlan = {
    jobId: 'job-demo-manual-1', createdAt: now - 3 * 3600 * 1000, updatedAt: now - 3 * 3600 * 1000 + 90 * 1000,
    finishedAt: now - 3 * 3600 * 1000 + 90 * 1000, auto: false, state: 'failed', phase: 'done',
    stale: false, staleReason: '', error: '部分条目执行失败：目标位置不可写',
    counts: { videos: 4, ready: 0, needsConfirm: 0, conflicts: 0, excluded: 0, done: 3, partial: 0, failed: 1, skipped: 0, unknown: 0 },
    items: [], batches: [], estimated: { batches: 1, requests: 4, seconds: 30 },
    linkage: { index: { ready: true }, strm: { configured: true, dir: '/vol1/1000/影视/STRM' }, mediaProxy: { enabled: true, type: 'emby' }, details: [] },
    warnings: [], sourceFolders: [{ cid: 'd3', name: '下载', path: '/下载' }],
    targetRoot: { cid: '0', name: '网盘根目录', path: '/' },
  };
  return {
    items: [
      { jobId: donePlan.jobId, state: donePlan.state, phase: donePlan.phase, auto: true, counts: donePlan.counts, createdAt: donePlan.createdAt, updatedAt: donePlan.updatedAt, finishedAt: donePlan.finishedAt, error: '', sources: donePlan.sourceFolders },
      { jobId: failedPlan.jobId, state: failedPlan.state, phase: failedPlan.phase, auto: false, counts: failedPlan.counts, createdAt: failedPlan.createdAt, updatedAt: failedPlan.updatedAt, finishedAt: failedPlan.finishedAt, error: failedPlan.error, sources: failedPlan.sourceFolders },
    ],
  };
}

function orgHistoryDetailPlan(jobId) {
  const doneAt = now - 25 * 3600 * 1000;
  if (String(jobId) === 'job-demo-auto-1') {
    const items = orgPreviewItems().map((it, idx) => {
      if (idx === 5) {
        return Object.assign({}, it, {
          status: 'failed', selected: false, excluded: false, conflict: null, overwrite: false,
          error: '目标位置已存在同名文件，且未允许覆盖',
          result: { note: '未移动' },
        });
      }
      return Object.assign({}, it, {
        status: it.excluded ? 'skipped' : 'done', selected: false, conflict: null, overwrite: false,
        error: '', result: { note: it.excluded ? '已排除，未执行' : '已移动' }, extra: false,
      });
    });
    return {
      jobId: 'job-demo-auto-1', createdAt: doneAt - 3600 * 1000, updatedAt: doneAt, finishedAt: doneAt,
      auto: true, state: 'completed', phase: 'done', stale: false, staleReason: '', error: '',
      counts: { videos: items.length, ready: 0, needsConfirm: 0, conflicts: 0, excluded: 0, done: 6, partial: 0, failed: 1, skipped: 1, unknown: 0 },
      items,
      linkage: { index: { ready: true }, strm: { configured: true, dir: '/vol1/1000/影视/STRM' }, mediaProxy: { enabled: true, type: 'emby' }, details: ['索引已更新；STRM 新增 6 个文件'] },
      warnings: [],
    };
  }
  return {
    jobId: String(jobId), createdAt: now - 3 * 3600 * 1000, updatedAt: now - 3 * 3600 * 1000 + 90 * 1000,
    finishedAt: now - 3 * 3600 * 1000 + 90 * 1000, auto: false, state: 'failed', phase: 'done',
    stale: false, staleReason: '', error: '部分条目执行失败：目标位置不可写',
    counts: { videos: 2, ready: 0, needsConfirm: 0, conflicts: 0, excluded: 0, done: 1, partial: 0, failed: 1, skipped: 0, unknown: 0 },
    items: [
      orgBaseItem({
        id: 'o-h1', fileId: 'f-h1', sourceName: '城市漫游.2025.1080p.mp4', sourceRelPath: '下载/电影/城市漫游.2025.1080p.mp4',
        size: 4.2 * GB, fileExt: '.mp4', mediaType: 'movie', title: '城市漫游', year: 2025, category: '剧情',
        targetDirPath: '/电影/剧情', targetName: '城市漫游 (2025).mp4', status: 'done', confidence: 'high',
        result: { note: '已移动' },
      }),
      orgBaseItem({
        id: 'o-h2', fileId: 'f-h2', sourceName: '老电影修复版.mkv', sourceRelPath: '下载/电影/老电影修复版.mkv',
        size: 8.3 * GB, fileExt: '.mkv', mediaType: 'movie', title: '老电影修复版', category: '其他',
        targetDirPath: '/电影/其他', targetName: '老电影修复版.mkv', status: 'failed', confidence: 'low',
        error: '目标位置不可写（目录权限不足）', result: { note: '未移动' },
      }),
    ],
    linkage: { index: { ready: true }, strm: { configured: true, dir: '/vol1/1000/影视/STRM' }, mediaProxy: { enabled: true, type: 'emby' }, details: [] },
    warnings: [],
  };
}

function organizePayload() {
  const plan = orgPreviewPlan();
  const strategy = orgStrategyPayload();
  return {
    settings: orgSettingsPayload(),
    status: {
      loaded: true, busy: false, activeJob: null, lastJob: orgTaskSummary(plan),
      stale: false, staleReason: '', currentPlanId: plan.jobId,
      auto: {
        enabled: true, mode: 'preview', nextRunAt: now + 5 * 3600 * 1000,
        lastRunAt: now - 8 * 3600 * 1000,
        lastResult: 'completed',
      },
      strategy: { source: strategy.source, effective: strategy.effective, ok: strategy.ok, errors: strategy.errors, warnings: strategy.warnings, hash: strategy.hash },
      dependencies: {
        loggedIn: true, index: { ready: true },
        strm: { configured: true, dir: '/vol1/1000/影视/STRM' },
        tmdb: { enabled: true, keyConfigured: true },
      },
    },
    throttle: {
      global: {
        options: { concurrency: 4, minIntervalMs: 600, maxPerMinute: 60, cooldownMs: 60000 },
        stats: { requests: 1284, cacheHits: 312, retries: 4, throttled: 0 },
        running: 0, pending: 0, windowCount: 12, cooldownMs: 0,
      },
      task: null,
    },
    strategy: { source: strategy.source, effective: strategy.effective, ok: strategy.ok, errors: strategy.errors, warnings: strategy.warnings, hash: strategy.hash },
    dependencies: {
      loggedIn: true, index: { ready: true },
      strm: { configured: true, dir: '/vol1/1000/影视/STRM' },
      tmdb: { enabled: true, keyConfigured: true },
    },
  };
}

function organizeDirs(cid) {
  const table = {
    '0': [
      { id: 'd1', name: '电影' }, { id: 'd2', name: '剧集' }, { id: 'd3', name: '下载' },
      { id: 'd4', name: '动画' }, { id: 'd5', name: '纪录片' }, { id: 'd6', name: '综艺' },
    ],
    'd3': [
      { id: 'd31', name: '电影' }, { id: 'd32', name: '剧集' },
      { id: 'd33', name: '待整理' }, { id: 'd34', name: '已看' },
    ],
    'd1': [{ id: 'd11', name: '科幻' }, { id: 'd12', name: '剧情' }, { id: 'd13', name: '纪录片' }],
    'd2': [{ id: 'd21', name: '纪录片' }, { id: 'd22', name: '美剧' }, { id: 'd23', name: '国产剧' }],
    'd31': [{ id: 'd311', name: '2025' }, { id: 'd312', name: '2026' }],
    'd32': [{ id: 'd321', name: '蓝色星球' }, { id: 'd322', name: '城市漫游' }],
  };
  const key = String(cid || '0');
  const dirs = table[key] || [];
  return { cid: key, dirs, total: dirs.length };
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
  if (p === '/api/organize') return organizePayload();
  if (p === '/api/organize/dirs') return organizeDirs(url.searchParams.get('cid') || '0');
  if (p === '/api/nas/files') {
    return {
      path: '/vol1/1000/下载', parent: null,
      dirs: [{ name: '电影', path: '/vol1/1000/下载/电影' }, { name: '剧集', path: '/vol1/1000/下载/剧集' }],
      files: [{ name: '山海之间.2026.2160p.HDR.mkv', path: '/vol1/1000/下载/山海之间.2026.2160p.HDR.mkv', size: 18.6 * GB }],
      roots: ['/vol1/1000/下载'],
    };
  }
  if (p === '/api/upload/nas/nu-demo') {
    return { id: 'nu-demo', name: '山海之间.2026.2160p.HDR.mkv', status: 'done', progress: 100, rapid: false, fileId: 'nf1', dirId: '0' };
  }
  if (p === '/api/organize/history') return organizeHistory();
  if (p.startsWith('/api/organize/history/')) {
    const id = decodeURIComponent(p.slice('/api/organize/history/'.length));
    return { plan: orgHistoryDetailPlan(id) };
  }
  if (p === '/api/organize/category-strategy') return orgStrategyPayload();
  if (p.startsWith('/api/organize/plan/')) {
    return { plan: orgPreviewPlan(), stale: false, staleReason: '' };
  }
  if (p === '/api/organize/tmdb/test') return { ok: true, message: 'TMDB 连接成功', latencyMs: 86, source: 'api.themoviedb.org' };
  if (p === '/api/organize/tmdb/search') return { results: [] };
  if (p === '/api/status') return { loggedIn: true, version: '2.3.0', user, space };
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
  if (p === '/api/recycle/security') {
    return {
      state: 'ready',
      rbPass: 1,
      isNew: false,
      isSet: true,
      links: {
        setup: 'https://115.com/?nav=safe&child=user&mode=my_set&type=superpwd',
        reset: 'https://115.com/?nav=safe&mode=my_set&open=forgot_superpwd',
      },
    };
  }
  if (p === '/api/recycle/list') return recycleList(url);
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
      version: '3.0.0', repo: 'github.com/sdwsljy/115drive',
      changelog: [
        { version: '3.0.0', date: '2026-12-26', items: ['单色 Aurora 全量 UI 重构', '侧栏 / 顶栏 / 内容区统一底色，浅 / 暗双主题'] },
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

function organizePost(url, body) {
  const p = url.pathname;
  if (p === '/api/organize/scan') return [202, { jobId: 'job-demo-preview' }];
  if (p === '/api/organize/execute') return [202, { jobId: 'job-demo-exec', state: 'executing' }];
  if (p.startsWith('/api/organize/plan/') && p.endsWith('/override')) {
    let data = {};
    try { data = JSON.parse(body || '{}') || {}; } catch { data = {}; }
    const ids = Array.isArray(data.itemIds) ? data.itemIds.map(String) : [];
    if (data.restoreAuto) {
      for (const id of ids) orgOverrides.delete(id);
    } else {
      const patch = data.patch && typeof data.patch === 'object' ? data.patch : {};
      const keep = ['category', 'targetDirPath', 'targetName', 'title', 'year', 'excluded', 'mediaType', 'season', 'episode', 'episodeEnd'];
      for (const id of ids) {
        const cur = orgOverrides.get(id) || {};
        for (const k of keep) if (k in patch) cur[k] = patch[k];
        orgOverrides.set(id, cur);
      }
    }
    return [200, { plan: orgPreviewPlan() }];
  }
  if (p === '/api/organize/settings') return [200, { settings: orgSettingsPayload(), strategy: orgStrategyPayload() }];
  if (p === '/api/upload/nas') return [200, { ok: true, jobs: [{ id: 'nu-demo', name: '山海之间.2026.2160p.HDR.mkv', status: 'uploading', progress: 10, rapid: false, dirId: '0' }] }];
  if (p === '/api/organize/category-strategy/validate') return [200, { ok: true, errors: [], warnings: [] }];
  if (p === '/api/organize/category-strategy/reset') return [200, orgStrategyPayload()];
  if (p === '/api/organize/category-strategy') return [200, orgStrategyPayload()];
  if (p === '/api/organize/tmdb/test') return [200, { ok: true, message: 'TMDB 连接成功', latencyMs: 86, source: 'api.themoviedb.org' }];
  if (p === '/api/organize/tmdb/search') return [200, { results: [] }];
  if (/^\/api\/organize\/jobs\/[^/]+\/(pause|resume|cancel|retry)$/.test(p)) {
    const action = p.slice(p.lastIndexOf('/') + 1);
    if (action === 'pause') return [200, { ok: true, state: 'paused', pauseRequested: true }];
    if (action === 'cancel') return [200, { ok: true, state: 'cancelling' }];
    return [202, { ok: true, jobId: 'job-demo-preview', state: 'executing' }];
  }
  return null;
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
        else if (url.pathname === '/api/upload/nas') sendJson(res, 200, { ok: true, jobs: [{ id: 'nu-demo', name: '山海之间.2026.2160p.HDR.mkv', status: 'uploading', progress: 10, rapid: false, dirId: '0' }] });
        else if (url.pathname === '/api/offline') sendJson(res, 200, { ok: true });
        else if (url.pathname.startsWith('/api/organize/')) {
          const handled = organizePost(url, body);
          if (handled) sendJson(res, handled[0], handled[1]);
          else sendJson(res, 200, { ok: true });
        }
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
