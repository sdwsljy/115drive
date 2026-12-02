'use strict';

/**
 * 快速转存（秒传式跨账号转存）。
 *
 * 主账号的下载被限速 / 额度吃紧时，把「同一个文件」在辅助账号里**凭空建一条记录**：
 * 拿主账号文件的 SHA1（本地索引里就有，取不到再回源 files/get_info），交给辅助账号的
 * initupload 秒传接口（upload.js 的 rapidAdd），115 认为内容已在池子里，直接返回
 * pickCode，一个字节都不用传。
 *
 * 和旧方案的区别：不再「建分享 -> receive -> 轮询认领」。115 的分享有审核、有 30 秒间隔，
 * 一次转存的耗时够直接把文件下一遍了，所以这里只走秒传；没命中就回退主账号慢速下载。
 *
 * 目录按「镜像原路径」：主账号 /电影/2024/xxx.mkv 会落在辅助账号 /电影/2024/xxx.mkv，
 * 这样下载完删副本时也是删自己那份，不会串到别的批次目录里。
 */
const path = require('node:path');
const { request } = require('./http');

const ROOT_NAMES = new Set(['', '全部文件', '根目录', '根', 'root', '/']);
const KEEP_BATCHES = 20;

class TransferPipeline {
  /**
   * @param {object} deps
   * @param {import('./accounts').AccountPool} deps.accounts
   * @param {object} deps.downloads  DownloadManager（需要 add / migrate / view）
   * @param {object} [deps.store]
   * @param {object} [deps.index]    DriveIndex（有 sha1 与 pathOf，能省掉回源）
   * @param {(accountId: string) => object} [deps.getUploader]
   * @param {(entry: object) => void} [deps.onLog]
   * @param {(err: Error) => void} [deps.onError]
   * @param {number} [deps.claimIntervalMs]  秒传后找新文件 id 的轮询间隔
   * @param {number} [deps.claimTimeoutMs]   找文件 id 的最长等待
   */
  constructor({
    accounts,
    downloads,
    store = null,
    index = null,
    getUploader = null,
    onLog = null,
    onError = null,
    claimIntervalMs = 800,
    // 115 建好记录后列表有 1~3 秒延迟，并发高时更久；8 秒太短会把「其实成功了」判成失败。
    claimTimeoutMs = 30000,
  } = {}) {
    this.accounts = accounts;
    this.downloads = downloads;
    this.store = store;
    this.index = index;
    this.getUploader = getUploader;
    this.onLog = typeof onLog === 'function' ? onLog : null;
    this.onError = typeof onError === 'function' ? onError : (err) => console.error('[115drive] transfer: ' + (err && err.message ? err.message : err));
    this.claimIntervalMs = Math.max(50, claimIntervalMs);
    this.claimTimeoutMs = Math.max(this.claimIntervalMs, claimTimeoutMs);

    this.batches = [];
    this.seq = 0;
    this.running = false;
    this.saveTimer = null;
    this.dirCache = new Map(); // `${accountId}:${a/b/c}` -> cid
    this.byTask = new Map(); // taskId -> { batchId, itemIndex }
    this.lowSamples = new Map(); // taskId -> { count, at }
    this.flow = new Map(); // taskId -> { received, at }：判断「到底有没有在传字节」
    this.migrating = new Map(); // taskId -> { at }
  }

  /**
   * 按任务看速度：主账号的某个任务持续低于阈值时，单独把它切到辅助账号接着下。
   *
   * 抽样窗口 45 秒、需要连续两次低于阈值才动手——单次抖动（CDN 慢一下）不该迁移。
   * 同步任务的下载也走 downloads.add，所以这里同样适用。
   */
  watchSpeeds(tasks = []) {
    if (!this.accounts) return;
    const mode = String(this.policy.mode || 'auto');
    if (mode !== 'auto') return;
    const threshold = (Number(this.policy.throttleMBps) || 10) * 1024 * 1024;
    const now = Date.now();
    const list = Array.isArray(tasks) ? tasks : [];
    for (const task of list) {
      if (!task || !task.id) continue;
      if (String(task.account || 'main') !== 'main') continue;
      if (task.migrated || !task.fileId || !task.pickCode) continue;
      if (task.status !== 'running') continue;
      if (now - (Number(task.createdAt) || 0) < 60 * 1000) continue; // 刚起跑的不算
      const received = Number(task.received) || 0;
      if (received <= 0) {
        this.lowSamples.delete(task.id);
        continue;
      }
      // 只认「真的在传字节」的任务：排队等并发位、卡住不动、刚恢复还没接上的，
      // 速度都是 0，但这不是被限速——拿它们去转存只会白折腾一次秒传。
      const prevFlow = this.flow.get(task.id);
      this.flow.set(task.id, { received, at: now });
      if (!prevFlow) {
        this.lowSamples.delete(task.id);
        continue;
      }
      const seconds = Math.max(1, (now - prevFlow.at) / 1000);
      const delta = received - prevFlow.received;
      if (delta <= 0) {
        this.lowSamples.delete(task.id);
        continue;
      }
      const measured = delta / seconds;
      const speed = measured > 0 ? measured : Number(task.speed) || 0;
      if (speed <= 0 || speed >= threshold) {
        this.lowSamples.delete(task.id);
        continue;
      }
      const prev = this.lowSamples.get(task.id);
      if (!prev || now - prev.at >= 45 * 1000) {
        this.lowSamples.set(task.id, { count: (prev ? prev.count : 0) + 1, at: now });
      }
      const sample = this.lowSamples.get(task.id);
      if (sample.count >= 2 && !this.migrating.has(task.id)) {
        this.requestMigration(task, threshold);
      }
    }
    // 任务不在列表里了就清掉，避免 Map 无限长。
    const alive = new Set(list.map((t) => t && t.id).filter(Boolean));
    for (const id of [...this.lowSamples.keys()]) if (!alive.has(id)) this.lowSamples.delete(id);
    for (const id of [...this.flow.keys()]) if (!alive.has(id)) this.flow.delete(id);
  }

  /** 给慢任务排一次「秒传到辅助账号 + 迁移现有下载任务」。 */
  requestMigration(task, threshold = 0) {
    const size = Number(task.total) || 0;
    const accountId = this.pickAccount('', [{ fileId: task.fileId, size }]);
    if (!accountId) return null;
    this.migrating.set(task.id, { at: Date.now() });
    try {
      const info = this.enqueue(
        [
          {
            fileId: task.fileId,
            pickCode: task.pickCode,
            name: task.name,
            size,
            targetDir: this.downloads.status ? this.downloads.status().dir : '',
            migrateTaskId: task.id,
          },
        ],
        { accountId, reason: '下载速度低于阈值' }
      );
      this.log(
        `限速迁移：${task.name}（${(Number(task.speed) / 1024 / 1024).toFixed(1)}MB/s < ${(
          threshold /
          1024 /
          1024
        ).toFixed(0)}MB/s）→ 辅助账号 ${accountId}`
      );
      return info;
    } catch (err) {
      this.migrating.delete(task.id);
      this.onError(err);
      return null;
    }
  }

  // ------------------------------------------------------------------ 持久化

  load() {
    if (!this.store) return;
    const raw = this.store.get('transferBatches');
    const list = Array.isArray(raw) ? raw : [];
    this.batches = list
      .filter((b) => b && b.id)
      .map((b) => ({
        ...b,
        items: Array.isArray(b.items) ? b.items : [],
        // 重启前没跑完的批次重新排队（秒传本身可以重做，已建的副本由 locate 复用）。
        state: ['queued', 'running'].includes(b.state) ? 'queued' : b.state,
      }));
    if (this.batches.length) {
      this.log(`恢复 ${this.batches.length} 个转存批次`);
      this.pump();
    }
  }

  scheduleSave(delay = 500) {
    if (!this.store || this.saveTimer) return;
    this.saveTimer = setTimeout(async () => {
      this.saveTimer = null;
      try {
        await this.store.set({ transferBatches: this.batches.slice(-KEEP_BATCHES) });
      } catch (err) {
        this.onError(err);
      }
    }, delay);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  // ------------------------------------------------------------------ 对外

  get policy() {
    return (this.accounts && this.accounts.policy) || {};
  }

  /** 把一批文件排进转存队列。items: [{ fileId, name, size, sha1?, pathNames?, targetDir, migrateTaskId? }] */
  enqueue(items, { accountId = '', reason = '' } = {}) {
    const list = (Array.isArray(items) ? items : []).filter((it) => it && it.fileId);
    if (!list.length) throw new Error('转存需要文件 id');
    const target = this.pickAccount(accountId, list);
    if (!target) throw new Error('没有可用的辅助账号，没法转存');
    const id = `t${Date.now().toString(36)}${(this.seq = (this.seq + 1) % 1000)
      .toString()
      .padStart(2, '0')}`;
    const batch = {
      id,
      accountId: target,
      reason: String(reason || ''),
      mode: 'rapid',
      state: 'queued',
      createdAt: Date.now(),
      finishedAt: 0,
      error: '',
      items: list.map((it) => ({
        fileId: String(it.fileId),
        name: String(it.name || ''),
        size: Number(it.size) || 0,
        sha1: String(it.sha1 || ''),
        pathNames: Array.isArray(it.pathNames) ? it.pathNames : null,
        targetDir: String(it.targetDir || ''),
        migrateTaskId: String(it.migrateTaskId || ''),
        state: 'pending',
        pickCode: '',
        auxFileId: '',
        taskId: '',
        error: '',
      })),
    };
    this.batches.push(batch);
    this.scheduleSave(0);
    this.log(`新批次 ${id}：${batch.items.length} 个文件 → 辅助账号 ${target}${reason ? `（${reason}）` : ''}`);
    this.pump();
    return { batchId: id, accountId: target, count: batch.items.length };
  }

  snapshot() {
    // 先把「转存中」的行按下载任务的真实状态收敛掉，界面才不会一直挂着转存中。
    try {
      this.reconcile();
    } catch (err) {
      this.onError(err);
    }
    return {
      mode: 'rapid',
      running: this.running,
      batches: this.batches.slice(-KEEP_BATCHES).map((b) => ({
        id: b.id,
        accountId: b.accountId,
        reason: b.reason,
        mode: b.mode,
        state: b.state,
        createdAt: b.createdAt,
        finishedAt: b.finishedAt,
        total: b.items.length,
        done: b.items.filter((i) => i.state === 'done').length,
        failed: b.items.filter((i) => i.state === 'failed').length,
        error: b.error,
        items: b.items.map((i) => ({
          name: i.name,
          size: i.size,
          state: i.state,
          error: i.error,
          mode: i.mode || '',
          taskId: i.taskId || '',
          migrateTaskId: i.migrateTaskId || '',
        })),
      })),
    };
  }

  clear() {
    this.batches = [];
    this.byTask.clear();
    this.scheduleSave(0);
  }

  /** 下载任务结束后回调（由 DownloadManager 调用）。 */
  async onTaskDone(task) {
    if (!task || !task.id) return;
    const hit = this.byTask.get(task.id);
    if (!hit) return;
    this.migrating.delete(task.id);
    this.lowSamples.delete(task.id);
    const batch = this.batches.find((b) => b.id === hit.batchId);
    const item = batch && batch.items[hit.itemIndex];
    if (!batch || !item) return;
    if (item.state === 'done' || item.state === 'failed') return;
    if (task.status === 'done') {
      item.state = 'done';
      // 副本只在下完才删：失败/中断时要留着，重试还得用辅助账号的 pickCode 续传。
      await this.removeCopy(batch, item);
    } else {
      item.state = 'failed';
      item.error = task.error || '下载失败';
    }
    this.scheduleSave();
    if (batch.items.every((i) => i.state === 'done' || i.state === 'failed')) {
      this.finish(batch);
    }
  }

  // ------------------------------------------------------------------ 主体

  pickAccount(preferred, items) {
    const accounts = this.accounts;
    if (!accounts) return '';
    if (preferred && accounts.canUse && accounts.canUse(preferred)) return preferred;
    const size = items.reduce((sum, it) => sum + (Number(it.size) || 0), 0);
    const route = accounts.route ? accounts.route({ size }) : null;
    if (route && route.viaTransfer && route.accountId && route.accountId !== 'main') return route.accountId;
    const aux = (accounts.auxList ? accounts.auxList() : []).find((a) => a.enabled !== false && !accounts.throttled(a.id));
    return aux ? aux.id : '';
  }

  pump() {
    if (this.running) return;
    const next = this.batches.find((b) => b.state === 'queued');
    if (!next) return;
    this.running = true;
    this.step(next)
      .catch((err) => {
        next.state = 'failed';
        next.error = String(err && err.message ? err.message : err);
        this.onError(err);
      })
      .finally(() => {
        this.running = false;
        this.scheduleSave(0);
        if (this.batches.some((b) => b.state === 'queued')) this.pump();
      });
  }

  async step(batch) {
    batch.state = 'running';
    this.scheduleSave(0);
    const auxApi = this.accounts.api(batch.accountId);
    const uploader = this.getUploader ? this.getUploader(batch.accountId) : null;
    if (!uploader) throw new Error('辅助账号缺少上传器');

    for (let i = 0; i < batch.items.length; i += 1) {
      const item = batch.items[i];
      if (item.state !== 'pending') continue;
      try {
        await this.transferOne(batch, item, auxApi, uploader);
      } catch (err) {
        this.failItem(item, err && err.message ? err.message : err);
        this.log(`转存失败：${item.name}（${item.error}）`);
      }
      this.scheduleSave();
    }

    const downloading = batch.items.filter((it) => it.state === 'downloading').length;
    const pending = batch.items.filter((it) => it.state === 'pending').length;
    // 所有条目都已经交出真实下载任务了：批次进入「下载中」，界面上就不该再挂「转存中」的占位行。
    if (downloading && !pending) batch.state = 'downloading';
    if (!downloading) this.finish(batch);
  }

  /** 标记单个文件失败，并把「限速迁移」的中间状态清干净（否则这个任务再也不会重试迁移）。 */
  failItem(item, message) {
    item.state = 'failed';
    item.error = String(message || '转存失败');
    if (item.migrateTaskId) {
      this.migrating.delete(item.migrateTaskId);
      this.lowSamples.delete(item.migrateTaskId);
    }
  }

  /**
   * 从主账号拉一段字节：二次校验要的是「文件里某一段的真实内容」的 SHA1。
   * 区间一般是几百 KB 到几 MB，超过 64MB 就放弃（避免 115 给一个全文件区间时把内存撑爆）。
   */
  async fetchRangeChunk(item, meta, start, end) {
    const from = Number(start);
    const to = Number(end);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return null;
    const size = to - from + 1;
    if (size <= 0 || size > 64 * 1024 * 1024) return null;
    const main = this.accounts.api('main');
    let pickCode = item.pickCode || '';
    if (!pickCode) {
      try {
        const list = await main.getFileInfo(item.fileId);
        pickCode = (Array.isArray(list) && list[0] && list[0].pickCode) || '';
      } catch (err) {
        this.log(`二次校验取下载码失败：${meta && meta.name}（${err && err.message ? err.message : err}）`);
        return null;
      }
    }
    if (!pickCode) return null;
    const info = await main.downloadUrl(pickCode);
    const res = await request(info.url, {
      method: 'GET',
      headers: {
        'User-Agent': info.ua || 'Mozilla/5.0 115Browser/36.0.1',
        Cookie: info.cookie || main.cookieHeader || '',
        Referer: 'https://115.com/',
        Range: `bytes=${from}-${to}`,
      },
      allowStatus: true,
      timeout: 60000,
    });
    if (res.status !== 200 && res.status !== 206) {
      this.log(`二次校验取字节失败：${meta && meta.name} · HTTP ${res.status}`);
      return null;
    }
    return res.raw;
  }

  async transferOne(batch, item, auxApi, uploader) {
    // 建辅助副本前先记下主账号那一条的 pickCode：转存完成后两条都要能用来换链，
    // 才能让主/辅账号同时下同一个文件的不同分段。
    const meta = await this.meta(item);
    let mainPickCode = String(meta.pickCode || '');
    if (!mainPickCode && item.fileId) {
      // 索引里没有下载码时补一次：主账号这条没有 pickCode 就只能单来源下载了。
      try {
        const list = await this.accounts.api('main').getFileInfo(item.fileId);
        mainPickCode = (Array.isArray(list) && list[0] && list[0].pickCode) || '';
      } catch (err) {
        this.log(`取主账号下载码失败：${meta.name}（${err && err.message ? err.message : err}）`);
      }
    }
    if (!meta.sha1) {
      this.failItem(item, '拿不到文件 SHA1（索引里没有，回源也没给），没法秒传');
      return;
    }
    if (!meta.size) {
      this.failItem(item, '文件大小未知（索引里是 0），115 的秒传要求大小精确匹配');
      return;
    }
    const pathNames = meta.pathNames || [];
    const cid = await this.ensurePath(batch, auxApi, pathNames);
    let rapid = null;
    try {
      rapid = await uploader.rapidAdd({
        fileName: meta.name,
        fileSize: meta.size,
        sha1: meta.sha1,
        dirId: cid,
        // 二次校验（status 6/7/8）时 115 要一段真实字节算 SHA1，
        // 文件不在本地，就从主账号的下载链接把这一小段读回来。
        fetchRange: (start, end) => this.fetchRangeChunk(item, meta, start, end),
      });
    } catch (err) {
      // initupload 被 115 拒（最常见的是 token invalid）时不能让整条转存失败：
      // 秒传只是「更快的路」，走不通就退到分享转存，云端的文件一样能过去。
      rapid = { ok: false, reason: 'error', error: err && err.message ? err.message : String(err) };
      this.log(`秒传抛错：${meta.name}（${rapid.error}）`);
    }
    if (!rapid || !rapid.ok) {
      const reason = rapid && rapid.reason;
      if (reason === 'login') {
        this.failItem(item, '辅助账号登录态失效（拉不到 uploadinfo/userkey）：到设置页重新测试/添加这个账号');
        return;
      }
      if (reason === 'no_sha1') {
        this.failItem(item, '这个文件没有 SHA1，没法秒传');
        return;
      }
      // 秒传是按内容去重，只有 115 池子里已有的内容才命中；自己独有的文件必然未命中。
      // 这时用「主账号建分享 → 辅助账号转存」兜底：云端复制，一样不产生下载流量。
      if (this.policy.shareFallback === false) {
        let message = '115 池子里没有相同内容（秒传未命中），回退主账号下载';
        if (reason === 'sign_check') message = '115 要求校验区间哈希（秒传未命中），回退主账号下载';
        if (reason === 'error') message = `秒传接口报错（${rapid.error || '未知'}），回退主账号下载`;
        this.failItem(item, message);
        this.log(`秒传失败：${meta.name}（${message}）`);
        return;
      }
      const shared = await this.transferViaShare(batch, item, auxApi, meta, cid);
      if (!shared) return;
      item.pickCode = shared.pickCode;
      item.auxFileId = shared.auxFileId;
      item.mode = 'share';
    } else {
      let found = await this.locate(auxApi, cid, meta);
      if (!found.id) {
        // 列表延迟很常见：再发一次 initupload（同样的内容再秒传一次是幂等的），
        // 然后再找一遍；还是找不到才算失败。
        this.log(`秒传成功但目录里暂时没查到，重发一次再找：${meta.name}（cid=${cid}）`);
        try {
          await uploader.rapidAdd({
            fileName: meta.name,
            fileSize: meta.size,
            sha1: meta.sha1,
            dirId: cid,
            fetchRange: (start, end) => this.fetchRangeChunk(item, meta, start, end),
          });
        } catch (err) {
          this.log(`重发秒传失败：${meta.name}（${err && err.message ? err.message : err}）`);
        }
        found = await this.locate(auxApi, cid, meta);
      }
      if (!found.id) {
        // 不能装作成功：115 说「已秒传」，但目录里查不到这条记录，下载一定会失败。
        this.failItem(
          item,
          `115 返回秒传成功（status=2, pickcode=${rapid.pickCode || '空'}），但辅助账号目录里没出现这个文件` +
            `（cid=${cid}，列表 ${found.listing} 项）。可点设置页「检测秒传」看每一步的返回`
        );
        this.log(`秒传成功但目录里没有文件：${meta.name}（cid=${cid}，列表 ${found.listing} 项）`);
        return;
      }
      this.log(`秒传完成：${meta.name}（pickcode=${rapid.pickCode || '空'}，cid=${cid}）`);
      item.pickCode = rapid.pickCode || '';
      item.auxFileId = found.id;
      item.mode = 'rapid';
      if (found.cid !== String(cid)) item.auxDirId = found.cid;
    }

    // 两种加速方式，由设置里的「并行下载」开关决定：
    //   关（默认，转存加速）：只用辅助账号这条来源整条下，速度干净的辅助账号全速跑；
    //   开（并行）：辅助账号副本 + 主账号那份各自换链、各自 2 条连接，对 115 来说是
    //   两个独立下载会话，可以同时跑同一个文件的不同分段。
    // 主账号被限速时「并行」会把一半连接分给限速的主账号，反而慢，所以默认关。
    const sources = [];
    const parallel = this.downloads.multiSource === true;
    if (parallel && mainPickCode) sources.push({ accountId: 'main', pickCode: mainPickCode });
    if (item.pickCode) sources.push({ accountId: batch.accountId, pickCode: item.pickCode });

    const job = {
      pickCode: item.pickCode,
      fileId: item.auxFileId || item.fileId,
      name: meta.name,
      total: meta.size,
      dir: item.targetDir,
      accountId: batch.accountId,
      transferBatch: batch.id,
      sources,
    };

    let task = null;
    if (item.migrateTaskId && typeof this.downloads.migrate === 'function') {
      try {
        task = await this.downloads.migrate(item.migrateTaskId, {
          pickCode: item.pickCode,
          accountId: batch.accountId,
          transferBatch: batch.id,
          sources,
        });
        this.log(`限速迁移：${meta.name} 已切到辅助账号继续下载（已下载部分保留）`);
      } catch (err) {
        // 迁移失败（任务已被删、已经下完、正在收尾…）不能让这次转存白做：
        // 退成「新建一个用辅助账号下载的任务」，文件一样能加速下。
        this.log(`迁移下载任务失败，改成新建任务：${meta.name}（${err && err.message ? err.message : err}）`);
        task = null;
      }
    }
    if (!task || !task.id) task = await this.downloads.add(job);
    if (!task || !task.id) throw new Error('建下载任务失败');
    item.taskId = task.id;
    item.state = 'downloading';
    this.byTask.set(task.id, { batchId: batch.id, itemIndex: batch.items.indexOf(item) });
    this.scheduleSave();
    // 任务可能在我们登记之前就已经结束（小文件秒下完、或者 add() 命中了队列里
    // 已有的同名任务），那样就永远等不到 onTaskDone，这一行会把状态补上。
    if (task.status && task.status !== 'queued' && task.status !== 'running' && task.status !== 'transferring') {
      await this.onTaskDone(task);
    }
  }

  /**
   * 对账：下载任务的结束回调有可能丢（重启、任务被删、add 命中已有任务），
   * 所以每次取快照前都按任务当前状态把「转存中」的行收敛掉，
   * 否则界面上会一直显示「转存中」。
   */
  reconcile() {
    let changed = false;
    const tasks = this.downloads && typeof this.downloads.get === 'function' ? this.downloads : null;
    for (const batch of this.batches) {
      // downloading：真实下载任务已经建好，只等它跑完，也要参与对账（否则永远收不尾）。
      if (!['running', 'queued', 'downloading'].includes(batch.state)) continue;
      for (const item of batch.items) {
        if (item.state !== 'downloading' || !item.taskId) continue;
        const task = tasks ? tasks.get(item.taskId) : null;
        if (!task) {
          item.state = 'failed';
          item.error = '下载任务已不存在（可能被删掉了）';
          changed = true;
          continue;
        }
        if (task.status === 'done') {
          item.state = 'done';
          changed = true;
        } else if (task.status === 'error' || task.status === 'cancelled' || task.status === 'interrupted') {
          item.state = 'failed';
          item.error = task.error || (task.status === 'interrupted' ? '下载中断了' : '下载失败');
          changed = true;
        }
      }
      if (batch.items.every((i) => i.state === 'done' || i.state === 'failed')) {
        this.finish(batch);
        changed = true;
      }
    }
    if (changed) this.scheduleSave();
    return changed;
  }

  /**
   * 秒传未命中时的兜底：主账号建分享 → 辅助账号转存 → 认领新记录拿 pickCode。
   *
   * 115 的秒传只认「池子里已有」的内容，自己独有的文件必然未命中；
   * 分享转存是云端复制，不产生下载流量，代价是会留下一次分享记录（转存完立刻撤销）。
   */
  async transferViaShare(batch, item, auxApi, meta, cid) {
    const main = this.accounts.api('main');
    let shareCode = '';
    try {
      const share = await main.shareSend([item.fileId]);
      shareCode = (share && share.shareCode) || '';
      if (!shareCode) throw new Error('主账号建分享没拿到 share_code');
    } catch (err) {
      this.failItem(item, `秒传未命中，分享转存也失败：${(err && err.message) || err}`);
      this.log(`分享转存失败（建分享）：${meta.name}（${(err && err.message) || err}）`);
      return null;
    }
    try {
      await auxApi.shareReceive({ shareCode, fileIds: [item.fileId], cid });
      const found = await this.locate(auxApi, cid, meta);
      if (!found.id) throw new Error(`转存成功但目录里没出现文件（cid=${cid}，列表 ${found.listing} 项）`);
      const info = await auxApi.getFileInfo(found.id);
      const file = Array.isArray(info) ? info[0] : null;
      const pickCode = (file && file.pickCode) || '';
      if (!pickCode) throw new Error('转存后拿不到 pickCode');
      this.log(`分享转存成功：${meta.name}（share=${shareCode}）`);
      return { pickCode, auxFileId: found.id };
    } catch (err) {
      this.failItem(item, `秒传未命中，分享转存也失败：${(err && err.message) || err}`);
      this.log(`分享转存失败：${meta.name}（${(err && err.message) || err}）`);
      return null;
    } finally {
      // 转存完立刻撤销分享，尽量不留记录（失败了也撤）。
      main.shareCancel(shareCode).catch(() => {});
    }
  }

  /**
   * 取 { name, size, sha1, pathNames }：索引优先（零 API），查不到回源 files/get_info。
   *
   * `name` 必须是**主账号网盘里那个文件的名字**：115 给辅助账号的副本会改名成「名字 (1)」，
   * 本地落盘名字不能跟着变；反过来主账号本来就叫「名字 (1)」的，也不许被清洗掉。
   */
  async meta(item) {
    let name = String(item.name || '');
    let size = Number(item.size) || 0;
    let sha1 = item.sha1 ? String(item.sha1).toUpperCase() : '';
    let pathNames = Array.isArray(item.pathNames) ? item.pathNames : null;
    // 主账号那条记录的下载码：多账号并行时要拿它给主账号换链。
    let mainPickCode = String(item.pickCode || '');

    if (this.index && typeof this.index.node === 'function') {
      const node = this.index.node(item.fileId);
      if (node) {
        if (node.name) name = String(node.name);
        if (!sha1 && node.sha1) sha1 = String(node.sha1).toUpperCase();
        // 索引里本来就有大小：调用方没传（比如下载任务 total 还是 0）时用它。
        if (!size && node.size) size = Number(node.size) || 0;
        if (!pathNames) pathNames = this.namesOf(this.index.pathOf(node.pid));
      }
    }
    if (!sha1 || !pathNames || !size) {
      const main = this.accounts.api('main');
      const info = await main.getFileInfo(item.fileId);
      const file = Array.isArray(info) ? info[0] : null;
      if (file) {
        if (file.name) name = String(file.name);
        if (!sha1 && file.sha1) sha1 = String(file.sha1).toUpperCase();
        if (!size && file.size) size = Number(file.size) || 0;
        if (!pathNames) pathNames = this.namesOf(file.paths);
        if (!mainPickCode && file.pickCode) mainPickCode = String(file.pickCode);
      }
    }
    return { name, size, sha1, pathNames: pathNames || [], pickCode: mainPickCode };
  }

  namesOf(entries) {
    const names = (Array.isArray(entries) ? entries : [])
      .map((p) => String((p && p.name) || '').trim())
      .filter((n) => !ROOT_NAMES.has(n.toLowerCase()));
    return names;
  }

  /** 在辅助账号里按同名路径逐级建目录（镜像主账号的目录结构）。 */
  async ensurePath(batch, auxApi, names) {
    const key = `${batch.accountId}:${names.join('/')}`;
    if (this.dirCache.has(key)) return this.dirCache.get(key);
    let cid = '0';
    for (const name of names) {
      const found = await this.findDir(auxApi, cid, name);
      if (found) {
        cid = found;
        continue;
      }
      const created = await auxApi.mkdir(cid, name);
      if (!created || !created.id) throw new Error(`建目录失败：${name}`);
      cid = created.id;
      this.log(`辅助账号建目录：${name}`);
    }
    this.dirCache.set(key, cid);
    return cid;
  }

  async findDir(auxApi, cid, name) {
    const page = await auxApi.listDir(cid, { limit: 1150 });
    const files = (page && page.files) || [];
    const hit = files.find((f) => f.isDir && String(f.name) === name);
    return hit ? hit.id : '';
  }

  /**
   * 秒传成功后在辅助账号里认出这条新记录（115 不返回文件 id）。
   *
   * 两个坑：
   *  - `listDir` 有 5 秒缓存，秒传刚建好的文件会被旧列表挡住，所以必须 `refresh: true`；
   *  - 极少数情况下 115 把记录落在根目录（target 没生效），所以目标目录找不到再兜一次根目录。
   *
   * @returns {Promise<{ id: string, cid: string, listing: number }>}
   */
  async locate(auxApi, cid, meta) {
    const sha1 = String(meta.sha1 || '').toUpperCase();
    const size = Number(meta.size) || 0;
    // 列表里有 sha 就按 sha 认；115 偶尔不返回 sha，那就退回「同名 + 同大小」。
    const match = (f) =>
      !f.isDir &&
      (!size || Number(f.size) === size) &&
      ((sha1 && String(f.sha1 || '').toUpperCase() === sha1) || String(f.name) === String(meta.name || ''));
    const deadline = Date.now() + this.claimTimeoutMs;
    let listing = 0;
    for (;;) {
      const page = await auxApi.listDir(cid, { limit: 1150, refresh: true });
      const files = (page && page.files) || [];
      listing = files.length;
      const hit = files.find((f) => match(f) && (!size || Number(f.size) === size));
      if (hit) return { id: hit.id, cid: String(cid), listing };
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, this.claimIntervalMs));
    }
    // 兜底：有些响应把文件落在根目录。
    if (String(cid) !== '0') {
      const page = await auxApi.listDir('0', { limit: 1150, refresh: true });
      const files = (page && page.files) || [];
      const hit = files.find((f) => match(f) && (!size || Number(f.size) === size));
      if (hit) {
        this.log(`秒传的文件落在了根目录（不是目标目录 ${cid}）：${meta.name}`);
        return { id: hit.id, cid: '0', listing: files.length };
      }
    }
    return { id: '', cid: String(cid), listing };
  }

  /**
   * 秒传自检：把一个文件从「取 SHA1 → 建目录 → initupload → 目录里查结果」全跑一遍，
   * 每一步都留结果，用来回答「为什么辅助账号里没有文件」。
   */
  async diagnose(fileId, extra = {}) {
    const steps = [];
    const push = (step, ok, detail) => steps.push({ step, ok, detail: detail || {} });
    let probeHint = '';
    let accountId = '';
    try {
      const meta = await this.meta({
        fileId: String(fileId),
        name: String(extra.name || ''),
        size: Number(extra.size) || 0,
        sha1: String(extra.sha1 || ''),
      });
      push('取源文件信息', Boolean(meta.sha1 && meta.size), {
        name: meta.name,
        size: meta.size,
        sha1: meta.sha1,
        pathNames: meta.pathNames,
        fromIndex: Boolean(this.index && this.index.node && this.index.node(fileId)),
      });
      if (!meta.sha1) {
        return { ok: false, steps, error: '拿不到 SHA1（索引里没有，回源也没给）' };
      }
      if (!meta.size) {
        return { ok: false, steps, error: '文件大小为 0，115 无法秒传' };
      }

      accountId = this.pickAccount('', [{ fileId, size: meta.size }]);
      const auxApi = accountId ? this.accounts.api(accountId) : null;
      push('选辅助账号', Boolean(accountId), { accountId });
      if (!accountId) return { ok: false, steps, error: '没有可用的辅助账号（未添加 / 都被限速 / 策略关闭）' };

      const cid = await this.ensurePath({ accountId }, auxApi, meta.pathNames || []);
      push('按原路径建目录', Boolean(cid), { cid, pathNames: meta.pathNames });

      const uploader = this.getUploader ? this.getUploader(accountId) : null;
      if (!uploader) return { ok: false, steps, error: '辅助账号缺少上传器' };

      // 先做一次「token 自检」：合成哈希（全 0、1 字节）试一发 initupload，不建任何文件。
      // 115 对假哈希可能直接回 400，所以这一步失败不能立刻当成 token 坏了，
      // 下面还会用真实内容做一次组合试探来确认。
      const probe =
        typeof uploader.probeToken === 'function' ? await uploader.probeToken() : null;
      if (probe) push('辅助账号 token 自检', Boolean(probe.ok), probe);
      const mainUploader = this.getUploader ? this.getUploader('main') : null;
      const mainProbe =
        mainUploader && mainUploader !== uploader && typeof mainUploader.probeToken === 'function'
          ? await mainUploader.probeToken()
          : null;
      if (mainProbe) push('主账号 token 自检（对照）', Boolean(mainProbe.ok), mainProbe);
      if (probe && !probe.ok) {
        // 先把「时间」排除掉：token 里带时间戳（115 现在认秒级），本机跑偏会一律 400。
        const skew =
          typeof uploader.serverSkewMs === 'function' ? await uploader.serverSkewMs() : null;
        if (skew) {
          const seconds = Math.round(skew.skewMs / 1000);
          push('与 115 对时', Math.abs(seconds) <= 60, {
            skewSeconds: seconds,
            serverDate: skew.serverDate,
            localDate: new Date().toISOString(),
          });
        }
        // 再用真实内容把 token 的几种写法都试一遍，看 115 认哪一种。
        const matrix =
          typeof uploader.probeTokenMatrix === 'function'
            ? await uploader.probeTokenMatrix({
                fileId: meta.sha1,
                fileSize: meta.size,
                fileName: meta.name,
                dirId: cid || '0',
              })
            : null;
        let tokenConfirmed = false;
        if (matrix) {
          const hit = (matrix.results || []).find((r) => r.ok);
          push('token 组合试探', Boolean(hit), {
            tried: (matrix.results || []).length,
            accepted: hit ? `${hit.uid} + ${hit.clock}` : '',
            failures: (matrix.results || []).filter((r) => !r.ok).map((r) => `${r.uid}/${r.clock}: ${r.message}`),
          });
          if (hit) {
            // 组合里命中的就是我们现在默认的写法（uploadinfo.uid + 秒）时，
            // 说明 token 本身没问题，只是合成探针（全 0 哈希）被 115 拒了——继续往下走。
            const alreadyDefault = hit.uid === 'uploadinfo.uid' && hit.clock === '秒';
            push('token 写法', alreadyDefault, {
              accepted: `${hit.uid} + ${hit.clock}`,
              note: alreadyDefault ? '当前默认就是这种写法，合成探针被拒不影响真实转存' : '与当前默认写法不一致',
            });
            if (!alreadyDefault) {
              return {
                ok: false,
                steps,
                accountId,
                error: `115 只认「${hit.uid} + ${hit.clock}」这种 token 写法，要改代码`,
              };
            }
            tokenConfirmed = true;
          }
        }
        if (!tokenConfirmed) {
          const skewSeconds = skew ? Math.round(skew.skewMs / 1000) : null;
          const facts = `辅助账号 uploadinfo 的 uid=${probe.userId}、Cookie 里 uid=${probe.cookieUid || '（空）'}、userkey ${probe.userkeyLength} 位`;
          probeHint =
            skewSeconds !== null && Math.abs(skewSeconds) > 60
              ? `NAS 时间和 115 差了 ${skewSeconds} 秒——先把系统时间同步（NTP）再试，这一项没修好所有上传都会 400（${facts}）`
              : mainProbe && mainProbe.ok
                ? `主账号自检正常 → 问题出在辅助账号这一侧（uid 或 userkey 与 Cookie 不匹配；${facts}）`
                : `${facts}，主账号自检同样失败、时间也对得上`;
          // 合成探针（全 0 哈希 + 1 字节）本来就可能被 115 直接 400，
          // 所以这里只记一条线索、不返回：真正的结论以真实内容跑一次 initupload 为准。
          push('token 线索（合成探针仅供参考）', false, { hint: probeHint });
        }
      }

      let rapid = null;
      try {
        rapid = await uploader.rapidAdd({
          fileName: meta.name,
          fileSize: meta.size,
          sha1: meta.sha1,
          dirId: cid,
        });
      } catch (err) {
        // 自检不能因为一个异常就 500：把原始错误留在步骤里，结论另外给。
        const message = String((err && err.message) || err);
        push('initupload 秒传', false, { error: message });
        if (/token invalid|\(code 400\)/i.test(message)) {
          return {
            ok: false,
            steps,
            accountId,
            error: `initupload 被 115 拒绝：${message}${probeHint ? `；${probeHint}` : ''}`,
          };
        }
        return { ok: false, steps, accountId, error: `initupload 抛错：${message}` };
      }
      push('initupload 秒传', Boolean(rapid && rapid.ok), {
        status: rapid && rapid.status,
        reason: rapid && rapid.reason,
        pickCode: rapid && rapid.pickCode,
        client: rapid && rapid.client,
        raw: rapid && rapid.raw,
      });
      if (!rapid || !rapid.ok) {
        const fallback = this.policy.shareFallback === false ? '分享兜底已关闭' : '会用「分享转存」兜底';
        return {
          ok: false,
          steps,
          accountId,
          error: `秒传未命中（115 池子里没有这份内容，${fallback}）`,
        };
      }

      const found = await this.locate(auxApi, cid, meta);
      push('在目标目录里查文件', Boolean(found.id), {
        cid,
        fileId: found.id,
        listing: found.listing,
      });
      return {
        ok: Boolean(found.id),
        steps,
        accountId,
        fileId: found.id,
        error: found.id ? '' : '115 返回秒传成功，但目录里没出现这条文件（记录可能没有真正落盘）',
      };
    } catch (err) {
      push('异常', false, { message: err && err.message ? err.message : String(err) });
      return { ok: false, steps, accountId, error: err && err.message ? err.message : String(err) };
    }
  }

  async removeCopy(batch, item) {
    if (this.policy.deleteAfterDownload === false) return;
    if (!item.auxFileId) return;
    try {
      const auxApi = this.accounts.api(batch.accountId);
      await auxApi.remove([item.auxFileId]);
      this.log(`删除辅助账号副本：${item.name}`);
    } catch (err) {
      this.onError(err);
    }
  }

  finish(batch) {
    const failed = batch.items.filter((i) => i.state === 'failed').length;
    batch.state = failed === batch.items.length ? 'failed' : 'done';
    batch.finishedAt = Date.now();
    this.log(
      `批次 ${batch.id} 结束：成功 ${batch.items.length - failed}/${batch.items.length}${failed ? `，失败 ${failed}` : ''}`
    );
    this.scheduleSave(0);
  }

  log(message) {
    if (this.onLog) this.onLog({ level: 'info', message: String(message) });
    else console.log(`[115drive] transfer: ${message}`);
  }
}

module.exports = { TransferPipeline };
