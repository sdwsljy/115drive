(function () {
  'use strict';

  // 网关会 302 到带尾斜杠的地址，但也允许直接打开 /app/115drive 这种无斜杠路径。
  function detectRoot() {
    const p = location.pathname;
    if (p.endsWith('/')) return p;
    const last = p.slice(p.lastIndexOf('/') + 1);
    return last.includes('.') ? p.replace(/\/[^/]*$/, '/') : `${p}/`;
  }

  const ROOT = detectRoot();

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const enc = (value) => encodeURIComponent(String(value == null ? '' : value));

  const state = {
    loggedIn: false,
    user: null,
    space: null,
    view: 'home',
    cid: '0',
    crumbs: [{ id: '0', name: '全部文件' }],
    files: [],
    total: 0,
    hasMore: false,
    pageSize: 100,
    selection: new Set(),
    search: '',
    searchResults: null,
    order: 'file_name',
    asc: true,
    loading: false,
    version: '',
    about: null,
    shellBound: false,
    local: false,
    searchSource: '',
    junkRules: [],
    junkResult: null,
    junkSelected: new Set(),
    junkSearch: '',
    junkRuleFilter: '',
    junkScopeCids: [],
    junkScopeNames: [],
    junkSignature: '',
    junkScannedSignature: '',
    junkScannedAt: 0,
    index: { ready: false, state: 'idle', total: 0, files: 0, dirs: 0 },
    downloads: [],
    dlFilter: 'all',
    downloadStatus: null,
    // 并行下载开关刚被手动切换、还没从服务端确认回来时，轮询刷新不要覆盖它。
    multiSourceDirty: false,
    // 1.6.0：文件列表实时更新 + 当前目录自动核对。
    // indexWatch = 自动核对间隔（秒，0 = 关闭，默认 15）；watchNextAt 控制下一次核对时间。
    indexWatch: 15,
    watchNextAt: 0,
    watchBusy: false,
    watchTimer: null,
    events: null,
    sseReady: false,
    // 断线重连退避：EventSource 自己的 3 秒重试在 401/503 时会变成长时间空转。
    eventsBackoff: 3000,
    eventsTimer: null,
    pendingReload: false,
    overview: null,
    strm: null,
    mediaProxy: null,
    sync: null,
    syncCid: '0',
    syncPlan: null,
    syncPoll: null,
    strmTimer: null,
  };

  // ---------------------------------------------------------------- helpers

  async function api(path, opts = {}) {
    const res = await fetch(ROOT + path.replace(/^\//, ''), {
      method: opts.method || 'GET',
      headers: {
        'X-Requested-With': '115drive',
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store',
    });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json().catch(() => ({})) : await res.text();
    if (!res.ok || (data && data.error)) {
      const err = new Error((data && data.error) || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data && data.code;
      err.needLogin = Boolean(data && data.needLogin);
      throw err;
    }
    return data;
  }

  function fmtDuration(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  if (total < 60) return `${total} 秒`;
  const m = Math.floor(total / 60);
  const rest = total % 60;
  if (m < 60) return rest ? `${m} 分 ${rest} 秒` : `${m} 分`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

function fmtSize(bytes) {
    const n = Number(bytes || 0);
    if (!n) return '-';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let value = n;
    while (value >= 1024 && i < units.length - 1) {
      value /= 1024;
      i++;
    }
    return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(2)} ${units[i]}`;
  }

  function fmtTime(seconds) {
    const n = Number(seconds || 0);
    if (!n) return '-';
    const d = new Date(n * 1000);
    const pad = (v) => String(v).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function esc(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function iconFor(file) {
    if (file.isDir) return { cls: 'folder', glyph: '📁' };
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'ts', 'm2ts'].includes(ext)) return { cls: 'video', glyph: '🎬' };
    if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic'].includes(ext)) return { cls: 'image', glyph: '🖼️' };
    if (['mp3', 'flac', 'wav', 'aac', 'm4a', 'ape'].includes(ext)) return { cls: 'audio', glyph: '🎵' };
    if (['zip', 'rar', '7z', 'tar', 'gz', 'iso'].includes(ext)) return { cls: 'archive', glyph: '🗜️' };
    if (['txt', 'md', 'pdf', 'doc', 'docx', 'epub'].includes(ext)) return { cls: 'doc', glyph: '📄' };
    return { cls: '', glyph: '📄' };
  }

  /** 表头排序箭头：只有当前排序列显示方向。 */
  function sortArrow(key) {
    if (state.order !== key) return '';
    return `<span class="arrow">${state.asc ? '↑' : '↓'}</span>`;
  }

  function toast(message, type = '') {
    const box = document.createElement('div');
    box.className = `toast ${type}`;
    box.textContent = message;
    $('#toasts').appendChild(box);
    setTimeout(() => box.remove(), 4200);
  }

  function handleError(err) {
    if (err && err.needLogin) {
      showLogin();
      return;
    }
    toast(err && err.message ? err.message : String(err), 'error');
  }

  // ----------------------------------------------------------------- modals

  let modalResolve = null;

  function openModal(html) {
    const mask = $('#modalMask');
    const box = $('#modalBox');
    box.innerHTML = html;
    mask.classList.add('open');
    // 统一在这里绑关闭按钮：每个弹窗都可能有自己的 [data-close]，
    // 分散绑定迟早漏一个（之前规则编辑器/目录选择器的「取消」就点不动）。
    $$('[data-close]', box).forEach((button) => {
      button.addEventListener('click', () => closeModal(null));
    });
    return box;
  }

  function closeModal(result) {
    const mask = $('#modalMask');
    if (!mask) return;
    mask.classList.remove('open');
    const box = $('#modalBox');
    if (box) {
      box.innerHTML = '';
      box.classList.remove('wide');
    }
    const fn = modalResolve;
    modalResolve = null;
    if (fn) fn(result === undefined ? null : result);
  }

  function askText({ title, label, value = '', placeholder = '', confirmText = '确定' }) {
    return new Promise((resolve) => {
      const box = openModal(`
        <header><h2>${esc(title)}</h2><button class="btn ghost" data-close>✕</button></header>
        <div class="body">
          <div class="field">
            <label>${esc(label)}</label>
            <input id="askInput" value="${esc(value)}" placeholder="${esc(placeholder)}" />
          </div>
        </div>
        <footer>
          <button class="btn" data-close>取消</button>
          <button class="btn primary" id="askOk">${esc(confirmText)}</button>
        </footer>`);
      modalResolve = resolve;
      const input = $('#askInput', box);
      input.focus();
      input.select();
      $('#askOk', box).addEventListener('click', () => closeModal(input.value.trim()));
      $$('[data-close]', box).forEach((b) => b.addEventListener('click', () => closeModal(null)));
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') closeModal(input.value.trim()); });
    });
  }

  function confirmDialog(title, text) {
    return new Promise((resolve) => {
      const box = openModal(`
        <header><h2>${esc(title)}</h2></header>
        <div class="body"><p>${esc(text)}</p></div>
        <footer>
          <button class="btn" id="confirmNo">取消</button>
          <button class="btn danger" id="confirmYes">确定</button>
        </footer>`);
      modalResolve = resolve;
      $('#confirmNo', box).addEventListener('click', () => closeModal(false));
      $('#confirmYes', box).addEventListener('click', () => closeModal(true));
    });
  }

  // ------------------------------------------------------------------ login

  let qrRun = 0;

  function activeLoginTab() {
    const active = $('#loginTabs button.active');
    return active ? active.dataset.mode : 'qr';
  }

  function showLogin() {
    $('#app').hidden = true;
    $('#loginMask').classList.add('open');
    if (activeLoginTab() === 'qr') startQr();
  }

  function stopQr() {
    qrRun++;
  }

  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function startQr() {
    stopQr();
    const run = qrRun;
    $('#qrStatus').textContent = '正在获取二维码…';
    let token;
    try {
      token = await api('/api/login/qrcode');
    } catch (err) {
      if (run !== qrRun) return;
      $('#qrStatus').textContent = `获取二维码失败：${err.message}，3 秒后重试`;
      await delay(3000);
      if (run === qrRun) startQr();
      return;
    }
    if (run !== qrRun) return;
    $('#qrImage').src = `${ROOT}api/login/qrcode/image?uid=${encodeURIComponent(token.uid)}&t=${Date.now()}`;
    $('#qrStatus').textContent = '请用 115 手机客户端扫码';

    (async () => {
      while (run === qrRun) {
        const url = `/api/login/qrcode/status?uid=${enc(token.uid)}&time=${enc(token.time)}&sign=${enc(token.sign)}`;
        let st;
        try {
          st = await api(url);
        } catch (err) {
          if (run !== qrRun) return;
          $('#qrStatus').textContent = err.message;
          await delay(2000);
          continue;
        }
        if (run !== qrRun) return;
        if (st.state === 2 || st.loggedIn) {
          stopQr();
          $('#loginMask').classList.remove('open');
          toast('登录成功', 'ok');
          boot();
          return;
        }
        if (st.state === -1) {
          stopQr();
          $('#qrStatus').textContent = '二维码已过期，请刷新';
          return;
        }
        if (st.state === -2) {
          stopQr();
          $('#qrStatus').textContent = '已取消登录';
          return;
        }
        if (st.state === 1) $('#qrStatus').textContent = '已扫码，请在手机上确认登录';
        else $('#qrStatus').textContent = '等待扫码…';
      }
    })();
  }

  function bindLogin() {
    $$('#loginTabs button').forEach((btn) => {
      btn.addEventListener('click', () => {
        $$('#loginTabs button').forEach((b) => b.classList.toggle('active', b === btn));
        const qr = btn.dataset.mode === 'qr';
        $('#loginQr').hidden = !qr;
        $('#loginCookie').hidden = qr;
        if (qr) startQr();
        else stopQr();
      });
    });
    $('#qrReload').addEventListener('click', startQr);
    $('#cookieLogin').addEventListener('click', async () => {
      const cookie = $('#cookieInput').value.trim();
      if (!cookie) return toast('请粘贴 Cookie', 'error');
      try {
        await api('/api/login/cookie', { method: 'POST', body: { cookie } });
        $('#loginMask').classList.remove('open');
        toast('登录成功', 'ok');
        boot();
      } catch (err) {
        handleError(err);
      }
    });
  }

  // ------------------------------------------------------------------- boot

  async function boot() {
    try {
      const status = await api('/api/status');
      state.loggedIn = status.loggedIn;
      state.version = status.version || '';
      if (!status.loggedIn) {
        showLogin();
        return;
      }
      state.user = status.user;
      state.space = status.space;
      $('#app').hidden = false;
      $('#loginMask').classList.remove('open');
      $('#userLabel').textContent = status.user && status.user.userName ? status.user.userName : '已登录';
      bindShell();
      await loadOverview();
      loadAbout();
      startOverviewTimer();
      // 实时文件列表 + 当前目录自动核对：登录后就开始，切到别的页面会自动暂停。
      startFileEvents();
      startIndexWatch();
      loadWatchSetting();
      // 支持 ?view=files|downloads|offline|share|settings 直接落到对应页面
      const wantedDl = new URLSearchParams(location.search).get('dl');
      if (wantedDl && DL_GROUPS[wantedDl]) state.dlFilter = wantedDl;
      const wanted = new URLSearchParams(location.search).get('view');
      const views = ['home', 'files', 'offline', 'downloads', 'junk', 'playback', 'play302', 'sync', 'share', 'settings'];
      if (wanted && views.includes(wanted)) {
        gotoView(wanted);
        // ?view=sync&new=1 直接打开新建任务弹窗（也方便截图/给用户发链接）
        if (new URLSearchParams(location.search).get('new') === '1') setTimeout(() => openSyncEditor(null), 300);
      } else {
        state.view = 'home';
        render();
      }
    } catch (err) {
      handleError(err);
    }
  }

  /** 版本号与更新说明：设置页「关于」用；拿不到也不影响其它功能。 */
  async function loadAbout() {
    try {
      const about = await api('/api/about');
      state.about = about;
      if (about && about.version) state.version = about.version;
      const versionEl = $('#aboutVersion');
      if (versionEl) versionEl.textContent = (about && about.version) || state.version || '-';
      if (state.view === 'settings') render();
    } catch {
      // 更新说明只是展示，失败就算了
    }
  }

  // 传输量统一用 GB 显示（首页统计按需求用 G 为单位）
  function fmtGB(bytes) {    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '0.00 GB';
    const gb = n / 1024 / 1024 / 1024;
    return `${gb >= 1000 ? gb.toFixed(1) : gb.toFixed(2)} GB`;
  }

  function fmtCount(value) {
    const n = Number(value) || 0;
    return n.toLocaleString('zh-CN');
  }

  function renderHome() {
    const data = state.overview || {};
    const user = data.user || state.user || {};
    const space = data.space || state.space || null;
    const offline = data.offline || null;
    const downloads = data.downloads || null;
    const index = data.index || state.index || {};
    const transfer = data.transfer || null;
    const td = (transfer && transfer.download) || { today: 0, total: 0 };
    const tu = (transfer && transfer.upload) || { today: 0, total: 0 };

    const spacePct = space && space.total ? Math.min(100, Math.round((space.used / space.total) * 100)) : 0;
    const spaceTone = spacePct >= 95 ? 'danger' : spacePct >= 80 ? 'warn' : '';
    const quotaUsed = offline ? Number(offline.used) || 0 : 0;
    const quotaTotal = offline ? Number(offline.total) || 0 : 0;
    const quotaRemain = offline ? (offline.remain !== undefined ? Number(offline.remain) || 0 : Math.max(0, quotaTotal - quotaUsed)) : 0;
    const quotaPct = quotaTotal ? Math.min(100, Math.round((quotaUsed / quotaTotal) * 100)) : 0;

    const vipLevel = Number(user.vip) || 0;
    const vipChip = vipLevel > 0 ? `<span class="chip ok">${vipLevel === 1 ? 'VIP' : `VIP ${vipLevel}`}</span>` : '';

    $('#content').innerHTML = `
      <div class="home">
        <section class="home-hero">
          <img class="home-avatar" id="homeAvatar" alt="" src="${avatarFallback(user.userName)}" />
          <div class="home-hero-text">
            <div class="home-greet">${esc(greeting())}，${esc(user.userName || '115 用户')}</div>
            <div class="home-sub">UID ${esc(user.userId || '—')} ${vipChip}</div>
          </div>
          <div class="home-hero-actions">
            <button class="btn primary" data-home="upload">⬆️ 上传文件</button>
            <button class="btn" data-home="files">📁 我的文件</button>
          </div>
        </section>

        <div class="home-kpis">
          <div class="card kpi">
            <div class="kpi-head"><span>网盘空间</span><span class="small muted">${spacePct}%</span></div>
            <div class="kpi-value">${esc((space && (space.usedText || fmtSize(space.used))) || '—')}</div>
            <div class="progress"><span class="${spaceTone}" style="width:${spacePct}%"></span></div>
            <div class="small muted">共 ${esc((space && (space.totalText || fmtSize(space.total))) || '—')} · 剩余 ${esc((space && (space.remainText || fmtSize(space.remain))) || '—')}</div>
          </div>

          <div class="card kpi">
            <div class="kpi-head"><span>离线下载配额</span><span class="small muted">${offline && offline.consistent ? `已用 ${quotaPct}%` : '可添加任务'}</span></div>
            <div class="kpi-value">剩余 ${offline && (quotaTotal || quotaRemain) ? quotaRemain : '—'}${offline && offline.consistent && quotaTotal ? ` <span class="kpi-unit">/ ${quotaTotal} 个</span>` : ' <span class="kpi-unit">个</span>'}</div>
            <div class="progress"><span class="ok" style="width:${offline && offline.consistent ? quotaPct : 0}%"></span></div>
            <div class="small muted">${offline && offline.consistent
              ? `本月已用 ${quotaUsed} 个 / 共 ${quotaTotal} 个`
              : offline && (quotaTotal || quotaRemain)
                ? `${Number(offline.taskCount) || 0} 个进行中${quotaTotal ? ` · 本月配额 ${quotaTotal}` : ''}`
                : offline && offline.unavailable ? '配额暂不可用' : '暂未获取到配额'}</div>
          </div>

          <div class="card kpi">
            <div class="kpi-head"><span>下载任务</span><span class="small muted">${downloads ? `同时 ${downloads.concurrency || '-'} 个` : ''}</span></div>
            <div class="kpi-value">${downloads ? `${Number(downloads.running) || 0} <span class="kpi-unit">下载中</span>` : '—'}</div>
            <div class="small muted">排队 ${downloads ? Number(downloads.queued) || 0 : 0} 个 · 共 ${downloads ? Number(downloads.total) || 0 : 0} 个任务</div>
            <div class="kpi-foot"><button class="btn small" data-home="downloads">查看下载任务</button></div>
          </div>

          <div class="card kpi">
            <div class="kpi-head"><span>本地索引</span><span class="chip ${index.ready ? 'ok' : ''}">${index.ready ? '已建立' : '未建立'}</span></div>
            <div class="kpi-value">${index.ready ? fmtCount(index.total) : '—'} <span class="kpi-unit">项</span></div>
            <div class="small muted">${index.ready
              ? `上次采集 ${index.scannedAt ? new Date(index.scannedAt).toLocaleString('zh-CN') : '—'}`
              : '建立索引后浏览与搜索不再每次请求 115'}</div>
            <div class="kpi-foot"><button class="btn small" data-home="index">${index.ready ? '管理索引' : '建立索引'}</button></div>
          </div>
        </div>

        <div class="home-kpis">
          <div class="card kpi">
            <div class="kpi-head"><span>今日下载</span><span class="small muted">${td.today ? '今天' : '暂无'}</span></div>
            <div class="kpi-value">${esc(fmtGB(td.today))}</div>
            <div class="small muted">00:00 起实际下载流量（失败重试也算）</div>
          </div>
          <div class="card kpi">
            <div class="kpi-head"><span>累计下载</span><span class="small muted">全部</span></div>
            <div class="kpi-value">${esc(fmtGB(td.total))}</div>
            <div class="small muted">历史实际下载流量</div>
          </div>
          <div class="card kpi">
            <div class="kpi-head"><span>今日上传</span><span class="small muted">${tu.today ? '今天' : '暂无'}</span></div>
            <div class="kpi-value">${esc(fmtGB(tu.today))}</div>
            <div class="small muted">00:00 起实际上传流量（失败重试也算）</div>
          </div>
          <div class="card kpi">
            <div class="kpi-head"><span>累计上传</span><span class="small muted">全部</span></div>
            <div class="kpi-value">${esc(fmtGB(tu.total))}</div>
            <div class="small muted">历史实际上传流量</div>
          </div>
        </div>

        <div class="cards">
          <div class="card">
            <h3>离线下载</h3>
            <div class="muted small">支持 http / 磁力 / ed2k，添加后由 115 云端离线完成，再下载到 NAS。</div>
            <div class="kpi-foot"><button class="btn" data-home="offline">添加离线任务</button></div>
          </div>
          <div class="card">
            <h3>下载到 NAS</h3>
            <div class="muted small">保存目录：<code>${esc((downloads && downloads.dir) || '默认目录')}</code></div>
            <div class="muted small">缓存目录：<code>${esc((downloads && downloads.cacheDir) || '默认缓存')}</code></div>
            <div class="kpi-foot"><button class="btn" data-home="settings">修改目录</button></div>
          </div>
          <div class="card">
            <h3>分享链接</h3>
            <div class="muted small">浏览分享内容；登录后可把单个文件下载到本地。需要提取码时按提示填写。</div>
            <div class="kpi-foot"><button class="btn" data-home="share">打开分享</button></div>
          </div>
          <div class="card">
            <h3>风控保护</h3>
            <div class="muted small">默认并发 2、间隔 400ms、每分钟 60 次，索引扫描再套一层更慢的限流。</div>
            <div class="kpi-foot"><button class="btn" data-home="settings">调整限流</button></div>
          </div>
        </div>
      </div>`;
  }

  function greeting() {
    const hour = new Date().getHours();
    if (hour < 6) return '夜深了';
    if (hour < 11) return '早上好';
    if (hour < 13) return '中午好';
    if (hour < 18) return '下午好';
    return '晚上好';
  }

  function gotoView(view) {
    state.selection.clear();
    state.search = '';
    state.searchResults = null;
    if (view === 'home') {
      stopDownloadPolling();
      state.view = 'home';
      render();
      loadOverview();
      return;
    }
    if (view === 'files') {
      stopDownloadPolling();
      loadFiles(state.cid);
      return;
    }
    state.view = view;
    if (view === 'downloads') {
      render();
      loadDownloads();
      startDownloadPolling();
      return;
    }
    stopDownloadPolling();
    stopSyncPolling();
    render();
    if (view === 'playback' || view === 'play302') {
      loadStrm();
      return;
    }
    if (view === 'sync') {
      stopDownloadPolling();
      stopSyncPolling();
      loadSync().then(() => {
        refreshSyncView();
        startSyncPolling();
      });
      return;
    }
    if (view === 'settings' && typeof loadLimits === 'function') loadLimits();
    if (view === 'junk') {
      // 先等规则加载完：scanJunk 依赖 state.junkRules，否则会提示“至少启用一条规则”
      loadJunkRules().then(() => {
        if (new URLSearchParams(location.search).get('scan') === '1') scanJunk();
      });
    }
  }


  // ------------------------------------------------------------- 首页状态栏

  let overviewTimer = null;

  // 115 不一定会返回头像：用首字做一个占位，避免状态栏出现空白圆圈。
  function avatarFallback(name) {
    const ch = String(name || '?').trim().slice(0, 1) || '?';
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60">` +
      `<rect width="60" height="60" rx="30" fill="#eef1f5"/>` +
      `<text x="30" y="39" font-size="26" font-family="sans-serif" fill="#5b6470" text-anchor="middle">${esc(ch)}</text>` +
      `</svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }

  async function loadOverview() {
    try {
      const data = await api('/api/overview');
      state.overview = data;
      if (data && data.user) state.user = Object.assign({}, state.user || {}, data.user);
      if (data && data.space) state.space = data.space;
      if (state.view === 'home') renderHome();
    } catch (err) {
      if (err && err.needLogin) return;
      // 状态栏是辅助信息，网络抖动不打扰用户。
      console.warn('overview failed', err && err.message);
    }
  }


  function startOverviewTimer() {
    stopOverviewTimer();
    overviewTimer = setInterval(() => {
      if (document.hidden) return;
      loadOverview();
    }, 60000);
  }

  function stopOverviewTimer() {
    if (overviewTimer) clearInterval(overviewTimer);
    overviewTimer = null;
  }

  // ------------------------------------------------------------------ files

  let filesSeq = 0;

  async function loadFiles(cid, { append = false, preserve = false } = {}) {
    const seq = ++filesSeq;
    state.view = 'files';
    // preserve：后台自动刷新（SSE / 自动核对）用，别把用户正在勾选的多选清掉。
    if (!append && !preserve) {
      state.search = '';
      state.searchResults = null;
      state.selection.clear();
    }
    state.loading = true;
    render();
    const offset = append ? state.files.length : 0;
    try {
      const page = await api(
        `/api/index/tree?cid=${enc(cid)}&order=${enc(state.order)}&asc=${state.asc ? 1 : 0}&offset=${offset}&limit=${state.pageSize}`
      );
      if (seq !== filesSeq) return;
      state.local = page.source === 'index';
      state.cid = page.cid || cid;
      state.files = append ? state.files.concat(page.files) : page.files;
      state.total = Number(page.total) || state.files.length;
      state.hasMore = state.files.length < state.total;
      if (preserve && !append) {
        // 文件被删/移走后，勾选集合里可能留下已经不在列表里的 id。
        const alive = new Set(state.files.map((file) => String(file.id)));
        for (const id of [...state.selection]) if (!alive.has(String(id))) state.selection.delete(id);
      }
      if (!append) {
        // 索引里有完整路径（含根节点），直接用；否则回源查一次目录信息。
        if (Array.isArray(page.path) && page.path.length) {
          state.crumbs = page.path.map((p) => ({ id: String(p.id), name: p.name }));
        } else if (cid !== '0') {
          const info = await api(`/api/dir/${enc(cid)}`).catch(() => null);
          if (seq !== filesSeq) return;
          state.crumbs = info && info.paths && info.paths.length
            ? [{ id: '0', name: '全部文件' }, ...info.paths]
            : [{ id: '0', name: '全部文件' }];
          if (state.crumbs[state.crumbs.length - 1].id !== String(cid)) {
            state.crumbs.push({ id: String(cid), name: info ? info.name : cid });
          }
        } else {
          state.crumbs = [{ id: '0', name: '全部文件' }];
        }
      }
    } catch (err) {
      if (seq === filesSeq) handleError(err);
    } finally {
      if (seq === filesSeq) {
        state.loading = false;
        render();
        // 加载期间又收到推送：等这次渲染完再补一次，避免错过变化。
        // 但用户可能已经切到别的页面了：只在还停在文件页时补，别把人拉回来。
        if (state.pendingReload) {
          state.pendingReload = false;
          if (state.view === 'files' && !state.search) loadFiles(state.cid, { preserve: true });
        }
      }
    }
  }

  function loadMore() {
    if (!state.hasMore || state.loading) return;
    loadFiles(state.cid, { append: true });
  }

  /** 对比当前目录：本地索引有几项、云端有几项；缺了就先回源补齐再刷新页面。 */
  async function verifyDir() {
    const cid = state.cid;
    try {
      const data = await api(`/api/index/check?cid=${enc(cid)}`);
      const local = Number(data.local) || 0;
      const cloud = Number(data.cloud) || 0;
      if (!cloud && !local) return toast('本地和云端都是 0 项（空目录）', 'info');
      if (cloud > local) {
        toast(`本地 ${local} 项 / 云端 ${cloud} 项，正在补齐这个目录…`, 'info');
        await api('/api/index/refresh', { method: 'POST', body: { cid } }).catch(() => null);
        return loadFiles(cid);
      }
      if (local > cloud) {
        toast(`本地 ${local} 项比云端 ${cloud} 项多（云端有文件被删了），点「刷新」可对齐`, 'info');
        return undefined;
      }
      return toast(`一致：本地和云端都是 ${cloud} 项`, 'ok');
    } catch (err) {
      return handleError(err);
    }
  }

  /**
   * 顶部刷新按钮：刷新当前页面，不切回文件页。
   * 以前这里直接调 refreshCurrent()，在首页/下载/同步等页面点刷新会被 loadFiles
   * 带回文件页，看起来像“刷新回到首页”。
   */
  function refreshView() {
    if (!state.loggedIn) return;
    if (state.view === 'files') return refreshCurrent();
    if (state.view === 'home') return loadOverview();
    // 其它页面重新进入当前 view：各页自己的 loader 会重新拉数据。
    return gotoView(state.view);
  }

  function refreshCurrent() {
    if (state.search) return doSearch(state.search);
    const cid = state.cid;
    // 索引模式下直接 loadFiles 只会读本地，看起来“点了没反应”：
    // 先让后端把当前目录回源刷新一遍（写进索引），再读。
    if (state.local) {
      return api('/api/index/refresh', { method: 'POST', body: { cid } })
        .catch(() => null) // 索引没建好/目录已删：忽略，下面回源即可
        .then(() => loadFiles(cid));
    }
    return loadFiles(cid);
  }

  // ------------------------------------------- 1.6.0 实时列表 + 自动核对

  /** 自动核对间隔（秒，0 = 关闭）：后端设置里保存，换设备/重启都跟着走。 */
  async function loadWatchSetting() {
    try {
      const data = await api('/api/index');
      state.indexWatch = Number(data && data.watchSeconds) || 0;
    } catch {
      // 读不到就用默认 15 秒，不影响浏览
    }
    state.watchNextAt = Date.now() + Math.max(1, state.indexWatch) * 1000;
  }

  /** SSE：自己的上传/删除/改名等写操作完成后，服务端推一条「本地索引已更新」。 */
  function startFileEvents() {
    if (state.events || typeof EventSource !== 'function') return;
    if (state.eventsTimer) {
      clearTimeout(state.eventsTimer);
      state.eventsTimer = null;
    }
    try {
      state.events = new EventSource(`${ROOT}api/events`);
    } catch {
      state.events = null;
      return;
    }
    state.events.addEventListener('ready', () => {
      state.sseReady = true;
      state.eventsBackoff = 3000;
    });
    state.events.addEventListener('files', (event) => {
      let data = null;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      onFilesPushed(data);
    });
    state.events.onerror = () => {
      // 服务端 503（连接数满）或登录态失效时，EventSource 的自动重试会一直打；
      // 这里主动关掉，按 3s→6s→…→60s 退避重连。
      state.sseReady = false;
      const es = state.events;
      state.events = null;
      if (es) {
        try {
          es.close();
        } catch {
          /* ignore */
        }
      }
      if (state.eventsTimer) clearTimeout(state.eventsTimer);
      const delay = Math.min(60000, state.eventsBackoff || 3000);
      state.eventsBackoff = Math.min(60000, delay * 2);
      state.eventsTimer = setTimeout(() => {
        state.eventsTimer = null;
        startFileEvents();
      }, delay);
    };
  }

  function onFilesPushed(data) {
    if (!data || state.view !== 'files' || state.search) return;
    const cids = Array.isArray(data.cids) ? data.cids.map(String) : [];
    const ids = Array.isArray(data.ids) ? data.ids.map(String) : [];
    const touchesCurrent =
      cids.includes(String(state.cid)) || ids.some((id) => state.files.some((file) => String(file.id) === id));
    if (!touchesCurrent) return;
    if (state.loading) {
      state.pendingReload = true;
      return;
    }
    // 索引已经由服务端更新：直接读本地，不再请求 115。
    loadFiles(state.cid, { preserve: true }).then(() => {
      state.watchNextAt = 0;
    });
  }

  function startIndexWatch() {
    if (state.watchTimer) return;
    state.watchTimer = setInterval(indexWatchTick, 1000);
  }

  /**
   * 自动核对：只查正在看的这个目录，每次 1 个请求；没变就结束，变了才补索引并刷新。
   * 别人（手机端、网页端）改了目录时，默认 15 秒内发现。
   */
  async function indexWatchTick() {
    if (!state.loggedIn || state.view !== 'files' || state.search || state.loading) return;
    // 只有本地索引在供列表时才核对：没建索引时列表本来就走云端，不需要再查。
    if (!state.local) return;
    if (document.visibilityState === 'hidden') return;
    const seconds = Number(state.indexWatch) || 0;
    if (seconds <= 0) return;
    const now = Date.now();
    if (now < state.watchNextAt || state.watchBusy) return;
    state.watchNextAt = now + seconds * 1000;
    state.watchBusy = true;
    const cid = String(state.cid);
    try {
      const result = await api(`/api/index/watch?cid=${enc(cid)}`);
      if (cid !== String(state.cid)) return;
      if (result && result.changed) {
        // 变了才多花几个请求：先把这个目录补进索引，再重读本地。
        await api('/api/index/refresh', { method: 'POST', body: { cid } }).catch(() => null);
        if (cid === String(state.cid)) {
          await loadFiles(cid, { preserve: true });
          toast('目录有变化，已自动刷新', 'info');
        }
      }
    } catch (err) {
      // 核对失败不打扰用户（断网/风控时下一轮再试）；登录失效就慢一点再试。
      if (err && err.needLogin) state.watchNextAt = Date.now() + 60000;
    } finally {
      state.watchBusy = false;
    }
  }

  async function doSearch(keyword) {
    state.search = keyword;
    state.selection.clear();
    if (!keyword) {
      state.searchResults = null;
      state.searchSource = '';
      return loadFiles(state.cid);
    }
    state.loading = true;
    render();
    try {
      const result = await api(`/api/index/search?q=${enc(keyword)}&limit=500`);
      state.searchResults = result.files;
      state.searchSource = result.source || '';
      state.view = 'files';
    } catch (err) {
      handleError(err);
    } finally {
      state.loading = false;
      render();
    }
  }

  function currentFiles() {
    return state.searchResults || state.files;
  }

  function renderCrumbs() {
    const el = $('#crumbs');
    const titles = {
      home: '首页',
      files: '我的文件',
      offline: '离线下载',
      downloads: '下载任务',
      share: '分享链接',
      junk: '垃圾清理',
      playback: 'STRM 媒体库',
      play302: '302 播放',
      sync: '目录同步',
      settings: '设置',
    };
    if (state.view !== 'files') {
      el.innerHTML = `<span class="small muted">${esc(titles[state.view] || '')}</span>`;
      return;
    }
    if (state.search) {
      el.innerHTML = `<button data-root>全部文件</button><span class="sep">/</span><span class="small muted">搜索：${esc(state.search)}</span>`;
      return;
    }
    el.innerHTML = state.crumbs
      .map((c, i) => {
        const sep = i ? '<span class="sep">/</span>' : '';
        return `${sep}<button data-cid="${esc(c.id)}">${esc(c.name || c.id)}</button>`;
      })
      .join('');
  }

  function renderToolbar() {
    const el = $('#toolbar');
    if (state.view !== 'files') {
      el.innerHTML = '';
      return;
    }
    const hasSelection = state.selection.size > 0;
    const total = state.searchResults ? state.searchResults.length : state.total;
    const searching = Boolean(state.search);
    const fromIndex = searching ? state.searchSource === 'index' : state.local;
    const sourceChip = searching
      ? `<span class="chip ${fromIndex ? 'ok' : ''}">${fromIndex ? '本地索引搜索' : '云端搜索'}</span>`
      : `<span class="chip ${fromIndex ? 'ok' : ''}">${fromIndex ? '本地索引' : '云端列表'}</span>`;
    const watchChip = !searching && Number(state.indexWatch) > 0
      ? `<span class="chip" title="正在看的目录每 ${Number(state.indexWatch)} 秒自动核对一次，没变不刷新；可在 设置 → 本地索引 关闭">自动核对 ${Number(state.indexWatch)}s</span>`
      : '';
    el.innerHTML = `
      <button class="btn primary" data-action="upload">⬆️ 上传文件</button>
      <button class="btn" data-action="mkdir">＋ 新建文件夹</button>
      <button class="btn" data-action="refresh">⟳ 刷新</button>
      <button class="btn" data-action="verify" title="只查这个目录：本地索引有几项、云端有几项">对比云端</button>
      ${sourceChip}
      ${watchChip}
      <span class="small muted">共 ${Number(total) || 0} 项</span>
      <div class="spacer" style="flex:1"></div>
      ${hasSelection ? `
        <button class="btn" data-action="download">下载</button>
        <button class="btn" data-action="rename">重命名</button>
        <button class="btn" data-action="move">移动</button>
        <button class="btn" data-action="copy">复制</button>
        <button class="btn" data-action="star">星标</button>
        <button class="btn" data-action="info">详情</button>
        <button class="btn danger" data-action="remove">删除</button>
        <span class="small muted">已选 ${state.selection.size}</span>` : ''}
    `;
  }

  function renderFiles() {
    const el = $('#content');
    if (state.loading) {
      el.innerHTML = '<div class="loading">加载中…</div>';
      return;
    }
    const files = currentFiles();
    if (!files.length) {
      el.innerHTML = `<div class="empty">${state.search ? '没有找到匹配的文件' : '这个文件夹是空的'}</div>`;
      return;
    }
    const rows = files
      .map((file) => {
        const icon = iconFor(file);
        const selected = state.selection.has(file.id);
        // 有缩略图就用缩略图，加载失败自动回退成图标（remove 后不会留白）。
        const thumb = !file.isDir && file.thumb
          ? `<img class="ico-thumb" src="${ROOT}api/thumb?u=${enc(file.thumb)}" alt="" loading="lazy" onerror="this.remove()" />`
          : '';
        const iconHtml = thumb
          ? `<div class="icon-type thumb">${thumb}</div>`
          : `<div class="icon-type ${icon.cls}">${icon.glyph}</div>`;
        return `
          <tr data-id="${esc(file.id)}" class="${selected ? 'selected' : ''}">
            <td style="width:36px"><input type="checkbox" data-select ${selected ? 'checked' : ''} /></td>
            <td class="name">
              ${iconHtml}
              <span class="label" data-open title="${esc(file.name)}">${esc(file.name)}</span>
            </td>
            <td style="width:110px" class="small muted">${file.isDir ? '文件夹' : fmtSize(file.size)}</td>
            <td style="width:150px" class="small muted">${fmtTime(file.updatedAt)}</td>
            <td class="actions">
              ${`<button class="btn ghost" data-nas="${esc(file.id)}" title="${file.isDir ? '下载整个文件夹到 NAS' : '下载到 NAS'}">⬇</button>`}
            </td>          </tr>`;
      })
      .join('');
    const more = !state.searchResults && state.hasMore
      ? `<tr><td colspan="5" style="text-align:center;padding:12px">
           <button class="btn" data-more>加载更多（已显示 ${files.length} / ${state.total}）</button>
         </td></tr>`
      : '';
    el.innerHTML = `
      <table class="file-table">
        <thead>
          <tr>
            <th><input type="checkbox" id="selectAll" /></th>
            <th class="sortable" data-sort="file_name">名称${sortArrow('file_name')}</th>
            <th class="sortable" data-sort="file_size" style="width:110px">大小${sortArrow('file_size')}</th>
            <th class="sortable" data-sort="user_ptime" style="width:150px">修改时间${sortArrow('user_ptime')}</th>
            <th></th>
          </tr>
        </thead>
        <tbody>${rows}${more}</tbody>
      </table>`;
    syncSelectAll();
  }

  function syncSelectAll() {
    const box = $('#selectAll');
    if (!box) return;
    const files = currentFiles();
    const picked = files.filter((f) => state.selection.has(f.id)).length;
    box.checked = files.length > 0 && picked === files.length;
    box.indeterminate = picked > 0 && picked < files.length;
  }

  function renderOffline() {
    $('#content').innerHTML = `
      <div class="stat-grid">
        <div class="card"><h3>添加离线任务</h3>
          <div class="field">
            <label>每行一个链接（http / 磁力 / ed2k）</label>
            <textarea id="offlineUrls" placeholder="magnet:?xt=urn:btih:...&#10;https://example.com/file.iso"></textarea>
          </div>
          <div class="row" style="margin-top:10px">
            <input id="offlineDir" class="small" value="0" style="width:120px;padding:7px;border:1px solid var(--border);border-radius:8px" title="保存到文件夹 ID" />
            <button class="btn primary" id="offlineAdd">提交任务</button>
            <button class="btn" id="offlineClear">清空已完成</button>
          </div>
        </div>
        <div class="card"><h3>任务统计</h3><div id="offlineStats" class="muted">加载中…</div></div>
      </div>
      <div id="offlineList" class="cards"><div class="loading">加载中…</div></div>`;
    const add = $('#offlineAdd');
    if (add) add.addEventListener('click', addOffline);
    const clear = $('#offlineClear');
    if (clear) clear.addEventListener('click', clearOfflineTasks);
    loadOffline();
  }

  async function loadOffline() {
    const list = $('#offlineList');
    if (!list) return;
    try {
      const data = await api('/api/offline?page=1');
      const stats = $('#offlineStats');
      if (!list.isConnected || !stats) return; // 已经切走页面了
      const running = data.tasks.filter((t) => t.status === 1).length;
      const done = data.tasks.filter((t) => t.status === 2).length;
      stats.innerHTML = `共 ${data.total} 个任务<br>下载中 ${running} · 已完成 ${done}<br>${data.quotaTotal ? `本月配额 ${data.quotaTotal}` : ''}${data.quota ? ` · 剩余 ${data.quota}` : ''}`;
      if (!data.tasks.length) {
        list.innerHTML = '<div class="empty">还没有离线任务</div>';
        return;
      }
      list.innerHTML = data.tasks
        .map((t) => {
          const statusText = { '-1': '失败', 0: '等待中', 1: '下载中', 2: '已完成' }[t.status] || `状态 ${t.status}`;
          return `
            <div class="card">
              <div class="row"><strong title="${esc(t.name)}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t.name || t.infoHash)}</strong>
                <button class="btn ghost" data-offline-del="${esc(t.infoHash)}">删除</button></div>
              <div class="progress"><span style="width:${Math.round(t.percent || 0)}%"></span></div>
              <div class="row small muted"><span>${statusText} · ${Math.round(t.percent || 0)}%</span><span>${fmtSize(t.size)}</span></div>
            </div>`;
        })
        .join('');
    } catch (err) {
      handleError(err);
    }
  }

  async function clearOfflineTasks() {
    if (!(await confirmDialog('清空离线任务', '清空所有已完成的离线任务？已完成的任务文件不受影响。'))) return;
    try {
      await api('/api/offline/clear', { method: 'POST', body: { flag: 0 } });
      toast('已清空', 'ok');
      loadOffline();
    } catch (err) {
      handleError(err);
    }
  }

  async function addOffline() {
    const urls = $('#offlineUrls').value.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!urls.length) return toast('请先粘贴链接', 'error');
    const dirInput = $('#offlineDir');
    const dirId = (dirInput ? dirInput.value.trim() : '0') || '0';
    try {
      await api('/api/offline', { method: 'POST', body: { urls, dirId } });
      $('#offlineUrls').value = '';
      toast('离线任务已提交', 'ok');
      loadOffline();
    } catch (err) {
      handleError(err);
    }
  }

  function fmtDateTime(ms) {
    const n = Number(ms || 0);
    if (!n) return '尚未扫描';
    const d = new Date(n);
    const pad = (v) => String(v).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  const JUNK_MB = 1024 * 1024;

  function junkRuleRow(rule) {
    const chips = [];
    for (const kw of (rule.keywords || []).slice(0, 6)) chips.push(`<span class="tag plain">${esc(kw)}</span>`);
    if ((rule.keywords || []).length > 6) chips.push(`<span class="tag plain">+${rule.keywords.length - 6}</span>`);
    for (const ext of (rule.extensions || []).slice(0, 4)) chips.push(`<span class="tag plain">*${esc(ext)}</span>`);
    const size = rule.sizeEquals === 0
      ? '<span class="tag ok">0 B</span>'
      : rule.maxSize
        ? `<span class="tag ok">≤ ${fmtSize(rule.maxSize)}</span>`
        : '';
    const risk = rule.risk === 'high'
      ? '<span class="tag warn">谨慎</span>'
      : rule.risk === 'medium'
        ? '<span class="tag warn">可能误判</span>'
        : '';
    return `
      <div class="jr">
        <label class="jr-check" title="启用/停用这条规则">
          <input type="checkbox" data-junk-enable="${esc(rule.id)}" ${rule.enabled !== false ? 'checked' : ''} />
        </label>
        <div class="jr-main">
          <div class="jr-title">
            <b>${esc(rule.title)}</b>
            ${rule.builtin ? '<span class="tag plain">内置</span>' : '<span class="tag plain">自定义</span>'}
            ${risk} ${size}
          </div>
          <div class="jr-chips">${chips.join('') || '<span class="small muted">（没有关键词，按体积判断）</span>'}</div>
          ${rule.desc ? `<div class="small muted jr-desc">${esc(rule.desc)}</div>` : ''}
        </div>
        <div class="jr-ops">
          <button class="btn ghost small" data-junk-edit="${esc(rule.id)}">编辑</button>
          <button class="btn ghost small" data-junk-del="${esc(rule.id)}">删除</button>
        </div>
      </div>`;
  }

  function junkFiltered() {
    const result = state.junkResult;
    if (!result) return [];
    const q = String(state.junkSearch || '').trim().toLowerCase();
    const ruleId = state.junkRuleFilter || '';
    return result.candidates.filter((file) => {
      if (ruleId && file.ruleId !== ruleId) return false;
      if (!q) return true;
      return `${file.name} ${file.path}`.toLowerCase().includes(q);
    });
  }

  function junkSelectedBytes() {
    const result = state.junkResult;
    if (!result) return 0;
    return result.candidates
      .filter((file) => state.junkSelected.has(file.id))
      .reduce((sum, file) => sum + Number(file.size || 0), 0);
  }

  function renderJunk() {
    const rules = state.junkRules || [];
    const result = state.junkResult;
    const changed = Boolean(
      state.junkSignature && state.junkScannedSignature && state.junkSignature !== state.junkScannedSignature,
    );
    const scopeLabel = state.junkScopeCids.length ? state.junkScopeNames.join(' / ') : '全部已索引文件';

    $('#content').innerHTML = `
      <div class="card">
        <div class="row" style="justify-content:space-between;gap:12px;flex-wrap:wrap">
          <div>
            <h3 style="margin:0">垃圾清理</h3>
            <div class="small muted" style="margin-top:4px">按文件名规则筛选本机索引中的候选文件，确认后移入 115 回收站。</div>
          </div>
          <div class="row" style="gap:8px;flex-wrap:wrap">
            <button class="btn" id="junkPick">📁 选择文件夹</button>
            ${state.junkScopeCids.length ? '<button class="btn ghost" id="junkPickClear">清除范围</button>' : ''}
            <button class="btn primary" id="junkScan">扫描文件</button>
          </div>
        </div>
        <div class="small muted" style="margin-top:8px">当前范围：<b>${esc(scopeLabel)}</b>。文件大小与后缀条件由本机索引判断；扫描、筛选与统计不请求 115 API。</div>
      </div>

      <div class="card" style="margin-top:12px">
        <div class="row" style="justify-content:space-between;gap:8px;flex-wrap:wrap">
          <h3 style="margin:0">清理规则</h3>
          <div class="row" style="gap:8px">
            <button class="btn" id="junkRestore">恢复内置规则</button>
            <button class="btn primary" id="junkNewRule">＋ 新建规则</button>
          </div>
        </div>
        <div class="small muted" style="margin:6px 0 10px">每条规则有独立名称；关键词或后缀命中且满足大小限制时命中。默认不启用「谨慎」类规则，避免误删。</div>
        ${rules.length ? `<div class="junk-rules">${rules.map(junkRuleRow).join('')}</div>` : '<div class="empty">还没有规则，点「恢复内置规则」或新建一条。</div>'}
      </div>

      <div class="junk-stats">
        <div class="stat">
          <div class="stat-k">命中文件</div>
          <div class="stat-v" id="junkStatCount">${result ? fmtCount(result.total) : 0}</div>
          <div class="stat-s">扫描后显示匹配数量</div>
        </div>
        <div class="stat">
          <div class="stat-k">占用空间</div>
          <div class="stat-v" id="junkStatSize">${result && result.wastedBytes ? fmtSize(result.wastedBytes) : '0 B'}</div>
          <div class="stat-s">按本机索引中的文件大小统计</div>
        </div>
        <div class="stat">
          <div class="stat-k">已选择</div>
          <div class="stat-v" id="junkStatSel">${state.junkSelected.size}</div>
          <div class="stat-s" id="junkStatSelSize">合计 ${junkSelectedBytes() ? fmtSize(junkSelectedBytes()) : '0 B'}</div>
        </div>
        <div class="stat">
          <div class="stat-k">索引快照</div>
          <div class="stat-v" id="junkStatSnap">${fmtDateTime(state.junkScannedAt)}</div>
          <div class="stat-s">${changed ? '<span class="tag warn">规则已修改</span>' : '扫描、筛选与统计不请求 115'}</div>
        </div>
      </div>

      <div class="card" style="margin-top:12px">
        <div class="row" style="justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px">
          <div class="row" style="gap:8px;flex-wrap:wrap">
            <input id="junkSearch" placeholder="搜索文件名或路径" value="${esc(state.junkSearch)}" style="width:220px" />
            <select id="junkFilter" class="small">
              <option value="">全部规则</option>
              ${rules.map((rule) => `<option value="${esc(rule.id)}" ${state.junkRuleFilter === rule.id ? 'selected' : ''}>${esc(rule.title)}</option>`).join('')}
            </select>
            <button class="btn" id="junkClear">清空结果</button>
          </div>
          <div class="row" style="gap:8px">
            <button class="btn" id="junkSelectAll">全选当前结果</button>
            <button class="btn danger" id="junkDelete" ${result && result.candidates.length ? '' : 'disabled'}>删除选中项（移入回收站）</button>
          </div>
        </div>
        ${changed ? '<div class="banner warn">规则有改动，当前结果可能已过期，建议重新扫描。</div>' : ''}
        <div id="junkTable"></div>
      </div>`;

    $('#junkScan')?.addEventListener('click', () => scanJunk());
    $('#junkPick')?.addEventListener('click', async () => {
      const picked = await pickJunkFolder();
      if (!picked) return;
      state.junkScopeCids = [picked.id];
      state.junkScopeNames = [picked.name];
      renderJunk();
    });
    $('#junkPickClear')?.addEventListener('click', () => {
      state.junkScopeCids = [];
      state.junkScopeNames = [];
      renderJunk();
    });
    $('#junkRestore')?.addEventListener('click', restoreJunkRules);
    $('#junkNewRule')?.addEventListener('click', () => editJunkRule(null));
    $('#junkClear')?.addEventListener('click', () => {
      state.junkResult = null;
      state.junkSelected = new Set();
      renderJunk();
    });
    $('#junkSelectAll')?.addEventListener('click', () => {
      const rows = junkFiltered();
      const allSelected = rows.length > 0 && rows.every((file) => state.junkSelected.has(file.id));
      for (const file of rows) {
        if (allSelected) state.junkSelected.delete(file.id);
        else state.junkSelected.add(file.id);
      }
      paintJunk();
    });
    $('#junkDelete')?.addEventListener('click', deleteJunkFiles);
    $('#junkSearch')?.addEventListener('input', (event) => {
      state.junkSearch = event.target.value;
      paintJunk();
    });
    $('#junkFilter')?.addEventListener('change', (event) => {
      state.junkRuleFilter = event.target.value;
      paintJunk();
    });

    const box = $('#content');
    box.querySelectorAll('[data-junk-enable]').forEach((input) => {
      input.addEventListener('change', () => {
        const rule = (state.junkRules || []).find((item) => item.id === input.dataset.junkEnable);
        if (!rule) return;
        rule.enabled = input.checked;
        persistJunkRules();
      });
    });
    box.querySelectorAll('[data-junk-edit]').forEach((button) => {
      button.addEventListener('click', () => {
        const rule = (state.junkRules || []).find((item) => item.id === button.dataset.junkEdit);
        if (rule) editJunkRule(rule);
      });
    });
    box.querySelectorAll('[data-junk-del]').forEach((button) => {
      button.addEventListener('click', async () => {
        const rule = (state.junkRules || []).find((item) => item.id === button.dataset.junkDel);
        if (!rule) return;
        const ok = await confirmDialog('删除这条规则？', `规则「${rule.title}」会被移除，已扫描的结果不会自动重算。`);
        if (!ok) return;
        state.junkRules = (state.junkRules || []).filter((item) => item.id !== rule.id);
        await persistJunkRules();
        renderJunk();
      });
    });

    paintJunk();
  }

  function paintJunk() {
    const table = $('#junkTable');
    if (!table) return;
    const result = state.junkResult;
    const rows = junkFiltered();

    const countEl = $('#junkStatCount');
    const sizeEl = $('#junkStatSize');
    const selEl = $('#junkStatSel');
    const selSizeEl = $('#junkStatSelSize');
    if (countEl) countEl.textContent = result ? fmtCount(result.total) : '0';
    if (sizeEl) sizeEl.textContent = result && result.wastedBytes ? fmtSize(result.wastedBytes) : '0 B';
    if (selEl) selEl.textContent = String(state.junkSelected.size);
    if (selSizeEl) selSizeEl.textContent = `合计 ${junkSelectedBytes() ? fmtSize(junkSelectedBytes()) : '0 B'}`;

    if (!result) {
      table.innerHTML = '<div class="empty">还没有扫描结果。选好规则后点「扫描文件」。</div>';
      return;
    }
    if (!result.candidates.length) {
      table.innerHTML = '<div class="empty">没有找到符合条件的文件 🎉</div>';
      return;
    }
    if (!rows.length) {
      table.innerHTML = '<div class="empty">当前筛选条件下没有结果，换个关键词或改成「全部规则」。</div>';
      return;
    }

    const allChecked = rows.length > 0 && rows.every((file) => state.junkSelected.has(file.id));
    table.innerHTML = `
      <div class="small muted" style="margin-bottom:6px">
        显示 ${rows.length} / ${result.total} 项 · 共检查 ${fmtCount(result.scannedFiles)} 个文件 · 范围 ${result.scope === 'folders' ? '指定文件夹' : '全部已索引文件'}${result.truncated ? ` · 结果较多，只列出前 ${result.candidates.length} 个` : ''}
      </div>
      <table class="file-table">
        <thead><tr>
          <th class="col-check"><input type="checkbox" id="junkAll" ${allChecked ? 'checked' : ''} /></th>
          <th>名称</th><th>所在目录</th><th class="col-size">大小</th><th>命中规则</th><th>命中依据</th>
        </tr></thead>
        <tbody>
          ${rows.map((file) => `
            <tr>
              <td class="col-check"><input type="checkbox" data-junk="${esc(file.id)}" ${state.junkSelected.has(file.id) ? 'checked' : ''} /></td>
              <td class="name" title="${esc(file.name)}">${esc(file.name)}</td>
              <td class="small muted path" title="${esc(file.path)}">${esc(file.path || '—')}</td>
              <td class="col-size">${file.size ? fmtSize(file.size) : '0 B'}</td>
              <td class="small">${esc(file.ruleTitle || file.ruleId || '')}</td>
              <td class="small muted">${esc(file.hit || '')}</td>
            </tr>`).join('')}
        </tbody>
      </table>`;

    $('#junkAll')?.addEventListener('change', (event) => {
      for (const file of rows) {
        if (event.target.checked) state.junkSelected.add(file.id);
        else state.junkSelected.delete(file.id);
      }
      paintJunk();
    });
    for (const box of table.querySelectorAll('[data-junk]')) {
      box.addEventListener('change', () => {
        const id = box.dataset.junk;
        if (box.checked) state.junkSelected.add(id);
        else state.junkSelected.delete(id);
        paintJunk();
      });
    }
  }

  async function persistJunkRules() {
    try {
      const data = await api('/api/junk/rules', {
        method: 'POST',
        body: { rules: state.junkRules },
      });
      state.junkRules = data.rules || state.junkRules;
      state.junkSignature = data.signature || '';
    } catch (err) {
      toast(`保存规则失败：${err.message}`);
      await loadJunkRules();
    }
  }

  async function restoreJunkRules() {
    const ok = await confirmDialog('恢复内置规则？', '当前的规则改动（包括自定义规则）会被内置默认值替换，已扫描结果不会自动重算。');
    if (!ok) return;
    try {
      const data = await api('/api/junk/rules/defaults');
      state.junkRules = data.rules || [];
      state.junkSignature = data.signature || '';
      await persistJunkRules();
      renderJunk();
    } catch (err) {
      toast(`恢复失败：${err.message}`);
    }
  }

  async function editJunkRule(rule) {
    const isNew = !rule;
    const current = rule || {
      id: '',
      title: '',
      desc: '',
      risk: 'medium',
      keywords: [],
      extensions: [],
      maxSize: 0,
      sizeEquals: null,
      enabled: true,
    };
    const zero = current.sizeEquals === 0;
    const box = openModal(`
      <header><h2>${isNew ? '新建规则' : '编辑规则'}</h2><button class="btn ghost" data-close>✕</button></header>
      <div class="body">
        <div class="field"><label>名称</label><input id="jrTitle" maxlength="40" value="${esc(current.title)}" placeholder="例如：预告片与小样" /></div>
        <div class="field"><label>说明（可选）</label><input id="jrDesc" maxlength="200" value="${esc(current.desc)}" /></div>
        <div class="field">
          <label>关键词（每行一个，文件名包含即命中，不区分大小写）</label>
          <textarea id="jrKeywords" rows="6" placeholder="最新地址&#10;加群">${esc((current.keywords || []).join('\n'))}</textarea>
        </div>
        <div class="field"><label>后缀（逗号分隔，可留空）</label><input id="jrExt" value="${esc((current.extensions || []).join(', '))}" placeholder=".tmp, .bak" /></div>
        <div class="row" style="gap:10px">
          <div class="field" style="flex:1">
            <label>体积上限（MB，0 = 不限）</label>
            <input id="jrMax" type="number" min="0" value="${current.maxSize ? Math.round(current.maxSize / JUNK_MB) : 0}" />
          </div>
          <div class="field" style="flex:1">
            <label>标记</label>
            <select id="jrRisk">
              <option value="low" ${current.risk === 'low' ? 'selected' : ''}>正常</option>
              <option value="medium" ${current.risk === 'medium' ? 'selected' : ''}>可能误判</option>
              <option value="high" ${current.risk === 'high' ? 'selected' : ''}>谨慎（默认不勾选）</option>
            </select>
          </div>
        </div>
        <label class="row" style="gap:6px;align-items:center">
          <input type="checkbox" id="jrZero" ${zero ? 'checked' : ''} />
          <span class="small">只匹配 0 字节的空文件（忽略上面的关键词与体积上限）</span>
        </label>
      </div>
      <footer>
        <button class="btn" data-close>取消</button>
        <button class="btn primary" id="jrSave">保存</button>
      </footer>`);

    $('#jrSave', box).addEventListener('click', async () => {
      const title = ($('#jrTitle', box).value || '').trim();
      if (!title) {
        toast('规则名称不能为空');
        return;
      }
      const keywords = ($('#jrKeywords', box).value || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const extensions = ($('#jrExt', box).value || '')
        .split(/[,，\s]+/)
        .map((ext) => ext.trim().toLowerCase())
        .filter(Boolean)
        .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`));
      const maxMb = Number($('#jrMax', box).value || 0);
      const isZero = $('#jrZero', box).checked;
      const nextRule = {
        id: current.id || `custom-${Date.now().toString(36)}`,
        title,
        desc: ($('#jrDesc', box).value || '').trim(),
        risk: $('#jrRisk', box).value || 'medium',
        keywords: isZero ? [] : keywords,
        extensions: isZero ? [] : extensions,
        maxSize: isZero ? 0 : Math.max(0, Math.round(maxMb * JUNK_MB)),
        sizeEquals: isZero ? 0 : null,
        builtin: Boolean(current.builtin),
        enabled: current.enabled !== false,
      };
      if (!nextRule.keywords.length && !nextRule.extensions.length && nextRule.sizeEquals === null) {
        toast('至少写一个关键词、后缀，或勾选「只匹配 0 字节」');
        return;
      }
      const list = [...(state.junkRules || [])];
      const index = list.findIndex((item) => item.id === nextRule.id);
      if (index >= 0) list[index] = nextRule;
      else list.push(nextRule);
      state.junkRules = list;
      closeModal(null);
      await persistJunkRules();
      renderJunk();
    });
  }

  function pickJunkFolder() {
    return new Promise((resolve) => {
      const box = openModal(`
        <header><h2>选择要清理的文件夹</h2><button class="btn ghost" data-close>✕</button></header>
        <div class="body">
          <div class="small muted" id="jpPath" style="margin-bottom:8px">全部文件</div>
          <div class="dirlist" id="jpList"><div class="empty">加载中…</div></div>
        </div>
        <footer>
          <button class="btn" data-close>取消</button>
          <button class="btn primary" id="jpPick">清理这个文件夹</button>
        </footer>`);
      modalResolve = resolve;

      let cid = '0';
      const trail = [{ id: '0', name: '全部文件' }];

      const paint = () => {
        $('#jpPath', box).textContent = trail.map((item) => item.name).join(' / ');
      };

      const load = async (nextCid) => {
        paint();
        const list = $('#jpList', box);
        list.innerHTML = '<div class="empty">加载中…</div>';
        try {
          const page = await api(`/api/index/tree?cid=${encodeURIComponent(nextCid)}&limit=200&showDir=1`);
          const dirs = (page.files || []).filter((file) => file.isDir);
          if (!dirs.length) {
            list.innerHTML = '<div class="empty">这里没有子文件夹</div>';
            return;
          }
          list.innerHTML = dirs.map((dir) => `
            <button class="dir-row" data-dir="${esc(dir.id)}">
              <span>📁 ${esc(dir.name)}</span>
              <span class="small muted">进入 →</span>
            </button>`).join('');
          for (const row of list.querySelectorAll('[data-dir]')) {
            row.addEventListener('click', () => {
              cid = row.dataset.dir;
              const dir = dirs.find((item) => item.id === cid);
              trail.push({ id: cid, name: dir ? dir.name : cid });
              load(cid);
            });
          }
        } catch (err) {
          list.innerHTML = `<div class="empty">加载失败：${esc(err.message)}</div>`;
        }
      };

      $('#jpPick', box).addEventListener('click', () => {
        const last = trail[trail.length - 1];
        closeModal({ id: last.id, name: last.name });
      });
      load(cid);
    });
  }

  async function loadJunkRules() {
    try {
      const data = await api('/api/junk/rules');
      state.junkRules = data.rules || [];
      state.junkSignature = data.signature || '';
      state.junkScannedSignature = data.scannedSignature || '';
      state.junkScannedAt = Number(data.scannedAt) || 0;
      if (state.view === 'junk') renderJunk();
      return data;
    } catch (err) {
      console.warn('load junk rules failed', err);
      return null;
    }
  }

  async function scanJunk() {
    const enabled = (state.junkRules || []).filter((rule) => rule.enabled !== false);
    if (!enabled.length) {
      toast('至少启用一条规则再扫描');
      return;
    }
    const button = $('#junkScan');
    if (button) {
      button.disabled = true;
      button.textContent = '扫描中…';
    }
    try {
      const result = await api('/api/junk/scan', {
        method: 'POST',
        body: {
          rules: state.junkRules,
          cids: state.junkScopeCids,
          limit: 1000,
        },
      });
      state.junkResult = result;
      state.junkSelected = new Set();
      state.junkSignature = result.signature || state.junkSignature;
      state.junkScannedSignature = result.signature || '';
      state.junkScannedAt = Number(result.scannedAt) || Date.now();
      renderJunk();
    } catch (err) {
      toast(`扫描失败：${err.message}`);
      if (button) {
        button.disabled = false;
        button.textContent = '扫描文件';
      }
    }
  }

  async function deleteJunkFiles() {
    const ids = [...state.junkSelected];
    if (!ids.length) {
      toast('先勾选要清理的文件');
      return;
    }
    const ok = await confirmDialog(
      '移入 115 回收站？',
      `选中的 ${ids.length} 个文件会移到 115 回收站，可在 115 里还原，不是立即永久删除。`,
    );
    if (!ok) return;
    const button = $('#junkDelete');
    if (button) {
      button.disabled = true;
      button.textContent = '清理中…';
    }
    try {
      const result = await api('/api/junk/delete', {
        method: 'POST',
        body: { ids },
      });
      toast(result.message || '已清理');
      if (state.junkResult) {
        const failedIds = new Set((result.failed || []).map((item) => item.id));
        const removed = ids.filter((id) => !failedIds.has(id));
        state.junkResult.candidates = state.junkResult.candidates.filter((file) => !removed.includes(file.id));
        state.junkResult.total = state.junkResult.candidates.length;
        state.junkResult.wastedBytes = state.junkResult.candidates.reduce((sum, file) => sum + Number(file.size || 0), 0);
      }
      state.junkSelected = new Set();
      if (result.failed && result.failed.length) {
        toast(`${result.failed.length} 个失败：${result.failed[0].error}`);
      }
      renderJunk();
    } catch (err) {
      toast(`清理失败：${err.message}`);
      if (button) {
        button.disabled = false;
        button.textContent = '删除选中项（移入回收站）';
      }
    }
  }

  function renderShare() {
    $('#content').innerHTML = `
      <div class="card" style="max-width:720px">
        <h3>打开分享链接</h3>
        <div class="field"><label>分享码</label><input id="shareCode" placeholder="例如 kz9ft9 或完整链接 https://115.com/s/xxxx" /></div>
        <div class="field"><label>提取码（可选）</label><input id="sharePassword" placeholder="4 位提取码" /></div>
        <button class="btn primary" id="shareOpen" style="align-self:flex-start">浏览分享</button>
      </div>
      <div id="shareList" style="margin-top:14px"></div>`;
    const btn = $('#shareOpen');
    if (btn) btn.addEventListener('click', openShare);
  }

  function parseShareInput(value) {
    const text = String(value || '').trim();
    const match = text.match(/115\.com\/s\/([a-z0-9]+)/i);
    if (match) return match[1];
    return text;
  }

  async function openShare() {
    const code = parseShareInput($('#shareCode').value);
    const password = $('#sharePassword').value.trim();
    if (!code) return toast('请输入分享码', 'error');
    const target = $('#shareList');
    if (!target) return;
    target.innerHTML = '<div class="loading">加载中…</div>';
    try {
      const data = await api(`/api/share?code=${enc(code)}&password=${enc(password)}`);
      if (!data.files.length) {
        target.innerHTML = '<div class="empty">这个分享里没有文件</div>';
        return;
      }
      target.innerHTML = `
        <table class="file-table">
          <thead><tr><th>名称</th><th>大小</th><th></th></tr></thead>
          <tbody>${data.files.map((f) => `
            <tr>
              <td class="name"><div class="icon-type ${iconFor(f).cls}">${iconFor(f).glyph}</div><span class="label">${esc(f.name)}</span></td>
              <td class="small muted" style="width:110px">${f.isDir ? '文件夹' : fmtSize(f.size)}</td>
              <td class="actions">${f.isDir ? '' : `<a class="btn ghost" href="${ROOT}api/share/download?code=${enc(code)}&password=${enc(password)}&fileId=${enc(f.id)}&proxy=1">下载</a>`}</td>
            </tr>`).join('')}</tbody>
        </table>`;
    } catch (err) {
      target.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    }
  }

  // ------------------------------------------------------- NAS 下载任务视图

  const DL_STATUS_TEXT = {
    queued: '排队中',
    running: '下载中',
    done: '已完成',
    error: '失败',
    cancelled: '已取消',
    interrupted: '已中断',
    transferring: '转存中',
  };

  function fmtSpeed(bytes) {
    const n = Number(bytes || 0);
    if (!n) return '-';
    return `${fmtSize(n)}/s`;
  }

  const DL_DIR_KEY = '115drive.downloadDir';

  const FN_APP_NAME = '115drive';
  let fnSdkPromise = null;

  /**
   * 载入飞牛 JS SDK（@trimjs/web-app，已随包内置在 vendor/ 下）。
   *
   * 只有运行在飞牛的应用窗口（iframe）里才有宿主能力；独立浏览器里
   * isStandaloneWeb 为 true，此时返回 null，前端退回内置的目录浏览。
   */
  function loadHostSdk() {
    if (fnSdkPromise) return fnSdkPromise;
    fnSdkPromise = (async () => {
      try {
        const mod = await import(`${ROOT}vendor/trim-web-app.js`);
        const TrimApp = mod.TrimApp || mod.default;
        if (typeof TrimApp !== 'function') return null;
        const sdk = new TrimApp({ appName: FN_APP_NAME, debug: false });
        // 宿主桥接没起来时不能让「选择目录」一直转圈：3 秒后明确失败。
        await Promise.race([
          sdk.ready(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('飞牛宿主 SDK 初始化超时')), 3000)),
        ]);
        return sdk.isStandaloneWeb ? null : sdk;
      } catch (err) {
        // 允许下次点击重试，而不是把 null 永久缓存。
        fnSdkPromise = null;
        console.warn('[picker] 宿主 SDK 不可用', err && err.message ? err.message : err);
        return null;
      }
    })();
    return fnSdkPromise;
  }

  function savedDownloadDir() {
    try {
      return localStorage.getItem(DL_DIR_KEY) || '';
    } catch {
      return '';
    }
  }

  function rememberDownloadDir(dir) {
    try {
      localStorage.setItem(DL_DIR_KEY, dir);
    } catch {
      /* 隐私模式/配额满：记不住就算了，不影响下载 */
    }
  }

  /**
   * 选一个 NAS 上的保存目录。
   *
   * 优先用飞牛自带的目录选择器（系统会把用户选中的目录授权给本应用），
   * 只有在独立浏览器 / 宿主不可用时才退回下面的内置目录浏览。
   * 返回绝对路径；用户取消时返回 null。
   */
  /**
   * 选择下载缓存目录。
   *
   * 旧实现只能手填，填到没授权的目录时后端会静默退回默认值，看起来就是「改不动」。
   * 现在优先用飞牛自带的目录选择器，选完立刻保存；越界时后端直接报错
   * （CACHE_OUT_OF_SCOPE）而不是假装成功。
   */
  async function pickCacheDir() {
    const input = $('#strgCache');
    const picked = await pickDownloadDir(input ? input.value : '', {
      purpose: 'cache',
      remember: false,
      title: '选择下载缓存目录',
    });
    if (!picked) return;
    const target = /[/\\]cache$/.test(picked) ? picked : picked + '/cache';
    try {
      // 先让后端保存成功，再回填输入框；失败时不要显示一个并没有生效的路径。
      await api('/api/nas/settings', { method: 'POST', body: { cacheDir: target } });
      if (input) input.value = target;
      toast(`缓存目录已改为 ${target}`, `ok`);
      render();
    } catch (err) {
      toast(err.message || String(err), 'error');
    }
  }

  /**
   * 兼容两种宿主返回：官方文档是 {code,msg,data}，但某些版本的
   * @trimjs/web-app（包括当前 vendored 产物）会直接把路径数组 resolve 出来。
   */
  function normalizePickerResult(result) {
    if (!result) return { code: -1, msg: '', data: [] };
    if (Array.isArray(result)) return { code: 0, msg: '', data: result.map((v) => String(v || '')) };
    const raw = result.data;
    const data = Array.isArray(raw) ? raw.map((v) => String(v || ''))
      : (typeof raw === 'string' ? [raw] : []);
    const code = Number.isFinite(Number(result.code)) ? Number(result.code) : (data.length ? 0 : -1);
    return { code, msg: String(result.msg || ''), data };
  }

  async function pickDownloadDir(initial, options = {}) {
    const purpose = options.purpose || 'download';
    const title = options.title
      || (purpose === 'cache' ? '选择下载缓存目录'
        : purpose === 'strm' ? '选择 STRM 输出目录'
          : '选择下载到 NAS 的哪个目录');
    const sdk = await loadHostSdk();
    const okText = purpose === 'download' ? '下载到此处' : '使用此目录';
    if (!sdk) {
      toast('当前不是飞牛应用窗口，无法打开系统目录选择器；已切换到内置浏览');
      return pickDownloadDirLocal(initial, { title, remember: options.remember, okText });
    }

    try {
      console.info('[picker] open', { purpose, standalone: sdk.isStandaloneWeb });
      // 关键：必须显式传 directory: true，否则宿主按「选文件」处理，目录授权不会发生。
      // 不要传 sidebarGroup/multiple/expandFiles，旧宿主会直接抛错。
      const result = await sdk.pickUserFile({
        directory: true,
        title,
        okText: '选择此目录',
      });
      console.info('[picker] result', result);
      const pickedResult = normalizePickerResult(result);
      if (!result || pickedResult.code === -1) return null; // 用户取消
      const picked = pickedResult.data[0] || '';

      if (pickedResult.code === 0 && picked) {
        // 让后端复核系统授权关系，并把这个目录加入允许写入的范围。
        // 同步任务允许直接选数据盘根，系统授权接口可能拒绝——这时也用选中的路径，
        // 由同步在真正写入时按文件报错，不能因为一次授权失败就把目录丢掉。
        let dir = picked;
        if (options.grant !== false) {
          try {
            const granted = await api('/api/nas/grant', { method: 'POST', body: { path: picked } });
            dir = granted.dir || picked;
          } catch (err) {
            if (!options.lenient) {
              toast(`这个目录没有授权给应用：${err.message}`, 'error');
              return null;
            }
          }
        }
        if (options.remember !== false) rememberDownloadDir(dir);
        return dir;
      }

      if (pickedResult.code === -1 || /cancel|取消/i.test(pickedResult.msg)) return null;
      if (pickedResult.code === 0) {
        // 系统选择器成功了但没给目录：不要偷偷降级，否则用户以为选的是系统目录。
        toast('系统目录选择器没有返回目录，请重试', 'error');
        return null;
      }
      toast(`系统目录选择器返回错误：${pickedResult.msg || '未知错误'}`, 'error');
      return null;
    } catch (err) {
      // 用户取消在选择器里表现为 reject('cancel')，不要当成故障弹错。
      if (/cancel|取消/i.test(String(err && err.message || err))) return null;
      // 宿主选择器失败（老版本系统、SDK 桥接异常）不能把下载堵死：明确提示后降级。
      console.warn('[picker] failed', err);
      toast(`系统目录选择器不可用：${err.message || err}；已切换到内置浏览`, 'error');
      return pickDownloadDirLocal(initial, { title, remember: options.remember, okText });
    }
  }

  /**
   * 内置目录浏览：可以逐级浏览、也能就地新建文件夹。
   * 返回绝对路径；用户取消时返回 null。
   */
  function pickDownloadDirLocal(initial, options = {}) {
    const title = options.title || '下载到 NAS 的哪个目录';
    const okText = options.okText || '下载到此处';
    const rememberLabel = options.remember === false ? '' : `
          <label class="small muted" style="margin-right:auto;display:flex;align-items:center;gap:6px">
            <input type="checkbox" id="dirRemember" checked /> 记住这个目录
          </label>`;
    return new Promise((resolve) => {
      let current = String(initial || savedDownloadDir() || '');
      const box = openModal(`
        <header><h2>${esc(title)}</h2><button class="btn ghost" data-close>✕</button></header>
        <div class="body">
          <div class="dirbar">
            <button class="btn ghost" id="dirUp" disabled>↑ 上一级</button>
            <code id="dirPath" class="dirpath">…</code>
          </div>
          <div class="dirlist" id="dirList"><div class="loading">加载中…</div></div>
          <div class="row" style="margin-top:10px;gap:8px">
            <input id="dirNewName" placeholder="新建文件夹名称" style="max-width:220px" />
            <button class="btn ghost" id="dirNew">新建文件夹</button>
          </div>
        </div>
        <footer>
          ${rememberLabel}
          <button class="btn" data-close>取消</button>
          <button class="btn primary" id="dirOk">${esc(okText)}</button>
        </footer>`);

      // 点遮罩或按 Esc 关掉时，走 closeModal() 兑现成 null。
      modalResolve = resolve;

      const fail = (message) => {
        const list = $('#dirList', box);
        if (list) list.innerHTML = `<div class="empty">${esc(message)}</div>`;
      };

      const render = (data) => {
        current = data.path;
        $('#dirPath', box).textContent = current;
        const up = $('#dirUp', box);
        up.disabled = !data.parent;
        up.dataset.parent = data.parent || '';
        const list = $('#dirList', box);
        list.innerHTML = data.dirs.length
          ? data.dirs.map((d) => `
              <button class="dir-row" data-dir="${esc(d.path)}" title="${esc(d.path)}">
                <span class="icon-type folder">📁</span><span class="label">${esc(d.name)}</span>
              </button>`).join('')
          : '<div class="empty">这个目录下没有子文件夹，可以直接下载到这里或用上面的输入框新建。</div>';
      };

      const load = async (target, retryDefault = true) => {
        const list = $('#dirList', box);
        if (list) list.innerHTML = '<div class="loading">加载中…</div>';
        try {
          const data = await api(`/api/nas/dirs?path=${enc(target || '')}`);
          render(data);
        } catch (err) {
          if (retryDefault && target) {
            await load('', false);
            return;
          }
          fail(err.message || String(err));
        }
      };

      load(current);

      $('#dirList', box).addEventListener('click', (e) => {
        const row = e.target.closest('[data-dir]');
        if (row) load(row.dataset.dir);
      });
      $('#dirUp', box).addEventListener('click', (e) => {
        const parent = e.currentTarget.dataset.parent;
        if (parent) load(parent);
      });
      const createDir = async () => {
        const input = $('#dirNewName', box);
        const name = (input.value || '').trim();
        if (!name) return toast('请输入文件夹名称', 'error');
        try {
          const created = await api('/api/nas/dirs', { method: 'POST', body: { parent: current, name } });
          input.value = '';
          toast(`已创建 ${created.name}`, 'ok');
          await load(created.path);
        } catch (err) {
          handleError(err);
        }
      };
      $('#dirNew', box).addEventListener('click', createDir);
      $('#dirNewName', box).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') createDir();
      });
      $('#dirOk', box).addEventListener('click', () => {
        if (!current) return toast('还没有选好目录', 'error');
        if (options.remember !== false && $('#dirRemember', box) && $('#dirRemember', box).checked) rememberDownloadDir(current);
        closeModal(current);
      });
    });
  }

  // 下载任务分组：queued / interrupted 归到「下载中」，取消的归到「下载失败」（都可重试）
  const DL_GROUPS = {
    all: { label: '全部任务', match: () => true },
    active: {
      label: '下载中',
      match: (t) =>
        t.status === 'running' || t.status === 'queued' || t.status === 'interrupted' || t.status === 'transferring',
    },
    done: { label: '下载完成', match: (t) => t.status === 'done' },
    failed: { label: '下载失败', match: (t) => t.status === 'error' || t.status === 'cancelled' },
  };

  function dlFilter() {
    return DL_GROUPS[state.dlFilter] ? state.dlFilter : 'all';
  }

  function renderDownloadTabs(tasks) {
    const buttons = Object.keys(DL_GROUPS).map((key) => {
      const group = DL_GROUPS[key];
      const count = tasks.filter(group.match).length;
      const active = dlFilter() === key;
      return `<button type="button" role="tab" class="${active ? 'active' : ''}" data-dl-tab="${key}" aria-selected="${active}">${group.label}<span class="count">${count}</span></button>`;
    });
    return `<div class="tabs" role="tablist">${buttons.join('')}</div>`;
  }

  /**
   * 秒传中的批次也当成「任务」显示：真实任务要等辅助账号秒传成功、
   * 拿到 pickCode 之后才存在，中间这一两秒如果界面上什么都没有，用户会以为按钮没生效。
   */
  function transferRows() {
    const snap = state.transfers || {};
    const list = Array.isArray(snap.batches) ? snap.batches : [];
    return list
      .filter(
        (b) =>
          (b.state === 'running' || b.state === 'queued') &&
          // 只留给「还没交出下载任务」的条目占位；一旦进入 downloading，真实任务行已经在列表里了。
          (b.items || []).some((i) => i.state === 'pending')
      )
      .map((b) => {
        const first = (b.items && b.items[0]) || {};
        const total = Number(b.total) || 0;
        return {
          id: `x${b.id}`,
          name: `${first.name || '转存中'}${total > 1 ? ` 等 ${total} 个文件` : ''}`,
          total: 0,
          received: 0,
          percent: 0,
          speed: 0,
          status: 'transferring',
          error: b.state === 'queued' ? '排队等待秒传' : b.reason || '',
          account: b.accountId,
          transferBatch: b.id,
        };
      });
  }

  /** 有启用的辅助账号才给「转存」按钮，否则点了也只会报错。 */
  function hasAuxAccount() {
    const list = (state.accounts && state.accounts.accounts) || [];
    return list.some((a) => a && a.enabled !== false);
  }

  /**
   * 手动转存是后台跑批次：盯一段时间，把结果显示出来。
   * 以前失败只写进批次里，界面上看不出来，用户只会觉得「点了没反应」。
   */
  async function watchTransfer(taskId) {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500));
      let data = null;
      try {
        data = await api('/api/accounts');
      } catch (err) {
        continue;
      }
      state.accounts = data;
      if (data && data.transfer) state.transfers = data.transfer;
      const batches = (data && data.transfer && data.transfer.batches) || [];
      for (const batch of batches) {
        const item = (batch.items || []).find(
          (it) => it.migrateTaskId === taskId || (it.taskId && it.taskId === taskId)
        );
        if (!item) continue;
        if (item.state === 'failed') {
          toast(`转存失败：${item.name}（${item.error || '未知原因'}）`, 'err');
          return;
        }
        if (item.state === 'downloading' || item.state === 'done') {
          const how = item.mode === 'share' ? '分享转存' : '秒传';
          const parallel = dlEls.multiSource && dlEls.multiSource.value === '1';
          const tail = parallel ? '现在多账号并行下载' : '现在整条走辅助账号下载';
          toast(`转存成功：${item.name} 已用${how}建好副本，${tail}`, 'ok');
          loadDownloads();
          return;
        }
      }
    }
    toast('转存还在进行：稍后到「设置 → 多账号（辅助账号）」看批次状态', 'info');
  }

  function renderDownloads() {
    const el = $('#content');
    const tasks = [...(state.downloads || []), ...transferRows()];
    const st = state.downloadStatus || {};
    const head = `
      <div class="row" style="justify-content:space-between;margin-bottom:10px">
        <div class="small muted" style="min-width:0;flex:1">
          保存到：<code>${esc(st.dir || '-')}</code>
          · 缓存：<code>${esc(st.cacheDir || '-')}</code>
          ${st.running ? ` · 正在下载 ${st.running}` : ''}${st.queued ? ` · 排队 ${st.queued}` : ''}
          · 同时 ${esc(st.concurrency || '-')} 个
        </div>
        <div class="row" style="flex:none">
          <button class="btn" data-dl-dir>选择保存目录</button>
          <button class="btn" data-dl-clear>清空已完成</button>
          <button class="btn" data-dl-sweep title="把已完成但还留在缓存目录里的文件搬到下载目录">整理缓存</button>
        </div>
      </div>`;

    const tabs = renderDownloadTabs(tasks);
    if (!tasks.length) {
      el.innerHTML = `${head}${tabs}<div class="empty">还没有下载任务。<br/>进入「我的文件」，点文件行尾的 ⬇ 就会下载到 NAS 的上面这个目录里。</div>`;
      return;
    }

    const key = dlFilter();
    const visible = tasks.filter(DL_GROUPS[key].match);
    if (!visible.length) {
      const hint = {
        all: '还没有下载任务。',
        active: '当前没有正在下载或排队的任务。',
        done: '还没有下载完成的任务。',
        failed: '没有失败的任务。',
      }[key];
      el.innerHTML = `${head}${tabs}<div class="empty">${hint}</div>`;
      return;
    }

    const rows = visible
      .map((t) => {
        const pct = t.status === 'done' ? 100 : t.percent || 0;
        const actions = [];
        if (t.status === 'running' || t.status === 'queued') {
          actions.push(`<button class="btn ghost" data-dl-cancel="${esc(t.id)}">取消</button>`);
        }
        if (t.status === 'interrupted' || t.status === 'error' || t.status === 'cancelled') {
          actions.push(`<button class="btn" data-dl-retry="${esc(t.id)}">继续</button>`);
        }
        if (t.status === 'error' && t.pickCode) {
          actions.push(`<button class="btn ghost" data-dl-diag="${esc(t.pickCode)}">诊断</button>`);
        }
        if (t.needLogin) {
          actions.push('<button class="btn" data-dl-relogin="1">重新登录</button>');
        }
        if (
          t.status !== 'transferring' &&
          t.status !== 'done' &&
          t.fileId &&
          t.account === 'main' &&
          hasAuxAccount()
        ) {
          actions.push(
            `<button class="btn ghost" data-dl-transfer="${esc(t.id)}" title="用辅助账号秒传一份再下载（已下载的部分接着下）">转存</button>`
          );
        }
        if (t.status !== 'transferring') {
          actions.push(`<button class="btn ghost danger" data-dl-remove="${esc(t.id)}">删除</button>`);
        }
        const speedText = t.status === 'running' ? fmtSpeed(t.speed) : '—';
        // 辅助账号下载的任务加个账号标：主账号是「主」，辅助账号显示脱敏 uid。
        const accountTag =
          t.account && t.account !== 'main'
            ? `<span class="tag" title="由辅助账号下载：${esc(t.account)}">辅助 ${esc(String(t.account).replace(/^a/, ''))}</span>`
            : '';
        // 多来源：主账号 + 辅助账号同时下同一个文件的不同分段
        const sourceTag =
          t.multiSource && Array.isArray(t.sources) && t.sources.length > 1
            ? `<span class="tag" title="同时用 ${t.sources.length} 个账号下载：${esc(t.sources.map((s) => s.accountId).join(' / '))}">${t.sources.length} 个账号并行</span>`
            : '';
        return `
          <tr data-dlid="${esc(t.id)}">
            <td class="name">
              <span class="label" title="${esc(t.name)}">${esc(t.name)}</span>${accountTag}${sourceTag}
              ${t.error ? `<div class="small" style="color:var(--danger)">${esc(t.error)}</div>` : ''}
              ${t.status === 'done' && t.target ? `<div class="small muted" title="${esc(t.target)}">已保存到 ${esc(t.target)}</div>` : ''}
              ${t.status === 'transferring' && t.transferBatch ? '<div class="small muted">正在用辅助账号秒传，建好记录后自动开始下载</div>' : ''}
            </td>
            <td style="width:100px" class="small muted">${fmtSize(t.total)}</td>
            <td style="width:170px"><div class="progress"><span style="width:${pct}%"></span></div></td>
            <td style="width:64px" class="dl-num">${pct}%</td>
            <td style="width:96px" class="dl-num">${speedText}</td>
            <td style="width:150px" class="small muted">${fmtSize(t.received)} / ${fmtSize(t.total)}</td>
            <td style="width:90px"><span class="dl-status ${esc(t.status)}">${DL_STATUS_TEXT[t.status] || t.status}</span></td>
            <td class="actions">${actions.join('')}</td>
          </tr>`;
      })
      .join('');

    el.innerHTML = `${head}${tabs}
      <table class="file-table">
        <thead><tr><th>名称</th><th>大小</th><th>进度</th><th>百分比</th><th>速度</th><th>已下载</th><th>状态</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
  }

  async function loadDownloads() {
    try {
      const data = await api('/api/nas/downloads');
      if (!data) return;
      state.downloads = data.tasks || [];
      state.downloadStatus = data.status || null;
      state.transfers = data.transfer || null;
      const running = (state.downloads || []).filter((t) => t.status === 'running' || t.status === 'queued').length;
      const badge = $('#dlBadge');
      if (badge) {
        badge.hidden = !running;
        badge.textContent = String(running);
      }
      if (state.view === 'downloads') renderDownloads();
    } catch (err) {
      if (err.needLogin) showLogin();
    }
  }

  function startDownloadPolling() {
    if (state.dlTimer) return;
    state.dlTimer = setInterval(() => {
      if (state.view !== 'downloads') return stopDownloadPolling();
      loadDownloads();
    }, 1000);
  }

  function stopDownloadPolling() {
    if (!state.dlTimer) return;
    clearInterval(state.dlTimer);
    state.dlTimer = null;
  }

  function renderSettings() {
    const user = state.user || {};
    const space = state.space || {};
    $('#content').innerHTML = `
      <div class="cards">
        <div class="card">
          <h3>账号</h3>
          <div class="muted">${esc(user.userName || '未命名')}</div>
          <div class="small muted">UID ${esc(user.userId || '-')}</div>
          <button class="btn danger" id="logoutBtn" style="margin-top:12px">退出登录</button>
        </div>
        <div class="card">
          <h3>空间</h3>
          <div class="muted">已用 ${esc(space.usedText || '-')} / ${esc(space.totalText || '-')}</div>
          <div class="progress"><span style="width:${space.total ? Math.round((space.used / space.total) * 100) : 0}%"></span></div>
        </div>
        <div class="card">
          <h3>关于</h3>
          <div class="muted">115 网盘助手 · 飞牛 fnOS 第三方客户端</div>
          <div class="small muted">版本 <b id="aboutVersion">${esc(state.version || '-')}</b>${state.about && state.about.repo ? ` · <a href="${esc(state.about.repo)}/releases" target="_blank" rel="noreferrer">更新记录</a>` : ''}</div>
          <div class="small muted" style="margin-top:8px">登录态只保存在 NAS 本地；接口来自 115 网页版，非官方开放平台。</div>
          <details style="margin-top:10px">
            <summary class="small" style="cursor:pointer">更新说明（最近 ${(state.about && state.about.changelog ? state.about.changelog.length : 0) || 0} 个版本）</summary>
            <div id="aboutChangelog" class="small muted" style="margin-top:8px">
              ${(state.about && Array.isArray(state.about.changelog) ? state.about.changelog : [])
                .map(
                  (item) => `<div style="margin-bottom:8px">
                    <div><b>${esc(item.version)}</b>${item.date ? ` · ${esc(item.date)}` : ''}</div>
                    <ul style="margin:4px 0 0 18px;padding:0">
                      ${(item.items || []).map((line) => `<li>${esc(line)}</li>`).join('')}
                    </ul>
                  </div>`,
                )
                .join('') || '<div class="muted">加载中…</div>'}
            </div>
          </details>
        </div>
        <div class="card wide">
          <h3>风控保护</h3>
          <p class="small muted" style="margin:0 0 10px">115 对同账号请求频率敏感，并发过高会出现「请求过于频繁」甚至临时封控。数值越小越安全，默认值已偏保守。</p>
          <div class="limits-grid">
            <div class="field"><label>接口并发</label><input id="limConcurrency" type="number" min="1" max="8" step="1" /></div>
            <div class="field"><label>请求间隔 (ms)</label><input id="limInterval" type="number" min="0" max="10000" step="50" /></div>
            <div class="field"><label>每分钟上限</label><input id="limPerMinute" type="number" min="6" max="3000" step="6" /></div>
          </div>
          <div class="limits-usage small muted" id="limitsUsage">加载中…</div>
          <div class="row" style="margin-top:10px; justify-content:flex-end">
            <button class="btn primary" id="limSave">保存</button>
          </div>
        </div>
        <div class="card wide">
          <h3>多账号（辅助账号） <span class="small muted" id="accDay" style="font-weight:400"></span></h3>
          <p class="small muted" style="margin:0 0 10px">
            115 对单账号每天能下多少有隐性上限（大约 600GB，超了会把速度压到 20MB/s 左右）。
            默认就是「始终转存加速」：新下载先「秒传」到辅助账号（按内容哈希直接建记录，
            一个字节都不用传），再用辅助账号整条下载，不等限速检测。辅助账号的 Cookie 只留在后端，不会下发到浏览器。
          </p>
          <div class="limits-grid">
            <div class="field">
              <label>策略</label>
              <select id="accMode">
                <option value="always">始终转存加速：每个新下载都先转存到辅助账号，不等检测（推荐）</option>
                <option value="auto">自动：检测到主账号限速后才转存</option>
                <option value="manual">手动：只在下载页点「转存下载」</option>
                <option value="wait">等待：受限时暂停，等额度恢复</option>
                <option value="off">关闭：始终用主账号</option>
              </select>
              <div class="hint">「始终」= 不再等速度检测，新任务直接走辅助账号下载；「自动」= 主账号连续两分钟低于阈值才转存。</div>
            </div>
            <div class="field">
              <label>每日用量参考 (GB)</label>
              <input id="accLimit" type="number" min="300" max="1024" step="10" />
              <div class="hint">只用来展示今日用量，不再当硬门槛——是否换账号由下面的速度决定</div>
            </div>
            <div class="field">
              <label>限速阈值 (MB/s)</label>
              <input id="accSpeed" type="number" min="1" max="100" step="1" />
              <div class="hint">下载速度低于它持续约 2 分钟就判定被限速：新任务转存到辅助账号，正在下的任务也会切过去接着下</div>
            </div>
            <div class="field">
              <label>冷却时长 (小时)</label>
              <input id="accCooldown" type="number" min="1" max="48" step="1" />
              <div class="hint">判定限速后，这段时间内的新任务都走辅助账号</div>
            </div>
            <div class="field">
              <label>转存位置</label>
              <div class="hint" style="padding-top:8px">
                镜像原路径：主账号 <code>/电影/2024/x.mkv</code> 会建在辅助账号同名目录下
              </div>
            </div>
            <div class="field">
              <label>下载完删除辅助账号副本</label>
              <select id="accDelete">
                <option value="1">是（推荐）</option>
                <option value="0">否</option>
              </select>
            </div>
            <div class="field">
              <label>秒传未命中时用分享转存兜底</label>
              <select id="accShareFallback">
                <option value="1">是（推荐）</option>
                <option value="0">否，直接回退主账号下载</option>
              </select>
            </div>
          </div>
          <div class="row" style="margin-top:10px; justify-content:flex-end">
            <button class="btn primary" id="accSave">保存策略</button>
          </div>
          <div class="row" style="margin-top:10px; justify-content:space-between; align-items:center">
            <div class="small muted">转存没成功？用最近一个下载任务跑一次秒传自检，看卡在哪一步。</div>
            <button class="btn" id="accDiag">检测秒传</button>
          </div>
          <div class="limits-usage small muted" id="accUsage" style="margin-top:12px">加载中…</div>
          <div class="hint" id="accDiagOut" style="margin-top:6px; white-space:pre-wrap"></div>
          <div id="accList" style="margin-top:10px"></div>
          <div class="limits-grid" style="margin-top:14px">
            <div class="field" style="grid-column: span 2">
              <label>添加辅助账号（粘贴辅助账号的 Cookie）</label>
              <textarea id="accCookie" rows="3" placeholder="UID=...; CID=...; SEID=...; KID=..." style="width:100%"></textarea>
            </div>
            <div class="field">
              <label>备注名（可空）</label>
              <input id="accName" placeholder="例如：小号 A" />
            </div>
          </div>
          <div class="row" style="margin-top:10px; justify-content:flex-end">
            <button class="btn primary" id="accAdd">添加账号</button>
          </div>
        </div>
        <div class="card wide">
          <h3>本地索引 <span class="small muted" id="indexState" style="font-weight:400"></span></h3>
          <p class="small muted" style="margin:0 0 10px">把网盘目录树存到 NAS 本地：浏览目录、搜索都直接读本地文件，不再每次请求 115（大幅降低风控风险）。文件增删改后会自动同步受影响的目录，也可以手动重建。</p>
          <p class="small muted" id="idxKeep" style="margin:0 0 10px"></p>
          <div class="limits-grid">
            <div class="field"><label>同时处理的目录数</label><input id="idxConcurrency" type="number" min="1" max="8" step="1" /></div>
            <div class="field"><label>扫描间隔 (ms)</label><input id="idxInterval" type="number" min="0" max="5000" step="50" /></div>
            <div class="field"><label>扫描每分钟上限</label><input id="idxPerMinute" type="number" min="6" max="300" step="6" /></div>
          </div>
          <div class="limits-usage small muted" id="idxScanUsage">扫描限流加载中…</div>
          <div class="limits-grid" style="margin-top:12px">
            <div class="field">
              <label>索引深度</label>
              <select id="idxDepth">
                <option value="5">前 5 层</option>
                <option value="10">前 10 层</option>
                <option value="15">前 15 层</option>
                <option value="20">前 20 层</option>
                <option value="30">前 30 层</option>
                <option value="50">前 50 层</option>
                <option value="0">不限</option>
              </select>
              <div class="hint">只索引到第 N 层，更深的目录不收录（115PRO 的采集设置同样是限深）</div>
            </div>
            <div class="field">
              <label>定时更新</label>
              <select id="idxAuto">
                <option value="1">开启</option>
                <option value="0">关闭</option>
              </select>
            </div>
            <div class="field">
              <label>更新频率</label>
              <select id="idxMode">
                <option value="interval">每隔 N 小时</option>
                <option value="daily">每天固定时间</option>
              </select>
            </div>
            <div class="field" id="idxHoursWrap"><label>间隔（小时）</label><input id="idxHours" type="number" min="1" max="168" step="1" /></div>
            <div class="field" id="idxTimeWrap" hidden><label>每天几点</label><input id="idxTime" type="time" step="60" /></div>
            <div class="field">
              <label>自动核对（正在看的目录）</label>
              <select id="idxWatch">
                <option value="0">关闭</option>
                <option value="15">每 15 秒（默认）</option>
                <option value="30">每 30 秒</option>
                <option value="60">每 60 秒</option>
              </select>
              <div class="hint">只查当前目录，每次 1 个请求；没变就结束，发现变化自动刷新（别人在手机端改了也看得到）。</div>
            </div>
          </div>
          <div class="limits-usage small muted" id="idxSchedule">定时更新：读取中…</div>
          <div class="limits-usage small muted" id="indexUsage">加载中…</div>
          <div class="progress" id="indexBarWrap" hidden><span id="indexBar" style="width:0%"></span></div>
          <div class="row" style="margin-top:10px; justify-content:flex-end">
            <button class="btn" id="indexClear">清空索引</button>
            <button class="btn" id="indexCancel" hidden>取消扫描</button>
            <button class="btn" id="idxScheduleSave">保存索引设置</button>
            <button class="btn primary" id="indexBuild">建立索引</button>
          </div>
        </div>
        <div class="card wide">
          <h3>下载与转存</h3>
          <p class="small muted" style="margin:0 0 10px">下载的文件直接存到 NAS 的目录里（浏览器不参与传输）。中断的任务可以从「下载任务」页点「继续」，会从已下载的位置断点续传。</p>
          <div class="limits-grid">
            <div class="field" style="grid-column: span 2">
              <label>保存目录</label>
              <div class="row" style="gap:8px">
                <input id="dlDir" placeholder="例如 /vol1/115drive/downloads" style="flex:1" />
                <button class="btn" id="dlPick" hidden>选择目录…</button>
              </div>
              <div class="hint" id="dlDirHint">留空则使用默认目录（数据共享盘下的 115drive/downloads）</div>
            </div>
            <div class="field">
              <label>同时下载数</label>
              <input id="dlConcurrency" type="number" min="1" max="6" step="1" />
              <div class="hint">全局唯一入口，改完立即生效（1–6，默认 3）。手动下载、批量下载、目录同步都按这个数排队。</div>
            </div>
            <div class="field">
              <label>单文件分段数</label>
              <input id="dlSegments" type="number" min="1" max="4" step="1" />
              <div class="hint">115 单文件只稳定支持 2 条连接，建议 2；填 1 表示不分段。</div>
            </div>
            <div class="field">
              <label>连接预算（总连接数）</label>
              <input id="dlBudget" type="number" min="1" max="8" step="1" />
              <div class="hint">同时下载 N 个任务时，每个任务分到 floor(预算 / N) 条连接。预算 6 + 3 个任务 = 每个任务 2 段；预算 4 + 3 个任务 = 每个任务 1 条（不分段）。</div>
            </div>
            <div class="field">
              <label>分段阈值（MB）</label>
              <input id="dlSegMin" type="number" min="0" max="102400" step="1" />
              <div class="hint">小于这个大小的文件不分段，避免小文件多开连接。</div>
            </div>
            <div class="field">
              <label>并行下载</label>
              <select id="dlMultiSource">
                <option value="0">关闭（转存加速：整条走辅助账号，推荐）</option>
                <option value="1">开启（主账号 + 辅助账号同时下同一个文件）</option>
              </select>
              <div class="hint">默认关闭：主账号被限速时，秒传/转存到辅助账号后整条连接只走辅助账号，速度才干净。只有两个账号都没被限速时才建议打开并行——打开后主账号也会分走一半连接，主账号限速时反而更慢。</div>
            </div>
            <div class="field"><label>夜间开始（HH:MM，可空）</label><input id="dlNight" placeholder="02:00" /></div>
          </div>
          <div class="hint">单个文件最多 8 段（115 单链接只稳定支持 2 条连接；开了多账号并行时，主/辅账号各自 2 条，合成 4 条以上）；连接预算 = 同时下载的任务总共能用多少条连接，多任务时按任务数均分，某个任务分到的连接不足 2 条时自动走单连接。分段被拒或字节不符时也会退回单连接，断点续传与失败换链仍然有效。缓存目录在下面的「数据位置」里设置（那里有目录选择器和迁移按钮）。</div>
          <div class="limits-usage small muted" id="dlUsage">加载中…</div>
          <div class="row" style="margin-top:10px; justify-content:flex-end">
            <button class="btn primary" id="dlSave">保存</button>
          </div>
        </div>
        <div class="card wide">
          <h3>数据位置</h3>
          <p class="small muted" style="margin:0 0 10px">
            应用本身装在哪里由飞牛应用中心决定（安装时会让你选存储空间）；这里管的是「运行数据」放在哪个盘。
            索引、下载缓存都可以挪到别的存储空间，挪完会立即生效，不需要重装。
          </p>
          <div class="limits-grid">
            <div class="field" style="grid-column: span 2">
              <label>索引目录</label>
              <input id="strgIndex" readonly />
              <div class="hint">索引文件（index-&lt;UID&gt;.json）所在目录；换盘后建议重建一次索引。</div>
            </div>
            <div class="field" style="grid-column: span 2">
              <label>下载缓存目录</label>
              <div class="row" style="gap:8px">
                <input id="strgCache" readonly style="flex:1" />
                <button class="btn" id="strgCachePick">修改…</button>
              </div>
              <div class="hint">下载中的 .part 文件放这里，下完再移动到「保存目录」。</div>
            </div>
            <div class="field" style="grid-column: span 2">
              <label>目标存储空间</label>
              <select id="strgVol"></select>
              <div class="hint" id="strgHint">读取中…</div>
            </div>
          </div>
          <div class="row" style="margin-top:10px; justify-content:flex-end">
            <button class="btn" id="strgMoveCache">把缓存迁过去</button>
            <button class="btn primary" id="strgMoveIndex">把索引迁过去</button>
          </div>
        </div>
      </div>`;

    const renderVolumes = (data) => {
      const sel = $('#strgVol');
      const hint = $('#strgHint');
      if (!sel) return;
      const vols = Array.isArray(data.volumes) ? data.volumes : [];
      if (!vols.length) {
        sel.innerHTML = '<option value="">没有可用的存储空间</option>';
        if (hint) hint.textContent = '只能在 /volN 存储空间之间迁移；容器或未挂载存储时不可用。';
        return;
      }
      sel.innerHTML = vols
        .map((v) => {
          const free = Number(v.free) || 0;
          return `<option value="${esc(v.path)}">${esc(v.path)} · 剩余 ${esc(fmtSize(free))}</option>`;
        })
        .join('');
      if (hint) hint.textContent = '迁移只是移动目录，不会删除网盘上的文件。';
    };

    const loadStorage = async () => {
      try {
        const data = await api('/api/storage');
        const idx = $('#strgIndex');
        if (!idx) return;
        idx.value = data.indexDir || '';
        const cache = $('#strgCache');
        if (cache) cache.value = data.cacheDir || '';
        renderVolumes(data);
      } catch (err) {
        toast(err.message, 'err');
      }
    };

    const moveStorage = async (what) => {
      const sel = $('#strgVol');
      const target = sel && sel.value;
      if (!target) {
        toast('先选一个存储空间', 'err');
        return;
      }
      const ok = await confirmDialog(
        what === 'index' ? '迁移索引目录' : '迁移下载缓存目录',
        `把${what === 'index' ? '索引' : '缓存'}迁到 ${target}？迁移过程中下载任务不会中断，索引迁移完建议重建一次索引。`,
      );
      if (!ok) return;
      try {
        const data = await api('/api/storage/move', { method: 'POST', body: { what, path: target } });
        toast(`已迁移到 ${data.dir}`, 'ok');
        await loadStorage();
      } catch (err) {
        toast(err.message, 'err');
      }
    };

    const moveIdx = $('#strgMoveIndex');
    if (moveIdx) moveIdx.addEventListener('click', () => moveStorage('index'));
    const moveCache = $('#strgMoveCache');
    if (moveCache) moveCache.addEventListener('click', () => moveStorage('cache'));
    loadStorage();

    const loadLimits = async () => {
      try {
        const data = await api('/api/limits');
        const fields = {
          concurrency: $('#limConcurrency'),
          interval: $('#limInterval'),
          perMinute: $('#limPerMinute'),
          idxConcurrency: $('#idxConcurrency'),
          idxInterval: $('#idxInterval'),
          idxPerMinute: $('#idxPerMinute'),
          usage: $('#limitsUsage'),
          idxUsage: $('#idxScanUsage'),
        };
        if (!fields.concurrency) return; // 页面已被切走
        const l = data.limits || {};
        if (l.concurrency) fields.concurrency.value = l.concurrency;
        if (l.minIntervalMs !== undefined) fields.interval.value = l.minIntervalMs;
        if (l.maxPerMinute) fields.perMinute.value = l.maxPerMinute;
        if (fields.idxConcurrency) {
          if (l.indexConcurrency) fields.idxConcurrency.value = l.indexConcurrency;
          if (l.indexIntervalMs !== undefined) fields.idxInterval.value = l.indexIntervalMs;
          if (l.indexPerMinute) fields.idxPerMinute.value = l.indexPerMinute;
          const iu = data.indexUsage || {};
          const is = iu.stats || {};
          if (fields.idxUsage) {
            fields.idxUsage.textContent = `扫描请求 ${is.requests || 0} · 退避重试 ${is.retries || 0} · 触发冷却 ${is.throttled || 0} 次 · 排队 ${iu.pending || 0}`;
          }
        }
        const u = data.usage || {};
        const s = u.stats || {};
        fields.usage.textContent = `已发请求 ${s.requests || 0} · 缓存命中 ${s.cacheHits || 0} · 退避重试 ${s.retries || 0} · 触发冷却 ${s.throttled || 0} 次 · 排队 ${u.pending || 0} · 缓存条目 ${data.cacheSize || 0}`;
      } catch (err) {
        const usage = $('#limitsUsage');
        if (usage) usage.textContent = `读取失败：${err.message}`;
      }
    };
    loadLimits();

    const saveBtn = $('#limSave');
    if (saveBtn) {
      saveBtn.addEventListener('click', async () => {
        const values = {
          concurrency: Number(($('#limConcurrency') || {}).value),
          minIntervalMs: Number(($('#limInterval') || {}).value),
          maxPerMinute: Number(($('#limPerMinute') || {}).value),
          indexConcurrency: Number(($('#idxConcurrency') || {}).value),
          indexIntervalMs: Number(($('#idxInterval') || {}).value),
          indexPerMinute: Number(($('#idxPerMinute') || {}).value),
        };
        const invalid = Object.entries(values).filter(([, v]) => !Number.isFinite(v) || v <= 0).map(([k]) => k);
        if (invalid.length) return toast('请填写有效的数值（不能为空）', 'error');
        if (values.indexIntervalMs < 200 || values.indexPerMinute < 6) {
          return toast('扫描间隔不能为负、每分钟上限不能小于 6', 'error');
        }
        try {
          await api('/api/limits', { method: 'POST', body: values });
          toast('已保存，立即生效');
          loadLimits();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    }
    // ------------------------------------------------------------ 多账号（辅助账号）
    const accEls = {
      mode: $('#accMode'),
      limit: $('#accLimit'),
      speed: $('#accSpeed'),
      cooldown: $('#accCooldown'),
      del: $('#accDelete'),
      fallback: $('#accShareFallback'),
      usage: $('#accUsage'),
      diagOut: $('#accDiagOut'),
      diag: $('#accDiag'),
      day: $('#accDay'),
      list: $('#accList'),
      save: $('#accSave'),
      cookie: $('#accCookie'),
      name: $('#accName'),
      add: $('#accAdd'),
    };
    const ACC_STATE_TEXT = {
      normal: '正常',
      cooling: '限速冷却中',
      throttled: '已限速',
      probing: '探测中',
      disabled: '已停用',
    };

    const renderAccounts = (data) => {
      if (!accEls.list) return;
      const list = Array.isArray(data.accounts) ? data.accounts : [];
      const rows = list
        .map((a) => {
          const st = a.status || {};
          const usage = a.usage || {};
          return `
        <div class="acc-row" style="display:flex;align-items:center;gap:10px;padding:8px 0;border-top:1px solid var(--line)">
          <div style="flex:1;min-width:0">
            <div>${esc(a.userName || a.name || a.id)}
              <span class="small muted">UID ${esc(a.uid || '-')}</span>
              ${a.vip ? '<span class="tag">VIP</span>' : ''}
              <span class="tag ${st.state === 'normal' ? '' : 'warn'}">${esc(ACC_STATE_TEXT[st.state] || st.state || '-')}</span>
            </div>
            <div class="small muted">
              今日 ${fmtSize(usage.today || 0)}${usage.limit ? ` / ${fmtSize(usage.limit)}` : ' / 不限'}
              ${st.reason ? ` · ${esc(st.reason)}` : ''}
              ${a.lastError ? ` · ${esc(a.lastError)}` : ''}
            </div>
          </div>
          <button class="btn" data-acc-test="${esc(a.id)}">测试</button>
          <button class="btn danger" data-acc-del="${esc(a.id)}">删除</button>
        </div>`;
        })
        .join('');
      accEls.list.innerHTML = rows || '<div class="small muted">还没有辅助账号。把一个小号的 Cookie 粘在下面就能加进来。</div>';
      const main = data.main || {};
      const mUsage = main.usage || {};
      const mState = (main.status && main.status.state) || 'normal';
      if (accEls.day) {
        accEls.day.textContent = `主账号今日 ${fmtSize(mUsage.today || 0)}${mUsage.limit ? ` / ${fmtSize(mUsage.limit)}` : ''} · ${ACC_STATE_TEXT[mState] || mState}`;
      }
    };

    const loadAccounts = async () => {
      if (!accEls.list) return;
      try {
        const data = await api('/api/accounts');
        const p = data.policy || {};
        if (accEls.mode && p.mode) accEls.mode.value = p.mode;
        if (accEls.limit && p.dailyLimitGB) accEls.limit.value = p.dailyLimitGB;
        if (accEls.speed && p.throttleMBps) accEls.speed.value = p.throttleMBps;
        if (accEls.cooldown && p.cooldownHours) accEls.cooldown.value = p.cooldownHours;
        if (accEls.del) accEls.del.value = p.deleteAfterDownload === false ? '0' : '1';
        if (accEls.fallback) accEls.fallback.value = p.shareFallback === false ? '0' : '1';
        renderAccounts(data);
        state.accounts = data;
        const batches = data.transfer && Array.isArray(data.transfer.batches) ? data.transfer.batches : [];
        const doing = batches.filter((b) => b.state === 'running' || b.state === 'queued');
        if (accEls.usage) {
          accEls.usage.textContent = doing.length
            ? `秒传批次：${doing
                .map((b) => `${b.state === 'running' ? '进行中' : '排队'} ${b.done || 0}/${b.total || 0}`)
                .join(' · ')} · 共 ${(data.accounts || []).length} 个辅助账号`
            : `当前没有转存任务 · 共 ${(data.accounts || []).length} 个辅助账号`;
        }
      } catch (err) {
        if (accEls.usage) accEls.usage.textContent = `读取失败：${err.message}`;
      }
    };
    loadAccounts();

    if (accEls.list) {
      accEls.list.addEventListener('click', async (ev) => {
        const btn = ev.target.closest('button');
        if (!btn) return;
        try {
          if (btn.dataset.accTest) {
            btn.disabled = true;
            await api(`/api/accounts/${encodeURIComponent(btn.dataset.accTest)}/test`, { method: 'POST', body: {} });
            toast('登录正常', 'ok');
            await loadAccounts();
          } else if (btn.dataset.accDel) {
            const ok = await confirmDialog('删除辅助账号', '删除后这个账号将不再用于转存，它的 Cookie 也会从 NAS 上移除。');
            if (!ok) return;
            await api(`/api/accounts/${encodeURIComponent(btn.dataset.accDel)}`, { method: 'DELETE' });
            toast('已删除');
            await loadAccounts();
          }
        } catch (err) {
          toast(err.message, 'err');
        } finally {
          btn.disabled = false;
        }
      });
    }

    if (accEls.save) {
      accEls.save.addEventListener('click', async () => {
        const body = {
          mode: accEls.mode ? accEls.mode.value : 'auto',
          dailyLimitGB: Number(accEls.limit ? accEls.limit.value : 600),
          throttleMBps: Number(accEls.speed ? accEls.speed.value : 10),
          cooldownHours: Number(accEls.cooldown ? accEls.cooldown.value : 6),
          deleteAfterDownload: accEls.del ? accEls.del.value !== '0' : true,
          shareFallback: accEls.fallback ? accEls.fallback.value !== '0' : true,
        };
        if (!Number.isFinite(body.dailyLimitGB) || body.dailyLimitGB < 300 || body.dailyLimitGB > 1024) {
          return toast('每日用量参考请填 300–1024 GB', 'err');
        }
        if (!Number.isFinite(body.throttleMBps) || body.throttleMBps < 1 || body.throttleMBps > 100) {
          return toast('限速阈值请填 1–100 MB/s', 'err');
        }
        try {
          await api('/api/accounts/policy', { method: 'POST', body });
          toast('策略已保存', 'ok');
          await loadAccounts();
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    }

    if (accEls.add) {
      accEls.add.addEventListener('click', async () => {
        const cookie = accEls.cookie ? accEls.cookie.value.trim() : '';
        if (!cookie) return toast('请先粘贴辅助账号的 Cookie', 'err');
        accEls.add.disabled = true;
        try {
          await api('/api/accounts', { method: 'POST', body: { cookie, name: accEls.name ? accEls.name.value.trim() : '' } });
          toast('辅助账号已添加', 'ok');
          if (accEls.cookie) accEls.cookie.value = '';
          if (accEls.name) accEls.name.value = '';
          await loadAccounts();
        } catch (err) {
          toast(err.message, 'err');
        } finally {
          accEls.add.disabled = false;
        }
      });
    }

    if (accEls.diag) {
      accEls.diag.addEventListener('click', async () => {
        const task = (state.downloads || []).find((t) => t && t.fileId);
        if (!task) return toast('先有一个带 file_id 的下载任务，才能拿它做秒传自检', 'err');
        accEls.diag.disabled = true;
        if (accEls.diagOut) accEls.diagOut.textContent = '正在自检…';
        try {
          const r = await api('/api/accounts/diag-rapid', { method: 'POST', body: { taskId: task.id } });
          const lines = (r.steps || []).map((s) => {
            const d = s.detail || {};
            const extra = Object.keys(d)
              .filter((k) => k !== 'raw')
              .map((k) => `${k}=${JSON.stringify(d[k])}`)
              .join(' ');
            return `${s.ok ? '✓' : '✗'} ${s.step}${extra ? '：' + extra : ''}`;
          });
          if (r.error) lines.push(`结论：${r.error}`);
          else lines.push('结论：秒传可用');
          if (accEls.diagOut) accEls.diagOut.textContent = lines.join('\n');
        } catch (err) {
          if (accEls.diagOut) accEls.diagOut.textContent = `自检失败：${err.message}`;
        } finally {
          accEls.diag.disabled = false;
        }
      });
    }

    const logout = $('#logoutBtn');
    if (logout) {
      logout.addEventListener('click', async () => {
        if (!(await confirmDialog('退出登录', '退出后需要重新扫码或粘贴 Cookie。'))) return;
        await api('/api/logout', { method: 'POST', body: {} }).catch(() => {});
        location.reload();
      });
    }

    // ------------------------------------------------------------ NAS 下载
    // 缓存目录只在「数据位置」卡片里设置（那里有飞牛目录选择器和迁移按钮），
    // 这里不再重复一份，避免两处不同步、改了一处另一处又改回去。
    const dlEls = {
      dir: $('#dlDir'),
      night: $('#dlNight'),
    segments: $('#dlSegments'),
    budget: $('#dlBudget'),
    segMin: $('#dlSegMin'),
    concurrency: $('#dlConcurrency'),
    multiSource: $('#dlMultiSource'),
      usage: $('#dlUsage'),
      save: $('#dlSave'),
      pick: $('#dlPick'),
      hint: $('#dlDirHint'),
    };
    if (dlEls.save) {
      let hostPicker = false;
      const loadNas = async () => {
        try {
          const st = await api('/api/nas/settings');
          if (!dlEls.dir) return;
          hostPicker = Boolean(st.hostPicker);
          // 有系统选择器时目录只能“选”，避免手输的路径没经过授权、下载时被拒。
          if (hostPicker) {
            dlEls.dir.readOnly = true;
            dlEls.dir.placeholder = '点「选择目录…」在文件管理器里选';
            if (dlEls.pick) dlEls.pick.hidden = false;
            if (dlEls.hint) dlEls.hint.textContent = '用飞牛自带的目录选择器选择，选中后系统会自动授权给本应用。';
          }
          if (document.activeElement !== dlEls.dir) dlEls.dir.value = st.dir || '';
          if (dlEls.night && document.activeElement !== dlEls.night) dlEls.night.value = st.nightStart || '';
          if (dlEls.segments && document.activeElement !== dlEls.segments) dlEls.segments.value = st.segments || 2;
          if (dlEls.budget && document.activeElement !== dlEls.budget) dlEls.budget.value = st.connBudget || 4;
          if (dlEls.segMin && document.activeElement !== dlEls.segMin) dlEls.segMin.value = Math.round((st.segmentMinBytes || 0) / 1048576);
          // 同时下载数：唯一入口就在这张卡片里，值来自 limits.downloadConcurrency。
          if (dlEls.concurrency && document.activeElement !== dlEls.concurrency) dlEls.concurrency.value = st.concurrency || 3;
          // 开关是即时生效的：轮询回来时不要把手动刚切的值顶回去（否则看起来像「自动关闭」）。
          if (dlEls.multiSource && document.activeElement !== dlEls.multiSource && !state.multiSourceDirty) {
            dlEls.multiSource.value = st.multiSource === true ? '1' : '0';
          }
          if (dlEls.usage) {
            const perTask = Math.max(1, Math.floor((st.connBudget || 4) / Math.max(1, st.running || 1)));
            dlEls.usage.textContent = `当前目录 ${st.dir || '-'} · 缓存 ${st.cacheDir || '-'} · 同时 ${st.concurrency || 3} 个 · 连接预算 ${st.connBudget || 4} 条 · 当前每任务 ${st.running ? perTask : st.segments || 2} 段 · 多账号并行 ${st.multiSource === false ? '关' : '开'} · 运行中 ${st.running || 0} · 排队 ${st.queued || 0}`;
          }
        } catch (err) {
          if (dlEls.usage) dlEls.usage.textContent = `读取失败：${err.message}`;
        }
      };
      loadNas();
      if (dlEls.pick) {
        dlEls.pick.addEventListener('click', async () => {
          const dir = await pickDownloadDir(dlEls.dir.value.trim());
          if (dir === null) return;
          dlEls.dir.value = dir;
          try {
            await api('/api/nas/settings', { method: 'POST', body: { dir } });
            toast('保存目录已更新');
            loadNas();
          } catch (err) {
            handleError(err);
          }
        });
      }
      // 同时下载数：改完立即写盘并生效，不等「保存」按钮（这是全局唯一入口）。
      if (dlEls.concurrency) {
        // 记下改之前的值：保存失败时要真的退回去（loadNas 会因为焦点停在
        // 输入框上而跳过回填，光调 loadNas 看起来像「已恢复」其实没有）。
        dlEls.concurrency.addEventListener('focus', () => {
          dlEls.concurrency.dataset.prev = dlEls.concurrency.value;
        });
        dlEls.concurrency.addEventListener('change', async () => {
          const previous =
            dlEls.concurrency.dataset.prev ||
            (state.downloadStatus && state.downloadStatus.concurrency) ||
            3;
          const value = Number(dlEls.concurrency.value);
          if (!Number.isFinite(value) || value < 1 || value > 6) {
            dlEls.concurrency.value = previous;
            return toast('同时下载数请填 1–6', 'error');
          }
          try {
            const res = await api('/api/limits', { method: 'POST', body: { downloadConcurrency: value } });
            toast(`已改为同时下载 ${res.limits.downloadConcurrency} 个，立即生效`, 'ok');
            dlEls.concurrency.dataset.prev = String(res.limits.downloadConcurrency);
            loadNas();
          } catch (err) {
            dlEls.concurrency.value = previous;
            toast(`同时下载数没有保存成功：${err.message}`, 'error');
          }
        });
      }
      // 并行下载开关：切了就立刻生效并写盘，不依赖下面「保存」按钮。
      // 以前只在保存时提交，轮询刷回服务端旧值，看起来就是「切了没反应、自己关掉」。
      if (dlEls.multiSource) {
        dlEls.multiSource.addEventListener('change', async () => {
          const multiSource = dlEls.multiSource.value === '1';
          state.multiSourceDirty = true;
          try {
            const st = await api('/api/nas/settings', { method: 'POST', body: { multiSource } });
            toast(multiSource ? '已开启并行下载：主账号和辅助账号各下一部分' : '已关闭并行下载：整条走辅助账号（推荐）', 'ok');
            state.multiSourceDirty = false;
            dlEls.multiSource.value = st.multiSource === true ? '1' : '0';
            loadNas();
          } catch (err) {
            // 1.5.1：服务端没存成功时直接说清楚，并把开关恢复到实际生效的值（不再静默回滚）。
            state.multiSourceDirty = false;
            // 显式退回切换前的值：loadNas 会跳过有焦点的下拉框，不能只靠它。
            dlEls.multiSource.value = multiSource ? '0' : '1';
            toast(`并行下载没有保存成功：${err.message}（开关已恢复）`, 'error');
            loadNas();
          }
        });
      }
      dlEls.save.addEventListener('click', async () => {
        const nightStart = String(dlEls.night.value || '').trim();
        if (nightStart && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(nightStart)) {
          return toast('夜间开始时间请用 HH:MM 格式，例如 02:00', 'error');
        }
        try {
          const segments = Number(dlEls.segments ? dlEls.segments.value : 2);
          if (!Number.isFinite(segments) || segments < 1 || segments > 4) return toast('分段数请填 1–4', 'error');
          const segmentMinMB = Number(dlEls.segMin ? dlEls.segMin.value : 256);
          if (!Number.isFinite(segmentMinMB) || segmentMinMB < 0) return toast('分段阈值不能为负', 'error');
          const connBudget = Number(dlEls.budget ? dlEls.budget.value : 4);
          if (!Number.isFinite(connBudget) || connBudget < 1 || connBudget > 8) return toast('连接预算请填 1–8', 'error');
          const multiSource = dlEls.multiSource ? dlEls.multiSource.value !== '0' : false;
          const body = { nightStart, segments, segmentMinMB, connBudget, multiSource };
          // 系统选择器模式下目录已经授权并保存过，不再把手输值提交上去。
          if (!hostPicker) body.dir = dlEls.dir.value.trim();
          const st = await api('/api/nas/settings', { method: 'POST', body });
          toast('已保存');
          if (dlEls.usage) {
            dlEls.usage.textContent = `当前目录 ${st.dir || '-'} · 同时 ${st.concurrency} 个 · 连接预算 ${st.connBudget || 4} 条 · 运行中 ${st.running || 0} · 排队 ${st.queued || 0}`;
          }
        } catch (err) {
          handleError(err);
        }
      });
    }

    // ------------------------------------------------------------ 本地索引
    const indexEls = {
      state: $('#indexState'),
      usage: $('#indexUsage'),
      keep: $('#idxKeep'),
      barWrap: $('#indexBarWrap'),
      bar: $('#indexBar'),
      build: $('#indexBuild'),
      cancel: $('#indexCancel'),
      clear: $('#indexClear'),
      schedule: $('#idxSchedule'),
      depth: $('#idxDepth'),
      auto: $('#idxAuto'),
      mode: $('#idxMode'),
      hours: $('#idxHours'),
      time: $('#idxTime'),
      watch: $('#idxWatch'),
      hoursWrap: $('#idxHoursWrap'),
      timeWrap: $('#idxTimeWrap'),
      saveSchedule: $('#idxScheduleSave'),
    };
    if (!indexEls.build) return;

    // 定时更新的编辑态：只在用户没在编辑时用服务端数据回填，避免轮询打断输入。
    const editingSchedule = () =>
      [indexEls.depth, indexEls.auto, indexEls.mode, indexEls.hours, indexEls.time, indexEls.watch].includes(document.activeElement);

    const syncModeFields = () => {
      const daily = indexEls.mode.value === 'daily';
      if (indexEls.hoursWrap) indexEls.hoursWrap.hidden = daily;
      if (indexEls.timeWrap) indexEls.timeWrap.hidden = !daily;
    };
    indexEls.mode.addEventListener('change', syncModeFields);

    const paintSchedule = (schedule) => {
      if (!schedule || !indexEls.schedule) return;
      if (!editingSchedule()) {
        if (indexEls.depth) indexEls.depth.value = String(schedule.maxDepth ?? 20);
        if (indexEls.auto) indexEls.auto.value = schedule.enabled ? '1' : '0';
        if (indexEls.mode) indexEls.mode.value = schedule.mode === 'daily' ? 'daily' : 'interval';
        if (indexEls.hours) indexEls.hours.value = String(schedule.hours ?? 24);
        if (indexEls.time) indexEls.time.value = schedule.time || '03:00';
        syncModeFields();
      }
      if (!schedule.enabled) {
        indexEls.schedule.textContent = '定时更新：未开启（可在这里开启，服务重启后仍然生效）';
        return;
      }
      const next = schedule.nextScanAt ? new Date(schedule.nextScanAt).toLocaleString() : '待计算';
      const depth = schedule.maxDepth ? `前 ${schedule.maxDepth} 层` : '不限深度';
      indexEls.schedule.textContent = `定时更新：${schedule.description || ''} · ${depth} · 下次 ${next}`;
    };

    if (indexEls.saveSchedule) {
      indexEls.saveSchedule.addEventListener('click', async () => {
        const payload = {
          enabled: indexEls.auto.value === '1',
          mode: indexEls.mode.value === 'daily' ? 'daily' : 'interval',
          maxDepth: Number(indexEls.depth.value),
        };
        if (payload.mode === 'daily') payload.time = indexEls.time.value || '03:00';
        else payload.hours = Number(indexEls.hours.value);
        if (indexEls.watch) payload.watchSeconds = Number(indexEls.watch.value);
        if (payload.mode === 'interval' && (!Number.isFinite(payload.hours) || payload.hours < 1 || payload.hours > 168)) {
          return toast('间隔请填 1..168 小时', 'error');
        }
        if (payload.mode === 'daily' && !/^\d{1,2}:\d{2}$/.test(payload.time)) {
          return toast('请填写有效时间（HH:MM）', 'error');
        }
        try {
          indexEls.saveSchedule.disabled = true;
          const data = await api('/api/index/settings', { method: 'POST', body: payload });
          paintSchedule(data.schedule);
          paintIndex(data);
          toast('索引设置已保存，立即生效');
        } catch (err) {
          handleError(err);
        } finally {
          indexEls.saveSchedule.disabled = false;
        }
      });
    }

    let indexTimer = null;
    const paintIndex = (data) => {
      if (!indexEls.usage || !indexEls.usage.isConnected) return;
      state.index = data || {};
      paintSchedule(data.schedule);
      // 自动核对间隔（0 = 关闭）：全局只影响「正在看的目录」这一条轮询。
      state.indexWatch = Number(data.watchSeconds) || 0;
      if (state.indexWatch > 0) state.watchNextAt = Date.now() + state.indexWatch * 1000;
      if (indexEls.watch && document.activeElement !== indexEls.watch) {
        const allowed = ['0', '15', '30', '60'];
        const value = String(state.indexWatch);
        indexEls.watch.value = allowed.includes(value) ? value : '15';
      }
      const scanning = data.state === 'scanning';
      const p = data.progress || {};
      if (scanning) {
        const done = Number(p.dirs) || 0;
        const pending = Number(p.queue) || 0;
        const pct = done + pending > 0 ? Math.round((done / (done + pending)) * 100) : 0;
        indexEls.state.textContent = `扫描中 ${pct}%`;
        const speed = Number(p.speed) || 0;
        const eta = Number(p.etaSec) || 0;
        indexEls.usage.textContent =
          `已扫目录 ${done} · 排队 ${pending} · 文件 ${Number(p.files) || 0}` +
          `${speed ? ` · ${speed} 目录/秒` : ''}` +
          `${eta ? ` · 约剩 ${fmtDuration(eta)}` : ''}` +
          `${p.current ? ` · 当前 ${p.current}` : ''}`;
        indexEls.barWrap.hidden = false;
        indexEls.bar.style.width = `${pct}%`;
      } else if (data.ready) {
        const when = data.scannedAt ? new Date(data.scannedAt).toLocaleString() : '未知';
        indexEls.state.textContent = '已就绪';
        indexEls.usage.textContent = `${data.total} 项（${data.dirs} 目录 / ${data.files} 文件）· 建立于 ${when}${data.error ? ` · 有错误：${data.error}` : ''}`;
        // 索引文件在数据目录里，升级应用、退出/重新登录都会沿用；只有「重建索引」才会覆盖。
        const keep = data.loadedFrom && data.file && data.loadedFrom !== data.file
          ? ` · 本次沿用 ${String(data.loadedFrom).split(/[\\/]/).pop()}`
          : '';
        if (indexEls.keep) indexEls.keep.textContent = `索引文件：${data.file || '-'}（升级应用、重新登录都会保留，只有「重建索引」才会覆盖）${keep}`;
        indexEls.barWrap.hidden = true;
      } else {
        indexEls.state.textContent = '未建立';
        indexEls.usage.textContent = data.staleReason
          ? `${data.staleReason}：点「建立索引」重建一次即可（旧数据里文件夹和文件混在一起，不能继续用）。`
          : data.error
            ? `上次建立失败：${data.error}（可重新尝试）`
            : '还没有本地索引，浏览和搜索仍然走 115 接口（较慢，也更容易触发风控）。';
        if (indexEls.keep) {
          indexEls.keep.textContent = data.file
            ? `索引文件会存在 ${data.file}，升级应用、退出或重新登录都不会删；只有「重建索引」才会覆盖它。`
            : '';
        }
        indexEls.barWrap.hidden = true;
      }
      indexEls.build.textContent = data.ready ? '重建索引' : '建立索引';
      indexEls.cancel.hidden = !scanning;
      indexEls.build.disabled = scanning;
      if (scanning && !indexTimer) {
        indexTimer = setInterval(() => loadIndexStatus(), 1000);
      } else if (!scanning && indexTimer) {
        clearInterval(indexTimer);
        indexTimer = null;
      }
    };

    async function loadIndexStatus() {
      if (state.view !== 'settings') {
        if (indexTimer) {
          clearInterval(indexTimer);
          indexTimer = null;
        }
        return;
      }
      try {
        paintIndex(await api('/api/index'));
      } catch (err) {
        if (indexEls.usage) indexEls.usage.textContent = `读取失败：${err.message}`;
      }
    }

    indexEls.build.addEventListener('click', async () => {
      try {
        indexEls.build.disabled = true;
        await api('/api/index/scan', { method: 'POST', body: { cid: state.cid || '0' } });
        toast('已开始建立索引，可继续使用其它功能');
        loadIndexStatus();
      } catch (err) {
        handleError(err);
        indexEls.build.disabled = false;
      }
    });
    indexEls.cancel.addEventListener('click', async () => {
      try {
        await api('/api/index/cancel', { method: 'POST', body: {} });
        toast('已取消，已扫描的部分会保留');
        loadIndexStatus();
      } catch (err) {
        handleError(err);
      }
    });
    indexEls.clear.addEventListener('click', async () => {
      if (!(await confirmDialog('清空本地索引', '删除后浏览和搜索会重新走 115 接口。'))) return;
      try {
        await api('/api/index', { method: 'DELETE' });
        toast('索引已清空');
        loadIndexStatus();
      } catch (err) {
        handleError(err);
      }
    });
    loadIndexStatus();
  }

  // ------------------------------------------------------- STRM 媒体库视图

  const STRM_MODE_TEXT = { proxy: '代理（NAS 中转）', redirect: '302 跳转（直连 CDN）' };

  async function loadStrm() {
    try {
      const tasks = [api('/api/strm')];
      if (state.view === 'play302') tasks.push(api('/api/media-proxy/settings').catch(() => null));
      const [strm, mediaProxy] = await Promise.all(tasks);
      state.strm = strm;
      if (state.view === 'play302' && mediaProxy) state.mediaProxy = mediaProxy;
    } catch (err) {
      if (state.view === 'playback' || state.view === 'play302') {
        $('#content').innerHTML = `<div class="card"><div class="empty">${esc(err.message)}</div></div>`;
      }
      return;
    }
    if (state.view === 'playback') renderPlayback();
    else if (state.view === 'play302') renderPlay302();
    syncStrmTimer();
  }

  function syncStrmTimer() {
    const running = Boolean(state.strm && state.strm.state === 'running');
    if (running && !state.strmTimer) {
      state.strmTimer = setInterval(() => {
        if (state.view !== 'playback' && state.view !== 'play302') {
          clearInterval(state.strmTimer);
          state.strmTimer = null;
          return;
        }
        loadStrm();
      }, 1500);
    } else if (!running && state.strmTimer) {
      clearInterval(state.strmTimer);
      state.strmTimer = null;
    }
  }

  function strmProgressLine(st) {
    const p = st.progress || {};
    if (!p.totalFiles) return '空闲';
    const pct = p.totalFiles ? Math.min(100, Math.round((p.done / p.totalFiles) * 100)) : 0;
    const bits = [`${p.done || 0}/${p.totalFiles} 个文件`];
    if (p.created) bits.push(`新建 ${p.created}`);
    if (p.removed) bits.push(`删除 ${p.removed}`);
    if (p.failed) bits.push(`失败 ${p.failed}`);
    if (p.current) bits.push(`当前 ${p.current}`);
    return `${pct}% · ${bits.join(' · ')}`;
  }

  function renderPlayback() {
    const st = state.strm || {};
    const s = st.settings || {};
    const running = st.state === 'running';
    const playPort = Number(s.port) || 8099;
    const baseIp = String(s.baseUrl || '').replace(/^https?:\/\//, '').replace(/:\d+$/, '');
    const secretTip = s.hasSecret ? '已有密钥（换一次会让所有播放地址失效）' : '还没有密钥（第一次生成时自动创建）';
    $('#content').innerHTML = `
      <div class="strm-grid">
        <div class="card">
          <h3>STRM 媒体库</h3>
          <p class="muted small">把索引里的视频写成 <code>.strm</code> 文件，Emby / Jellyfin / Infuse 直接扫描这个目录就能播放。
            文件里只是一行播放地址，115 的直链每次播放时现场换，不会过期，也不会写进文件。</p>
          ${s.migrationRequired ? '<div class="banner warn">安装端口/播放地址和旧版本不一致，旧 STRM 里的端口已失效；应用正在自动重建一次。如果一直失败，请点下面「全量重建」。</div>' : ''}

          <div class="field">
            <label>输出目录</label>
            <div class="row" style="gap:8px">
              <input id="strmDir" value="${esc(s.dir || '')}" placeholder="例如 /vol1/1000/影视/STRM" style="flex:1" />
              <button class="btn" id="strmPick">选择文件夹</button>
            </div>
            <div class="hint">必须在数据共享盘或已授权的目录里；留空则不生成。</div>
          </div>

          <div class="banner" style="margin-bottom:12px;background:#eef4ff;border:1px solid #dbe7ff">
            播放方式已经拆到独立页面：302 直连、严格模式、代理回退都在
            <a class="link" href="?view=play302" data-go="play302">「302 播放」</a> 里配置。这里只负责生成文件。
          </div>

          <div class="field">
            <label>播放地址（在「302 播放」页修改）</label>
            <div class="row" style="gap:8px">
              <input id="strmBase" value="${esc(baseIp)}" readonly style="flex:1" placeholder="还没有设置本机 IP" />
              <a class="btn" href="?view=play302" data-go="play302">去修改</a>
            </div>
            <div class="hint">只填本机 IP；端口固定使用 fnOS 安装时选择的 <code>${playPort}</code>。生成的 STRM 会显式写成 <code>http://IP:${playPort}/p/&lt;文件id&gt;?sig=…</code>。</div>
          </div>

          <div class="row" style="gap:12px;flex-wrap:wrap">
            <div class="field" style="flex:1;min-width:140px">
              <label>同时换链</label>
              <input id="strmConc" type="number" min="1" max="8" value="${Number(s.concurrency) || 3}" />
            </div>
            <div class="field" style="flex:1;min-width:140px">
              <label>最小体积（MB，0 不限）</label>
              <input id="strmMinMB" type="number" min="0" value="${Number(s.minSizeMB) || 0}" />
            </div>
          </div>

          <div class="field">
            <label>视频扩展名（留空用内置列表）</label>
            <input id="strmExts" value="${esc((s.extensions || []).join(','))}" placeholder="mkv,mp4,ts" />
          </div>

          <div class="field">
            <label>排除词（文件名里含这些就不生成）</label>
            <input id="strmExcludes" value="${esc((s.excludes || []).join(','))}" placeholder="sample,trailer,预告" />
          </div>

          <div class="field">
            <label>
              <input type="checkbox" id="strmAuto" ${s.enabled === false ? '' : 'checked'} style="width:auto;margin-right:6px" />
              自动同步（每 <span id="strmIncLabel">${Number(s.intervalMinutes) || 30}</span> 分钟增量，每 <span id="strmFullLabel">${Number(s.fullIntervalHours) || 24}</span> 小时全量）
            </label>
            <div class="row" style="gap:12px;flex-wrap:wrap;margin-top:8px">
              <div class="field" style="flex:1;min-width:150px">
                <label>增量间隔（分钟）</label>
                <input id="strmInterval" type="number" min="5" max="1440" value="${Number(s.intervalMinutes) || 30}" />
              </div>
              <div class="field" style="flex:1;min-width:150px">
                <label>全量间隔（小时）</label>
                <input id="strmFullEvery" type="number" min="1" max="168" value="${Number(s.fullIntervalHours) || 24}" />
              </div>
            </div>
            <div class="hint">增量只扫本地索引做差异（不请求 115）；全量会先认领输出目录里已有的 strm，再清理网盘上已删除的文件。</div>
          </div>

          <div class="row" style="gap:8px;flex-wrap:wrap;margin-top:6px">
            <button class="btn primary" id="strmSave">保存设置</button>
            <button class="btn" id="strmPreview">预览变更</button>
            <button class="btn primary" id="strmScan" ${running ? 'disabled' : ''} title="只和本地索引比，不请求 115">增量生成</button>
            <button class="btn" id="strmRebuild" ${running ? 'disabled' : ''} title="清空清单后全量重来，会清理网盘上已删文件对应的 strm">全量重建</button>
            <button class="btn" id="strmCancel" ${running ? '' : 'disabled'}>取消</button>
            <button class="btn" id="strmRotate">更换密钥</button>
          </div>
          <div class="hint" style="margin-top:8px">「增量生成」只比本地索引、不请求 115，日常加片点一下就好；「全量重建」清空清单后重来，能清掉网盘上已删除文件对应的 strm。生成中两个按钮都会禁用。</div>
          <div class="hint" style="margin-top:8px">${esc(secretTip)}</div>
        </div>

        <div class="card">
          <h3>状态</h3>
          <div class="stat-list">
            <div class="stat"><div class="stat-k">已生成</div><div class="stat-v">${fmtCount(st.total || 0)}<span class="stat-s">个</span></div></div>
            <div class="stat"><div class="stat-k">上次运行</div><div class="stat-v small">${st.lastRunAt ? esc(fmtDateTime(st.lastRunAt)) : '还没生成过'}${st.lastMode === 'full' ? '（全量）' : st.lastMode === 'incremental' ? '（增量）' : ''}</div></div>
            <div class="stat"><div class="stat-k">下次增量</div><div class="stat-v small">${st.schedule && st.schedule.enabled ? esc(fmtDateTime(st.schedule.nextIncrementalAt)) : '已关闭自动同步'}</div></div>
            <div class="stat"><div class="stat-k">下次全量</div><div class="stat-v small">${st.schedule && st.schedule.enabled ? esc(fmtDateTime(st.schedule.nextFullAt)) : '—'}</div></div>
          </div>
          <div class="field" style="margin-top:12px">
            <label>进度</label>
            <div class="progress" id="strmBarWrap"><span id="strmBar" style="width:${st.progress && st.progress.totalFiles ? Math.min(100, Math.round(((st.progress.done || 0) / st.progress.totalFiles) * 100)) : 0}%"></span></div>
            <div class="hint" id="strmProgress">${esc(strmProgressLine(st))}</div>
          </div>
          <div class="hint" id="strmError" style="color:#c0392b">${esc(st.error || '')}</div>
          ${(st.samples || []).length
            ? `<div class="field" style="margin-top:12px"><label>最近生成（点开用外部播放器播放）</label>
                <div class="strm-samples">${st.samples
                  .map(
                    (it) =>
                      `<div class="strm-sample"><span class="mono small">${esc(it.relPath)}</span><a class="btn small ghost" href="${esc(it.url)}" target="_blank" rel="noopener">打开</a></div>`,
                  )
                  .join('')}</div></div>`
            : ''}
          <div id="strmLast"></div>
        </div>
      </div>`;

    const save = $('#strmSave');
    if (save) save.addEventListener('click', saveStrmSettings);
    const pick = $('#strmPick');
    if (pick) pick.addEventListener('click', pickStrmDir);
    const preview = $('#strmPreview');
    if (preview) preview.addEventListener('click', previewStrm);
    const scan = $('#strmScan');
    if (scan) scan.addEventListener('click', () => startStrm(false, 'incremental'));
    const cancel = $('#strmCancel');
    if (cancel) cancel.addEventListener('click', cancelStrm);
    const rebuild = $('#strmRebuild');
    if (rebuild) rebuild.addEventListener('click', rebuildStrm);
    const rotate = $('#strmRotate');
    if (rotate) rotate.addEventListener('click', rotateStrm);
    // 数字改了就把上面那行文案同步一下，避免两处数字不一致
    const syncLabels = () => {
      const inc = $('#strmIncLabel');
      const full = $('#strmFullLabel');
      const incInput = $('#strmInterval');
      const fullInput = $('#strmFullEvery');
      if (inc && incInput) inc.textContent = incInput.value || '30';
      if (full && fullInput) full.textContent = fullInput.value || '24';
    };
    const incInput = $('#strmInterval');
    if (incInput) incInput.addEventListener('input', syncLabels);
    const fullInput = $('#strmFullEvery');
    if (fullInput) fullInput.addEventListener('input', syncLabels);

    renderStrmLast();
  }

  // ------------------------------------------------------------ 302 播放

  function play302FormValues() {
    const checked = document.querySelector('input[name="play302Mode"]:checked');
    return {
      baseUrl: ($('#play302Base') || {}).value || '',
      mode: (checked && checked.value) || 'auto',
      probeEnabled: ($('#play302Probe') || {}).checked !== false,
      probeTimeoutMs: Number(($('#play302ProbeTimeout') || {}).value),
      linkCacheSeconds: Number(($('#play302Cache') || {}).value),
      allowServerUaFallback: ($('#play302AllowFallback') || {}).checked !== false,
    };
  }

  function updatePlay302ModeHint() {
    const checked = document.querySelector('input[name="play302Mode"]:checked');
    const mode = (checked && checked.value) || 'auto';
    const hint = $('#play302ModeHint');
    const allow = $('#play302AllowFallback');
    if (allow) allow.disabled = mode === 'redirect';
    if (hint) {
      hint.textContent = mode === 'redirect'
        ? '严格 302：探测失败或播放器 UA 换链失败直接返回 502，不降级代理。适合播放器直接请求 /p/ 的场景；Emby 通常由媒体服务器代请求，没有播放器 UA，建议用「自动回退代理」或下面的 Emby 媒体反代。'
        : mode === 'auto'
          ? '自动回退：优先 302；探测失败或播放器 UA 不可用时按下面的兜底设置走代理，兼容性最好。'
          : '始终代理：所有流量都经过 NAS，兼容性最好，但会占用上行带宽。';
    }
  }

  function play302StatsHtml(st) {
    const ps = st.playStats || {};
    const mps = st.mediaPlayStats || {};
    // fallback 是 proxy 的子集（自动模式降级），不能再算一次，否则成功率被拉低。
    const total = (Number(ps.redirect) || 0) + (Number(ps.proxy) || 0) + (Number(ps.error) || 0);
    const rate = total ? Math.round(((Number(ps.redirect) || 0) / total) * 1000) / 10 : 0;
    const mediaRedirect = Number(mps.redirect) || 0;
    const mediaFallback = Number(mps.fallback) || 0;
    const mediaError = Number(mps.error) || 0;
    const last = [
      Number(ps.lastAt) ? { at: Number(ps.lastAt), mode: ps.lastMode, error: ps.lastError || '' } : null,
      Number(mps.lastAt) ? { at: Number(mps.lastAt), mode: 'media', error: mps.lastError || '' } : null,
    ].filter(Boolean).sort((a, b) => b.at - a.at)[0];
    const lastAt = last ? new Date(last.at).toLocaleString('zh-CN', { hour12: false }) : '';
    const lastMode = !last ? '—'
      : last.mode === 'media' ? (mps.lastMode === 'redirect' ? '媒体反代 302' : '媒体反代 回退')
        : last.mode === 'redirect' ? '302' : last.mode === 'proxy' ? '代理' : (last.mode || '—');
    const lastError = last && last.error
      ? (last.mode === 'media' ? `媒体反代：${last.error}` : last.error)
      : '';
    return `
      <div class="stat">
        <div class="stat-k">直连 /p/ 成功率</div>
        <div class="stat-v">${total ? rate + '%' : '—'}<span class="stat-s">${total ? '最近 ' + total + ' 次播放' : '还没有播放记录'}</span></div>
      </div>
      <div class="stat"><div class="stat-k">302 直连</div><div class="stat-v">${fmtCount(ps.redirect || 0)}<span class="stat-s">次</span></div></div>
      <div class="stat"><div class="stat-k">媒体反代 302</div><div class="stat-v">${fmtCount(mediaRedirect)}<span class="stat-s">次 · 回退 ${fmtCount(mediaFallback)} 次${mediaError ? ' · 失败 ' + fmtCount(mediaError) + ' 次' : ''}</span></div>
        <div class="stat-s">Emby ${fmtCount(((mps.targets || {}).emby || {}).redirect || 0)} 次</div></div>
      <div class="stat"><div class="stat-k">代理</div><div class="stat-v">${fmtCount(ps.proxy || 0)}<span class="stat-s">次 · 自动降级 ${fmtCount(ps.fallback || 0)} 次</span></div></div>
      <div class="stat"><div class="stat-k">重试 / 失败</div><div class="stat-v">${fmtCount(ps.retry || 0)} / ${fmtCount(ps.error || 0)}<span class="stat-s">直链 403 重换 / 播放失败</span></div></div>
      <div class="stat"><div class="stat-k">最近一次</div><div class="stat-v small">${esc(lastMode)}${lastAt ? ' · ' + esc(lastAt) : ''}</div></div>
      ${lastError ? `<div class="stat"><div class="stat-k">最近错误</div><div class="stat-v small" style="color:#c0392b">${esc(lastError)}</div></div>` : ''}`;
  }

  async function refreshPlay302Stats() {
    if (state.view !== 'play302' || !$('#play302Stats')) {
      if (state.play302Timer) {
        clearInterval(state.play302Timer);
        state.play302Timer = null;
      }
      return;
    }
    try {
      const fresh = await api('/api/strm');
      if (state.view !== 'play302') return;
      state.strm = fresh;
      const box = $('#play302Stats');
      if (box) box.innerHTML = play302StatsHtml(fresh);
    } catch {
      // 统计刷新失败不影响页面，下一轮再试。
    }
  }

  function syncPlay302StatsTimer() {
    if (state.view === 'play302') {
      if (!state.play302Timer) state.play302Timer = setInterval(refreshPlay302Stats, 3000);
      return;
    }
    if (state.play302Timer) {
      clearInterval(state.play302Timer);
      state.play302Timer = null;
    }
  }

  function renderPlay302() {
    const st = state.strm || {};
    const s = st.settings || {};
    const mode = s.mode || 'auto';
    const ps = st.playStats || {};
    const playUrl = st.playUrl || '';
    const mp = state.mediaProxy || {};
    // 端口只有一个来源：fnOS 安装时选择的端口；页面不再提供修改入口。
    const mpMainPort = Number(s.port) || Number(mp.mainPort) || 8099;
    const mpStats = ((st.mediaPlayStats || {}).targets) || {};
    const mpRows = [
      { key: 'emby', label: 'Emby / Jellyfin' },
    ].map((row) => ({ ...row, target: mp[row.key] || {}, stats: mpStats[row.key] || {}, error: ((mp.status || {}).errors || {})[row.key] || '' }));
    const mpEnabledCount = mpRows.filter((row) => row.target.enabled).length;
    $('#content').innerHTML = `
      <div class="strm-grid">
        <div class="card">
          <div class="row" style="justify-content:space-between;align-items:flex-start">
            <div>
              <h3 style="margin-bottom:4px">302 播放</h3>
              <div class="muted small">只负责把 <code>/p/&lt;文件id&gt;</code> 换成 115 直链并 302 给播放器；不生成 STRM，也不会在严格 302 失败时偷偷降级代理。</div>
            </div>
            <span class="tag ${mode === 'redirect' ? 'warn' : mode === 'auto' ? 'ok' : 'plain'}">${mode === 'redirect' ? '严格 302' : mode === 'auto' ? '自动回退' : '始终代理'}</span>
          </div>

          <div class="field" style="margin-top:16px">
            <label>播放地址（只填本机 IP）</label>
            <input id="play302Base" value="${esc(s.baseUrl ? s.baseUrl.replace(/^https?:\/\//, '').replace(/:\d+$/, '') : '')}" placeholder="例如 192.168.1.10" />
            <div class="hint">只填本机 IP，端口固定使用安装时选择的 <code>${mpMainPort}</code>，应用内不能修改。STRM 地址会显式写成 <code>http://IP:${mpMainPort}/p/…</code>。</div>
            <div class="hint mono" id="play302BasePreview">${esc(playUrl ? playUrl + '/<文件id>?sig=…' : '还没设置播放地址')}</div>
          </div>

          <div class="field">
            <label>失败策略</label>
            <div class="strm-modes">
              <label class="strm-mode ${mode === 'redirect' ? 'active' : ''}">
                <input type="radio" name="play302Mode" value="redirect" ${mode === 'redirect' ? 'checked' : ''} />
                <b>严格 302</b>
                <span>失败返回 502，播放器看到错误；不降级。</span>
              </label>
              <label class="strm-mode ${mode === 'auto' ? 'active' : ''}">
                <input type="radio" name="play302Mode" value="auto" ${mode === 'auto' ? 'checked' : ''} />
                <b>自动回退代理</b>
                <span>302 不可用时 NAS 中转播放，会产生降级。</span>
              </label>
              <label class="strm-mode ${mode === 'proxy' ? 'active' : ''}">
                <input type="radio" name="play302Mode" value="proxy" ${mode === 'proxy' ? 'checked' : ''} />
                <b>始终代理</b>
                <span>不 302，所有流量走 NAS，最稳但占带宽。</span>
              </label>
            </div>
            <div class="hint" id="play302ModeHint"></div>
          </div>

          <div class="field">
            <label>
              <input type="checkbox" id="play302Probe" ${s.probeEnabled === false ? '' : 'checked'} style="width:auto;margin-right:6px" />
              匿名探测 CDN 直链（推荐）
            </label>
            <div class="hint">换链后先用播放器 UA 匿名请求一次，确认 CDN 不要 Cookie 再 302；关闭后直接 302，403 风险由客户端承担。</div>
          </div>

          <div class="row" style="gap:12px;flex-wrap:wrap">
            <div class="field" style="flex:1;min-width:160px">
              <label>探测超时（毫秒）</label>
              <input id="play302ProbeTimeout" type="number" min="1000" max="15000" step="500" value="${Number(s.probeTimeoutMs) || 4000}" />
            </div>
            <div class="field" style="flex:1;min-width:160px">
              <label>换链缓存（秒）</label>
              <input id="play302Cache" type="number" min="10" max="600" value="${Number(s.linkCacheSeconds) || 120}" />
            </div>
          </div>

          <div class="field">
            <label>
              <input type="checkbox" id="play302AllowFallback" ${s.allowServerUaFallback === false ? '' : 'checked'} style="width:auto;margin-right:6px" />
              播放器 UA 不可用时，允许服务端 UA 兜底（仅自动模式）
            </label>
            <div class="hint">关闭后更严格：播放器 UA 换链失败直接报错，避免“看起来成功、播放器却 403”的假 302。</div>
          </div>

          <div class="row" style="gap:8px;flex-wrap:wrap;margin-top:6px">
            <button class="btn primary" id="play302Save">保存设置</button>
            <a class="btn" href="?view=playback" data-go="playback">去 STRM 媒体库</a>
          </div>
          <div class="hint" style="margin-top:8px">播放策略修改即时生效，不需要重建 STRM；只有播放地址变化才会自动重写文件。</div>
        </div>

        <div class="card">
          <h3>状态</h3>
          <div class="stat-list" id="play302Stats">${play302StatsHtml(st)}</div>
          <div class="stat"><div class="stat-k">服务信息</div>
            <div class="stat-v small mono">${esc(playUrl || '播放地址未设置')}</div>
            <div class="stat-s">模式 ${esc(mode)} · 探测 ${Number(s.probeTimeoutMs) || 4000}ms · 缓存 ${Number(s.linkCacheSeconds) || 120}s</div>
          </div>
          <div class="field" style="margin-top:12px">
            <label>播放链路</label>
            <div class="muted small" style="line-height:1.8">
              STRM 文件 → <code>GET /p/&lt;文件id&gt;</code> → 校验签名 → 用播放器 UA 换链 → 匿名探测 → 302 Location<br />
              严格模式在任意一步失败都会返回 502，不会自动走代理。
            </div>
          </div>
        </div>
      </div>

      <div class="card" style="margin-top:14px">
        <div class="row" style="justify-content:space-between;align-items:flex-start">
          <div>
            <h3 style="margin-bottom:4px">媒体服务器 302 反代（Emby / Jellyfin）</h3>
            <div class="muted small">把 Emby / Jellyfin 播放器的服务器地址指向本机 <code>http://NAS_IP:${mpMainPort}</code>，由本应用转发给上游，
              并在“播放器 → 媒体服务器”这一层用播放器 UA 换链。端口固定使用 fnOS 安装时选择的端口，应用内不能修改。</div>
          </div>
          <span class="tag ${mpEnabledCount ? 'ok' : 'plain'}">${mpEnabledCount ? '已启用' : '未启用'}</span>
        </div>
        ${mp.available === false ? '<div class="banner warn" style="margin-top:12px">端口模式已关闭；媒体反代和播放都不可用。</div>' : ''}
        <div class="mp-targets single">
          ${mpRows
            .map(
              (row) => `<div class="mp-target ${row.target.enabled ? 'on' : ''}">
                <div class="row" style="justify-content:space-between;align-items:center">
                  <label class="mp-check">
                    <input type="checkbox" id="mp-${row.key}-enabled" ${row.target.enabled ? 'checked' : ''} />
                    ${esc(row.label)}
                  </label>
                  <span class="tag ${row.target.enabled ? 'ok' : 'plain'}">${row.target.enabled ? '已启用' : '未启用'}</span>
                </div>
                <div class="field" style="margin-top:10px">
                  <label>上游地址</label>
                  <input id="mp-${row.key}-upstream" value="${esc(row.target.upstream || '')}" placeholder="http://127.0.0.1:8096" />
                </div>
                <div class="hint">播放器地址：<code>http://NAS_IP:${mpMainPort}</code>（端口来自安装设置，应用内只读）</div>
                <div class="hint">2.3.0 起不再监听 8098 等独立端口；以前 Emby 填过独立端口地址的，请改成上面的安装端口。</div>
                <div class="hint">${row.target.enabled ? `302 ${fmtCount(row.stats.redirect || 0)} 次 · 回退 ${fmtCount(row.stats.fallback || 0)} 次` : '启用后播放器走这个端口，才能拿到播放器 UA。'}</div>
                ${row.error ? `<div class="hint" style="color:#c0392b">${esc(row.error)}</div>` : ''}
              </div>`,
            )
            .join('')}
        </div>
        <div class="banner" style="background:#eef4ff;border:1px solid #dbe7ff;margin:10px 0">
          上游填原来的 Emby / Jellyfin 地址；播放器服务器地址改成 <code>http://NAS_IP:${mpMainPort}</code>。
          端口与 STRM 使用同一个安装端口，应用内不提供修改。飞牛影音客户端直接请求 <code>/p/</code> 播放，不需要这一层。
        </div>
        <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">
          <button class="btn primary" id="mpSave">保存媒体反代设置</button>
          <span class="muted small">${mpEnabledCount ? 'Emby 媒体反代已开启' : '勾选 Emby 并填写上游后保存'}</span>
        </div>
      </div>`;

    const save = $('#play302Save');
    if (save) save.addEventListener('click', savePlay302Settings);
    const mpSave = $('#mpSave');
    if (mpSave) mpSave.addEventListener('click', saveMediaProxySettings);
    document.querySelectorAll('.mp-target input[type="checkbox"]').forEach((input) => {
      input.addEventListener('change', () => {
        const card = input.closest('.mp-target');
        if (card) card.classList.toggle('on', input.checked);
      });
    });
    document.querySelectorAll('input[name="play302Mode"]').forEach((input) => {
      input.addEventListener('change', () => {
        document.querySelectorAll('.strm-mode').forEach((card) => {
          const radio = card.querySelector('input[name="play302Mode"]');
          card.classList.toggle('active', Boolean(radio && radio.checked));
        });
        updatePlay302ModeHint();
      });
    });
    const baseInput = $('#play302Base');
    if (baseInput) {
      baseInput.addEventListener('input', () => {
        const box = $('#play302BasePreview');
        if (!box) return;
        let raw = String(baseInput.value || '').trim();
        if (!raw) {
          box.textContent = '还没设置播放地址';
          return;
        }
        if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
        try {
          const url = new URL(raw);
          const host = url.hostname.replace(/\.$/, '');
          box.textContent = `http://${host}:${mpMainPort}/<文件id>?sig=…`;
        } catch {
          box.textContent = '地址格式不对，只填本机 IP，例如 192.168.1.10';
        }
      });
    }
    updatePlay302ModeHint();
    syncPlay302StatsTimer();
  }

  /** 只接受本机 IPv4；端口/协议/路径都不让用户填，统一由安装端口拼接。 */
  function isLanIpInput(value) {
    const raw = String(value || '').trim();
    if (!raw || raw.includes('/') || raw.includes('://')) return false;
    const parts = raw.split('.');
    if (parts.length !== 4) return false;
    return parts.every((part) => part !== '' && /^\d{1,3}$/.test(part) && Number(part) <= 255);
  }

  async function savePlay302Settings() {
    const values = play302FormValues();
    if (values.baseUrl.trim() && !isLanIpInput(values.baseUrl)) {
      return toast('播放地址只填本机 IP（例如 192.168.1.10），不要带端口、http:// 或路径', 'error');
    }
    if (values.probeTimeoutMs < 1000 || values.probeTimeoutMs > 15000) return toast('探测超时要在 1000–15000 毫秒之间', 'error');
    if (values.linkCacheSeconds < 10 || values.linkCacheSeconds > 600) return toast('换链缓存要在 10–600 秒之间', 'error');
    try {
      const saved = await api('/api/strm/settings', { method: 'POST', body: values });
      toast(saved && saved.regenerating ? '已保存，正在按新地址重写 STRM' : '已保存，播放策略立即生效');
      await loadStrm();
      if (saved && saved.regenerating) syncStrmTimer();
    } catch (err) {
      toast(`保存失败：${err.message}`, 'error');
    }
  }

  function mediaProxyFormValues() {
    return {
      emby: {
        enabled: Boolean(($('#mp-emby-enabled') || {}).checked),
        upstream: ((($('#mp-emby-upstream') || {}).value) || '').trim(),
      },
    };
  }

  async function saveMediaProxySettings() {
    const values = mediaProxyFormValues();
    const emby = values.emby;
    if (emby.enabled) {
      if (!emby.upstream) return toast('启用 Emby 反代前先填上游媒体服务器地址', 'error');
      if (!/^https?:\/\//i.test(emby.upstream)) return toast('Emby 的上游地址要填 http:// 或 https:// 开头的完整地址', 'error');
    }
    try {
      const saved = await api('/api/media-proxy/settings', { method: 'POST', body: values });
      state.mediaProxy = saved;
      const errors = Object.values((saved.status || {}).errors || {}).filter(Boolean);
      toast(
        errors.length
          ? `设置已保存，但端口监听失败：${errors[0]}`
          : emby.enabled
            ? 'Emby 媒体反代已开启，保存后按播放器地址访问'
            : 'Emby 媒体反代已关闭',
        errors.length ? 'error' : 'ok',
      );
      await loadStrm();
    } catch (err) {
      toast(`保存失败：${err.message}`, 'error');
    }
  }

  function renderStrmLast() {
    const box = $('#strmLast');
    if (!box) return;
    const dry = state.strm && state.strm.lastDryRun;
    if (!dry) {
      box.innerHTML = '<div class="empty">点「预览变更」先看看会创建/删除哪些文件，再生成。</div>';
      return;
    }
    const stats = dry.stats || {};
    const sample = (dry.sample || []).slice(0, 8);
    box.innerHTML = `
      <div class="muted small" style="margin-top:10px">上次预览（${esc(fmtDateTime(dry.at))}）：新建 ${stats.create || 0} · 更新 ${stats.update || 0} · 删除 ${stats.remove || 0} · 未变 ${stats.unchanged || 0}</div>
      <ul class="strm-sample">${sample.map((item) => `<li>${esc(item.relPath)}</li>`).join('')}</ul>`;
  }

  function strmFormValues() {
    return {
      dir: ($('#strmDir') || {}).value || '',
      concurrency: Number(($('#strmConc') || {}).value),
      minSizeMB: Number(($('#strmMinMB') || {}).value),
      extensions: (($('#strmExts') || {}).value || '').trim(),
      excludes: (($('#strmExcludes') || {}).value || '').trim(),
      enabled: ($('#strmAuto') || {}).checked !== false,
      intervalMinutes: Number(($('#strmInterval') || {}).value) || 30,
      fullIntervalHours: Number(($('#strmFullEvery') || {}).value) || 24,
    };
  }

  async function saveStrmSettings() {
    const values = strmFormValues();
    if (values.concurrency < 1 || values.concurrency > 8) return toast('同时换链要在 1–8 之间', 'error');
    if (values.minSizeMB < 0) return toast('最小体积不能是负数', 'error');
    if (values.intervalMinutes < 5 || values.intervalMinutes > 1440) return toast('增量间隔要在 5–1440 分钟之间', 'error');
    if (values.fullIntervalHours < 1 || values.fullIntervalHours > 168) return toast('全量间隔要在 1–168 小时之间', 'error');
    if (values.dir && !values.dir.startsWith('/')) return toast('输出目录要填绝对路径（以 / 开头）', 'error');
    try {
      const saved = await api('/api/strm/settings', { method: 'POST', body: values });
      toast(saved && saved.regenerating ? '已保存，正在按新地址重写 STRM' : '已保存');
      await loadStrm();
      if (saved && saved.regenerating) {
        // 重写是后台任务：把状态卡刷成“正在生成”，并开始轮询进度。
        syncStrmTimer();
      }
    } catch (err) {
      toast(`保存失败：${err.message}`, 'error');
    }
  }

  async function pickStrmDir() {
    const current = ($('#strmDir') || {}).value || '';
    const picked = await pickDownloadDir(current, {
      purpose: 'strm',
      remember: false,
      title: '选择 STRM 输出目录',
    });
    if (!picked) return;
    const input = $('#strmDir');
    if (input) input.value = picked;
    await saveStrmSettings();
  }

  async function previewStrm() {
    const button = $('#strmPreview');
    if (button) {
      button.disabled = true;
      button.textContent = '计算中…';
    }
    try {
      const baseUrl = (state.strm && state.strm.settings && state.strm.settings.baseUrl) || '';
      const plan = await api('/api/strm/preview', { method: 'POST', body: { baseUrl } });
      const stats = plan.stats || {};
      const items = plan.items || [];
      openModal(`
        <h3>预览：会写 ${stats.create || 0} 个、更新 ${stats.update || 0} 个、删除 ${stats.remove || 0} 个</h3>
        <p class="muted small">未变化 ${stats.unchanged || 0} 个，被过滤 ${stats.filtered || 0} 个。播放前缀：<code>${esc(plan.baseUrl || '（未设置）')}</code></p>
        ${plan.baseUrl ? '' : '<div class="banner warn">还没填「访问地址」，生成出来的 strm 会没有前缀，播放器打不开。</div>'}
        <div class="strm-preview-list">
          ${items.length ? items.map((item) => `<div class="mono small">${esc(item.relPath)}</div>`).join('') : '<div class="empty">没有需要新建或更新的文件</div>'}
        </div>
        <div class="row" style="justify-content:flex-end;gap:8px;margin-top:12px">
          <button class="btn" data-close>关闭</button>
          <button class="btn primary" id="strmConfirmScan">确认生成</button>
        </div>`);
      const confirm = $('#strmConfirmScan');
      if (confirm) {
        confirm.addEventListener('click', () => {
          closeModal(null);
          startStrm(false, 'incremental');
        });
      }
    } catch (err) {
      toast(`预览失败：${err.message}`, 'error');
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = '预览变更';
      }
    }
  }

  async function startStrm(dryRun, mode = 'incremental') {
    const baseUrl = (state.strm && state.strm.settings && state.strm.settings.baseUrl) || '';
    try {
      await api('/api/strm/scan', { method: 'POST', body: { dryRun: Boolean(dryRun), baseUrl, mode } });
      toast(dryRun ? '试运行完成（没有写文件）' : '已开始增量生成，可以离开这个页面');
      await loadStrm();
    } catch (err) {
      toast(`生成失败：${err.message}`, 'error');
    }
  }

  async function cancelStrm() {
    try {
      await api('/api/strm/cancel', { method: 'POST' });
      toast('已请求取消，正在收尾');
      await loadStrm();
    } catch (err) {
      toast(`取消失败：${err.message}`, 'error');
    }
  }

  async function rebuildStrm() {
    const ok = await confirmDialog('全量重建 STRM', '全量重建会先清空已生成的清单，再按本地索引重新生成；已经存在的 strm 文件会被覆盖或删除。继续吗？');
    if (!ok) return;
    try {
      await api('/api/strm/rebuild', { method: 'POST' });
      toast('已开始全量重建');
      await loadStrm();
    } catch (err) {
      toast(`全量重建失败：${err.message}`, 'error');
    }
  }

  async function rotateStrm() {
    const ok = await confirmDialog('更换密钥', '更换密钥后，所有已生成的 strm 播放地址都会失效，需要重建一次。继续吗？');
    if (!ok) return;
    try {
      await api('/api/strm/rotate', { method: 'POST' });
      toast('已更换密钥，记得重建 STRM');
      await loadStrm();
    } catch (err) {
      toast(`更换失败：${err.message}`, 'error');
    }
  }

  // ----------------------------------------------------------------- render

  // ------------------------------------------------------------------- sync

  const SYNC_DIRECTION_TEXT = {
    both: '双向同步（本地 ⇄ 网盘）',
    up: '只上传（本地 → 网盘）',
    down: '只下载（网盘 → 本地）',
  };
  const SYNC_ACTION_TEXT = { upload: '上传', download: '下载', deleteLocal: '删除本地', deleteCloud: '删除网盘' };
  // 与后端 lib/sync.js 的 DEFAULT_EXCLUDES 保持一致
  const DEFAULT_SYNC_EXCLUDES = ['.DS_Store', 'Thumbs.db', 'desktop.ini', '@eaDir', '#recycle', '$RECYCLE.BIN', '.partial', '.part', '.tmp', '.crdownload'];

  const SYNC_POLICY_TEXT = { mirror: '镜像（一边删另一边也删）', keep: '保守（从另一边恢复）' };

  function syncDirText(path) {
    const text = String(path || '').trim();
    return text || '—';
  }

  function syncStatusTag(task) {
    if (task.paused) return '<span class="tag warn">已暂停</span>';
    if (task.status === 'running') return '<span class="tag ok">同步中</span>';
    if (task.status === 'cancelled') return '<span class="tag warn">已取消</span>';
    if (task.status === 'error') return '<span class="tag warn">出错</span>';
    return '<span class="tag plain">空闲</span>';
  }

  function syncTaskRow(task) {
    const s = task.settings || {};
    const progress = task.progress || {};
    const total = Number(progress.total) || 0;
    const done = Number(progress.done) || 0;
    const pct = task.status === 'running' && total ? Math.min(100, Math.round((done / total) * 100)) : 0;
    const interval = Number(s.intervalMinutes) || 30;
    const schedule = s.enabled ? `每 ${interval} 分钟` : '不定时';
    const last = task.lastRunAt ? fmtDateTime(task.lastRunAt) : '—';
    const running = task.status === 'running';
    const percent = Number(progress.percent) || 0;
    const speed = Number(progress.speed) || 0;
    const eta = Number(progress.etaSec) || 0;
    const bytes = Number(progress.bytes) || 0;
    const totalBytes = Number(progress.totalBytes) || 0;
    const planAgo = Number(progress.planAt) ? Math.max(0, Math.round((Date.now() - Number(progress.planAt)) / 60000)) : 0;
    const verifyDirs = Number(progress.verifyDirs) || 0;
    const verifyFiles = Number(progress.verifyFiles) || 0;
    const showBar = running || task.paused;
    const bar = showBar
      ? `<div class="progress" style="margin-top:6px"><span style="width:${percent}%"></span></div>
         <div class="small muted">
           ${percent}% · ${done}/${total || '?'} 个文件
           ${totalBytes ? ` · ${fmtSize(bytes)} / ${fmtSize(totalBytes)}` : ''}
           ${speed ? ` · ${fmtSpeed(speed)}` : ''}
           ${eta ? ` · 剩余 ${fmtDuration(eta)}` : ''}
           · 失败 ${Number(progress.failed) || 0}${Number(progress.pending) ? ` · 在途 ${Number(progress.pending)} 个下载` : ''}
         </div>
         <div class="small" style="margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(progress.current || '')}">
           ${task.paused
             ? '已暂停 · 点「继续」从断点接着同步，已经同步过的文件不会重复处理'
             : progress.current
               ? `正在处理：${esc(progress.current)}`
               : progress.phase === 'planning'
                 ? (progress.scanPhase === 'cloud'
                   ? `正在对比网盘目录…（本地 ${Number(progress.scanFiles).toLocaleString()} 个文件 · 网盘已扫 ${Number(progress.cloudDirs).toLocaleString()} 个目录 / ${Number(progress.cloudFiles).toLocaleString()} 个文件）`
                   : `正在对比本地目录…${Number(progress.scanFiles) ? `（已扫描 ${Number(progress.scanFiles).toLocaleString()} 个文件）` : ''}`)
                 : progress.planReused
                   ? '沿用刚才「预览」的对比结果，直接开始'
                   : progress.verifyState === 'running'
                     ? `按上次对比先开工 · 后台核对中（网盘已扫 ${verifyDirs.toLocaleString()} 个目录 / ${verifyFiles.toLocaleString()} 个文件）`
                     : progress.cacheStart
                       ? `按上次对比先开工（${planAgo ? `${planAgo} 分钟前` : `刚刚`}对比）· 后台核对${progress.verifyState === 'error' ? '失败，下轮再来' : '完成，没有新的变化'}`
                       : '准备中…'}
         </div>`
      : '';
    return `
      <tr>
        <td>
          <div class="mono">${esc(s.name || '同步任务')}</div>
          <div class="small muted">${esc(s.direction === 'up' ? '只上传' : s.direction === 'down' ? '只下载' : '双向')} · ${esc(s.deletePolicy === 'keep' ? '保守' : '镜像')} · 同时处理 ${Number(s.concurrency) || 2} 个目录</div>
        </td>
        <td class="mono">${esc(syncDirText(s.localDir))}</td>
        <td class="mono">${esc(syncDirText(s.cloudPath || (s.cloudCid && s.cloudCid !== '0' ? `#${s.cloudCid}` : '/（全部文件）')))}</td>
        <td>${esc(schedule)}</td>
        <td>${esc(last)}</td>
        <td>${syncStatusTag(task)}</td>
        <td class="ops">
          <button class="btn small" data-sync-preview="${esc(task.id)}">预览</button>
          ${running ? `<button class="btn small" data-sync-pause="${esc(task.id)}">暂停</button>
                        <button class="btn small ghost" data-sync-cancel="${esc(task.id)}">取消</button>`
                    : task.paused
                      ? `<button class="btn small primary" data-sync-resume="${esc(task.id)}">继续</button>`
                      : `<button class="btn small primary" data-sync-run="${esc(task.id)}">开始</button>`}
          <button class="btn small" data-sync-edit="${esc(task.id)}">编辑</button>
          <button class="btn small" data-sync-remove="${esc(task.id)}">删除</button>
        </td>
      </tr>
      ${bar ? `<tr class="sync-progress-row"><td colspan="7">${bar}</td></tr>` : ''}`;
  }

  function syncActionRows(actions) {
    if (!actions || !actions.length) return '<tr><td colspan="4" class="muted">没有差异。</td></tr>';
    return actions.map((action) => {
      const conflict = action.conflict ? ' <span class="tag warn">两边都改过</span>' : '';
      return `
        <tr>
          <td>${esc(SYNC_ACTION_TEXT[action.type] || action.type)}</td>
          <td class="mono">${esc(action.rel)}</td>
          <td>${action.size ? esc(fmtSize(action.size)) : '—'}</td>
          <td class="muted">${esc(action.reason || '')}${conflict}</td>
        </tr>`;
    }).join('');
  }

  function renderSyncPlan(plan) {
    const stats = plan.stats || {};
    const busy = Number(stats.skippedBusy) || 0;
    const bits = [
      `上传 ${Number(stats.uploads) || 0}`,
      `下载 ${Number(stats.downloads) || 0}`,
      `删除 ${Number(stats.deletions) || 0}`,
      `跳过 ${(Number(stats.skipped) || 0) + busy}${busy ? `（其中 ${busy} 个正在下载）` : ''}`,
    ];
    if (Number(stats.conflicts)) bits.push(`冲突 ${stats.conflicts}`);
    return `
      <div class="row" style="gap:12px;flex-wrap:wrap;margin-bottom:6px">
        <strong>${esc(plan.taskName || '')}</strong>
        <span class="muted small">${esc(bits.join(' · '))}</span>
      </div>
      <div class="small muted" style="margin-bottom:8px">
        本地 ${fmtCount(Number(plan.localFiles) || 0)} 个文件 · 网盘 ${fmtCount(Number(plan.cloudFiles) || 0)} 个文件${plan.localTruncated || plan.cloudTruncated ? '（数量太多，只对比了一部分）' : ''}
      </div>
      <div class="table-wrap">
        <table class="file-table">
          <thead><tr><th>动作</th><th>相对路径</th><th>大小</th><th>原因</th></tr></thead>
          <tbody>${syncActionRows(plan.actions)}</tbody>
        </table>
      </div>`;
  }

  function renderSync() {
    const tasks = state.syncTasks || [];
    const running = tasks.filter((t) => t.status === 'running').length;
    return `
      <div class="card">
        <div class="row" style="justify-content:space-between;align-items:flex-start;gap:12px">
          <div>
            <h3 style="margin:0 0 4px">目录同步</h3>
            <div class="muted small">
              把 NAS 上的一个目录和 115 上的一个目录配对；可以建多个任务，各自有方向、删除策略与定时。
              同步记录存在应用数据目录，用来分辨「新增」和「删除」。
            </div>
          </div>
          <button class="btn primary" id="syncNew">新建任务</button>
        </div>
        ${tasks.length
          ? `<div class="small muted" style="margin-top:10px">共 ${tasks.length} 个任务${running ? `，${running} 个正在运行` : ''}</div>
             <div class="table-wrap" style="margin-top:6px">
               <table class="file-table sync-table">
                 <thead><tr><th>任务</th><th>本地目录</th><th>网盘目录</th><th>定时</th><th>上次</th><th>状态</th><th>操作</th></tr></thead>
                 <tbody>${tasks.map(syncTaskRow).join('')}</tbody>
               </table>
             </div>`
          : `<div class="empty" style="padding:28px 0">还没有同步任务。点右上角「新建任务」，选好本地目录和网盘目录就能开始。</div>`}
      </div>
      <div class="card" style="margin-top:12px">
        ${state.syncPlan
          ? renderSyncPlan(state.syncPlan)
          : '<div class="empty">点任务行的「预览」查看差异；确认后再点「开始」。</div>'}
      </div>`;
  }

  async function loadSync() {
    try {
      const data = await api('/api/sync');
      state.syncTasks = Array.isArray(data.tasks) ? data.tasks : [];
      state.syncDirs = Array.isArray(data.dirs) ? data.dirs : [];
    } catch (err) {
      if (err.status !== 401) toast(`读取同步状态失败：${err.message}`, 'error');
    }
  }

  function refreshSyncView() {
    if (state.view !== 'sync') return;
    if (document.querySelector('#modalMask.open')) return;
    const box = $('#content');
    if (box) box.innerHTML = renderSync();
  }

  function startSyncPolling() {
    if (state.syncPoll) return;
    state.syncPoll = setInterval(async () => {
      if (state.view !== 'sync') return;
      await loadSync();
      refreshSyncView();
    }, 1000);
  }

  function stopSyncPolling() {
    if (!state.syncPoll) return;
    clearInterval(state.syncPoll);
    state.syncPoll = null;
  }

  function syncFieldValue(id) {
    const el = $(id);
    return el ? String(el.value || '').trim() : '';
  }

  function openSyncEditor(task) {
    const s = (task && task.settings) || {
      name: '',
      localDir: '',
      cloudCid: '0',
      cloudPath: '全部文件',
      direction: 'both',
      deletePolicy: 'mirror',
      intervalMinutes: 30,
      concurrency: 2,
      maxFileMB: 0,
      excludes: (DEFAULT_SYNC_EXCLUDES || []).join('\n'),
      enabled: true,
    };
    state.syncEditing = task || null;
    const merged = s;
    const excludes = Array.isArray(merged.excludes) ? merged.excludes.join('\n') : String(merged.excludes || '');
    const box = openModal(`
      <header><h2>${task ? '编辑同步任务' : '新建同步任务'}</h2><button class="btn ghost" data-close>✕</button></header>
      <div class="body">
        <div class="field">
          <label>任务名称</label>
          <input id="edSyncName" value="${esc(merged.name || '')}" placeholder="例如：照片备份" />
        </div>
        <div class="field">
          <label>本地目录（NAS）</label>
          <div class="row" style="gap:6px">
            <input id="edSyncLocal" value="${esc(merged.localDir || '')}" placeholder="/vol1/1000/照片" style="flex:1" />
            <button class="btn" id="edSyncPickLocal">选择目录…</button>
          </div>
          <div class="hint">必须落在数据共享盘或已授权目录里；也可以直接粘路径（如 /vol2/媒体）。</div>
        </div>
        <div class="field">
          <label>网盘目录</label>
          <div class="row" style="gap:6px">
            <input id="edSyncCloud" value="${esc(merged.cloudPath || '')}" readonly style="flex:1" placeholder="全部文件" />
            <button class="btn" id="edSyncPickCloud">浏览网盘…</button>
          </div>
          <input type="hidden" id="edSyncCloudCid" value="${esc(merged.cloudCid || '0')}" />
          <div class="hint">点「浏览网盘」选目录；留「全部文件」表示同步整个网盘根。</div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label>同步方向</label>
            <select id="edSyncDirection">
              <option value="both" ${merged.direction === 'both' ? 'selected' : ''}>双向同步（本地 ⇄ 网盘）</option>
              <option value="up" ${merged.direction === 'up' ? 'selected' : ''}>只上传（本地 → 网盘）</option>
              <option value="down" ${merged.direction === 'down' ? 'selected' : ''}>只下载（网盘 → 本地）</option>
            </select>
          </div>
          <div class="field">
            <label>删除策略</label>
            <select id="edSyncDeletePolicy">
              <option value="mirror" ${merged.deletePolicy === 'mirror' ? 'selected' : ''}>镜像：一边删了另一边也删</option>
              <option value="keep" ${merged.deletePolicy === 'keep' ? 'selected' : ''}>保守：哪边删了就从另一边恢复</option>
            </select>
          </div>
        </div>
        <div class="grid-3">
          <div class="field">
            <label>定时检测（分钟）</label>
            <input id="edSyncInterval" type="number" min="5" max="1440" value="${Number(merged.intervalMinutes) || 30}" />
          </div>
          <div class="field">
            <label>同时处理的目录数</label>
            <input id="edSyncConcurrency" type="number" min="1" max="4" step="1" value="${Number(merged.concurrency) || 2}" />
            <div class="hint">默认 2，上限 4；它只管处理速度，下载数由「设置 → 下载与转存 → 同时下载数」统一控制</div>
          </div>
          <div class="field">
            <label>最大文件（MB，0 不限）</label>
            <input id="edSyncMaxFile" type="number" min="0" value="${Number(merged.maxFileMB) || 0}" />
          </div>
        </div>
        <label class="check-inline" style="margin-bottom:10px">
          <input type="checkbox" id="edSyncEnabled" ${merged.enabled === false ? '' : 'checked'} /> 开启定时检测
        </label>
        <div class="field">
          <label>排除（文件名或 *.后缀，逗号/换行分隔）</label>
          <textarea id="edSyncExcludes" rows="3" placeholder=".DS_Store, Thumbs.db, *.tmp">${esc(excludes)}</textarea>
        </div>
      </div>
      <div class="row" style="justify-content:flex-end;gap:8px;margin-top:6px">
        <button class="btn" data-close>取消</button>
        <button class="btn primary" id="edSyncSave">${task ? '保存修改' : '创建任务'}</button>
      </div>
    `);

    box.classList.add('wide');

    bindSyncEditor(task);
  }

  function snapshotSyncEditor(box) {
    const values = {};
    box.querySelectorAll('input[id], select[id], textarea[id]').forEach((el) => {
      values[el.id] = el.type === 'checkbox' ? el.checked : el.value;
    });
    return { html: box.innerHTML, values };
  }

  function restoreSyncEditor(box, snapshot) {
    box.innerHTML = snapshot.html;
    Object.entries(snapshot.values || {}).forEach(([id, value]) => {
      const el = document.getElementById(id);
      if (!el) return;
      if (el.type === 'checkbox') el.checked = Boolean(value);
      else el.value = value;
    });
    $('#modalMask').classList.add('open');
  }

  // 「选择目录 / 浏览网盘」会再开一个模态框，把编辑器的 DOM 冲掉。
  // 做法：点之前把编辑器 HTML 存下来，选完（或取消）原样放回去，只改被选中的字段。
  function bindSyncEditor(task) {
    const box = $('#modalBox');
    if (!box) return;
    const pickLocal = $('#edSyncPickLocal', box);
    if (pickLocal) {
      pickLocal.addEventListener('click', async () => {
        const snapshot = snapshotSyncEditor(box);
        const picked = await pickDownloadDir($('#edSyncLocal', box).value, { title: '选择要同步的本地目录', lenient: true });
        restoreSyncEditor(box, snapshot);
        if (picked) $('#edSyncLocal', box).value = picked;
        bindSyncEditor(task);
      });
    }
    const pickCloud = $('#edSyncPickCloud', box);
    if (pickCloud) {
      pickCloud.addEventListener('click', async () => {
        const snapshot = snapshotSyncEditor(box);
        const picked = await pickSyncCloud($('#edSyncCloudCid', box).value || '0');
        restoreSyncEditor(box, snapshot);
        if (picked) {
          const cid = $('#edSyncCloudCid', box);
          const pathInput = $('#edSyncCloud', box);
          if (cid) cid.value = picked.cid;
          if (pathInput) pathInput.value = picked.path;
        }
        bindSyncEditor(task);
      });
    }
    const save = $('#edSyncSave', box);
    if (save) save.addEventListener('click', () => saveSyncEditor(task));
  }

  async function syncEditorDraft() {
    return {
      name: syncFieldValue('#edSyncName'),
      localDir: syncFieldValue('#edSyncLocal'),
      cloudCid: syncFieldValue('#edSyncCloudCid') || '0',
      cloudPath: syncFieldValue('#edSyncCloud') || '全部文件',
      direction: syncFieldValue('#edSyncDirection') || 'both',
      deletePolicy: syncFieldValue('#edSyncDeletePolicy') || 'mirror',
      intervalMinutes: Number(syncFieldValue('#edSyncInterval')) || 30,
      concurrency: Math.max(1, Math.min(4, Number(syncFieldValue('#edSyncConcurrency')) || 2)),
      maxFileMB: Number(syncFieldValue('#edSyncMaxFile')) || 0,
      excludes: syncFieldValue('#edSyncExcludes'),
      enabled: Boolean($('#edSyncEnabled') && $('#edSyncEnabled').checked),
    };
  }

  async function saveSyncEditor(task) {
    const body = {
      name: syncFieldValue('#edSyncName'),
      localDir: syncFieldValue('#edSyncLocal'),
      cloudCid: syncFieldValue('#edSyncCloudCid') || '0',
      cloudPath: syncFieldValue('#edSyncCloud'),
      direction: syncFieldValue('#edSyncDirection') || 'both',
      deletePolicy: syncFieldValue('#edSyncDeletePolicy') || 'mirror',
      intervalMinutes: Number(syncFieldValue('#edSyncInterval')) || 30,
      concurrency: Math.max(1, Math.min(4, Number(syncFieldValue('#edSyncConcurrency')) || 2)),
      maxFileMB: Number(syncFieldValue('#edSyncMaxFile')) || 0,
      excludes: syncFieldValue('#edSyncExcludes'),
      enabled: Boolean($('#edSyncEnabled') && $('#edSyncEnabled').checked),
    };
    if (!body.localDir) {
      toast('先选一个本地目录', 'error');
      return;
    }
    if (body.intervalMinutes < 5 || body.intervalMinutes > 1440) {
      toast('定时间隔要在 5–1440 分钟之间', 'error');
      return;
    }
    if (body.concurrency < 1 || body.concurrency > 4) {
      toast('设置不合法', 'error');
      return;
    }
    try {
      const saved = task
        ? await api(`/api/sync/tasks/${encodeURIComponent(task.id)}`, { method: 'PATCH', body })
        : await api('/api/sync/tasks', { method: 'POST', body });
      toast(task ? '已保存同步任务' : '已创建同步任务');
      // 先用保存接口返回的清单刷新（GET 失败也不至于让用户看不到刚建的任务）
      if (saved && Array.isArray(saved.tasks)) state.syncTasks = saved.tasks;
      state.syncError = '';
      closeModal(null);
      refreshSyncView();
      await loadSync();
      refreshSyncView();
    } catch (err) {
      const hint = err.code === 'OUT_OF_SCOPE' ? '（只能选数据盘/已授权目录）' : '';
      const code = err.code ? ` [${err.code}]` : '';
      toast(`保存失败：${err.message || err}${code}${hint}`, 'error');
    }
  }

  async function previewSyncTask(id) {
    const task = (state.syncTasks || []).find((item) => item.id === id);
    try {
      toast('正在对比差异…');
      const plan = await api(`/api/sync/tasks/${encodeURIComponent(id)}/preview`, { method: 'POST' });
      state.syncPlan = { ...plan, taskName: task ? task.settings.name : '' };
      refreshSyncView();
    } catch (err) {
      toast(`预览失败：${err.message}`, 'error');
    }
  }

  async function runSyncTask(id) {
    try {
      await api(`/api/sync/tasks/${encodeURIComponent(id)}/run`, { method: 'POST', body: { dryRun: false } });
      toast('已开始同步');
      await loadSync();
      refreshSyncView();
      startSyncPolling();
    } catch (err) {
      toast(`启动失败：${err.message}`, 'error');
    }
  }

  async function pauseSyncTask(id) {
    try {
      const res = await api(`/api/sync/tasks/${encodeURIComponent(id)}/pause`, { method: 'POST' });
      if (res && res.task) {
        const list = state.syncTasks || [];
        state.syncTasks = list.map((item) => (item.id === id ? res.task : item));
      }
      toast('已暂停，已同步的文件不会重做');
      refreshSyncView();
      await loadSync();
      refreshSyncView();
    } catch (err) {
      toast(`暂停失败：${err.message}`, 'error');
    }
  }

  async function resumeSyncTask(id) {
    try {
      const res = await api(`/api/sync/tasks/${encodeURIComponent(id)}/resume`, { method: 'POST' });
      if (res && res.task) {
        const list = state.syncTasks || [];
        state.syncTasks = list.map((item) => (item.id === id ? res.task : item));
      }
      toast('已继续同步');
      refreshSyncView();
      startSyncPolling();
      await loadSync();
      refreshSyncView();
    } catch (err) {
      toast(`继续失败：${err.message}`, 'error');
    }
  }

  async function cancelSyncTask(id) {
    try {
      await api(`/api/sync/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
      toast('已请求取消');
      await loadSync();
      refreshSyncView();
    } catch (err) {
      toast(`取消失败：${err.message}`, 'error');
    }
  }

  async function removeSyncTask(id) {
    const ok = await confirmDialog('删除同步任务', '只删除任务和同步记录，不会删除本地或网盘上的文件。继续吗？');
    if (!ok) return;
    try {
      await api(`/api/sync/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' });
      toast('已删除任务');
      await loadSync();
      refreshSyncView();
    } catch (err) {
      toast(`删除失败：${err.message}`, 'error');
    }
  }

  async function pickSyncCloud(startCid = '0') {
    return new Promise((resolve) => {
      const trail = [];
      let current = String(startCid || '0');
      const box = openModal(`
        <header><h2>选择要同步的网盘目录</h2><button class="btn ghost" data-close>✕</button></header>
        <div class="body">
          <div class="dirbar">
            <button class="btn small" id="spUp">上一级</button>
            <span class="dirpath" id="spPath">全部文件</span>
          </div>
          <div class="dirlist" id="spList"><div class="empty">加载中…</div></div>
        </div>
        <div class="row" style="justify-content:flex-end;gap:8px;margin-top:6px">
          <button class="btn" data-close>取消</button>
          <button class="btn primary" id="spOk">同步这个目录</button>
        </div>
      `);
      modalResolve = resolve;

      const paintTrail = () => {
        $('#spPath', box).textContent = trail.length ? trail.map((item) => item.name).join(' / ') : '全部文件';
        $('#spUp', box).disabled = trail.length === 0;
      };

      const load = async (cid) => {
        try {
          const page = await api(`/api/index/tree?cid=${encodeURIComponent(cid)}&limit=500`);
          current = cid;
          const dirs = (page.files || []).filter((file) => file.isDir);
          const list = $('#spList', box);
          list.innerHTML = dirs.length
            ? dirs.map((dir) => `<button class="dir-row" data-cid="${esc(dir.id)}">${esc(dir.name)}</button>`).join('')
            : '<div class="empty">这个目录下没有子目录。</div>';
          paintTrail();
        } catch (err) {
          $('#spList', box).innerHTML = `<div class="empty">${esc(err.message)}</div>`;
        }
      };

      $('#spList', box).addEventListener('click', (event) => {
        const row = event.target.closest('[data-cid]');
        if (!row) return;
        trail.push({ id: current, name: row.textContent });
        load(row.dataset.cid);
      });
      $('#spUp', box).addEventListener('click', () => {
        const parent = trail.pop();
        load(parent ? parent.id : '0');
      });
      $('#spOk', box).addEventListener('click', () => {
        const path = trail.length ? trail.map((item) => item.name).join('/') : '全部文件';
        closeModal({ cid: current, path });
      });
      load(current);
    });
  }

  // 同步页的按钮用文档级委托：任务表每次轮询都会重绘，绑在行上会丢。
  document.addEventListener('click', (event) => {
    const openNew = event.target.closest('#syncNew');
    if (openNew) {
      openSyncEditor(null);
      return;
    }
    const preview = event.target.closest('[data-sync-preview]');
    if (preview) {
      previewSyncTask(preview.dataset.syncPreview);
      return;
    }
    const run = event.target.closest('[data-sync-run]');
    if (run) {
      runSyncTask(run.dataset.syncRun);
      return;
    }
    const pause = event.target.closest('[data-sync-pause]');
    if (pause) {
      pauseSyncTask(pause.dataset.syncPause);
      return;
    }
    const resume = event.target.closest('[data-sync-resume]');
    if (resume) {
      resumeSyncTask(resume.dataset.syncResume);
      return;
    }
    const cancel = event.target.closest('[data-sync-cancel]');
    if (cancel) {
      cancelSyncTask(cancel.dataset.syncCancel);
      return;
    }
    const edit = event.target.closest('[data-sync-edit]');
    if (edit) {
      const task = (state.syncTasks || []).find((item) => item.id === edit.dataset.syncEdit);
      if (task) openSyncEditor(task);
      return;
    }
    const remove = event.target.closest('[data-sync-remove]');
    if (remove) {
      removeSyncTask(remove.dataset.syncRemove);
    }
  });

  function render() {
    renderCrumbs();
    renderToolbar();
    if (state.view === 'home') renderHome();
    else if (state.view === 'files') renderFiles();
    else if (state.view === 'offline') renderOffline();
    else if (state.view === 'downloads') renderDownloads();
    else if (state.view === 'share') renderShare();
    else if (state.view === 'junk') renderJunk();
    else if (state.view === 'playback') renderPlayback();
    else if (state.view === 'play302') renderPlay302();
    else if (state.view === 'sync') renderSync();
    else if (state.view === 'settings') renderSettings();
    $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === state.view));
  }

  // --------------------------------------------------------------- download

  /**
   * 下载前确定目标目录：
   * 之前选过就直接沿用（省得每次弹系统选择器），没选过才弹。
   * 沿用的目录如果已经失去授权（换账号、在系统里撤销），后端会回 403，
   * 调用方再弹一次选择器重新授权即可。
   */
  async function pickDirForDownload(fallback) {
    const remembered = savedDownloadDir();
    if (remembered) return remembered;
    return pickDownloadDir(fallback || (state.downloadStatus || {}).dir || '');
  }

  function isScopeError(err) {
    return Boolean(err) && (err.status === 403 || err.code === 'OUT_OF_SCOPE' || err.code === 'NOT_AUTHORIZED');
  }

  /** 把一个或多个目标（文件或文件夹）交给后端下载队列，dir 由调用方先选好。 */
  async function postNasDownload(target, dir, options = {}) {
    return api('/api/nas/download', {
      method: 'POST',
      body: {
        id: target.pickCode ? '' : String(target.id || ''),
        pickCode: target.pickCode || '',
        name: target.name,
        size: target.size,
        dir,
        // 批量下载时按网盘原结构落盘，单个文件保持「直接放到选择的目录」。
        cwd: String(state.cid || '0'),
        keepPath: Boolean(options.keepPath),
      },
    });
  }

  /**
   * 下载到 NAS：把文件交给后端的下载队列落盘（带进度、可断点续传），
   * 浏览器不再参与传输 —— 程序跑在 NAS 上，文件就该落在 NAS 里。
   */
  async function nasDownload(file) {
    if (!file) return;
    if (file.isDir) {
      // 文件夹：交给批量下载，由后端展开成里面的文件。
      return downloadMany([downloadTarget(file)].filter(Boolean));
    }
    if (!file.pickCode && (!file.id || file.id === '0')) {
      return toast('这个条目缺少文件 id，刷新目录后重试', 'error');
    }
    let dir = await pickDirForDownload((state.downloadStatus || {}).dir || '');
    if (dir === null) return;
    try {
      try {
        await postNasDownload(file, dir);
      } catch (err) {
        if (!isScopeError(err)) throw err;
        // 记住的目录没有授权了：让别人重新选一次，再重试。
        const again = await pickDownloadDir(dir);
        if (again === null) return;
        dir = again;
        await postNasDownload(file, dir);
      }
      toast(`已加入 NAS 下载：${file.name}`, 'ok');
      state.view = 'downloads';
      render();
      loadDownloads();
      startDownloadPolling();
    } catch (err) {
      handleError(err);
    }
  }

  function downloadTarget(file) {
    // 文件夹也能下载：后端会把里面的文件展开成任务，目录结构照原样建在 NAS 上。
    if (!file) return null;
    if (!file.id || String(file.id) === '0') return null;
    if (file.isDir) return { id: String(file.id), name: file.name, size: 0, isDir: true };
    if (file.pickCode) return { pickCode: file.pickCode, name: file.name, size: file.size };
    return { id: String(file.id), name: file.name, size: file.size };
  }

  async function downloadMany(targets) {
    const seen = new Set();
    const list = [];
    for (const target of targets || []) {
      if (!target) continue;
      const key = target.pickCode ? `p:${target.pickCode}` : `i:${target.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(target);
    }
    if (!list.length) return toast('没有可下载的文件', 'error');
    const folderCount = list.filter((t) => t.isDir).length;
    if (!folderCount && list.length > 20) return toast('一次最多 20 个文件，请分批操作', 'error');
    let dir = await pickDirForDownload((state.downloadStatus || {}).dir || '');
    if (dir === null) return;
    let ok = 0;
    let files = 0;
    let truncated = false;
    for (const target of list) {
      try {
        const result = await postNasDownload(target, dir, { keepPath: true });
        ok += 1;
        files += Number(result && result.added) || (target.isDir ? 0 : 1);
        truncated = truncated || Boolean(result && result.truncated);
      } catch (err) {
        if (isScopeError(err) && ok === 0) {
          // 记住的目录失效：重新选一次，后面的文件都用新目录。
          const again = await pickDownloadDir(dir);
          if (again === null) return;
          dir = again;
          try {
            const result = await postNasDownload(target, dir, { keepPath: true });
            ok += 1;
            files += Number(result && result.added) || (target.isDir ? 0 : 1);
            truncated = truncated || Boolean(result && result.truncated);
            continue;
          } catch (retryErr) {
            handleError(retryErr);
            break;
          }
        }
        handleError(err);
        break;
      }
    }
    if (!ok) return;
    toast(files > 1 ? `已加入 ${files} 个下载任务` : '已加入 NAS 下载', 'ok');
    if (truncated) toast('文件夹太大，只加入了前 500 个文件，建议进入子目录分批下载', 'error');
    state.view = 'downloads';
    render();
    loadDownloads();
    startDownloadPolling();
  }

  // ---------------------------------------------------------------- actions

  function selectedIds() {
    return Array.from(state.selection);
  }

  async function removeSelected() {
    const ids = selectedIds();
    if (!ids.length) return;
    if (!(await confirmDialog('删除文件', `确定把选中的 ${ids.length} 个文件移到回收站吗？`))) return;
    try {
      await api('/api/remove', { method: 'POST', body: { ids } });
      toast('已移到回收站', 'ok');
      refreshCurrent();
    } catch (err) {
      handleError(err);
    }
  }

  async function renameSelected() {
    const ids = selectedIds();
    if (ids.length !== 1) return toast('请选择单个文件重命名', 'error');
    const file = currentFiles().find((f) => f.id === ids[0]);
    const name = await askText({ title: '重命名', label: '新名称', value: file ? file.name : '', confirmText: '保存' });
    if (name === null) return;
    if (!name.trim()) return toast('名称不能为空', 'error');
    try {
      await api('/api/rename', { method: 'POST', body: { id: ids[0], name: name.trim() } });
      toast('已重命名', 'ok');
      refreshCurrent();
    } catch (err) {
      handleError(err);
    }
  }

  async function moveSelected(isCopy) {
    const ids = selectedIds();
    if (!ids.length) return;
    const pid = await askText({
      title: isCopy ? '复制到' : '移动到',
      label: '目标文件夹 ID（0 = 根目录）',
      value: '0',
      confirmText: isCopy ? '复制' : '移动',
    });
    if (pid === null) return;
    const target = pid.trim();
    if (!/^\d+$/.test(target)) return toast('目标文件夹 ID 必须是数字', 'error');
    try {
      await api(isCopy ? '/api/copy' : '/api/move', { method: 'POST', body: { ids, pid: target } });
      toast(isCopy ? '已复制' : '已移动', 'ok');
      if (!isCopy) refreshCurrent();
    } catch (err) {
      handleError(err);
    }
  }

  async function starSelected() {
    const ids = selectedIds();
    if (!ids.length) return;
    try {
      for (const id of ids.slice(0, 20)) {
        await api('/api/star', { method: 'POST', body: { id, star: true } });
      }
      toast('已加星标', 'ok');
      refreshCurrent();
    } catch (err) {
      handleError(err);
    }
  }

  async function showInfo() {
    const ids = selectedIds();
    const files = currentFiles().filter((f) => ids.includes(f.id));
    if (!files.length) return;
    const rows = files
      .map((f) => `
        <tr><td>${esc(f.name)}</td><td class="small muted">${fmtSize(f.size)}</td><td class="small muted">${f.pickCode ? 'pickcode ' + esc(f.pickCode) : '文件夹'}</td></tr>`)
      .join('');
    const box = openModal(`
      <header><h2>文件详情</h2><button class="btn ghost" data-close>✕</button></header>
      <div class="body"><table class="file-table"><tbody>${rows}</tbody></table></div>
      <footer><button class="btn" data-close>关闭</button></footer>`);
    $$('[data-close]', box).forEach((b) => b.addEventListener('click', () => closeModal()));
  }

  async function mkdir() {
    const name = await askText({ title: '新建文件夹', label: '文件夹名称', confirmText: '创建' });
    if (name === null) return;
    if (!name.trim()) return toast('名称不能为空', 'error');
    try {
      await api('/api/mkdir', { method: 'POST', body: { pid: state.cid, name: name.trim() } });
      toast('已创建', 'ok');
      refreshCurrent();
    } catch (err) {
      handleError(err);
    }
  }

  // ---------------------------------------------------------------- upload

  const UPLOAD_CONCURRENCY = 2;
  const uploadQueue = [];
  let uploadRunning = 0;
  let uploadRefreshTimer = null;

  function enqueueUpload(file, dirId) {
    uploadQueue.push({ file, dirId });
    pumpUploads();
  }

  function pumpUploads() {
    while (uploadRunning < UPLOAD_CONCURRENCY && uploadQueue.length) {
      const job = uploadQueue.shift();
      uploadRunning++;
      uploadSingle(job.file, job.dirId)
        .catch(() => {})
        .finally(() => {
          uploadRunning--;
          pumpUploads();
          if (!uploadRunning && !uploadQueue.length) scheduleUploadRefresh();
        });
    }
    updateUploadBadge();
  }

  function updateUploadBadge() {
    const waiting = uploadQueue.length + uploadRunning;
    const el = $('#uploadBadge');
    if (!el) return;
    el.textContent = waiting ? `上传中 ${uploadRunning} · 排队 ${uploadQueue.length}` : '';
    el.hidden = waiting === 0;
  }

  function scheduleUploadRefresh() {
    if (uploadRefreshTimer) clearTimeout(uploadRefreshTimer);
    uploadRefreshTimer = setTimeout(() => {
      uploadRefreshTimer = null;
      if (state.view === 'files') refreshCurrent();
    }, 600);
  }

  function uploadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const dirId = state.cid;
    toast(`已加入上传队列：${files.length} 个文件`);
    for (const file of files) enqueueUpload(file, dirId);
  }

  function uploadSingle(file, dirId) {
    return new Promise((resolve) => {
      const item = document.createElement('div');
      item.className = 'upload-item';
      item.innerHTML = `
        <div class="row"><span class="name">${esc(file.name)}</span><span class="pct">0%</span></div>
        <div class="progress"><span style="width:0%"></span></div>`;
      $('#uploads').appendChild(item);
      const bar = $('.progress span', item);
      const pct = $('.pct', item);
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        item.remove();
        updateUploadBadge();
        resolve();
      };

      const xhr = new XMLHttpRequest();
      xhr.open('PUT', `${ROOT}api/upload?name=${enc(file.name)}&dirId=${enc(dirId)}`);
      xhr.setRequestHeader('X-Requested-With', '115drive');
      xhr.upload.onprogress = (e) => {
        if (!e.lengthComputable) return;
        const p = Math.round((e.loaded / e.total) * 100);
        bar.style.width = `${p}%`;
        pct.textContent = `${p}%`;
      };
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
        if (xhr.status >= 200 && xhr.status < 300 && !data.error) {
          bar.style.width = '100%';
          pct.textContent = data.rapid ? '秒传' : '完成';
          toast(`${file.name} 上传完成${data.rapid ? '（秒传）' : ''}`, 'ok');
          setTimeout(finish, 600);
          return;
        }
        pct.textContent = '失败';
        if (data.needLogin) showLogin();
        else toast(`${file.name} 上传失败：${data.error || `HTTP ${xhr.status}`}`, 'error');
        finish();
      };
      xhr.onerror = () => {
        pct.textContent = '失败';
        toast(`${file.name} 上传失败（网络错误）`, 'error');
        finish();
      };
      xhr.onabort = () => {
        pct.textContent = '已取消';
        finish();
      };
      xhr.ontimeout = () => {
        pct.textContent = '超时';
        toast(`${file.name} 上传超时`, 'error');
        finish();
      };
      xhr.send(file);
    });
  }

  // ------------------------------------------------------------------ shell

  function bindShell() {
    // 缓存目录只有「数据位置」卡片一个入口（#strgCachePick），这里统一委派。
    document.addEventListener('click', (event) => {
      const btn = event.target.closest('#strgCachePick');
      if (!btn) return;
      event.preventDefault();
      pickCacheDir();
    });
    if (state.shellBound) return; // 重新登录会再次 boot()，这里必须幂等
    state.shellBound = true;


    $('#nav').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-view]');
      if (!btn) return;
      gotoView(btn.dataset.view);
    });

    // 页面内的“去 302 播放 / 去 STRM 媒体库”入口，不整页刷新。
    $('#content').addEventListener('click', (e) => {
      const go = e.target.closest('[data-go]');
      if (!go) return;
      e.preventDefault();
      gotoView(go.dataset.go);
    });

    // 首页卡片上的快捷入口
    $('#content').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-home]');
      if (!btn) return;
      const action = btn.dataset.home;
      if (action === 'upload') {
        gotoView('files');
        setTimeout(() => $('#filePicker').click(), 60);
        return;
      }
      if (action === 'index') {
        gotoView('settings');
        setTimeout(() => {
          const card = $('#indexBuild');
          if (card && card.scrollIntoView) card.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }, 60);
        return;
      }
      gotoView(action);
    });

    $('#crumbs').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-cid]');
      if (btn) loadFiles(btn.dataset.cid);
      if (e.target.closest('[data-root]')) loadFiles('0');
    });

    $('#toolbar').addEventListener('click', (e) => {
      const action = e.target.closest('[data-action]');
      if (!action) return;
      const name = action.dataset.action;
      if (name === 'upload') $('#filePicker').click();
      else if (name === 'mkdir') mkdir();
      else if (name === 'refresh') refreshCurrent();
      else if (name === 'verify') verifyDir();
      else if (name === 'remove') removeSelected();
      else if (name === 'rename') renameSelected();
      else if (name === 'move') moveSelected(false);
      else if (name === 'copy') moveSelected(true);
      else if (name === 'star') starSelected();
      else if (name === 'info') showInfo();
      else if (name === 'download') {
        const ids = new Set(selectedIds());
        // 勾选的文件夹同样可以下载：后端会把它展开成里面的文件。
        const targets = currentFiles()
          .filter((f) => ids.has(f.id))
          .map(downloadTarget)
          .filter(Boolean);
        if (!targets.length) return toast('请先勾选要下载的文件或文件夹', 'error');
        downloadMany(targets);
      }
    });

    $('#content').addEventListener('click', (e) => {
      const sortCell = e.target.closest('th[data-sort]');
      if (sortCell) {
        const key = sortCell.dataset.sort;
        // 点同一列翻转方向；换列时名称默认升序、大小/时间默认降序（符合直觉）。
        state.asc = state.order === key ? !state.asc : key === 'file_name';
        state.order = key;
        state.selection.clear();
        if (state.search) doSearch(state.search);
        else loadFiles(state.cid);
        return;
      }
      if (e.target.closest('[data-more]')) {
        loadMore();
        return;
      }
      const row = e.target.closest('tr[data-id]');
      if (e.target.matches('[data-select]')) {
        const id = row.dataset.id;
        if (e.target.checked) state.selection.add(id);
        else state.selection.delete(id);
        row.classList.toggle('selected', e.target.checked);
        syncSelectAll();
        renderToolbar();
        return;
      }
      if (e.target.id === 'selectAll') {
        const checked = e.target.checked;
        state.selection.clear();
        if (checked) currentFiles().forEach((f) => state.selection.add(f.id));
        $$('#content tbody tr[data-id]').forEach((tr) => {
          tr.classList.toggle('selected', checked);
          const box = $('[data-select]', tr);
          if (box) box.checked = checked;
        });
        syncSelectAll();
        renderToolbar();
        return;
      }
      if (e.target.matches('[data-open]') && row) {
        const file = currentFiles().find((f) => f.id === row.dataset.id);
        if (file && file.isDir) loadFiles(file.id);
        return;
      }
      // 点名称区域：文件夹进入，文件不做任何事（文件只能点行尾下载按钮）。
      if (e.target.closest('td.name') && row) {
        const file = currentFiles().find((f) => f.id === row.dataset.id);
        if (file && file.isDir) loadFiles(file.id);
        return;
      }
      if (e.target.matches('[data-nas]')) {
        const file = currentFiles().find((f) => f.id === row.dataset.id);
        nasDownload(file);
        return;
      }
      if (e.target.matches('[data-dl-diag]')) {
        const pickCode = e.target.dataset.dlDiag;
        api(`/api/debug/download/${enc(pickCode)}`)
          .then((r) => {
            const lines = [
              `换链：${r.linkOk ? '成功（' + r.via + '）' : '失败'}`,
              r.linkError ? `换链错误：${r.linkError}` : '',
              r.appLinkError ? `备用接口：${r.appLinkError}` : '',
              r.host ? `直链域名：${r.host}` : '',
              r.status ? `CDN 响应：HTTP ${r.status}` : '',
              r.error ? `网络错误：${r.error}` : '',
              r.headers && r.headers['content-type'] ? `类型：${r.headers['content-type']}` : '',
              r.snippet ? `正文：${r.snippet.slice(0, 160)}` : '',
            ].filter(Boolean);
            openModal({
              title: '下载诊断',
              body: `<pre class="small" style="white-space:pre-wrap;word-break:break-all">${esc(lines.join('\n'))}</pre>`,
              actions: [{ label: '知道了', primary: true, value: true }],
            });
          })
          .catch(handleError);
        return;
      }
      if (e.target.closest('[data-dl-tab]')) {
        const tab = e.target.closest('[data-dl-tab]').dataset.dlTab;
        if (DL_GROUPS[tab]) {
          state.dlFilter = tab;
          renderDownloads();
        }
        return;
      }
      if (e.target.matches('[data-dl-cancel]')) {
        const id = e.target.dataset.dlCancel;
        api(`/api/nas/downloads/${enc(id)}/cancel`, { method: 'POST' })
          .then(() => { toast('已取消', 'ok'); loadDownloads(); })
          .catch(handleError);
        return;
      }
      if (e.target.matches('[data-dl-retry]')) {
        const id = e.target.dataset.dlRetry;
        api(`/api/nas/downloads/${enc(id)}/retry`, { method: 'POST' })
          .then(() => { toast('已继续下载', 'ok'); loadDownloads(); })
          .catch(handleError);
        return;
      }
      if (e.target.matches('[data-dl-relogin]')) {
        toast('请退出登录后重新扫码 / 粘贴 Cookie，之前中断的任务会自动续传', 'info');
        showLogin();
        return;
      }
      if (e.target.matches('[data-dl-transfer]')) {
        const id = e.target.dataset.dlTransfer;
        e.target.disabled = true;
        api('/api/accounts/transfer', { method: 'POST', body: { taskId: id } })
          .then((data) => {
            toast('已提交秒传：辅助账号建好记录后会用辅助账号接着下（已下载的部分续传）', 'ok');
            if (data && data.transfer) state.transfers = data.transfer;
            loadDownloads();
            // 转存失败以前只写在批次里，界面上看不出来；这里盯 25 秒，把结果显示出来。
            watchTransfer(id);
          })
          .catch((err) => {
            e.target.disabled = false;
            toast(err.message, 'err');
          });
        return;
      }
      if (e.target.matches('[data-dl-remove]')) {
        const id = e.target.dataset.dlRemove;
        api(`/api/nas/downloads/${enc(id)}`, { method: 'DELETE' })
          .then(() => { toast('已删除任务', 'ok'); loadDownloads(); })
          .catch(handleError);
        return;
      }
      if (e.target.matches('[data-dl-dir]')) {
        pickDownloadDir((state.downloadStatus || {}).dir || '').then((dir) => {
          if (dir === null) return;
          api('/api/nas/settings', { method: 'POST', body: { dir } })
            .then(() => { toast('保存目录已更新', 'ok'); loadDownloads(); })
            .catch(handleError);
        });
        return;
      }
      if (e.target.matches('[data-dl-sweep]')) {
        api('/api/nas/downloads/reconcile', { method: 'POST' })
          .then((data) => {
            const moved = Number(data.moved) || 0;
            const failed = Number(data.failed) || 0;
            toast(
              moved || failed ? `已整理 ${moved} 个文件${failed ? `，${failed} 个失败（详见日志）` : ''}` : '缓存目录里没有需要整理的文件',
              moved || failed ? 'ok' : 'info',
            );
            loadDownloads();
          })
          .catch(handleError);
        return;
      }
      if (e.target.matches('[data-dl-clear]')) {
        api('/api/nas/downloads/clear', { method: 'POST' })
          .then((data) => { toast(`已清理 ${data.removed || 0} 个任务`, 'ok'); loadDownloads(); })
          .catch(handleError);
        return;
      }
      if (e.target.matches('[data-offline-del]')) {
        const hash = e.target.dataset.offlineDel;
        api('/api/offline/delete', { method: 'POST', body: { hashes: [hash] } })
          .then(() => { toast('已删除', 'ok'); loadOffline(); })
          .catch(handleError);
      }
    });

    $('#filePicker').addEventListener('change', (e) => {
      uploadFiles(e.target.files);
      e.target.value = '';
    });

    // 双击：只用于进入文件夹；文件不响应双击（避免误触下载，文件用行尾按钮）。
    $('#content').addEventListener('dblclick', (e) => {
      if (e.target.closest('input,button,[data-select]')) return;
      const row = e.target.closest('tr[data-id]');
      if (!row) return;
      const file = currentFiles().find((f) => f.id === row.dataset.id);
      if (file && file.isDir) loadFiles(file.id);
    });

    const doSearchInput = () => doSearch($('#searchInput').value.trim());
    $('#searchBtn').addEventListener('click', doSearchInput);
    $('#searchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearchInput(); });
    $('#refreshBtn').addEventListener('click', refreshView);

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const mask = $('#modalMask');
      if (!mask || !mask.classList.contains('open')) return;
      // 在输入框里按 Esc 不关闭对话框，避免误丢输入
      if (e.target && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
      closeModal();
    });
    $('#modalMask').addEventListener('click', (e) => {
      if (e.target.id === 'modalMask') closeModal();
    });

    // drag & drop upload
    const content = $('#content');
    content.addEventListener('dragover', (e) => { e.preventDefault(); });
    content.addEventListener('drop', (e) => {
      e.preventDefault();
      if (state.view !== 'files') return;
      if (e.dataTransfer && e.dataTransfer.files) uploadFiles(e.dataTransfer.files);
    });
  }

  bindLogin();
  boot();
})();
