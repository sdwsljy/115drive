'use strict';

/**
 * NAS 文件上传（3.1.0）。
 *
 * 与浏览器上传不同，NAS 文件已经在飞牛本机，后端直接读取并交给现有
 * Uploader 上传到 115。这里负责：
 *   1. 在允许目录内浏览 NAS 文件（内置选择器兜底）；
 *   2. 校验上传路径，禁止越过授权目录/符号链接/目录/私密数据目录；
 *   3. 以异步任务执行上传，返回进度，供前端轮询；
 *   4. 上传完成后刷新索引并广播，与浏览器上传保持一致。
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const { confine } = require('./downloads');

const MAX_JOBS = 200;
const JOB_TTL_MS = 30 * 60 * 1000;
// 与浏览器上传、115 单文件上限保持一致（115GB）。
const DEFAULT_MAX_BYTES = 115 * 1024 * 1024 * 1024;

function fail(message, status = 400, code = '') {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

function realpathLoose(target) {
  try {
    return require('node:fs').realpathSync(target);
  } catch {
    return '';
  }
}

function isInsideRoots(target, roots) {
  const real = realpathLoose(target);
  if (!real) return false;
  return (roots || []).some((root) => {
    const r = realpathLoose(root);
    return Boolean(r) && (real === r || real.startsWith(r + path.sep));
  });
}

function createNasUploadManager({
  getRoots,
  getUploader,
  getIndex,
  getSlots,
  onUploaded,
  maxBytes = DEFAULT_MAX_BYTES,
  maxFiles = 50,
  logger = console,
} = {}) {
  const jobs = new Map();
  let seq = 0;

  function roots() {
    let list = [];
    try {
      list = typeof getRoots === 'function' ? getRoots() : [];
    } catch {
      list = [];
    }
    return (Array.isArray(list) ? list : []).map((item) => path.resolve(String(item))).filter(Boolean);
  }

  function prune() {
    const now = Date.now();
    for (const [id, job] of jobs) {
      const finished = job.status === 'done' || job.status === 'failed';
      if (!finished) continue;
      if (now - job.updatedAt > JOB_TTL_MS) jobs.delete(id);
    }
    while (jobs.size > MAX_JOBS) {
      const first = jobs.keys().next().value;
      const job = jobs.get(first);
      if (job && !['done', 'failed'].includes(job.status)) break;
      jobs.delete(first);
    }
  }

  /**
   * 浏览允许目录内的 NAS 目录和文件。
   * 只展示普通目录/文件，跳过隐藏项与符号链接，避免通过链接逃出白名单。
   */
  async function browse(targetPath = '') {
    const allowed = roots();
    if (!allowed.length) throw fail('当前没有可访问的 NAS 目录', 400, 'NO_NAS_ROOT');
    const fallback = allowed[0];
    const requested = String(targetPath || fallback).trim() || fallback;
    const dir = confine(requested, allowed);
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') throw fail(`目录不存在：${dir}`, 404, 'NAS_DIR_NOT_FOUND');
      if (err.code === 'EACCES' || err.code === 'EPERM') throw fail(`没有权限访问：${dir}`, 403, 'NAS_DIR_FORBIDDEN');
      throw err;
    }
    const dirs = [];
    const files = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        dirs.push({ name: entry.name, path: full });
      } else if (entry.isFile()) {
        try {
          const stat = await fsp.stat(full);
          if (!stat.isFile()) continue;
          files.push({ name: entry.name, path: full, size: stat.size });
        } catch {
          /* 文件刚被删/无权限时跳过 */
        }
      }
    }
    const sortByName = (a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
    dirs.sort(sortByName);
    files.sort(sortByName);
    const parentPath = path.dirname(dir);
    const parent = parentPath !== dir && isInsideRoots(parentPath, allowed) ? parentPath : null;
    return { path: dir, parent, dirs, files, roots: allowed };
  }

  /** 校验并规范化上传文件列表。 */
  async function resolvePaths(inputPaths) {
    if (!Array.isArray(inputPaths) || !inputPaths.length) {
      throw fail('请选择要上传的 NAS 文件', 400, 'NAS_FILES_EMPTY');
    }
    if (inputPaths.length > maxFiles) {
      throw fail(`一次最多上传 ${maxFiles} 个 NAS 文件`, 400, 'NAS_FILES_TOO_MANY');
    }
    const allowed = roots();
    if (!allowed.length) throw fail('当前没有可访问的 NAS 目录', 400, 'NO_NAS_ROOT');
    const seen = new Set();
    const list = [];
    for (const raw of inputPaths) {
      const target = String(raw || '').trim();
      if (!target) continue;
      if (!path.isAbsolute(target)) throw fail('NAS 文件路径必须是绝对路径', 400, 'NAS_PATH_INVALID');
      let resolved;
      try {
        resolved = path.resolve(target);
        confine(resolved, allowed);
      } catch (err) {
        if (err && err.code === 'OUT_OF_SCOPE') throw fail('只能上传应用授权目录内的 NAS 文件', 403, 'NAS_PATH_OUT_OF_SCOPE');
        throw err;
      }
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      let stat;
      try {
        stat = await fsp.stat(resolved);
      } catch (err) {
        if (err.code === 'ENOENT') throw fail(`NAS 文件不存在：${path.basename(resolved)}`, 404, 'NAS_FILE_NOT_FOUND');
        if (err.code === 'EACCES' || err.code === 'EPERM') throw fail(`没有权限读取：${path.basename(resolved)}`, 403, 'NAS_FILE_FORBIDDEN');
        throw err;
      }
      if (!stat.isFile()) throw fail(`只能上传 NAS 文件，不能上传目录：${path.basename(resolved)}`, 400, 'NAS_NOT_A_FILE');
      if (!stat.size) throw fail(`不能上传空文件：${path.basename(resolved)}`, 400, 'NAS_EMPTY_FILE');
      if (stat.size > maxBytes) throw fail(`文件超过单次上传上限：${path.basename(resolved)}`, 413, 'NAS_FILE_TOO_LARGE');
      list.push({ path: resolved, name: path.basename(resolved), size: stat.size });
    }
    if (!list.length) throw fail('请选择要上传的 NAS 文件', 400, 'NAS_FILES_EMPTY');
    return list;
  }

  function snapshot(job) {
    return {
      id: job.id,
      name: job.name,
      size: job.size,
      dirId: job.dirId,
      status: job.status,
      progress: job.progress,
      rapid: Boolean(job.rapid),
      error: job.error || '',
      fileId: job.fileId || '',
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    };
  }

  async function runJob(job) {
    let release = null;
    try {
      const slots = typeof getSlots === 'function' ? getSlots() : null;
      if (slots && typeof slots.acquire === 'function') release = await slots.acquire();
      job.status = 'uploading';
      job.updatedAt = Date.now();
      const uploader = typeof getUploader === 'function' ? getUploader() : null;
      if (!uploader) throw new Error('上传器不可用');
      const result = await uploader.uploadFile({
        path: job.path,
        dirId: job.dirId,
        name: job.name,
        onProgress: (percent) => {
          const next = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
          // 上传器的进度在部分阶段可能回落（秒传/校验），进度条不回退。
          if (next >= job.progress) job.progress = next;
          job.updatedAt = Date.now();
        },
      });
      job.status = 'done';
      job.progress = 100;
      job.rapid = Boolean(result && result.rapid);
      job.fileId = String((result && result.fileId) || '');
      job.updatedAt = Date.now();
      const index = typeof getIndex === 'function' ? getIndex() : null;
      if (index && typeof index.refreshDir === 'function') {
        index.refreshDir(String(job.dirId)).catch(() => {});
      }
      if (typeof onUploaded === 'function') {
        try { onUploaded({ dirId: String(job.dirId), fileId: job.fileId, name: job.name }); } catch { /* ignore */ }
      }
    } catch (err) {
      job.status = 'failed';
      job.error = (err && err.message) || '上传失败';
      job.updatedAt = Date.now();
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[115drive] nas upload failed ${job.name}: ${job.error}`);
      }
    } finally {
      if (release) release();
    }
  }

  /** 创建上传任务并立即开始（受现有上传并发槽保护）。 */
  async function createJobs({ paths, dirId = '0' } = {}) {
    prune();
    const dir = String(dirId ?? '0').trim() || '0';
    if (!/^\d+$/.test(dir)) throw fail('上传目标目录不合法', 400, 'NAS_DIR_INVALID');
    const files = await resolvePaths(paths);
    const created = [];
    for (const file of files) {
      const job = {
        id: `nu-${Date.now().toString(36)}-${++seq}`,
        path: file.path,
        name: file.name,
        size: file.size,
        dirId: dir,
        status: 'queued',
        progress: 0,
        rapid: false,
        error: '',
        fileId: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      jobs.set(job.id, job);
      created.push(job);
    }
    for (const job of created) runJob(job).catch(() => {});
    return created.map(snapshot);
  }

  function getJob(id) {
    const job = jobs.get(String(id || ''));
    return job ? snapshot(job) : null;
  }

  return { browse, resolvePaths, createJobs, getJob, roots };
}

module.exports = { createNasUploadManager, DEFAULT_MAX_BYTES };
