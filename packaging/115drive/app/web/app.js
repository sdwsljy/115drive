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
  // Aurora 线性图标：index.html 引入 icons.js 注入 SVG sprite，这里只负责引用。
  const ico = (name, cls) => `<svg class="ic${cls ? ` ${cls}` : ''}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;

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
    theme: 'light',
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
    overviewLoading: false,
    overviewError: '',
    overviewSeq: 0,
    overviewAbort: null,
    strm: null,
    mediaProxy: null,
    sync: null,
    syncCid: '0',
    syncPlan: null,
    syncPoll: null,
    strmTimer: null,
    // 2.5.0 回收站页面状态。安全密钥只存在于弹窗的密码输入框里，绝不写入 state / localStorage。
    recycle: {
      loaded: false,
      loading: false,
      loadingMore: false,
      error: '',
      moreError: '',
      items: [],
      total: 0,
      hasMore: false,
      limit: 50,
      token: 0,
      selected: new Set(),
      query: '',
      type: 'all',
      security: null,
      securityLoading: false,
      securityError: '',
      busy: false,
    },
    // 2.5.0 STRM 生成范围草稿：轮询刷新状态时不覆盖用户尚未保存的修改。
    strmScope: {
      dirty: false,
      scope: 'all',
      cids: [],
      folders: [],
    },
    recycleBound: false,
    // 2.4.0 影视整理：页面状态（表单草稿不随轮询重绘；服务端数据在 org.settings/strategy/plan）
    organize: {
      loaded: false,
      loading: false,
      error: '',
      pollError: '',
      status: null,
      settings: null,
      strategy: null,
      strategyError: '',
      strategyYaml: '',
      strategyDirty: false,
      strategyResult: null,
      strategyBusy: false,
      strategySourceOpen: false,
      tab: 'settings',
      plan: null,
      planJobId: '',
      planSig: '',
      planState: '',
      planStale: false,
      planStaleReason: '',
      selected: new Set(),
      selectionTouched: false,
      sourceDraft: [],
      targetDraft: { cid: '0', name: '网盘根目录', path: '/' },
      tmdbMeta: { tmdbKeyConfigured: false, tmdbKeyMasked: '', tmdbProxyConfigured: false, tmdbProxy: '' },
      clearTmdbKey: false,
      clearTmdbProxy: false,
      tmdbTest: null,
      editingId: '',
      history: { loaded: false, loading: false, error: '', items: [], detailId: '', detail: null, detailLoading: false, detailError: '' },
      pick: null,
      pollTimer: null,
      pollToken: 0,
      pollBusy: false,
      cooldownUntil: 0,
      refreshSources: false,
      saveBusy: false,
      settingsError: '',
      settingsNotice: '',
      busyHint: '',
      scanRequestedAt: 0,
    },
  };

  // ---------------------------------------------------------------- helpers

  async function api(path, opts = {}) {
    const timeoutMs = Number(opts.timeoutMs) || 0;
    const externalSignal = opts.signal || null;
    const controller = timeoutMs > 0 || externalSignal ? new AbortController() : null;
    const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const onExternalAbort = () => { if (controller && !controller.signal.aborted) controller.abort(); };
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    try {
      const res = await fetch(ROOT + path.replace(/^\//, ''), {
        method: opts.method || 'GET',
        headers: {
          'X-Requested-With': '115drive',
          ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        cache: 'no-store',
        signal: controller ? controller.signal : undefined,
      });
      const ct = res.headers.get('content-type') || '';
      const data = ct.includes('json') ? await res.json().catch(() => ({})) : await res.text();
      if (!res.ok || (data && data.error)) {
        const raw = data && typeof data === 'object' ? data : {};
        // 优先 message（/api/organize 等新接口：{ error: code, message, details }）；旧接口可能只有 error 文本
        const err = new Error(raw.message || raw.error || `HTTP ${res.status}`);
        err.status = res.status;
        err.code = raw.code || raw.error;
        err.details = raw.details;
        err.data = raw;
        err.needLogin = Boolean(raw.needLogin);
        err.needKey = Boolean(raw.needKey);
        throw err;
      }
      return data;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        if (externalSignal && externalSignal.aborted) {
          const abortedErr = new Error('请求已取消');
          abortedErr.code = 'ABORTED';
          abortedErr.aborted = true;
          abortedErr.timeout = false;
          throw abortedErr;
        }
        const timeoutErr = new Error('请求超时');
        timeoutErr.code = 'TIMEOUT';
        timeoutErr.timeout = true;
        throw timeoutErr;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    }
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
  // 弹窗关闭后的清理回调（影视整理的目录选择器/行内修正表单用来清状态并刷新预览）。
  let modalOnClose = null;

  function openModal(html) {
    modalOnClose = null;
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
    // 回收站密钥弹窗提交中禁止关闭：请求返回后依赖 rbKeyCtx 复位 rb.busy，
    // 中途关闭会把 ctx 清空，返回时直接 return 导致页面按钮永久锁死（review P1-1）。
    if (rbKeyCtx && rbKeyCtx.busy) return;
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
    const onClose = modalOnClose;
    modalOnClose = null;
    if (fn) fn(result === undefined ? null : result);
    if (onClose) {
      try { onClose(result === undefined ? null : result); } catch (err) { /* 清理失败不影响关闭 */ }
    }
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
    stopOverviewTimer();
    if (state.overviewAbort) {
      try { state.overviewAbort.abort(); } catch (err) { /* 忽略 */ }
      state.overviewAbort = null;
    }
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

  // ----------------------------------------------------------------- theme

  function applyTheme(theme) {
    state.theme = theme === 'dark' ? 'dark' : 'light';
    try { localStorage.setItem('drive_theme', state.theme); } catch (err) { /* 无痕模式忽略 */ }
    document.documentElement.dataset.theme = state.theme;
    updateThemeBtn();
  }

  function updateThemeBtn() {
    const btn = $('#themeBtn');
    if (!btn) return;
    btn.innerHTML = ico(state.theme === 'dark' ? 'sun' : 'moon');
    btn.title = state.theme === 'dark' ? '切换到浅色主题' : '切换到深色主题';
  }

  function toggleTheme() {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  }

  function updateSidebarChrome() {
    const user = state.user || {};
    const space = state.space || null;
    const name = user.userName || '115 用户';
    const label = $('#userLabel');
    if (label) label.textContent = user.userName || (state.loggedIn ? '已登录' : '未登录');
    const avatar = $('#sideAvatar');
    if (avatar) avatar.textContent = String(name).trim().slice(0, 1).toUpperCase() || '11';
    const uid = $('#sideUserUid');
    if (uid) uid.textContent = user.userId ? `UID ${user.userId}` : 'UID —';
    const vip = $('#sideVip');
    if (vip) {
      const level = Number(user.vip) || 0;
      vip.hidden = !(level > 0);
      vip.textContent = level > 1 ? `VIP ${level}` : 'VIP';
    }
    const pctEl = $('#sideStoragePct');
    const barEl = $('#sideStorageBar');
    const textEl = $('#sideStorageText');
    const remainEl = $('#sideStorageRemain');
    if (space) {
      const pct = space.total ? Math.min(100, Math.round((space.used / space.total) * 100)) : 0;
      if (pctEl) pctEl.textContent = `${pct}%`;
      if (barEl) barEl.style.width = `${pct}%`;
      if (textEl) textEl.textContent = `${space.usedText || fmtSize(space.used)} / ${space.totalText || fmtSize(space.total)}`;
      if (remainEl) remainEl.textContent = `剩余 ${space.remainText || fmtSize(space.remain)}`;
    }
    const ver = $('#topVer');
    if (ver && state.version) ver.textContent = `v${state.version}`;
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
      updateSidebarChrome();
      state.theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
      updateThemeBtn();
      bindShell();
      // 概览数据依赖 115 接口，可能较慢或被限流；不能阻塞首页/文件页的首屏渲染。
      // 默认进入首页；?view=... 仍作为显式深链保留。
      loadAbout();
      // 实时文件列表 + 当前目录自动核对：登录后就开始，切到别的页面会自动暂停。
      startFileEvents();
      startIndexWatch();
      loadWatchSetting();
      // 支持 ?view=files|downloads|offline|share|settings 直接落到对应页面
      const wantedDl = new URLSearchParams(location.search).get('dl');
      if (wantedDl && DL_GROUPS[wantedDl]) state.dlFilter = wantedDl;
      const wanted = new URLSearchParams(location.search).get('view');
      const views = ['home', 'files', 'offline', 'downloads', 'junk', 'recycle', 'playback', 'play302', 'sync', 'share', 'settings', 'organize'];
      if (wanted && views.includes(wanted)) {
        gotoView(wanted);
        // ?view=sync&new=1 直接打开新建任务弹窗（也方便截图/给用户发链接）
        if (new URLSearchParams(location.search).get('new') === '1') setTimeout(() => openSyncEditor(null), 300);
        // gotoView('home') 内部已触发 loadOverview，其它深链页面在后台加载概览即可。
        if (wanted !== 'home') loadOverview();
      } else {
        state.view = 'home';
        render();
        loadOverview();
        startOverviewTimer();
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
    const strm = state.strm || null;
    let overviewNotice = '';
    if (state.overviewLoading) {
      overviewNotice = '<div class="banner info">正在加载概览数据… 文件浏览与其他页面不受影响。</div>';
    } else if (state.overviewError) {
      overviewNotice = `<div class="banner warn">概览${esc(state.overviewError)}，其他功能不受影响，稍后会自动重试。<button class="btn small" id="overviewRetry" type="button" style="margin-left:8px">重试</button></div>`;
    } else if (data && Array.isArray(data.degraded) && data.degraded.length) {
      const names = { user: '账号信息', space: '空间信息', offline: '离线配额' };
      overviewNotice = `<div class="banner warn">部分概览数据暂未获取（${esc(data.degraded.map((key) => names[key] || key).join('、'))}），不影响文件浏览，稍后会自动重试。<button class="btn small" id="overviewRetry" type="button" style="margin-left:8px">重试</button></div>`;
    }

    const used = Number(space && space.used) || 0;
    const total = Number(space && space.total) || 0;
    const spacePct = total ? Math.min(100, Math.round((used / total) * 100)) : 0;
    const quotaUsed = offline ? Number(offline.used) || 0 : 0;
    const quotaTotal = offline ? Number(offline.total) || 0 : 0;
    const quotaRemain = offline ? (offline.remain !== undefined ? Number(offline.remain) || 0 : Math.max(0, quotaTotal - quotaUsed)) : 0;
    const quotaPct = quotaTotal ? Math.min(100, Math.round((quotaUsed / quotaTotal) * 100)) : 0;
    const vipLevel = Number(user.vip) || 0;
    const vipChip = vipLevel > 0 ? `<span class="side-vip">${vipLevel === 1 ? 'VIP' : `VIP ${vipLevel}`}</span>` : '';

    const runningTasks = Number(downloads && downloads.running) || 0;
    const queuedTasks = Number(downloads && downloads.queued) || 0;
    const totalTasks = Number(downloads && downloads.total) || 0;
    const now = new Date();
    const dateText = `${now.getMonth() + 1}月${now.getDate()}日`;
    const remainText = (space && (space.remainText || fmtSize(space.remain))) || '—';
    const usedText = (space && (space.usedText || fmtSize(space.used))) || '—';
    const totalText = (space && (space.totalText || fmtSize(space.total))) || '—';

    const allTasks = Array.isArray(state.downloads) ? state.downloads : [];
    const rank = { running: 0, transferring: 1, queued: 2, interrupted: 3, error: 4, cancelled: 5, done: 6 };
    const queueTasks = [...allTasks]
      .sort((a, b) => (rank[a.status] === undefined ? 9 : rank[a.status]) - (rank[b.status] === undefined ? 9 : rank[b.status]))
      .slice(0, 4);
    const statusText = { running: '下载中', transferring: '转存中', queued: '等待中', done: '已完成', error: '失败', interrupted: '已暂停', cancelled: '已取消' };
    const queueRows = queueTasks.length
      ? queueTasks
          .map((task) => {
            const status = task.status || '';
            const pct = status === 'done' ? 100 : Math.max(0, Math.min(100, Math.round(Number(task.percent) || 0)));
            const name = String(task.name || '未命名任务');
            const quality = /2160p|4K/i.test(name) ? '4K HDR' : /1080p/i.test(name) ? '1080P' : /720p/i.test(name) ? '720P' : '';
            const speedText = status === 'running' ? fmtSpeed(task.speed) : '';
            const metaBits = [`${fmtSize(task.received)} / ${fmtSize(task.total)}`];
            if (speedText) metaBits.push(speedText);
            else if (status === 'queued') metaBits.push('排队中');
            else if (task.error) metaBits.push(String(task.error).slice(0, 40));
            const sideMain = status === 'running' ? `${pct}%` : status === 'done' ? '100%' : status === 'queued' ? '等待中' : statusText[status] || '—';
            const sideSub = status === 'running' ? '下载中' : status === 'done' ? '已完成' : status === 'queued' ? '排队' : task.percent ? `${pct}%` : ' ';
            const iconName = /\.(mp4|mkv|avi|mov|ts|m2ts|rmvb|flv|webm)$/i.test(name) ? 'film' : 'download';
            const tone = status === 'done' ? ' green' : '';
            return `<div class="queue-row">
              <div class="q-ico${tone}">${ico(iconName)}</div>
              <div class="q-main">
                <div class="q-name"><span>${esc(name)}</span>${quality ? `<span class="tag">${esc(quality)}</span>` : ''}</div>
                <div class="q-meta">${esc(metaBits.join(' · '))}</div>
                <div class="q-progress"><span class="${status === 'done' ? 'ok' : ''}" style="width:${pct}%"></span></div>
              </div>
              <div class="q-side"><b>${esc(sideMain)}</b>${esc(sideSub)}</div>
            </div>`;
          })
          .join('')
      : `<div class="queue-empty">还没有下载任务。进入「我的文件」，点文件行尾的下载按钮就会开始下载到 NAS。</div>`;

    const mediaRows = [
      {
        ico: 'film', tone: 'blue', name: 'STRM 媒体库',
        sub: strm && strm.settings && strm.settings.dir ? strm.settings.dir : '尚未生成 STRM',
        num: strm ? fmtCount(strm.total) : '—', unit: '个文件',
      },
      {
        ico: 'play-circle', tone: 'green', name: '302 直链',
        sub: strm && strm.playMode ? `播放模式 ${strm.playMode} · 自动回退` : '302 播放',
        num: strm && strm.playStats ? fmtCount(strm.playStats.redirect) : '—', unit: '次直达',
      },
    ]
      .map(
        (m) => `<div class="media-item">
          <div class="media-ico ${m.tone}">${ico(m.ico)}</div>
          <div class="media-main"><div class="media-name">${esc(m.name)}</div><div class="media-sub">${esc(m.sub)}</div></div>
          <div class="media-right"><b>${esc(m.num)}</b><small>${esc(m.unit)}</small></div>
        </div>`,
      )
      .join('');

    const sampleRows = ((strm && strm.samples) || [])
      .slice(0, 3)
      .map((item) => {
        const rel = String(item.relPath || '');
        const name = rel.split('/').filter(Boolean).pop() || rel;
        const dir = rel.split('/').slice(0, -1).join(' / ');
        return `<div class="media-item">
          <div class="media-ico violet">${ico('film')}</div>
          <div class="media-main"><div class="media-name">${esc(name)}</div><div class="media-sub">${esc(dir || 'STRM 媒体库')}</div></div>
          ${item.url ? `<a class="card-link" href="${esc(item.url)}" target="_blank" rel="noopener">打开 ${ico('arrow-right')}</a>` : ''}
        </div>`;
      })
      .join('');

    const svcItems = [
      ['115 网盘', '已连接', ''],
      ['本地索引', index.ready ? '已就绪' : '未建立', index.ready ? '' : 'warn'],
      ['离线下载', offline && offline.unavailable ? '暂不可用' : offline && offline.consistent ? '配额正常' : '可使用', offline && offline.unavailable ? 'warn' : ''],
      ['STRM 媒体库', strm && strm.total ? '已生成' : '未生成', strm && strm.total ? '' : 'muted'],
    ]
      .map(([k, v, tone]) => `<div class="svc-item"><span>${esc(k)}</span><b class="${tone}">${esc(v)}</b></div>`)
      .join('');

    const quickItems = [
      ['upload', 'upload', 'blue', '上传文件', '上传到当前目录'],
      ['newfolder', 'folder-plus', 'violet', '新建文件夹', '在网盘创建目录'],
      ['offline', 'cloud-download', 'green', '离线下载', '磁力 / ed2k / 链接'],
      ['share', 'share', 'blue', '分享链接', '保存分享内容'],
      ['junk', 'sparkles', 'amber', '垃圾清理', '按规则清理垃圾'],
      ['playback', 'film', 'violet', '媒体库', '扫描生成 STRM'],
    ]
      .map(
        ([action, icon, tone, title, sub]) => `<button class="quick-item" data-home="${action}" type="button">
          <span class="q-ico ${tone}">${ico(icon)}</span>
          <span class="quick-text"><span class="quick-name">${esc(title)}</span><span class="quick-sub">${esc(sub)}</span></span>
        </button>`,
      )
      .join('');

    $('#content').innerHTML = `
      <div class="home">
        ${overviewNotice}
        <div class="home-top">
          <section class="hero">
            <div class="hero-inner">
              <span class="hero-tag">${ico('sparkles', 'xs')} ${esc(dateText)} · ${esc(greeting())}</span>
              <h1>${esc(greeting())}，${esc(user.userName || '115 用户')}</h1>
              <p>今天有 ${runningTasks} 个任务在下载、${queuedTasks} 个排队；${index.ready ? `本地索引 ${fmtCount(index.total)} 项已就绪` : '本地索引尚未建立'}${strm && strm.total ? `，媒体库已生成 ${fmtCount(strm.total)} 个 STRM` : ''}。</p>
              <div class="hero-actions">
                <button class="btn primary" data-home="upload" type="button">${ico('upload', 'sm')} 上传文件</button>
                <button class="btn hero-ghost" data-home="files" type="button">${ico('folder', 'sm')} 浏览我的文件</button>
              </div>
              <div class="hero-chips">
                <span><i></i>115 网盘 已连接</span>
                <span><i style="background:${index.ready ? '#E5E5E5' : '#8D8D8D'}"></i>本地索引 ${index.ready ? '已就绪' : '未建立'}</span>
                <span><i></i>剩余 ${esc(remainText)} 可用</span>
              </div>
            </div>
          </section>

          <section class="card store-card">
            <div class="store-head"><b>存储空间</b><button class="card-link" data-home="settings" type="button">管理空间 ${ico('arrow-right')}</button></div>
            <div class="store-body">
              <div class="ring" style="--pct:${spacePct}"><div><b>${spacePct}%</b><small>已使用</small></div></div>
              <div class="store-nums">
                <div class="num-row"><span>已用</span><b>${esc(usedText)}</b></div>
                <div class="bar"><span style="width:${spacePct}%"></span></div>
                <div class="num-row"><span>总容量</span><b>${esc(totalText)}</b></div>
                <div class="num-row"><span>剩余</span><b>${esc(remainText)}</b></div>
              </div>
            </div>
            <div class="store-foot">${spacePct >= 90 ? '空间已接近上限，建议清理大文件或扩容。' : '空间充足，可继续备份与媒体整理。'}</div>
          </section>
        </div>

        <div class="home-kpi-row">
          <div class="kpi-card">
            <div class="kpi-ico blue">${ico('download')}</div>
            <div class="kpi-body">
              <div class="kpi-label"><span>下载任务</span><span class="chip ${runningTasks ? 'primary' : ''}">${runningTasks ? '运行中' : '空闲'}</span></div>
              <div class="kpi-value">${runningTasks}<small>个下载中</small></div>
              <div class="kpi-sub">${queuedTasks} 个排队 · 共 ${totalTasks} 个任务</div>
            </div>
          </div>
          <div class="kpi-card">
            <div class="kpi-ico green">${ico('cloud-download')}</div>
            <div class="kpi-body">
              <div class="kpi-label"><span>离线下载</span><span class="chip ok">${offline && offline.consistent ? '配额正常' : offline && offline.unavailable ? '暂不可用' : '可使用'}</span></div>
              <div class="kpi-value">${offline && (quotaTotal || quotaRemain) ? quotaRemain : '—'}<small>${offline && quotaTotal ? `/ ${quotaTotal} 个` : '个剩余'}</small></div>
              <div class="kpi-sub">${offline && offline.consistent ? `本月已用 ${quotaUsed} 个 · 共 ${quotaTotal} 个` : offline && offline.unavailable ? '配额暂不可用' : '配额与任务状态'}</div>
            </div>
          </div>
          <div class="kpi-card">
            <div class="kpi-ico violet">${ico('database')}</div>
            <div class="kpi-body">
              <div class="kpi-label"><span>本地索引</span><span class="chip ${index.ready ? 'ok' : ''}">${index.ready ? '已建立' : '未建立'}</span></div>
              <div class="kpi-value">${index.ready ? fmtCount(index.total) : '—'}<small>项</small></div>
              <div class="kpi-sub">${index.ready ? `上次采集 ${index.scannedAt ? new Date(index.scannedAt).toLocaleString('zh-CN') : '—'}` : '建立索引后浏览与搜索更省请求'}</div>
            </div>
          </div>
          <div class="kpi-card">
            <div class="kpi-ico amber">${ico('trend-up')}</div>
            <div class="kpi-body">
              <div class="kpi-label"><span>今日流量</span><span class="chip">今日</span></div>
              <div class="kpi-value">${esc(fmtGB(td.today))}<small>下载</small></div>
              <div class="kpi-sub">上传 ${esc(fmtGB(tu.today))} · 累计下载 ${esc(fmtGB(td.total))}</div>
            </div>
          </div>
        </div>

        <div class="home-main">
          <section class="card queue-card">
            <div class="card-head">
              <div class="card-title">下载队列 <span class="chip ${runningTasks ? 'primary' : ''}">${runningTasks ? `${runningTasks} 个进行中` : '空闲'}</span></div>
              <button class="card-link" data-home="downloads" type="button">查看全部 ${ico('arrow-right')}</button>
            </div>
            <div class="queue-rows">${queueRows}</div>
            <div class="queue-foot">
              <span>并发 ${downloads ? Number(downloads.concurrency) || '-' : '-'} 个 · 115 请求间隔 400ms · 每分钟 60 次 · 全局流控生效中</span>
              <button class="card-link" data-home="settings" type="button">队列设置 ${ico('arrow-right')}</button>
            </div>
          </section>

          <div class="home-side">
            <section class="card side-card">
              <div class="card-head">
                <div class="card-title">最近媒体</div>
                <button class="card-link" data-go="playback" type="button">管理媒体库 ${ico('arrow-right')}</button>
              </div>
              <div class="media-list">${mediaRows}</div>
            </section>
            <section class="card side-card">
              <div class="card-head">
                <div class="card-title">服务状态</div>
                <button class="card-link" data-go="settings" type="button">查看全部 ${ico('arrow-right')}</button>
              </div>
              <div class="svc-grid">${svcItems}</div>
            </section>
            ${sampleRows
              ? `<section class="card side-card">
                  <div class="card-head">
                    <div class="card-title">最近生成</div>
                    <button class="card-link" data-go="playback" type="button">全部记录 ${ico('arrow-right')}</button>
                  </div>
                  <div class="media-list">${sampleRows}</div>
                </section>`
              : ''}
          </div>
        </div>

        <div class="quick-row">${quickItems}</div>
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
    if (view !== 'organize') stopOrganizePolling();
    if (view !== 'home') stopOverviewTimer();
    // 离开回收站：清掉临时选择与筛选（下次进入重新加载）；弹窗里的密码只存在于 DOM，不在此处。
    if (view !== 'recycle' && state.recycle) {
      state.recycle.selected.clear();
      state.recycle.query = '';
      state.recycle.type = 'all';
    }
    state.selection.clear();
    state.search = '';
    state.searchResults = null;
    if (view === 'home') {
      stopDownloadPolling();
      state.view = 'home';
      render();
      loadOverview();
      startOverviewTimer();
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
    if (view === 'recycle') {
      // 先渲染加载态，再并行拉列表与安全密钥状态（每次进入都绕过 60s 缓存重新获取）。
      loadRecycle({ reset: true });
      loadRecycleSecurity({ force: true });
      return;
    }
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
    if (view === 'organize') {
      loadOrganize();
      startOrganizePolling();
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
    if (!state.loggedIn) return;
    // 只接受最新一次请求的结果：重试/定时器/切页可能并发触发，旧响应不能覆盖新数据。
    const seq = (state.overviewSeq = (Number(state.overviewSeq) || 0) + 1);
    if (state.overviewAbort) {
      try { state.overviewAbort.abort(); } catch (err) { /* 忽略 */ }
    }
    const controller = new AbortController();
    state.overviewAbort = controller;
    state.overviewLoading = true;
    state.overviewError = '';
    if (state.view === 'home') renderHome();
    try {
      // 给概览单独设置前端超时；即使 115 接口卡住，也只影响概览卡片，不阻塞页面。
      const data = await api('/api/overview', { timeoutMs: 8000, signal: controller.signal });
      if (seq !== state.overviewSeq || !state.loggedIn) return;
      state.overview = data;
      state.overviewError = '';
      if (data && data.user) state.user = Object.assign({}, state.user || {}, data.user);
      if (data && data.space) state.space = data.space;
      updateSidebarChrome();
    } catch (err) {
      if (seq !== state.overviewSeq || (err && err.aborted)) return;
      if (err && err.needLogin) return;
      state.overviewError = err && err.timeout ? '加载超时' : '加载失败';
      // 状态栏是辅助信息，网络抖动不打扰用户。
      console.warn('overview failed', err && err.message);
    } finally {
      if (seq === state.overviewSeq) {
        state.overviewLoading = false;
        state.overviewAbort = null;
        if (state.view === 'home') renderHome();
      }
    }
    // 首页的下载队列/最近媒体来自独立接口：不阻塞概览，也不阻塞首屏；失败只影响对应卡片。
    if (state.view === 'home') loadHomeExtras();
  }


  function startOverviewTimer() {
    stopOverviewTimer();
    overviewTimer = setInterval(() => {
      if (document.hidden || !state.loggedIn || state.view !== 'home') return;
      loadOverview();
    }, 60000);
  }

  function loadHomeExtras() {
    if (!state.loggedIn) return;
    // 首页的下载队列/最近媒体来自独立接口：失败不影响首页主体，也不阻塞首屏。
    loadDownloads();
    loadStrm();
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
    if (state.view === 'home') {
      loadOverview();
      return;
    }
    if (state.view === 'organize') { loadOrganize({ forceStrategy: true }); startOrganizePolling(); return; }
    return gotoView(state.view);
  }

  // ==================================================================
  // 2.4.0 影视整理（media organize）
  // 页面职责：设置（设置/分类策略/自动整理）、扫描预览（人工修正/执行）、
  // 历史记录；轮询只更新状态条与计划区，不重绘正在编辑的设置表单。
  // ==================================================================

  const ORG_TABS = [
    { id: 'settings', label: '设置' },
    { id: 'preview', label: '扫描预览' },
    { id: 'history', label: '历史' },
  ];

  // 模板可用变量（与 backend/lib/organize/template.js buildTemplateContext 对应）。
  const ORG_TEMPLATE_VARS = [
    ['{{title}}', '片名（电影 / 剧集名）'],
    ['{{original_title}}', '原始标题'],
    ['{{year}}', '年份'],
    ['{{title_year}}', '片名 (年份)'],
    ['{{type}}', '类型（电影 / 电视剧）'],
    ['{{category}}', '分类名'],
    ['{{season}}', '季号（两位，如 01）'],
    ['{{season_fmt}}', '季号（如 S01）'],
    ['{{season_episode}}', '季集编号（如 S01E02）'],
    ['{{episode}}', '集号（两位，如 02）'],
    ['{{episode_title}}', '分集标题'],
    ['{{part}}', '分段（Part1 等）'],
    ['{{edition}}', '版本（导演剪辑版等）'],
    ['{{variant}}', '版本变体'],
    ['{{videoFormat}}', '分辨率（2160p / 1080p）'],
    ['{{resourceType}}', '片源（BluRay / WEB-DL）'],
    ['{{effect}}', '特效标记（HDR / DV）'],
    ['{{videoCodec}}', '视频编码（x265 / H.264）'],
    ['{{audioCodec}}', '音频编码'],
    ['{{releaseGroup}}', '发布组'],
    ['{{tmdbid}}', 'TMDB ID'],
    ['{{imdbid}}', 'IMDb ID'],
    ['{{fileExt}}', '扩展名（含点，如 .mkv）'],
  ];

  const ORG_STATE_TEXT = {
    queued: '排队中',
    scanning: '扫描中',
    preview: '待执行',
    executing: '执行中',
    running: '执行中',
    paused: '已暂停',
    'paused-by-throttle': '限流暂停',
    completed: '已完成',
    failed: '失败',
    cancelled: '已取消',
    interrupted: '已中断',
    'rate-limited': '限流中断',
  };

  const ORG_PHASE_TEXT = {
    scan: '扫描来源',
    recognize: '识别与分类',
    classify: '识别与分类',
    execute: '执行整理',
    batch: '执行整理',
  };

  const ORG_STALE_TEXT = {
    'settings-changed': '整理设置已变化',
    'strategy-changed': '分类策略已变化',
    'strategy-reset': '分类策略已恢复默认',
  };

  const ORG_ITEM_STATUS = {
    ready: { text: '就绪', tone: 'ok' },
    'needs-confirm': { text: '待确认', tone: 'warn' },
    conflict: { text: '冲突', tone: 'danger' },
    excluded: { text: '已排除', tone: 'plain' },
    pending: { text: '待执行', tone: 'warn' },
    in_flight: { text: '执行中', tone: 'warn' },
    done: { text: '已完成', tone: 'ok' },
    partial: { text: '部分完成', tone: 'warn' },
    failed: { text: '失败', tone: 'danger' },
    skipped: { text: '已跳过', tone: 'plain' },
    unknown: { text: '结果未知', tone: 'warn' },
  };

  const ORG_CONFIDENCE_TEXT = { high: '高', medium: '中', low: '低' };

  // ---------------------------------------------------------- 基础小工具

  function orgTime(ms) {
    if (!ms) return '—';
    try {
      return fmtDateTime(Number(ms));
    } catch (err) {
      return '—';
    }
  }

  function orgErrorText(err) {
    if (!err) return '未知错误';
    if (typeof err === 'string') return err;
    let msg = err.message || String(err);
    if (err.details && Array.isArray(err.details)) {
      const parts = [];
      for (const d of err.details) {
        if (!d) continue;
        if (typeof d === 'string') { parts.push(d); continue; }
        if (Array.isArray(d.errors)) {
          for (const e of d.errors) {
            if (e && e.message) parts.push(`${d.template ? `模板 ${d.template} ` : ''}${e.line ? `第 ${e.line} 行：` : ''}${e.message}`);
          }
          continue;
        }
        if (d.message) parts.push(`${d.field ? `${d.field}：` : ''}${d.message}`);
        else if (d.code) parts.push(String(d.code));
      }
      if (parts.length) msg += `（${parts.slice(0, 6).join('；')}${parts.length > 6 ? '…' : ''}）`;
    }
    if (err.code && !msg.includes(String(err.code))) msg += ` [${err.code}]`;
    return msg;
  }

  function orgPlanIdFromStatus(st) {
    if (!st) return '';
    if (st.activeJob && st.activeJob.jobId) return String(st.activeJob.jobId);
    if (st.lastJob && st.lastJob.jobId) return String(st.lastJob.jobId);
    return '';
  }

  function orgToneForState(stateName) {
    if (stateName === 'completed' || stateName === 'preview') return 'ok';
    if (stateName === 'failed' || stateName === 'interrupted' || stateName === 'rate-limited') return 'danger';
    if (['paused', 'paused-by-throttle', 'executing', 'running', 'scanning', 'queued', 'cancelled'].includes(stateName)) return 'warn';
    return 'plain';
  }

  function orgPauseText(reason) {
    if (reason === 'user') return '用户暂停';
    if (reason === 'throttle') return '限流暂停';
    if (reason === 'rate-limit' || reason === 'rate-limited') return '限流中断';
    return reason ? String(reason) : '';
  }

  function orgTemplateVarsHtml() {
    return `<div class="org-vars">${ORG_TEMPLATE_VARS.map(([key, desc]) => `<span class="org-var"><code>${esc(key)}</code>${esc(desc)}</span>`).join('')}</div>`;
  }

  function orgAutoStatusHtml() {
    const org = state.organize;
    const st = org.status || {};
    const auto = st.auto || {};
    if (!org.settings) return '';
    const bits = [];
    bits.push(`<span class="tag ${auto.enabled ? 'ok' : 'plain'}">自动整理${auto.enabled ? '已开启' : '未开启'}</span>`);
    bits.push(`<span class="small muted">模式：${auto.mode === 'execute-high-confidence' ? '自动执行高置信度' : '仅预览'}</span>`);
    const schedule = (org.settings.auto && org.settings.auto.schedule) || {};
    if (schedule.mode === 'interval') bits.push(`<span class="small muted">每 ${esc(schedule.hours || 24)} 小时</span>`);
    else bits.push(`<span class="small muted">每日 ${esc(schedule.time || '03:00')}</span>`);
    bits.push(`<span class="small muted">下次：${auto.nextRunAt ? esc(orgTime(auto.nextRunAt)) : '—'}</span>`);
    if (auto.lastRunAt) bits.push(`<span class="small muted">上次：${esc(orgTime(auto.lastRunAt))}${auto.lastResult ? `（${esc(ORG_STATE_TEXT[auto.lastResult] || auto.lastResult)}）` : ''}</span>`);
    return bits.join(' ');
  }

  function orgScanProgressInfo() {
    const org = state.organize;
    const plan = org.plan;
    if (!plan || !plan.progress || typeof plan.progress !== 'object') return null;
    const p = plan.progress;
    const active = org.status && org.status.activeJob;
    const scanningNow = (active && ['queued', 'scanning'].includes(active.state)) || ['queued', 'scanning'].includes(plan.state);
    if (!scanningNow && plan.state !== 'preview') return null;
    if (p.phase === 'recognize') {
      const done = Number(p.done) || 0;
      const total = Number(p.total) || 0;
      const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : null;
      return { pct, text: `识别与分类 ${done}/${total}${p.current ? ` · ${p.current}` : ''}` };
    }
    if (p.scanned != null || p.videos != null || p.source) {
      const scanned = Number(p.scanned) || 0;
      const videos = Number(p.videos) || 0;
      return { pct: null, text: `已扫描 ${scanned} 个文件，发现 ${videos} 个候选视频${p.source ? ` · 当前：${p.source}` : ''}${p.done ? ' · 即将完成' : ''}` };
    }
    return { pct: null, text: '正在扫描来源目录…' };
  }

  // ---------------------------------------------------------- 数据读取

  function orgMetaFromSettings(s) {
    const m = (s && s.metadata) || {};
    return {
      tmdbKeyConfigured: Boolean(m.tmdbKeyConfigured),
      tmdbKeyMasked: m.tmdbKeyMasked || '',
      tmdbProxyConfigured: Boolean(m.tmdbProxyConfigured),
      tmdbProxy: m.tmdbProxy || '',
    };
  }

  function orgDefaultTargetDraft(settings) {
    const t = (settings && settings.targetRoot) || {};
    const cid = String(t.cid != null ? t.cid : '0') || '0';
    if (cid === '0') return { cid: '0', name: '网盘根目录', path: '/' };
    return { cid, name: t.name || t.path || cid, path: t.path || '' };
  }

  function orgDefaultSourceDraft(settings) {
    const list = (settings && settings.sourceFolders) || [];
    return list.map((f) => ({
      cid: String(f.cid != null ? f.cid : ''),
      name: f.name || f.path || String(f.cid != null ? f.cid : ''),
      path: f.path || `/${f.name || f.cid}`,
    }));
  }

  async function loadOrganize(options = {}) {
    const org = state.organize;
    if (org.loading) return;
    org.loading = true;
    if (state.view === 'organize' && !org.loaded) renderOrganize();
    try {
      const data = await api('/api/organize');
      const fresh = data && data.status ? data : {};
      org.loaded = true;
      org.error = '';
      org.pollError = '';
      org.status = fresh.status || {};
      // 兼容顶层 throttle 字段：后端当前把 throttle 同时放在 status 内与顶层，缺省时回填。
      if (!org.status.throttle && fresh.throttle) org.status.throttle = fresh.throttle;
      if (fresh.settings) {
        org.settings = fresh.settings;
        org.tmdbMeta = orgMetaFromSettings(fresh.settings);
        org.sourceDraft = orgDefaultSourceDraft(fresh.settings);
        org.targetDraft = orgDefaultTargetDraft(fresh.settings);
      }
      if (fresh.strategy && (!org.strategy || typeof org.strategy.yaml !== 'string')) org.strategy = fresh.strategy;
      if (!org.strategyDirty && (!org.strategyYaml || options.forceStrategy)) {
        if (org.strategy && typeof org.strategy.yaml === 'string' && org.strategy.yaml) org.strategyYaml = org.strategy.yaml;
      }
      const jobId = orgPlanIdFromStatus(org.status);
      if (jobId) {
        const t = org.status.activeJob || org.status.lastJob || {};
        const sig = `${t.jobId || jobId}|${t.state || ''}|${t.updatedAt || 0}|${(t.progress && t.progress.done) || 0}`;
        if (jobId !== org.planJobId || sig !== org.planSig) await fetchOrganizePlan(jobId, sig);
      }
      const needStrategy = !org.strategy || typeof org.strategy.yaml !== 'string' || !org.strategyYaml || options.forceStrategy;
      if (needStrategy && (!org.strategyDirty || options.forceStrategy)) {
        await loadOrganizeStrategy();
        if (options.forceStrategy) org.strategyDirty = false;
      }
      if (state.view === 'organize') renderOrganize();
    } catch (err) {
      if (err && err.needLogin) {
        org.loading = false;
        showLogin();
        return;
      }
      org.error = orgErrorText(err);
      if (state.view === 'organize') renderOrganize();
    } finally {
      org.loading = false;
      if (state.view === 'organize') {
        if (!org.loaded && !org.error) renderOrganize();
        else orgRefreshLive();
      }
    }
  }

  async function loadOrganizeStrategy() {
    const org = state.organize;
    try {
      const st = await api('/api/organize/category-strategy');
      if (st && typeof st === 'object') {
        org.strategy = st;
        if (st.yaml != null) org.strategyYaml = st.yaml || '';
        org.strategyError = '';
      }
    } catch (err) {
      if (err && err.needLogin) {
        showLogin();
        return;
      }
      org.strategyError = orgErrorText(err);
    }
  }

  async function fetchOrganizePlan(jobId, sig) {
    const org = state.organize;
    if (!jobId) return;
    try {
      const data = await api(`/api/organize/plan/${enc(jobId)}`);
      if (state.view !== 'organize' && !data) return;
      const plan = data && data.plan ? data.plan : data;
      if (!plan || typeof plan !== 'object') return;
      if (data && data.stale && plan.stale == null) plan.stale = true;
      if (data && data.staleReason && !plan.staleReason) plan.staleReason = data.staleReason;
      orgApplyPlan(plan, sig || `${jobId}|${plan.state || ''}|${plan.updatedAt || 0}`);
      if (state.view === 'organize') orgRefreshPreview();
    } catch (err) {
      if (err && err.needLogin) {
        showLogin();
        return;
      }
      org.planError = orgErrorText(err);
      if (state.view === 'organize') orgRefreshLive();
    }
  }

  function orgApplyPlan(plan, sig) {
    const org = state.organize;
    const prevJobId = org.planJobId;
    org.plan = plan || null;
    org.planJobId = (plan && plan.jobId) || '';
    org.planState = (plan && plan.state) || '';
    if (org.scanPending && !['queued', 'scanning'].includes(org.planState)) org.scanPending = 0;
    org.planStale = Boolean(plan && plan.stale);
    org.planStaleReason = (plan && plan.staleReason) || '';
    org.planSig = sig || '';
    org.planError = '';
    if (prevJobId !== org.planJobId) {
      org.editingId = '';
      org.selectionTouched = false;
    }
    orgSyncSelection(plan, Boolean(org.selectionTouched && prevJobId === org.planJobId));
  }

  async function pollOrganizeOnce() {
    const org = state.organize;
    if (state.view !== 'organize') return;
    if (org.pollBusy) return;
    if (document.hidden) return;
    org.pollBusy = true;
    try {
      const data = await api('/api/organize');
      if (state.view !== 'organize') return;
      org.pollError = '';
      const st = (data && data.status) || {};
      org.status = st;
      if (!org.settings && data && data.settings) {
        org.settings = data.settings;
        org.tmdbMeta = orgMetaFromSettings(data.settings);
        org.sourceDraft = orgDefaultSourceDraft(data.settings);
        org.targetDraft = orgDefaultTargetDraft(data.settings);
      }
      if (!org.loaded) org.loaded = true;
      const target = st.activeJob || st.lastJob || null;
      if (target && target.jobId) {
        const sig = `${target.jobId}|${target.state || ''}|${target.updatedAt || 0}|${(target.progress && target.progress.done) || 0}`;
        if (sig !== org.planSig || String(target.jobId) !== org.planJobId) {
          await fetchOrganizePlan(target.jobId, sig);
        }
      }
      orgRefreshLive();
    } catch (err) {
      if (err && err.needLogin) {
        stopOrganizePolling();
        showLogin();
        return;
      }
      org.pollError = orgErrorText(err);
      orgRefreshLive();
    } finally {
      org.pollBusy = false;
    }
  }

  function orgPollDelay() {
    const org = state.organize;
    const st = org.status || {};
    const g = (st.throttle && st.throttle.global) || {};
    const remaining = orgCooldownRemaining(g);
    if (st.activeJob || remaining > 0) return 1000;
    return 5000;
  }

  function scheduleOrganizePoll(token, delay) {
    const org = state.organize;
    if (token !== org.pollToken || state.view !== 'organize') return;
    if (org.pollTimer) clearTimeout(org.pollTimer);
    org.pollTimer = setTimeout(() => {
      org.pollTimer = null;
      if (token !== org.pollToken || state.view !== 'organize') return;
      pollOrganizeOnce().catch(() => {}).then(() => {
        if (token !== org.pollToken || state.view !== 'organize') return;
        scheduleOrganizePoll(token, orgPollDelay());
      });
    }, delay);
  }

  function startOrganizePolling() {
    const org = state.organize;
    if (state.view !== 'organize') return;
    if (org.pollTimer) return;
    org.pollToken += 1;
    org.pollBusy = false;
    scheduleOrganizePoll(org.pollToken, 300);
  }

  function stopOrganizePolling() {
    const org = state.organize;
    org.pollToken += 1;
    if (org.pollTimer) {
      clearTimeout(org.pollTimer);
      org.pollTimer = null;
    }
    org.pollBusy = false;
  }

  // ---------------------------------------------------------- 选择与状态

  function orgSelectable(it) {
    if (!it) return false;
    if (it.conflict) return false;
    return it.status === 'ready' || it.status === 'needs-confirm';
  }

  function orgDefaultSelected(it) {
    if (!orgSelectable(it) || it.status !== 'ready') return false;
    if (it.overwrite) return false;
    if ((it.attachments || []).some((a) => a && a.overwrite)) return false;
    return true;
  }

  function orgItemHasOverwrite(it) {
    if (!it) return false;
    return Boolean(it.overwrite || (it.attachments || []).some((a) => a && a.overwrite));
  }

  function orgSyncSelection(plan, keepTouched) {
    const org = state.organize;
    const items = plan && Array.isArray(plan.items) ? plan.items : [];
    const next = new Set();
    if (!keepTouched) {
      for (const it of items) if (orgDefaultSelected(it)) next.add(String(it.id));
      org.selected = next;
      org.selectionTouched = false;
      return;
    }
    const prev = org.selected;
    for (const it of items) {
      const id = String(it.id);
      if (prev.has(id) && orgSelectable(it)) next.add(id);
    }
    org.selected = next;
  }

  function orgSelectedItems() {
    const org = state.organize;
    const plan = org.plan;
    const items = plan && Array.isArray(plan.items) ? plan.items : [];
    return items.filter((it) => org.selected.has(String(it.id)) && orgSelectable(it));
  }

  // ---------------------------------------------------------- 顶部状态条

  function orgCooldownRemaining(g) {
    const org = state.organize;
    const now = Date.now();
    const snap = Number(g && g.cooldownMs) || 0;
    if (snap > 0) org.cooldownUntil = Math.max(org.cooldownUntil || 0, now + snap);
    else if (org.cooldownUntil && org.cooldownUntil <= now) org.cooldownUntil = 0;
    return Math.max(0, Math.ceil(((org.cooldownUntil || 0) - now) / 1000));
  }

  function orgDepsHtml() {
    const org = state.organize;
    const st = org.status || {};
    const deps = st.dependencies || {};
    if (!org.loaded || !deps || !Object.keys(deps).length) return '';
    const list = [];
    if (!state.loggedIn) list.push(`<div class="banner warn">尚未登录管理端，请先登录后再使用影视整理。</div>`);
    if (deps.loggedIn === false) {
      list.push(`<div class="banner warn">115 网盘未登录：扫描与执行前需要先登录 115。 <button class="btn small" data-org-go="settings">前往设置登录</button></div>`);
    }
    if (deps.tmdb && deps.tmdb.enabled && !deps.tmdb.keyConfigured) {
      list.push(`<div class="banner warn">TMDB 已启用但尚未配置 API Key，识别将退回文件名解析；可在下方「TMDB」中填写。</div>`);
    }
    return list.join('');
  }

  function orgLiveHtml() {
    const org = state.organize;
    const st = org.status || {};
    if (!org.loaded && !st.throttle) return '';
    const t = st.throttle || {};
    const g = t.global || {};
    const ttask = t.task || null;
    const active = st.activeJob || null;
    const lastJob = st.lastJob || null;
    const auto = st.auto || {};
    const remaining = orgCooldownRemaining(g);
    const opts = g.options || {};
    const chips = [];
    chips.push(`<span class="org-pill">在途 <b>${esc(g.running != null ? g.running : 0)}</b>${opts.concurrency ? ` / ${esc(opts.concurrency)}` : ''}</span>`);
    chips.push(`<span class="org-pill">排队 <b>${esc(g.pending != null ? g.pending : 0)}</b></span>`);
    chips.push(`<span class="org-pill">本分钟 <b>${esc(g.windowCount != null ? g.windowCount : 0)}</b>${opts.maxPerMinute ? ` / ${esc(opts.maxPerMinute)}` : ''}</span>`);
    chips.push(`<span class="org-pill${remaining > 0 ? ' hot' : ''}" data-org-cooldown>冷却 <b>${remaining > 0 ? `${remaining}s` : '0s'}</b></span>`);
    if (g.stats && g.stats.throttled) chips.push(`<span class="org-pill hot">累计限流 <b>${esc(g.stats.throttled)}</b></span>`);
    if (auto.enabled) chips.push(`<span class="org-pill ok">自动整理 <b>${auto.nextRunAt ? esc(orgTime(auto.nextRunAt)) : '已开启'}</b></span>`);

    let taskHtml = '';
    const job = active || (lastJob && lastJob.state !== 'preview' ? lastJob : null) || null;
    if (job || ttask) {
      const stateName = (job && job.state) || (ttask && ttask.state) || '';
      const phase = (job && job.phase) || (ttask && ttask.phase) || '';
      const stateText = ORG_STATE_TEXT[stateName] || stateName || '—';
      const phaseText = ORG_PHASE_TEXT[phase] || '';
      const taskJobId = (job && job.jobId) || (ttask && ttask.jobId) || '';
      const progress = (job && job.progress) || {};
      const scanInfo = orgScanProgressInfo();
      const isScan = Boolean(active) && ['queued', 'scanning'].includes(stateName);
      let pct = null;
      let barText = '';
      if (isScan) {
        if (scanInfo) { pct = scanInfo.pct; barText = scanInfo.text; }
        else barText = stateName === 'queued' ? '排队等待扫描…' : '正在扫描来源目录…';
      } else {
        const done = Number(progress.done) || 0;
        const totalP = Number(progress.total) || 0;
        pct = totalP > 0 ? Math.min(100, Math.round((done / totalP) * 100)) : (['completed', 'failed', 'cancelled', 'interrupted', 'rate-limited'].includes(stateName) ? 100 : null);
        barText = `条目 ${done}/${totalP}`;
        if (progress.totalBatches) barText += ` · 批次 ${Number(progress.batches) || 0}/${progress.totalBatches}`;
      }
      const canPause = ['executing', 'running'].includes(stateName);
      const canResume = ['paused', 'paused-by-throttle'].includes(stateName);
      const buttons = [];
      if (isScan) {
        buttons.push(`<button class="btn small danger" data-org-action="cancel-job">取消扫描</button>`);
      } else {
        if (canPause) buttons.push(`<button class="btn small" data-org-action="pause-job">暂停</button>`);
        if (['queued', 'executing', 'running', 'paused', 'paused-by-throttle'].includes(stateName)) {
          buttons.push(`<button class="btn small danger" data-org-action="cancel-job">取消任务</button>`);
        }
      }
      const throttleErr = (ttask && ttask.lastThrottleError) || (job && job.lastThrottleError) || null;
      const throttleErrText = throttleErr ? (typeof throttleErr === 'string' ? throttleErr : (throttleErr.message || throttleErr.code || '')) : '';
      const pauseReason = (job && job.pauseReason) || (ttask && ttask.pauseReason) || '';
      let banner = '';
      if (stateName === 'paused-by-throttle') {
        banner = `<div class="banner warn org-throttle-banner"><span>⏸ 任务因 115 限流已自动暂停${throttleErrText ? `：${esc(throttleErrText)}` : ''}。冷却结束后点击继续恢复。</span><button class="btn small primary" data-org-action="resume-job">继续任务</button></div>`;
      } else if (stateName === 'paused') {
        banner = `<div class="banner warn"><span>任务已暂停${pauseReason ? `（${esc(orgPauseText(pauseReason))}）` : ''}。</span><button class="btn small primary" data-org-action="resume-job">继续任务</button></div>`;
      } else if (stateName === 'rate-limited') {
        banner = `<div class="banner warn">自动整理因 115 限流中断${throttleErrText ? `：${esc(throttleErrText)}` : ''}；稍后会按计划重试，也可手动重新扫描执行。</div>`;
      }
      const barHtml = barText
        ? `<div class="progress${pct == null ? ' org-indeterminate' : ''}"><span${pct == null ? '' : ` style="width:${Math.max(0, Math.min(100, pct))}%"`}></span></div><div class="small muted">${esc(barText)}</div>`
        : '';
      taskHtml = `
        <div class="org-task">
          <div class="org-task-head">
            <span class="org-task-title">当前任务</span>
            <span class="tag ${orgToneForState(stateName)}">${esc(stateText)}</span>
            ${job && job.auto ? '<span class="tag plain">自动</span>' : ''}
            <span class="small muted">${esc(phaseText)}${pauseReason && stateName !== 'paused' ? ` · ${esc(orgPauseText(pauseReason))}` : ''}${taskJobId ? ` · ${esc(taskJobId)}` : ''}</span>
            <span class="org-task-actions">${buttons.join('')}</span>
          </div>
          ${barHtml}
          ${banner}
        </div>`;
    }

    return `
      <div class="org-live card">
        <div class="org-live-row">
          <span class="org-live-title">限流状态</span>
          <div class="org-pills">${chips.join('')}</div>
          <button class="btn small ghost" data-org-go="settings" title="打开「风控与限流」设置">风控与限流设置 →</button>
        </div>
        ${taskHtml}
      </div>`;
  }

  function orgRefreshLive() {
    const org = state.organize;
    if (state.view !== 'organize') return;
    const liveEl = $('#orgLive');
    if (liveEl) {
      const html = orgLiveHtml();
      if (liveEl.__orgHtml !== html) {
        liveEl.innerHTML = html;
        liveEl.__orgHtml = html;
      }
    }
    const depsEl = $('#orgDeps');
    if (depsEl) {
      const html = orgDepsHtml();
      if (depsEl.__orgHtml !== html) {
        depsEl.innerHTML = html;
        depsEl.__orgHtml = html;
      }
    }
    const autoEl = document.getElementById('orgAutoStatus');
    if (autoEl) {
      const html = orgAutoStatusHtml();
      if (autoEl.__orgHtml !== html) {
        autoEl.innerHTML = html;
        autoEl.__orgHtml = html;
      }
    }
    orgRefreshSaveBar();
  }

  // ---------------------------------------------------------- 页面骨架

  function orgTabCountHtml(tabId) {
    if (tabId === 'preview') {
      const plan = state.organize.plan;
      const n = plan && plan.items ? plan.items.length : 0;
      return plan && n ? ` <span class="count">${esc(n)}</span>` : '';
    }
    if (tabId === 'history') {
      const h = state.organize.history;
      return h && h.items && h.items.length ? ` <span class="count">${esc(h.items.length)}</span>` : '';
    }
    return '';
  }

  function renderOrganize() {
    const org = state.organize;
    const tab = ORG_TABS.some((t) => t.id === org.tab) ? org.tab : 'settings';
    const content = $('#content');
    if (!content) return;
    let body = '';
    if (!org.loaded && org.loading) {
      body = `<div class="loading">正在加载影视整理设置…</div>`;
    } else if (!org.loaded && org.error) {
      body = `<div class="empty"><p>${esc(org.error)}</p><button class="btn" data-org-action="reload">重试</button></div>`;
    } else if (tab === 'preview') {
      body = orgPreviewHtml();
    } else if (tab === 'history') {
      body = orgHistoryHtml();
    } else {
      body = orgSettingsHtml();
    }
    const tabsHtml = org.loaded
      ? `<div class="tabs org-tabs" id="orgTabs">
          ${ORG_TABS.map((t) => `<button data-org-tab="${t.id}" class="${tab === t.id ? 'active' : ''}">${esc(t.label)}${orgTabCountHtml(t.id)}</button>`).join('')}
        </div>`
      : '';
    content.innerHTML = `
      <div class="org-page" id="orgPage">
        <div class="org-head">
          <div class="org-head-main">
            <h2>影视整理</h2>
            <div class="small muted">识别来源文件夹中的电影 / 剧集，按模板重命名并移动或复制到「/电影」「/电视剧」；支持扫描预览、人工修正、自动整理。</div>
          </div>
          <div class="org-head-actions">
            <button class="btn small" data-org-go="settings" title="打开「风控与限流」设置">风控与限流</button>
            <button class="btn small" data-org-action="reload" ${org.loading ? 'disabled' : ''}>${org.loading ? '刷新中…' : '刷新'}</button>
          </div>
        </div>
        ${org.error ? `<div class="banner warn">加载失败：${esc(org.error)} <button class="btn small" data-org-action="reload">重试</button></div>` : ''}
        ${org.pollError && !org.error ? `<div class="banner warn">状态刷新失败：${esc(org.pollError)}（将继续自动重试）</div>` : ''}
        <div id="orgLive">${orgLiveHtml()}</div>
        <div id="orgDeps">${orgDepsHtml()}</div>
        ${tabsHtml}
        <div id="orgTab">${body}</div>
      </div>`;
    const liveEl = $('#orgLive');
    if (liveEl) liveEl.__orgHtml = liveEl.innerHTML;
    const depsEl = $('#orgDeps');
    if (depsEl) depsEl.__orgHtml = depsEl.innerHTML;
    const autoEl = document.getElementById('orgAutoStatus');
    if (autoEl) autoEl.__orgHtml = autoEl.innerHTML;
  }

  function orgRefreshPreview() {
    const org = state.organize;
    if (state.view !== 'organize') return;
    if (org.editingId) return; // 行内修正表单打开时不重绘，避免丢失输入
    const tabEl = document.getElementById('orgTab');
    if (tabEl && org.tab === 'preview') {
      tabEl.innerHTML = orgPreviewHtml();
    }
    const countEl = document.querySelector('#orgTabs [data-org-tab="preview"] .count');
    const n = org.plan && org.plan.items ? org.plan.items.length : 0;
    if (countEl) countEl.textContent = n ? String(n) : '';
    orgRefreshLive();
  }

  // ============================================================ 影视整理 · 设置

  const ORG_DEFAULT_MOVIE_TEMPLATE = '{{title}}{% if year %} ({{year}}){% endif %}/{{title}}{% if year %} ({{year}}){% endif %}{% if part %}-{{part}}{% endif %}{% if videoFormat %} - {{videoFormat}}{% endif %}{{fileExt}}';
  const ORG_DEFAULT_TV_TEMPLATE = '{{title}}{% if year %} ({{year}}){% endif %}/Season {{season}}/{{title}} - {{season_episode}}{% if part %}-{{part}}{% endif %}{% if episode %} - 第 {{episode}} 集{% endif %}{{fileExt}}';

  function orgSourceLabel(s) {
    if (!s) return '';
    if (s.path) {
      const p = String(s.path).trim();
      if (!p) return s.name || String(s.cid || '');
      return p.startsWith('/') ? p : `/${p}`;
    }
    return s.name || String(s.cid || '');
  }

  function orgSourceChipsHtml() {
    const list = state.organize.sourceDraft || [];
    if (!list.length) return '<span class="small muted">尚未选择来源文件夹</span>';
    return list.map((s, i) => {
      const label = orgSourceLabel(s);
      return `<span class="tag plain org-chip" title="${esc(label)}">📁 ${esc(label)}<button type="button" class="org-chip-x" data-org-action="remove-source" data-org-index="${i}" title="移除来源">×</button></span>`;
    }).join('');
  }

  function orgRefreshSourceChips() {
    const el = document.getElementById('orgSourceChips');
    if (el) el.innerHTML = orgSourceChipsHtml();
    const countEl = document.getElementById('orgSourceCount');
    if (countEl) {
      const n = (state.organize.sourceDraft || []).length;
      countEl.textContent = n ? `已选择 ${n} 个来源文件夹` : '尚未选择来源文件夹（保存前请至少选择一个）';
    }
  }

  function orgTargetBoxHtml() {
    const target = state.organize.targetDraft || { cid: '0', name: '网盘根目录', path: '/' };
    const label = orgSourceLabel(target) || '/';
    const rootTag = String(target.cid) === '0'
      ? '<span class="tag plain">网盘根目录 /</span>'
      : `<span class="tag ok">${esc(label)}</span>`;
    return `
      <div class="org-target-main">
        <div class="org-field-label">整理目标根目录（可选，电影/剧集会放在其下的「电影」「电视剧」）</div>
        <div class="org-target-paths">${rootTag}<span class="tag ok">${esc(label === '/' ? '/电影' : `${label}/电影`)}</span><span class="tag ok">${esc(label === '/' ? '/电视剧' : `${label}/电视剧`)}</span></div>
        <div class="small muted">目标目录与文件名由「分类策略 + 命名模板」自动生成；分类可在扫描预览中逐条修正。来源不能与整理目标相同或互相包含。</div>
      </div>
      <div class="org-source-btns">
        <button type="button" class="btn small primary" data-org-action="pick-target">选择目标…</button>
        <button type="button" class="btn small ghost" data-org-action="reset-target-root" ${String(target.cid) === '0' ? 'disabled' : ''}>恢复网盘根目录</button>
      </div>`;
  }

  function orgRefreshTargetBox() {
    const el = document.getElementById('orgTargetBox');
    if (el) el.innerHTML = orgTargetBoxHtml();
  }

  // ---------------------------------------------------------- 分类策略

  function orgCategoryNames(categories) {
    const out = { movie: [], tv: [] };
    if (!categories || typeof categories !== 'object') return out;
    for (const key of ['movie', 'tv']) {
      const arr = Array.isArray(categories[key]) ? categories[key] : [];
      for (const c of arr) {
        if (c == null) continue;
        if (typeof c === 'string') { if (c.trim()) out[key].push(c.trim()); continue; }
        if (typeof c === 'object') {
          const name = String(c.name || c.title || c.category || c.id || '').trim();
          if (name) out[key].push(name);
        }
      }
    }
    return out;
  }

  function orgCategoriesHtml(categories) {
    const names = orgCategoryNames(categories);
    if (!names.movie.length && !names.tv.length) return '';
    const list = (arr) => (arr.length ? arr.map((n) => `<span class="tag plain">${esc(n)}</span>`).join('') : '<span class="small muted">（无）</span>');
    return `
      <details class="org-cats">
        <summary>当前生效分类（电影 ${names.movie.length} 个 / 剧集 ${names.tv.length} 个）</summary>
        <div class="org-cat-row"><span class="org-cat-key">电影</span><div class="org-chips">${list(names.movie)}</div></div>
        <div class="org-cat-row"><span class="org-cat-key">剧集</span><div class="org-chips">${list(names.tv)}</div></div>
      </details>`;
  }

  function orgValidationLine(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    const line = Number(v.line) > 0 ? `第 ${v.line} 行：` : '';
    return `${line}${v.message || v.code || JSON.stringify(v)}`;
  }

  function orgStrategyResultHtml() {
    const r = state.organize.strategyResult;
    if (!r) return '';
    if (r.loading) return `<div class="banner org-result">正在${esc(r.action || '处理')}…</div>`;
    const errors = Array.isArray(r.errors) ? r.errors : [];
    const warnings = Array.isArray(r.warnings) ? r.warnings : [];
    let html = '';
    if (r.ok) html += `<div class="banner ok">${esc(r.message || '校验通过')}</div>`;
    else html += `<div class="banner warn"><b>${esc(r.message || '校验未通过')}</b>${errors.length ? errors.map((e) => `<div class="org-result-line">${esc(orgValidationLine(e))}</div>`).join('') : ''}</div>`;
    if (warnings.length) html += `<div class="banner warn"><b>警告（${warnings.length}）：</b>${warnings.map((w) => `<div class="org-result-line">${esc(orgValidationLine(w))}</div>`).join('')}</div>`;
    return html;
  }

  function orgRefreshStrategyResult() {
    const el = document.getElementById('orgStrategyResult');
    if (el) el.innerHTML = orgStrategyResultHtml();
  }

  function orgRefreshStrategyDirty() {
    const org = state.organize;
    const el = document.getElementById('orgStrategyDirty');
    if (el) el.hidden = !org.strategyDirty;
  }

  function orgRefreshStrategyBadges() {
    const org = state.organize;
    const st = org.strategy || {};
    const summary = (org.status && org.status.strategy) || {};
    const source = st.source || summary.source || 'builtin';
    const effective = st.effective || summary.effective || 'builtin';
    const ok = st.ok !== undefined ? Boolean(st.ok) : summary.ok !== false;
    const set = (id, text, cls) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.textContent = text;
      el.className = `tag ${cls}`;
    };
    set('orgStrategySourceTag', `来源：${source === 'custom' ? '自定义' : '内置'}`, source === 'custom' ? 'warn' : 'plain');
    set('orgStrategyEffectiveTag', `生效：${effective === 'custom' ? '自定义' : '内置'}`, effective === 'custom' ? 'warn' : 'plain');
    set('orgStrategyOkTag', ok ? '校验通过' : '校验失败', ok ? 'ok' : 'danger');
  }

  function orgStrategyCardHtml() {
    const org = state.organize;
    const st = org.strategy || {};
    const summary = (org.status && org.status.strategy) || {};
    const source = st.source || summary.source || 'builtin';
    const effective = st.effective || summary.effective || 'builtin';
    const ok = st.ok !== undefined ? Boolean(st.ok) : summary.ok !== false;
    const errors = Array.isArray(st.errors) && st.errors.length ? st.errors : (Array.isArray(summary.errors) ? summary.errors : []);
    const warnings = Array.isArray(st.warnings) && st.warnings.length ? st.warnings : (Array.isArray(summary.warnings) ? summary.warnings : []);
    const loaded = typeof st.yaml === 'string';
    const busy = Boolean(org.strategyBusy);
    const yaml = org.strategyYaml != null ? org.strategyYaml : '';
    return `
      <section class="card org-card org-strategy" id="orgStrategyCard">
        <div class="org-strategy-head">
          <h3>二级分类策略</h3>
          <div class="org-strategy-badges">
            <span class="tag ${source === 'custom' ? 'warn' : 'plain'}" id="orgStrategySourceTag">来源：${source === 'custom' ? '自定义' : '内置'}</span>
            <span class="tag ${effective === 'custom' ? 'warn' : 'plain'}" id="orgStrategyEffectiveTag">生效：${effective === 'custom' ? '自定义' : '内置'}</span>
            <span class="tag ${ok ? 'ok' : 'danger'}" id="orgStrategyOkTag">${ok ? '校验通过' : '校验失败'}</span>
            <span class="org-dirty" id="orgStrategyDirty" ${org.strategyDirty ? '' : 'hidden'}>● 有未保存修改</span>
          </div>
        </div>
        <div class="hint">分类策略决定「/电影」「/电视剧」下的子分类目录与分类规则（YAML）。保存后旧的扫描预览会失效，需要重新扫描；自定义策略校验失败或读取失败时自动回退到内置策略。</div>
        ${!loaded && org.strategyError ? `<div class="banner warn">读取分类策略失败：${esc(org.strategyError)} <button type="button" class="btn small" data-org-action="strategy-reload">重新加载</button></div>` : ''}
        ${!loaded && !org.strategyError && !org.strategyBusy ? `<div class="banner warn">分类策略内容尚未加载。 <button type="button" class="btn small" data-org-action="strategy-reload">重新加载</button></div>` : ''}
        ${loaded && errors.length ? `<div class="banner warn"><b>当前自定义策略存在错误（已回退内置生效）：</b>${errors.map((e) => `<div class="org-result-line">${esc(orgValidationLine(e))}</div>`).join('')}</div>` : ''}
        ${warnings.length ? `<div class="banner warn"><b>策略警告（${warnings.length}）：</b>${warnings.map((w) => `<div class="org-result-line">${esc(orgValidationLine(w))}</div>`).join('')}</div>` : ''}
        <div class="field">
          <label>分类策略 YAML（可直接编辑，或导入 .yaml 文件；导入只填入文本框，不会自动保存）</label>
          <textarea id="orgStrategyYaml" class="org-yaml" rows="16" spellcheck="false" placeholder="加载中…" ${busy ? 'disabled' : ''}>${esc(yaml)}</textarea>
        </div>
        <div class="org-strategy-actions">
          <button type="button" class="btn small" data-org-action="strategy-import" ${busy ? 'disabled' : ''}>导入 YAML 文件</button>
          <input type="file" id="orgStrategyFile" accept=".yaml,.yml,.txt,text/yaml,text/plain" hidden>
          <button type="button" class="btn small" data-org-action="strategy-export">导出当前 YAML</button>
          <button type="button" class="btn small" data-org-action="strategy-validate" ${busy ? 'disabled' : ''}>校验</button>
          <button type="button" class="btn small primary" data-org-action="strategy-save" ${busy ? 'disabled' : ''}>保存策略</button>
          <button type="button" class="btn small danger" data-org-action="strategy-reset" ${busy ? 'disabled' : ''}>恢复默认策略</button>
        </div>
        <div id="orgStrategyResult">${orgStrategyResultHtml()}</div>
        ${orgCategoriesHtml(st.categories || summary.categories)}
      </section>`;
  }

  function orgReadStrategyYaml() {
    const el = document.getElementById('orgStrategyYaml');
    if (!el) return state.organize.strategyYaml || '';
    return String(el.value == null ? '' : el.value);
  }

  function orgSyncStrategyDirty() {
    const org = state.organize;
    const cur = orgReadStrategyYaml();
    const saved = (org.strategy && typeof org.strategy.yaml === 'string') ? org.strategy.yaml : (org.strategyYaml || '');
    org.strategyDirty = cur !== saved;
    org.strategyYaml = cur;
    orgRefreshStrategyDirty();
  }

  function orgStrategyBusySet(busy) {
    state.organize.strategyBusy = Boolean(busy);
    const card = document.getElementById('orgStrategyCard');
    if (!card) return;
    card.querySelectorAll('button[data-org-action^="strategy-"], #orgStrategyYaml').forEach((el) => {
      if (el.id === 'orgStrategyYaml') el.disabled = Boolean(busy);
      else if (el.dataset.orgAction !== 'strategy-export') el.disabled = Boolean(busy);
    });
  }

  async function orgReloadStrategy() {
    const org = state.organize;
    org.strategyBusy = true;
    org.strategyError = '';
    org.strategyResult = { loading: true, action: '加载分类策略' };
    if (state.view === 'organize' && org.tab === 'settings') {
      const tabEl = document.getElementById('orgTab');
      if (tabEl) tabEl.innerHTML = orgSettingsHtml();
    }
    try {
      await loadOrganizeStrategy();
      if (state.view === 'organize' && org.tab === 'settings') {
        const tabEl = document.getElementById('orgTab');
        if (tabEl) tabEl.innerHTML = orgSettingsHtml();
      }
      if (org.strategyError) toast(`加载分类策略失败：${org.strategyError}`, 'error');
      else toast('分类策略已重新加载', 'ok');
    } finally {
      org.strategyBusy = false;
      if (state.view === 'organize' && org.tab === 'settings') {
        const tabEl = document.getElementById('orgTab');
        if (tabEl) tabEl.innerHTML = orgSettingsHtml();
      }
    }
  }

  async function orgValidateStrategy() {
    const org = state.organize;
    if (org.strategyBusy) return;
    const yaml = orgReadStrategyYaml();
    org.strategyYaml = yaml;
    org.strategyBusy = true;
    org.strategyResult = { loading: true, action: '校验' };
    orgRefreshStrategyResult();
    orgStrategyBusySet(true);
    try {
      const res = await api('/api/organize/category-strategy/validate', { method: 'POST', body: { yaml } });
      const errors = Array.isArray(res && res.errors) ? res.errors : [];
      const warnings = Array.isArray(res && res.warnings) ? res.warnings : [];
      const ok = res && res.ok !== undefined ? Boolean(res.ok) : errors.length === 0;
      org.strategyResult = { ok, message: ok ? '校验通过：当前 YAML 可保存生效' : `校验未通过：发现 ${errors.length} 个错误`, errors, warnings };
    } catch (err) {
      if (err && err.needLogin) { org.strategyBusy = false; orgStrategyBusySet(false); showLogin(); return; }
      let errors = [];
      if (err && Array.isArray(err.details)) errors = err.details;
      org.strategyResult = { ok: false, message: `校验请求失败：${orgErrorText(err)}`, errors, warnings: [] };
    }
    org.strategyBusy = false;
    orgStrategyBusySet(false);
    orgRefreshStrategyResult();
  }

  async function orgSaveStrategy() {
    const org = state.organize;
    if (org.strategyBusy) return;
    const yaml = orgReadStrategyYaml();
    org.strategyYaml = yaml;
    org.strategyBusy = true;
    org.strategyResult = { loading: true, action: '保存' };
    orgRefreshStrategyResult();
    orgStrategyBusySet(true);
    try {
      const st = await api('/api/organize/category-strategy', { method: 'POST', body: { yaml } });
      if (st && typeof st === 'object') {
        org.strategy = st;
        if (typeof st.yaml === 'string') org.strategyYaml = st.yaml;
        org.strategyDirty = false;
        org.strategyError = '';
        const errors = Array.isArray(st.errors) ? st.errors : [];
        const warnings = Array.isArray(st.warnings) ? st.warnings : [];
        if (st.ok === false) {
          org.strategyResult = { ok: false, message: '已保存，但策略校验未通过，当前回退使用内置策略', errors, warnings };
        } else {
          org.strategyResult = { ok: true, message: '分类策略已保存并生效；旧的扫描预览已失效，请重新扫描', errors: [], warnings };
        }
      } else {
        org.strategyDirty = false;
        org.strategyResult = { ok: true, message: '分类策略已保存', errors: [], warnings: [] };
      }
      // 保存后重新拉取状态（plan 可能被标记 stale）
      await loadOrganize({ forceStrategy: true });
      if (state.view === 'organize' && org.tab === 'settings') {
        const tabEl = document.getElementById('orgTab');
        if (tabEl) tabEl.innerHTML = orgSettingsHtml();
      }
      toast('分类策略已保存', 'ok');
    } catch (err) {
      if (err && err.needLogin) { org.strategyBusy = false; orgStrategyBusySet(false); showLogin(); return; }
      let errors = [];
      if (err && Array.isArray(err.details)) {
        for (const d of err.details) {
          if (d && Array.isArray(d.errors)) errors = errors.concat(d.errors);
          else if (d && d.message) errors.push(d);
          else if (typeof d === 'string') errors.push(d);
        }
      }
      // 保存失败：保留文本框内容，只显示错误
      org.strategyResult = { ok: false, message: `保存失败：${orgErrorText(err)}`, errors, warnings: [] };
      toast('分类策略保存失败，编辑内容已保留', 'error');
    }
    org.strategyBusy = false;
    orgStrategyBusySet(false);
    orgRefreshStrategyResult();
    orgRefreshStrategyDirty();
  }

  async function orgResetStrategy() {
    const org = state.organize;
    if (org.strategyBusy) return;
    const ok = await confirmDialog('恢复默认分类策略', '将删除自定义分类策略并恢复内置默认策略；此操作会保留当前文本框内容到恢复前？恢复后旧的扫描预览会失效，需要重新扫描。是否继续？');
    if (!ok) return;
    org.strategyBusy = true;
    org.strategyResult = { loading: true, action: '恢复默认' };
    orgRefreshStrategyResult();
    orgStrategyBusySet(true);
    try {
      const st = await api('/api/organize/category-strategy/reset', { method: 'POST', body: {} });
      if (st && typeof st === 'object') {
        org.strategy = st;
        if (typeof st.yaml === 'string') org.strategyYaml = st.yaml;
      }
      org.strategyDirty = false;
      org.strategyError = '';
      org.strategyResult = { ok: true, message: '已恢复内置默认分类策略', errors: [], warnings: [] };
      await loadOrganize({ forceStrategy: true });
      if (state.view === 'organize' && org.tab === 'settings') {
        const tabEl = document.getElementById('orgTab');
        if (tabEl) tabEl.innerHTML = orgSettingsHtml();
      }
      toast('已恢复默认分类策略', 'ok');
    } catch (err) {
      if (err && err.needLogin) { org.strategyBusy = false; orgStrategyBusySet(false); showLogin(); return; }
      org.strategyResult = { ok: false, message: `恢复默认失败：${orgErrorText(err)}`, errors: [], warnings: [] };
      toast('恢复默认分类策略失败', 'error');
    }
    org.strategyBusy = false;
    orgStrategyBusySet(false);
    orgRefreshStrategyResult();
  }

  function orgImportStrategyFile(file) {
    const org = state.organize;
    if (!file) return;
    if (file.size > 256 * 1024) {
      org.strategyResult = { ok: false, message: `导入失败：文件过大（${Math.round(file.size / 1024)}KB），分类策略 YAML 不能超过 256KB`, errors: [], warnings: [] };
      orgRefreshStrategyResult();
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result == null ? '' : reader.result);
      org.strategyYaml = text;
      org.strategyDirty = true;
      const ta = document.getElementById('orgStrategyYaml');
      if (ta) ta.value = text;
      orgRefreshStrategyDirty();
      org.strategyResult = { ok: true, message: `已导入「${file.name}」到文本框（尚未保存，请校验后点击「保存策略」）`, errors: [], warnings: [] };
      orgRefreshStrategyResult();
      toast(`已读入「${file.name}」，尚未保存`, 'ok');
    };
    reader.onerror = () => {
      org.strategyResult = { ok: false, message: '读取文件失败，请重试或直接粘贴 YAML 文本', errors: [], warnings: [] };
      orgRefreshStrategyResult();
    };
    reader.readAsText(file, 'utf-8');
  }

  function orgExportStrategy() {
    const org = state.organize;
    const yaml = orgReadStrategyYaml();
    if (!yaml.trim()) {
      toast('当前 YAML 为空，没有可导出的内容', 'error');
      return;
    }
    try {
      const blob = new Blob([yaml], { type: 'text/yaml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'category-strategy.yaml';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      toast('已导出 category-strategy.yaml', 'ok');
    } catch (err) {
      toast('导出失败：当前浏览器不支持本地下载', 'error');
    }
  }

  // ---------------------------------------------------------- 目录选择器（来源）

  function orgPathText(path) {
    const names = (path || []).map((p) => String((p && p.name) || '')).filter(Boolean);
    return `/${names.join('/')}`;
  }

  function orgPathsOverlap(a, b) {
    const x = String(a || '');
    const y = String(b || '');
    if (!x || !y || x === '/' || y === '/') return false;
    return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
  }

  function orgPickForbidden(cid, path, mode) {
    if (mode === 'target') return '';
    if (String(cid) === '0') return '不能选择网盘根目录作为来源';
    const arr = path || [];
    if (arr.length && ['电影', '电视剧'].includes(String(arr[0].name || ''))) {
      return '不能选择「/电影」「/电视剧」及其子目录作为来源';
    }
    return '';
  }

  function openOrgPicker(mode) {
    const org = state.organize;
    const isTarget = mode === 'target';
    const selected = new Map();
    for (const f of org.sourceDraft || []) {
      const id = String(f.cid != null ? f.cid : '');
      if (!id) continue;
      selected.set(id, { cid: id, name: f.name || '', path: orgSourceLabel(f) });
    }
    org.pick = {
      cid: '0',
      path: [],
      dirs: [],
      total: 0,
      loading: false,
      error: '',
      selected,
      mode: isTarget ? 'target' : 'source',
      chosen: isTarget ? { ...orgDefaultTargetDraft(org.settings) } : null,
    };
    openModal(`
      <header><h2>${isTarget ? '选择整理目标文件夹' : '选择来源文件夹'}</h2><button type="button" class="btn ghost" data-close>✕</button></header>
      <div class="body org-pick-body"><div id="orgPickerBox"><div class="small muted">正在加载目录…</div></div></div>
      <footer>
        <button type="button" class="btn" data-close>取消</button>
        <button type="button" class="btn primary" data-org-pick-done>${isTarget ? '确认整理目标' : '完成选择'}</button>
      </footer>`);
    modalOnClose = () => {
      if (state.organize) state.organize.pick = null;
    };
    orgPickLoad();
  }

  async function orgPickLoad() {
    const org = state.organize;
    const pick = org && org.pick;
    if (!pick) return;
    pick.loading = true;
    pick.error = '';
    orgRenderPicker();
    try {
      const data = await api(`/api/organize/dirs?cid=${enc(pick.cid)}`);
      if (!state.organize || state.organize.pick !== pick) return;
      pick.dirs = Array.isArray(data && data.dirs) ? data.dirs.map((d) => ({ id: String(d.id), name: String(d.name || '') })) : [];
      pick.total = Number(data && data.total) || pick.dirs.length;
    } catch (err) {
      if (!state.organize || state.organize.pick !== pick) return;
      pick.error = orgErrorText(err);
      pick.dirs = [];
      if (err && err.needLogin) showLogin();
    }
    pick.loading = false;
    orgRenderPicker();
  }

  function orgPickSelectedListHtml(pick) {
    const list = Array.from(pick.selected.values());
    if (!list.length) return '<span class="small muted">尚未选择</span>';
    return list.map((s) => `<span class="tag plain org-chip" title="${esc(s.path || s.name || s.cid)}">📁 ${esc(s.path || s.name || s.cid)}<button type="button" class="org-chip-x" data-org-pick-remove="${esc(s.cid)}" title="移除">×</button></span>`).join('');
  }

  function orgRenderPicker() {
    const box = document.getElementById('orgPickerBox');
    if (!box) return;
    const org = state.organize;
    const pick = org && org.pick;
    if (!pick) return;
    const isTarget = pick.mode === 'target';
    const curPath = orgPathText(pick.path);
    const curForbidden = orgPickForbidden(pick.cid, pick.path, pick.mode);
    const curName = pick.path.length ? pick.path[pick.path.length - 1].name : '';
    const curSelected = isTarget
      ? Boolean(pick.chosen && String(pick.chosen.cid) === String(pick.cid))
      : pick.selected.has(String(pick.cid));
    const crumbs = [`<button type="button" class="org-crumb" data-org-pick-crumb="-1">根目录</button>`]
      .concat(pick.path.map((p, i) => `<span class="org-crumb-sep">/</span><button type="button" class="org-crumb" data-org-pick-crumb="${i}">${esc(p.name || '')}</button>`))
      .join('');
    const dirs = pick.dirs || [];
    const rows = dirs.map((d) => {
      const id = String(d.id);
      const childPath = pick.path.concat([{ id, name: d.name || '' }]);
      const forb = orgPickForbidden(id, childPath, pick.mode);
      const sel = isTarget
        ? Boolean(pick.chosen && String(pick.chosen.cid) === id)
        : pick.selected.has(id);
      return `
        <div class="org-pick-row${sel ? ' on' : ''}">
          <button type="button" class="org-pick-name" data-org-pick-enter="${esc(id)}" data-org-pick-name="${esc(d.name || '')}" title="进入 ${esc(d.name || '')}">📁 <span>${esc(d.name || '(未命名)')}</span></button>
          <span class="org-pick-actions">
            <button type="button" class="btn small ghost" data-org-pick-enter="${esc(id)}" data-org-pick-name="${esc(d.name || '')}">进入</button>
            <button type="button" class="btn small ${sel ? 'danger' : 'primary'}" data-org-pick-toggle="${esc(id)}" data-org-pick-name="${esc(d.name || '')}" ${forb ? `disabled title="${esc(forb)}"` : ''}>${isTarget ? (sel ? '当前目标' : '设为目标') : (sel ? '取消选择' : '选择')}</button>
          </span>
        </div>`;
    }).join('');
    box.innerHTML = `
      <div class="org-pick-bar">
        <div class="org-pick-crumbs">${crumbs}</div>
        <div class="org-pick-btns">
          <button type="button" class="btn small" data-org-pick-up ${pick.path.length ? '' : 'disabled'}>上一级</button>
          <button type="button" class="btn small ghost" data-org-pick-refresh>刷新</button>
          <button type="button" class="btn small ${curSelected ? 'danger' : 'primary'}" data-org-pick-toggle-cur ${curForbidden ? `disabled title="${esc(curForbidden)}"` : ''}>${isTarget ? (curSelected ? '当前目标' : '设为目标') : (curSelected ? '取消选择当前目录' : '选择当前目录')}</button>
        </div>
      </div>
      <div class="small muted org-pick-note">当前位置：${esc(curPath)}${curForbidden ? ` · <span class="org-danger-text">${esc(curForbidden)}</span>` : ''} · ${isTarget ? '可选择任意文件夹作为整理根目录（根目录也可选）；电影进其下「电影」，剧集进其下「电视剧」；来源不能与整理目标相同或互相包含。' : '只能选择文件夹；根目录、/电影、/电视剧及其子目录不可选；多个来源不能相同或互相包含。'}</div>
      ${pick.error ? `<div class="banner warn">加载目录失败：${esc(pick.error)} <button type="button" class="btn small" data-org-pick-refresh>重试</button></div>` : ''}
      <div class="org-pick-list">${pick.loading ? '<div class="small muted">正在加载目录…</div>' : (rows || '<div class="small muted">该目录下没有子目录。</div>')}</div>
      ${isTarget
        ? `<div class="org-pick-selected"><div class="small muted">当前整理目标：</div><div class="org-chips">${pick.chosen ? `<span class="tag ok org-chip">📁 ${esc(pick.chosen.path || pick.chosen.name || '/')}</span>` : '<span class="small muted">尚未选择（默认网盘根目录）</span>'}</div></div>`
        : `<div class="org-pick-selected"><div class="small muted">已选来源（${pick.selected.size}）：</div><div class="org-chips" id="orgPickSelectedChips">${orgPickSelectedListHtml(pick)}</div></div>`}`;
  }

  async function orgPickEnter(cid, name) {
    const org = state.organize;
    const pick = org && org.pick;
    if (!pick) return;
    const id = String(cid);
    pick.path = pick.path.concat([{ id, name: name || '' }]);
    pick.cid = id;
    await orgPickLoad();
  }

  async function orgPickUp() {
    const org = state.organize;
    const pick = org && org.pick;
    if (!pick) return;
    if (pick.path.length <= 1) {
      pick.path = [];
      pick.cid = '0';
    } else {
      pick.path = pick.path.slice(0, -1);
      pick.cid = pick.path[pick.path.length - 1].id;
    }
    await orgPickLoad();
  }

  async function orgPickCrumb(idx) {
    const org = state.organize;
    const pick = org && org.pick;
    if (!pick) return;
    const i = Number(idx);
    if (!Number.isFinite(i) || i < 0) {
      pick.path = [];
      pick.cid = '0';
    } else {
      pick.path = pick.path.slice(0, i + 1);
      pick.cid = pick.path[pick.path.length - 1].id;
    }
    await orgPickLoad();
  }

  function orgPickToggle(cid, name) {
    const org = state.organize;
    const pick = org && org.pick;
    if (!pick) return;
    const id = String(cid);
    if (pick.mode === 'target') {
      let path = null;
      if (id === String(pick.cid)) path = pick.path.slice();
      else {
        const d = (pick.dirs || []).find((x) => String(x.id) === id);
        if (d) path = pick.path.concat([{ id, name: d.name || name || '' }]);
      }
      if (!path) return;
      const pstr = orgPathText(path) || '/';
      const nm = name || (path.length ? path[path.length - 1].name : '') || '网盘根目录';
      pick.chosen = { cid: id, name: nm, path: pstr };
      orgRenderPicker();
      return;
    }
    if (pick.selected.has(id)) {
      pick.selected.delete(id);
      orgRenderPicker();
      return;
    }
    let path = null;
    if (id === pick.cid) {
      path = pick.path.slice();
    } else {
      const d = (pick.dirs || []).find((x) => String(x.id) === id);
      if (d) path = pick.path.concat([{ id, name: d.name || name || '' }]);
    }
    if (!path) return;
    const forb = orgPickForbidden(id, path);
    if (forb) { toast(forb, 'error'); return; }
    const newPathStr = orgPathText(path);
    const targetDraft = org.targetDraft || {};
    if (orgPathsOverlap(newPathStr, targetDraft.path)) {
      toast(`不能与整理目标「${targetDraft.path}」相同或互相包含`, 'error');
      return;
    }
    for (const s of pick.selected.values()) {
      const sPath = s.path || '';
      if (!sPath) continue;
      if (sPath === newPathStr || newPathStr.startsWith(`${sPath}/`) || sPath.startsWith(`${newPathStr}/`)) {
        toast(`不能与已选来源「${sPath}」相同或互相包含`, 'error');
        return;
      }
    }
    pick.selected.set(id, { cid: id, name: name || (path[path.length - 1] && path[path.length - 1].name) || '', path: newPathStr });
    orgRenderPicker();
  }

  function orgPickToggleCurrent() {
    const org = state.organize;
    const pick = org && org.pick;
    if (!pick) return;
    if (pick.mode === 'target') {
      const name = pick.path.length ? pick.path[pick.path.length - 1].name : '网盘根目录';
      pick.chosen = { cid: String(pick.cid), name, path: orgPathText(pick.path) || '/' };
      orgRenderPicker();
      return;
    }
    if (String(pick.cid) === '0') { toast('不能选择网盘根目录作为来源', 'error'); return; }
    const name = pick.path.length ? pick.path[pick.path.length - 1].name : '';
    orgPickToggle(pick.cid, name);
  }

  function orgPickRemove(cid) {
    const org = state.organize;
    const pick = org && org.pick;
    if (!pick) return;
    pick.selected.delete(String(cid));
    orgRenderPicker();
  }

  function orgPickDone() {
    const org = state.organize;
    const pick = org && org.pick;
    if (!pick) return;
    if (pick.mode === 'target') {
      const chosen = pick.chosen || orgDefaultTargetDraft(org.settings);
      for (const s of org.sourceDraft || []) {
        if (orgPathsOverlap(chosen.path || '/', s.path || '')) {
          toast(`整理目标不能与来源「${s.path || s.name}」相同或互相包含`, 'error');
          return;
        }
      }
      org.targetDraft = { cid: String(chosen.cid || '0'), name: chosen.name || '网盘根目录', path: chosen.path || '/' };
      org.pick = null;
      closeModal(null);
      orgRefreshTargetBox();
      toast(`整理目标已设为 ${orgSourceLabel(org.targetDraft)}（保存设置后生效）`, 'ok');
      return;
    }
    const chosen = Array.from(pick.selected.values()).map((s) => ({ cid: String(s.cid), name: s.name || '', path: s.path || '' }));
    for (let i = 0; i < chosen.length; i += 1) {
      const p = chosen[i].path || '';
      if (!p || p === '/' || ['/电影', '/电视剧'].some((x) => p === x || p.startsWith(`${x}/`))) {
        toast(`来源「${p || chosen[i].name || chosen[i].cid}」不合法，请移除`, 'error');
        return;
      }
      if (orgPathsOverlap(p, org.targetDraft && org.targetDraft.path)) {
        toast(`来源「${p}」不能与整理目标「${org.targetDraft.path}」相同或互相包含`, 'error');
        return;
      }
      for (let j = i + 1; j < chosen.length; j += 1) {
        const q = chosen[j].path || '';
        if (!q) continue;
        if (p === q || p.startsWith(`${q}/`) || q.startsWith(`${p}/`)) {
          toast(`来源「${p}」与「${q}」不能相同或互相包含`, 'error');
          return;
        }
      }
    }
    org.sourceDraft = chosen.slice(0, 30);
    org.pick = null;
    closeModal(null);
    orgRefreshSourceChips();
    toast(chosen.length ? `已选择 ${chosen.length} 个来源文件夹（保存设置后生效）` : '已清空来源文件夹', 'ok');
  }

  // ---------------------------------------------------------- 设置表单

  function orgSettingsErrorText(err) {
    return orgErrorText(err);
  }

  function orgShowSettingsError(msg) {
    const org = state.organize;
    org.settingsError = msg || '';
    const el = document.getElementById('orgSaveError');
    if (!el) return;
    el.hidden = !msg;
    el.innerHTML = msg ? `<div class="banner warn">${esc(msg)}</div>` : '';
  }

  function orgSaveNoticeText() {
    const org = state.organize;
    const running = Boolean(org.status && org.status.activeJob);
    if (running) return '当前有任务运行/暂停中：保存时只提交「自动整理」设置，其它修改请在任务结束后再保存。';
    return '保存后旧的扫描预览会失效，需要重新扫描；TMDB Key / 代理留空不会覆盖已保存的值，清除请点对应「清除」按钮。';
  }

  function orgRefreshSaveBar() {
    const org = state.organize;
    if (!org || !org.settings) return;
    const running = Boolean(org.status && org.status.activeJob);
    const notice = document.getElementById('orgSaveNotice');
    if (notice) notice.textContent = orgSaveNoticeText();
    const btn = document.getElementById('orgSaveBtn');
    if (btn) {
      btn.disabled = Boolean(org.saveBusy);
      btn.textContent = org.saveBusy ? '保存中…' : (running ? '保存自动整理设置' : '保存设置');
    }
    const note = document.getElementById('orgRunningNote');
    if (note) note.hidden = !running;
  }

  function orgRefreshTmdbUi() {
    const org = state.organize;
    const meta = org.tmdbMeta || {};
    const keyHint = document.getElementById('orgTmdbKeyHint');
    if (keyHint) {
      if (org.clearTmdbKey) keyHint.innerHTML = '<span class="org-danger-text">保存后将清除已保存的 TMDB API Key。</span>';
      else if (meta.tmdbKeyConfigured) keyHint.innerHTML = `当前已配置：<code>${esc(meta.tmdbKeyMasked || '••••••••')}</code>；输入新值会覆盖，留空保持不变。`;
      else keyHint.innerHTML = '尚未配置；还没有 Key？点击上方「申请 / 查看 API Key」登录 TMDB 免费申请 v3 Key。';
    }
    const proxyHint = document.getElementById('orgTmdbProxyHint');
    if (proxyHint) {
      if (org.clearTmdbProxy) proxyHint.innerHTML = '<span class="org-danger-text">保存后将清除已保存的 TMDB 代理。</span>';
      else if (meta.tmdbProxyConfigured) proxyHint.textContent = '当前代理已明文填入上方输入框，可直接修改；点「清除」后保存可删除。';
      else proxyHint.textContent = '未配置代理；留空表示不使用代理。';
    }
    const keyBtn = document.querySelector('[data-org-action="clear-tmdb-key"]');
    if (keyBtn) keyBtn.textContent = org.clearTmdbKey ? '取消清除' : '清除';
    const proxyBtn = document.querySelector('[data-org-action="clear-tmdb-proxy"]');
    if (proxyBtn) proxyBtn.textContent = org.clearTmdbProxy ? '取消清除' : '清除';
    const keyInput = document.getElementById('orgTmdbKey');
    if (keyInput) {
      keyInput.disabled = Boolean(org.clearTmdbKey);
      if (org.clearTmdbKey) keyInput.value = '';
      keyInput.placeholder = meta.tmdbKeyConfigured ? `已配置（${meta.tmdbKeyMasked || '••••••••'}），留空保持不变` : '输入 TMDB API Key（v3）';
    }
    const proxyInput = document.getElementById('orgTmdbProxy');
    if (proxyInput) {
      proxyInput.disabled = Boolean(org.clearTmdbProxy);
      if (org.clearTmdbProxy) proxyInput.value = '';
      else if (meta.tmdbProxyConfigured && !proxyInput.value) proxyInput.value = meta.tmdbProxy || '';
      proxyInput.placeholder = '如 http://127.0.0.1:7890（留空不使用）';
    }
  }

  function orgSyncModeUi() {
    const checked = document.querySelector('input[name="orgMode"]:checked');
    const mode = checked && checked.value === 'copy' ? 'copy' : 'move';
    const hint = document.getElementById('orgCopyHint');
    if (hint) hint.hidden = mode !== 'copy';
    document.querySelectorAll('.org-radio').forEach((el) => {
      const r = el.querySelector('input[name="orgMode"]');
      el.classList.toggle('on', Boolean(r && r.checked));
    });
  }

  function orgSyncAutoFields() {
    const sel = document.getElementById('orgAutoScheduleMode');
    if (!sel) return;
    const daily = sel.value !== 'interval';
    const tf = document.getElementById('orgAutoTimeField');
    const hf = document.getElementById('orgAutoHoursField');
    if (tf) tf.hidden = !daily;
    if (hf) hf.hidden = daily;
  }

  function orgSettingsHtml() {
    const org = state.organize;
    const s = org.settings || {};
    const meta = org.tmdbMeta || orgMetaFromSettings(s);
    const auto = s.auto || {};
    const schedule = auto.schedule || {};
    const mode = s.mode === 'copy' ? 'copy' : 'move';
    const mediaTypes = ['all', 'movie', 'tv'].includes(s.mediaTypes) ? s.mediaTypes : 'all';
    const running = Boolean(org.status && org.status.activeJob);
    const saveBusy = Boolean(org.saveBusy);
    const autoMode = auto.mode === 'execute-high-confidence' ? 'execute-high-confidence' : 'preview';
    const schedMode = schedule.mode === 'interval' ? 'interval' : 'daily';
    const extensions = Array.isArray(s.extensions) ? s.extensions : [];
    const excludeWords = Array.isArray(s.excludeWords) ? s.excludeWords : [];
    const sources = org.sourceDraft || [];
    return `
      <div class="org-settings" id="orgSettings">
        <div class="banner warn" id="orgRunningNote" ${running ? '' : 'hidden'}>当前有整理任务在运行或暂停中：设置页只能先保存「自动整理」相关选项；其它设置请等任务结束后再保存。</div>
        <div class="org-settings-grid">

          <section class="card wide org-card">
            <h3>来源与目标</h3>
            <div class="org-source-row">
              <div class="org-source-main">
                <div class="org-field-label">来源文件夹（可多选，最多 30 个）</div>
                <div class="org-chips" id="orgSourceChips">${orgSourceChipsHtml()}</div>
                <div class="small muted" id="orgSourceCount">${sources.length ? `已选择 ${sources.length} 个来源文件夹` : '尚未选择来源文件夹（保存前请至少选择一个）'}</div>
              </div>
              <div class="org-source-btns">
                <button type="button" class="btn small primary" data-org-action="pick-source">选择目录…</button>
              </div>
            </div>
            <div class="hint org-source-tips">
              <div>来源限制：不能选择网盘根目录；不能选择「/电影」「/电视剧」或其子目录；不能与整理目标相同或互相包含；多个来源之间不能相同或互相包含；来源下的视频文件会被扫描并按设置整理（移动或复制）。</div>
            </div>
            <div class="org-target-box" id="orgTargetBox">${orgTargetBoxHtml()}</div>
          </section>

          <section class="card org-card">
            <h3>整理方式与选项</h3>
            <div class="org-mode-options">
              <label class="org-radio ${mode === 'move' ? 'on' : ''}">
                <input type="radio" name="orgMode" value="move" ${mode === 'move' ? 'checked' : ''}>
                <span><b>移动（move）</b><span class="small muted">源文件从原目录移走并重命名，不额外占用空间。默认。</span></span>
              </label>
              <label class="org-radio ${mode === 'copy' ? 'on' : ''}">
                <input type="radio" name="orgMode" value="copy" ${mode === 'copy' ? 'checked' : ''}>
                <span><b>复制（copy）</b><span class="small muted">保留源文件，在目标目录生成一份新文件；会多占一份空间。</span></span>
              </label>
            </div>
            <div class="banner warn" id="orgCopyHint" ${mode === 'copy' ? '' : 'hidden'}>复制模式会在网盘里多占一份与来源视频等大的空间，请确认剩余容量充足。</div>
            <div class="org-opt-grid">
              <div class="field">
                <label>媒体类型</label>
                <div class="org-radio-inline">
                  <label class="check-inline"><input type="radio" name="orgMediaTypes" value="all" ${mediaTypes === 'all' ? 'checked' : ''}> 全部</label>
                  <label class="check-inline"><input type="radio" name="orgMediaTypes" value="movie" ${mediaTypes === 'movie' ? 'checked' : ''}> 仅电影</label>
                  <label class="check-inline"><input type="radio" name="orgMediaTypes" value="tv" ${mediaTypes === 'tv' ? 'checked' : ''}> 仅剧集</label>
                </div>
              </div>
              <label class="check-inline org-check"><input type="checkbox" id="orgCategoryEnabled" ${s.categoryEnabled !== false ? 'checked' : ''}> 启用分类（按分类策略归入子分类目录）</label>
              <label class="check-inline org-check"><input type="checkbox" id="orgOverwrite" ${s.overwrite ? 'checked' : ''}> 允许覆盖目标位置已存在的同名文件</label>
              <div class="hint">覆盖开关默认关闭：关闭时，目标已存在同名文件会标记为「冲突」并跳过；开启后新文件会覆盖旧文件，旧文件进入 115 网盘回收站（可在回收站恢复）。开启保存时会再次确认。</div>
            </div>
          </section>

          <section class="card org-card">
            <h3>过滤规则</h3>
            <div class="field">
              <label>视频扩展名（逗号或空格分隔；自动补点）</label>
              <textarea id="orgExtensions" rows="2" spellcheck="false">${esc(extensions.join(', '))}</textarea>
            </div>
            <div class="field">
              <label>排除词（每行一个或逗号分隔；文件名/路径包含则跳过，不区分大小写）</label>
              <textarea id="orgExcludeWords" rows="2" spellcheck="false">${esc(excludeWords.join('\n'))}</textarea>
            </div>
            <div class="org-num-row">
              <div class="field"><label>最小大小（MB）</label><input id="orgMinSizeMB" type="number" min="0" step="1" value="${esc(s.minSizeMB != null ? s.minSizeMB : 50)}"></div>
              <div class="field"><label>最大扫描深度</label><input id="orgMaxDepth" type="number" min="1" max="30" step="1" value="${esc(s.maxDepth != null ? s.maxDepth : 10)}"></div>
              <div class="field"><label>最大视频数</label><input id="orgMaxItems" type="number" min="1" max="10000" step="1" value="${esc(s.maxItems != null ? s.maxItems : 2000)}"></div>
            </div>
            <div class="hint">小于最小大小的视频（预告、样片等）会被过滤；超过最大视频数时扫描会失败并提示，请缩小来源或调大上限。</div>
          </section>

          <section class="card wide org-card">
            <h3>命名模板</h3>
            <div class="org-template-grid">
              <div class="field">
                <div class="org-field-head"><label for="orgMovieTemplate">电影模板</label><button type="button" class="btn small ghost" data-org-action="reset-movie-template">恢复默认</button></div>
                <textarea id="orgMovieTemplate" class="org-template" rows="3" spellcheck="false">${esc(s.movieTemplate || ORG_DEFAULT_MOVIE_TEMPLATE)}</textarea>
              </div>
              <div class="field">
                <div class="org-field-head"><label for="orgTvTemplate">剧集模板</label><button type="button" class="btn small ghost" data-org-action="reset-tv-template">恢复默认</button></div>
                <textarea id="orgTvTemplate" class="org-template" rows="3" spellcheck="false">${esc(s.tvTemplate || ORG_DEFAULT_TV_TEMPLATE)}</textarea>
              </div>
            </div>
            <div class="small muted">模板用 <code>/</code> 分隔目录与文件名；支持 <code>{{变量}}</code> 与 <code>{% if 变量 %}…{% endif %}</code> 条件。常用变量：</div>
            ${orgTemplateVarsHtml()}
          </section>

          <section class="card org-card">
            <h3>TMDB 识别</h3>
            <label class="check-inline org-check"><input type="checkbox" id="orgTmdbEnabled" ${meta.tmdbEnabled !== false && (s.metadata || {}).tmdbEnabled !== false ? 'checked' : ''}> 启用 TMDB 识别（关闭后仅按文件名解析）</label>
            <div class="field">
              <label for="orgTmdbKey">TMDB API Key（v3） <a class="org-link" href="https://www.themoviedb.org/settings/api" target="_blank" rel="noopener">申请 / 查看 API Key ↗</a></label>
              <div class="org-input-row">
                <input id="orgTmdbKey" type="password" autocomplete="new-password" placeholder="${meta.tmdbKeyConfigured ? `已配置（${esc(meta.tmdbKeyMasked || '••••••••')}），留空保持不变` : '输入 TMDB API Key（v3）'}">
                ${meta.tmdbKeyConfigured ? '<button type="button" class="btn small" data-org-action="clear-tmdb-key">清除</button>' : ''}
              </div>
              <div class="hint" id="orgTmdbKeyHint">${meta.tmdbKeyConfigured ? `当前已配置：<code>${esc(meta.tmdbKeyMasked || '••••••••')}</code>；输入新值会覆盖，留空保持不变。` : '尚未配置；还没有 Key？点击上方「申请 / 查看 API Key」登录 TMDB 免费申请 v3 Key。'}</div>
            </div>
            <div class="field">
              <label for="orgTmdbBase">API 地址</label>
              <input id="orgTmdbBase" value="${esc((s.metadata || {}).tmdbBase || 'https://api.themoviedb.org/3')}" placeholder="https://api.themoviedb.org/3">
            </div>
            <div class="field">
              <label for="orgTmdbProxy">代理（http/https URL，明文显示，可带账号密码；可留空）</label>
              <div class="org-input-row">
                <input id="orgTmdbProxy" type="text" autocomplete="off" placeholder="如 http://127.0.0.1:7890（留空不使用）" value="${esc(meta.tmdbProxy || '')}">
                ${meta.tmdbProxyConfigured ? '<button type="button" class="btn small" data-org-action="clear-tmdb-proxy">清除</button>' : ''}
              </div>
              <div class="hint" id="orgTmdbProxyHint">${meta.tmdbProxyConfigured ? '当前代理已明文填入上方输入框，可直接修改；点「清除」后保存可删除。' : '未配置代理；留空表示不使用代理。'}</div>
            </div>
            <div class="field">
              <label for="orgTmdbLanguage">语言</label>
              <input id="orgTmdbLanguage" value="${esc((s.metadata || {}).language || 'zh-CN')}" placeholder="zh-CN">
            </div>
            <div class="org-test-row">
              <button type="button" class="btn small" data-org-action="tmdb-test">测试连接（用当前表单值，不自动保存）</button>
            </div>
            <div id="orgTmdbTestResult">${orgTmdbTestHtml()}</div>
          </section>

          <section class="card org-card">
            <h3>自动整理</h3>
            <label class="check-inline org-check"><input type="checkbox" id="orgAutoEnabled" ${auto.enabled ? 'checked' : ''}> 启用自动整理定时任务</label>
            <div class="field">
              <label for="orgAutoMode">自动模式</label>
              <select id="orgAutoMode">
                <option value="preview" ${autoMode === 'preview' ? 'selected' : ''}>仅预览（按调度扫描生成计划，不执行）</option>
                <option value="execute-high-confidence" ${autoMode === 'execute-high-confidence' ? 'selected' : ''}>自动执行高置信度条目（ready 且无覆盖、无待确认）</option>
              </select>
            </div>
            <div class="org-num-row">
              <div class="field">
                <label for="orgAutoScheduleMode">调度方式</label>
                <select id="orgAutoScheduleMode">
                  <option value="daily" ${schedMode === 'daily' ? 'selected' : ''}>每日定时</option>
                  <option value="interval" ${schedMode === 'interval' ? 'selected' : ''}>固定间隔</option>
                </select>
              </div>
              <div class="field" id="orgAutoTimeField" ${schedMode === 'daily' ? '' : 'hidden'}>
                <label for="orgAutoTime">每日时间</label>
                <input id="orgAutoTime" type="time" value="${esc(schedule.time || '03:00')}">
              </div>
              <div class="field" id="orgAutoHoursField" ${schedMode === 'interval' ? '' : 'hidden'}>
                <label for="orgAutoHours">间隔（小时，1-168）</label>
                <input id="orgAutoHours" type="number" min="1" max="168" step="1" value="${esc(schedule.hours != null ? schedule.hours : 24)}">
              </div>
            </div>
            <div class="hint">自动整理按调度在后台扫描来源；「自动执行高置信度」只会执行 ready 且无覆盖、无待确认的条目，其余留在预览中等待人工确认。限流时自动任务会自动暂停/中断并按计划重试。</div>
            <div class="org-auto-status" id="orgAutoStatus">${orgAutoStatusHtml()}</div>
          </section>
        </div>

        <div class="org-savebar" id="orgSaveBar">
          <div class="org-savebar-info">
            <div class="small muted" id="orgSaveNotice">${esc(orgSaveNoticeText())}</div>
            <div id="orgSaveError" ${org.settingsError ? '' : 'hidden'}>${org.settingsError ? `<div class="banner warn">${esc(org.settingsError)}</div>` : ''}</div>
          </div>
          <button type="button" class="btn primary" id="orgSaveBtn" data-org-action="save-settings" ${saveBusy ? 'disabled' : ''}>${saveBusy ? '保存中…' : (running ? '保存自动整理设置' : '保存设置')}</button>
        </div>

        ${orgStrategyCardHtml()}
      </div>`;
  }

  function orgReadForm() {
    const org = state.organize;
    const running = Boolean(org.status && org.status.activeJob);
    // 自动整理：任务运行中也可保存
    const autoEnabled = Boolean((document.getElementById('orgAutoEnabled') || {}).checked);
    const autoModeEl = document.getElementById('orgAutoMode');
    const autoMode = autoModeEl && autoModeEl.value === 'execute-high-confidence' ? 'execute-high-confidence' : 'preview';
    const schedModeEl = document.getElementById('orgAutoScheduleMode');
    const schedMode = schedModeEl && schedModeEl.value === 'interval' ? 'interval' : 'daily';
    const timeEl = document.getElementById('orgAutoTime');
    const hoursEl = document.getElementById('orgAutoHours');
    const time = timeEl ? String(timeEl.value || '') : '03:00';
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return { ok: false, error: '自动整理时间格式应为 HH:MM' };
    const hours = hoursEl ? Number(hoursEl.value) : 24;
    if (!Number.isFinite(hours) || hours < 1 || hours > 168) return { ok: false, error: '自动整理间隔必须在 1-168 小时之间' };
    const auto = { enabled: autoEnabled, mode: autoMode, schedule: { mode: schedMode, time, hours: Math.round(hours) } };
    if (running) return { ok: true, payload: { auto } };

    const sources = (org.sourceDraft || []).map((f) => ({ cid: String(f.cid), name: f.name || '', path: f.path || '' })).filter((f) => f.cid);
    if (!sources.length) return { ok: false, error: '请至少选择一个来源文件夹' };
    const targetDraft = orgDefaultTargetDraft({ targetRoot: org.targetDraft || { cid: '0' } });
    if (targetDraft.cid !== '0' && !targetDraft.path) return { ok: false, error: '请重新选择整理目标文件夹' };
    if (targetDraft.cid !== '0') {
      for (const src of sources) {
        const sp = src.path || '';
        if (!sp) continue;
        if (sp === targetDraft.path || sp.startsWith(`${targetDraft.path}/`) || targetDraft.path.startsWith(`${sp}/`)) {
          return { ok: false, error: `来源「${sp}」不能与整理目标「${targetDraft.path}」相同或互相包含` };
        }
      }
    }

    const modeEl = document.querySelector('input[name="orgMode"]:checked');
    const mode = modeEl && modeEl.value === 'copy' ? 'copy' : 'move';
    const mtEl = document.querySelector('input[name="orgMediaTypes"]:checked');
    const mediaTypes = mtEl && ['all', 'movie', 'tv'].includes(mtEl.value) ? mtEl.value : 'all';
    const categoryEnabled = Boolean((document.getElementById('orgCategoryEnabled') || {}).checked);
    const overwrite = Boolean((document.getElementById('orgOverwrite') || {}).checked);
    const movieTemplate = String(((document.getElementById('orgMovieTemplate') || {}).value) || '').trim();
    const tvTemplate = String(((document.getElementById('orgTvTemplate') || {}).value) || '').trim();
    if (!movieTemplate) return { ok: false, error: '电影模板不能为空' };
    if (!tvTemplate) return { ok: false, error: '剧集模板不能为空' };
    const extensions = String(((document.getElementById('orgExtensions') || {}).value) || '')
      .split(/[,，\s]+/)
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean)
      .map((x) => (x.startsWith('.') ? x : `.${x}`));
    if (!extensions.length) return { ok: false, error: '至少保留一个视频扩展名' };
    const excludeWords = String(((document.getElementById('orgExcludeWords') || {}).value) || '')
      .split(/[,，\n]+/)
      .map((x) => x.trim())
      .filter(Boolean);
    const minSizeMB = Number((document.getElementById('orgMinSizeMB') || {}).value);
    const maxDepth = Number((document.getElementById('orgMaxDepth') || {}).value);
    const maxItems = Number((document.getElementById('orgMaxItems') || {}).value);
    if (!Number.isFinite(minSizeMB) || minSizeMB < 0) return { ok: false, error: '最小大小必须是不小于 0 的数字' };
    if (!Number.isFinite(maxDepth) || maxDepth < 1 || maxDepth > 30) return { ok: false, error: '最大扫描深度必须在 1-30 之间' };
    if (!Number.isFinite(maxItems) || maxItems < 1 || maxItems > 10000) return { ok: false, error: '最大视频数必须在 1-10000 之间' };

    const tmdbEnabled = Boolean((document.getElementById('orgTmdbEnabled') || {}).checked);
    const keyEl = document.getElementById('orgTmdbKey');
    const keyVal = keyEl ? String(keyEl.value || '').trim() : '';
    const baseEl = document.getElementById('orgTmdbBase');
    const tmdbBase = String((baseEl && baseEl.value) || '').trim();
    if (tmdbBase && !/^https?:\/\//i.test(tmdbBase)) return { ok: false, error: 'TMDB API 地址必须以 http:// 或 https:// 开头' };
    const proxyEl = document.getElementById('orgTmdbProxy');
    const proxyVal = proxyEl ? String(proxyEl.value || '').trim() : '';
    if (proxyVal && !/^https?:\/\//i.test(proxyVal)) return { ok: false, error: 'TMDB 代理地址必须以 http:// 或 https:// 开头' };
    const langEl = document.getElementById('orgTmdbLanguage');
    const language = String((langEl && langEl.value) || '').trim() || 'zh-CN';

    const metadata = { tmdbEnabled, tmdbBase: tmdbBase || 'https://api.themoviedb.org/3', language };
    if (keyVal) metadata.tmdbKey = keyVal;
    else if (org.clearTmdbKey) metadata.clearTmdbKey = true;
    if (proxyVal) metadata.tmdbProxy = proxyVal;
    else if (org.clearTmdbProxy) metadata.clearTmdbProxy = true;

    return {
      ok: true,
      payload: {
        targetRoot: { cid: targetDraft.cid, name: targetDraft.name, path: targetDraft.path },
        sourceFolders: sources,
        mode,
        mediaTypes,
        categoryEnabled,
        movieTemplate,
        tvTemplate,
        overwrite,
        extensions,
        excludeWords,
        minSizeMB: Math.round(minSizeMB),
        maxDepth: Math.round(maxDepth),
        maxItems: Math.round(maxItems),
        metadata,
        auto,
      },
    };
  }

  async function saveOrganizeSettings() {
    const org = state.organize;
    if (org.saveBusy) return;
    orgShowSettingsError('');
    const parsed = orgReadForm();
    if (!parsed.ok) {
      orgShowSettingsError(parsed.error);
      toast(parsed.error, 'error');
      return;
    }
    const payload = parsed.payload;
    const running = Boolean(org.status && org.status.activeJob);
    if (!running && payload.overwrite && !(org.settings && org.settings.overwrite)) {
      const ok = await confirmDialog('确认开启覆盖旧文件', '开启后，目标位置已存在的同名文件会被新文件覆盖，旧文件将进入 115 网盘回收站（可在回收站恢复）。是否继续保存？');
      if (!ok) return;
    }
    org.saveBusy = true;
    orgRefreshSaveBar();
    try {
      const data = await api('/api/organize/settings', { method: 'POST', body: payload });
      if (data && data.settings) org.settings = data.settings;
      if (data && data.strategy && typeof data.strategy === 'object') {
        org.strategy = data.strategy;
        if (typeof data.strategy.yaml === 'string') org.strategyYaml = data.strategy.yaml;
        org.strategyError = '';
      }
      org.tmdbMeta = orgMetaFromSettings(org.settings);
      org.sourceDraft = orgDefaultSourceDraft(org.settings);
      org.targetDraft = orgDefaultTargetDraft(org.settings);
      org.clearTmdbKey = false;
      org.clearTmdbProxy = false;
      org.settingsError = '';
      org.history = { loaded: false, loading: false, error: '', items: [], detailId: '', detail: null, detailLoading: false, detailError: '' };
      org.saveBusy = false;
      await loadOrganize({ forceStrategy: true });
      if (state.view === 'organize') renderOrganize();
      toast('设置已保存', 'ok');
    } catch (err) {
      org.saveBusy = false;
      if (err && err.needLogin) { showLogin(); return; }
      const msg = orgSettingsErrorText(err);
      orgShowSettingsError(msg);
      orgRefreshSaveBar();
      toast(`保存失败：${msg}`, 'error');
    }
  }

  // ---------------------------------------------------------- TMDB 测试连接

  function orgTmdbTestHtml() {
    const t = state.organize.tmdbTest;
    if (!t) return '';
    if (t.loading) return '<div class="banner org-result">正在测试 TMDB 连接…</div>';
    if (t.error) return `<div class="banner warn">测试失败：${esc(t.error)}</div>`;
    const r = t.result || {};
    if (r.ok) {
      return `<div class="banner ok">✓ ${esc(r.message || 'TMDB 连接成功')}${r.latencyMs != null ? `（${esc(r.latencyMs)} ms）` : ''}${r.source ? ` · 来源：${esc(r.source)}` : ''}</div>`;
    }
    return `<div class="banner warn">✗ 连接失败：${esc(r.message || r.error || '未知错误')}${r.code ? ` [${esc(r.code)}]` : ''}${r.detail ? `（${esc(r.detail)}）` : ''}</div>`;
  }

  function orgRefreshTmdbTest() {
    const el = document.getElementById('orgTmdbTestResult');
    if (el) el.innerHTML = orgTmdbTestHtml();
  }

  async function testOrganizeTmdb() {
    const org = state.organize;
    if (org.tmdbTest && org.tmdbTest.loading) return;
    const body = {};
    const keyEl = document.getElementById('orgTmdbKey');
    const keyVal = keyEl ? String(keyEl.value || '').trim() : '';
    if (keyVal) body.tmdbKey = keyVal;
    if (org.clearTmdbKey) body.clearTmdbKey = true;
    const baseEl = document.getElementById('orgTmdbBase');
    const tmdbBase = String((baseEl && baseEl.value) || '').trim();
    if (tmdbBase) body.tmdbBase = tmdbBase;
    const proxyEl = document.getElementById('orgTmdbProxy');
    const proxyVal = proxyEl ? String(proxyEl.value || '').trim() : '';
    if (proxyVal) body.tmdbProxy = proxyVal;
    if (org.clearTmdbProxy) body.clearTmdbProxy = true;
    org.tmdbTest = { loading: true };
    orgRefreshTmdbTest();
    try {
      const res = await api('/api/organize/tmdb/test', { method: 'POST', body });
      org.tmdbTest = { result: res && typeof res === 'object' ? res : { ok: true, message: '连接成功' } };
    } catch (err) {
      if (err && err.needLogin) { org.tmdbTest = null; orgRefreshTmdbTest(); showLogin(); return; }
      org.tmdbTest = { error: orgErrorText(err) };
    }
    orgRefreshTmdbTest();
  }

  // ---------------------------------------------------------- 模板默认值

  function orgResetTemplate(which) {
    const id = which === 'tv' ? 'orgTvTemplate' : 'orgMovieTemplate';
    const el = document.getElementById(id);
    if (!el) return;
    el.value = which === 'tv' ? ORG_DEFAULT_TV_TEMPLATE : ORG_DEFAULT_MOVIE_TEMPLATE;
    el.focus();
    toast(`${which === 'tv' ? '剧集' : '电影'}模板已恢复默认（尚未保存）`, 'ok');
  }

  // ============================================================ 影视整理 · 扫描预览

  function orgItemEpisodeText(it) {
    if (!it || it.mediaType !== 'tv') return '';
    const s = it.season != null && it.season !== '' ? `S${String(it.season).padStart(2, '0')}` : '';
    let e = '';
    if (it.episode != null && it.episode !== '') {
      const a = String(it.episode).padStart(2, '0');
      if (it.episodeEnd != null && it.episodeEnd !== '' && String(it.episodeEnd) !== String(it.episode)) {
        e = `E${a}-E${String(it.episodeEnd).padStart(2, '0')}`;
      } else {
        e = `E${a}`;
      }
    }
    const base = [s, e].filter(Boolean).join('');
    if (it.episodeTitle) return base ? `${base} · ${it.episodeTitle}` : it.episodeTitle;
    return base;
  }

  function orgItemConflictText(it) {
    if (!it) return '';
    const c = it.conflict;
    if (!c) return it.status === 'conflict' ? '存在冲突，需先解决' : '';
    if (typeof c === 'string') return c;
    if (c.detail) return String(c.detail);
    if (c.message) return String(c.message);
    const t = c.type || c.code || '';
    const map = {
      'invalid-path': '目标路径非法',
      'target-is-file': '目标目录位置被同名文件占用',
      'target-exists': '目标位置已存在同名文件',
      'source-name-exists': '目标目录已有与源文件同名的文件',
      'same-file': '源文件与目标是同一个文件',
      'check-failed': '冲突检查失败（无法确认目标是否存在）',
    };
    return map[t] || String(t || '存在冲突');
  }

  function orgItemErrorText(it) {
    if (!it || !it.error) return '';
    const e = it.error;
    if (typeof e === 'string') return e;
    if (typeof e === 'object') return String(e.message || e.code || '') || '未知错误';
    return String(e);
  }

  function orgItemStatusInfo(it) {
    const status = (it && it.status) || 'unknown';
    const info = ORG_ITEM_STATUS[status] || { label: status || '未知', tone: 'plain' };
    return info;
  }

  function orgItemStatusTag(status) {
    const info = ORG_ITEM_STATUS[status] || { label: status || '未知', tone: 'plain' };
    return `<span class="tag ${info.tone}">${esc(info.label)}</span>`;
  }

  function orgScanningNow() {
    const org = state.organize;
    const st = org.status || {};
    const plan = org.plan;
    if (org.scanBusy) return true;
    if (st.activeJob && ['queued', 'scanning'].includes(st.activeJob.state)) return true;
    if (plan && ['queued', 'scanning'].includes(plan.state)) return true;
    if (org.scanPending && Date.now() - org.scanPending < 6000) return true;
    return false;
  }

  function orgLinkageHtml(linkage) {
    if (!linkage || typeof linkage !== 'object') return '';
    const tone = (v) => (v === 'ok' ? 'ok' : v === 'failed' ? 'danger' : v === 'partial' ? 'warn' : 'plain');
    const label = (v) => (v === 'ok' ? '已更新' : v === 'failed' ? '失败' : v === 'partial' ? '部分完成' : v === 'skipped' ? '未涉及' : (v || '—'));
    const bits = [];
    if (linkage.index) bits.push(`<span class="tag ${tone(linkage.index)}">网盘索引：${esc(label(linkage.index))}</span>`);
    if (linkage.strm) bits.push(`<span class="tag ${tone(linkage.strm)}">STRM 目录：${esc(label(linkage.strm))}</span>`);
    if (linkage.mediaProxy) bits.push(`<span class="tag ${tone(linkage.mediaProxy)}">媒体反代缓存：${esc(label(linkage.mediaProxy))}</span>`);
    const details = Array.isArray(linkage.details) ? linkage.details.filter(Boolean).map((d) => String(d)) : [];
    if (!bits.length && !details.length) return '';
    return `<div class="org-linkage"><div class="org-linkage-tags">${bits.join('')}</div>${details.length ? `<div class="small muted org-linkage-detail">${details.slice(0, 8).map((d) => esc(d)).join('；')}${details.length > 8 ? '…' : ''}</div>` : ''}</div>`;
  }

  function orgPlanWarningsHtml(warnings) {
    const list = Array.isArray(warnings) ? warnings.map((w) => (typeof w === 'string' ? w : (w && (w.message || w.code)) || String(w))).filter(Boolean) : [];
    if (!list.length) return '';
    return `<div class="banner warn org-warnings"><b>提示（${list.length}）：</b><ul>${list.slice(0, 8).map((w) => `<li>${esc(w)}</li>`).join('')}${list.length > 8 ? `<li>…另有 ${list.length - 8} 条</li>` : ''}</ul></div>`;
  }

  function orgPlanSummaryHtml(plan) {
    if (!plan) return '';
    const org = state.organize;
    const st = org.status || {};
    const active = st.activeJob || null;
    const c = plan.counts || {};
    const items = Array.isArray(plan.items) ? plan.items : [];
    const est = plan.estimated || {};
    const stateName = plan.state || '';
    const phaseText = ORG_PHASE_TEXT[plan.phase] || plan.phase || '';
    const scanning = ['queued', 'scanning'].includes(stateName) || orgScanningNow();
    const executing = ['executing', 'running', 'paused', 'paused-by-throttle'].includes(stateName);
    const terminal = ['completed', 'failed', 'cancelled', 'interrupted', 'rate-limited'].includes(stateName);
    const stale = Boolean(plan.stale);
    const staleReason = plan.staleReason ? (ORG_STALE_TEXT[plan.staleReason] || plan.staleReason) : '规则或设置已变化';
    const progress = orgScanProgressInfo();
    const num = (v) => Number(v) || 0;
    const doneN = items.filter((it) => ['done', 'partial', 'failed', 'skipped', 'unknown'].includes(it.status)).length;
    const execPct = items.length ? Math.floor((doneN / items.length) * 100) : 0;
    const errText = plan.error ? (typeof plan.error === 'string' ? plan.error : (plan.error.message || plan.error.code || '')) : '';
    return `
      <section class="card wide org-plan-card" id="orgPlanCard">
        <div class="org-plan-head">
          <div class="org-plan-title">
            <h3>当前计划 <span class="mono org-plan-id">${esc(plan.jobId || '')}</span></h3>
            <div class="org-plan-tags">
              <span class="tag ${plan.auto ? 'warn' : 'plain'}">${plan.auto ? '自动整理' : '手动扫描'}</span>
              <span class="tag ${orgToneForState(stateName)}">${esc(ORG_STATE_TEXT[stateName] || stateName || '—')}</span>
              ${phaseText && (scanning || executing) ? `<span class="tag plain">${esc(phaseText)}</span>` : ''}
              ${stale ? '<span class="tag danger">已过期</span>' : ''}
            </div>
          </div>
          <div class="small muted">创建于 ${esc(orgTime(plan.createdAt))}${plan.updatedAt ? ` · 更新于 ${esc(orgTime(plan.updatedAt))}` : ''}</div>
        </div>
        ${stale ? `<div class="banner warn">计划已过期：${esc(staleReason)}。请重新扫描后再执行；旧计划的勾选与修正不会用于新计划。</div>` : ''}
        ${scanning ? `<div class="banner org-result"><div class="org-scan-line"><span class="tag warn">扫描中</span> ${esc(progress && progress.text ? progress.text : (active && active.phase === 'scan' ? '正在扫描来源文件夹…' : '正在准备扫描…'))}</div>${progress && progress.pct != null ? `<div class="progress"><i style="width:${progress.pct}%"></i></div>` : ''}</div>` : ''}
        ${executing ? `<div class="org-exec-progress"><div class="org-scan-line"><span class="tag warn">执行中</span> 已处理 ${doneN}/${items.length} 项（完成 ${num(c.done)}，部分 ${num(c.partial)}，失败 ${num(c.failed)}，跳过 ${num(c.skipped)}）</div><div class="progress"><i style="width:${execPct}%"></i></div></div>` : ''}
        ${errText ? `<div class="banner warn">任务错误：${esc(errText)}</div>` : ''}
        <div class="org-summary-grid">
          <div class="org-stat"><span class="org-stat-num">${esc(items.length)}</span><span class="org-stat-label">条目</span></div>
          <div class="org-stat"><span class="org-stat-num org-ok-text">${esc(num(c.ready))}</span><span class="org-stat-label">就绪</span></div>
          <div class="org-stat"><span class="org-stat-num org-warn-text">${esc(num(c.needsConfirm))}</span><span class="org-stat-label">待确认</span></div>
          <div class="org-stat"><span class="org-stat-num org-danger-text">${esc(num(c.conflicts))}</span><span class="org-stat-label">冲突</span></div>
          <div class="org-stat"><span class="org-stat-num">${esc(num(c.excluded))}</span><span class="org-stat-label">已排除</span></div>
          <div class="org-stat"><span class="org-stat-num org-ok-text">${esc(num(c.done))}</span><span class="org-stat-label">已完成</span></div>
          <div class="org-stat"><span class="org-stat-num org-danger-text">${esc(num(c.failed))}</span><span class="org-stat-label">失败</span></div>
          <div class="org-stat"><span class="org-stat-num">${esc(num(c.skipped))}</span><span class="org-stat-label">已跳过 / 未知</span></div>
        </div>
        <div class="org-plan-meta small muted">
          <span>动作：${plan.items && plan.items[0] && plan.items[0].action === 'copy' ? '复制（copy）' : '移动（move）'}</span>
          ${est.batches != null ? `<span>预计批次：${esc(num(est.batches))}</span>` : ''}
          ${est.requests != null ? `<span>预计请求：${esc(num(est.requests))}</span>` : ''}
          ${est.seconds != null ? `<span>预计耗时：约 ${esc(num(est.seconds))} 秒</span>` : ''}
          ${plan.sourceFolders && plan.sourceFolders.length ? `<span>来源：${esc(plan.sourceFolders.map((s) => orgSourceLabel(s)).slice(0, 3).join('、'))}${plan.sourceFolders.length > 3 ? ` 等 ${plan.sourceFolders.length} 个` : ''}</span>` : ''}
        </div>
        ${orgPlanWarningsHtml(plan.warnings)}
        ${terminal ? orgLinkageHtml(plan.linkage) : ''}
      </section>`;
  }

  function orgResultHtml(plan) {
    if (!plan) return '';
    const stateName = plan.state || '';
    const terminal = ['completed', 'failed', 'cancelled', 'interrupted', 'rate-limited'].includes(stateName);
    if (!terminal) return '';
    const c = plan.counts || {};
    const num = (v) => Number(v) || 0;
    const items = Array.isArray(plan.items) ? plan.items : [];
    const failed = items.filter((it) => ['failed', 'unknown', 'partial'].includes(it.status));
    const tone = stateName === 'completed' ? 'ok' : (stateName === 'failed' || stateName === 'interrupted' || stateName === 'rate-limited' ? 'danger' : 'warn');
    const titleMap = {
      completed: '整理完成',
      failed: '任务失败',
      cancelled: '任务已取消',
      interrupted: '任务被中断',
      'rate-limited': '触发限流，任务被中断',
    };
    const extra = stateName === 'rate-limited'
      ? '可稍后在「风控与限流」中调整限流参数，等待冷却结束后重试失败项或重新扫描。'
      : stateName === 'interrupted'
        ? '任务可能因重启或异常中断；已完成条目不会回滚，可重试失败项。'
        : stateName === 'failed'
          ? '请查看错误信息与条目状态；修复后重试失败项或重新扫描。'
          : '';
    const errText = plan.error ? (typeof plan.error === 'string' ? plan.error : (plan.error.message || plan.error.code || '')) : '';
    return `
      <section class="card wide org-result-card">
        <div class="banner ${tone === 'ok' ? 'ok' : tone === 'danger' ? 'danger' : 'warn'} org-result-banner">
          <div class="org-result-title">${esc(titleMap[stateName] || ORG_STATE_TEXT[stateName] || stateName)}${plan.finishedAt ? ` · ${esc(orgTime(plan.finishedAt))}` : ''}</div>
          <div class="org-result-counts">
            <span class="tag ok">完成 ${esc(num(c.done))}</span>
            <span class="tag warn">部分完成 ${esc(num(c.partial))}</span>
            <span class="tag danger">失败 ${esc(num(c.failed))}</span>
            <span class="tag plain">已跳过 ${esc(num(c.skipped))}</span>
            <span class="tag plain">结果未知 ${esc(num(c.unknown))}</span>
          </div>
          ${errText ? `<div class="org-result-error">错误：${esc(errText)}</div>` : ''}
          ${extra ? `<div class="small">${esc(extra)}</div>` : ''}
          ${failed.length ? `<div class="org-result-actions"><button type="button" class="btn small" data-org-action="retry-failed" ${org.retryBusy ? 'disabled' : ''}>${org.retryBusy ? '重试中…' : `重试失败项（${failed.length}）`}</button></div>` : ''}
        </div>
        ${orgLinkageHtml(plan.linkage)}
      </section>`;
  }

  function orgSelectionInfoText() {
    const org = state.organize;
    const plan = org.plan;
    const items = plan && Array.isArray(plan.items) ? plan.items : [];
    const selected = orgSelectedItems();
    const pickable = items.filter(orgSelectable).length;
    const ow = selected.filter(orgItemHasOverwrite).length;
    const skipped = items.filter((it) => orgSelectable(it) && !org.selected.has(String(it.id))).length;
    const conflict = items.filter((it) => it.conflict || it.status === 'conflict').length;
    const parts = [`已选 <b>${selected.length}</b> / 可选 ${pickable}`];
    if (ow) parts.push(`<span class="org-danger-text">其中将覆盖 ${ow} 项（执行时需二次确认）</span>`);
    if (skipped) parts.push(`未选的 ${skipped} 项执行时会标记为「已跳过」`);
    if (conflict) parts.push(`冲突 ${conflict} 项不可选`);
    if (org.selectionTouched) parts.push('<span class="tag plain">已手动调整</span>');
    return parts.join(' · ');
  }

  function orgUpdateSelUi() {
    const org = state.organize;
    const info = document.getElementById('orgSelInfo');
    if (info) info.innerHTML = orgSelectionInfoText();
    const btn = document.getElementById('orgExecBtn');
    const plan = org.plan;
    if (btn && plan) {
      const st = org.status || {};
      const active = st.activeJob || null;
      const executable = plan.state === 'preview' && !plan.stale && !active;
      const selected = orgSelectedItems();
      btn.disabled = !(executable && selected.length && !org.execBusy);
      btn.textContent = org.execBusy ? '提交中…' : `执行选中（${selected.length}）`;
    }
  }

  function orgApplySelectionDom() {
    const org = state.organize;
    const tabEl = document.getElementById('orgTab');
    if (!tabEl) return;
    tabEl.querySelectorAll('input[data-org-select]').forEach((cb) => {
      cb.checked = org.selected.has(String(cb.dataset.orgSelect));
    });
    tabEl.querySelectorAll('tr[data-org-item]').forEach((tr) => {
      tr.classList.toggle('sel', org.selected.has(String(tr.dataset.orgItem)));
    });
  }

  function orgToggleItem(id, checked) {
    const org = state.organize;
    const key = String(id);
    const plan = org.plan;
    const items = plan && Array.isArray(plan.items) ? plan.items : [];
    const it = items.find((x) => String(x.id) === key);
    if (!it || !orgSelectable(it)) {
      orgApplySelectionDom();
      return;
    }
    if (checked) org.selected.add(key);
    else org.selected.delete(key);
    org.selectionTouched = true;
    orgApplySelectionDom();
    orgUpdateSelUi();
  }

  function orgSelectAllReady() {
    const org = state.organize;
    const plan = org.plan;
    if (!plan || plan.state !== 'preview' || plan.stale) {
      toast('只有预览中且未过期的计划可以调整勾选', 'error');
      return;
    }
    const items = Array.isArray(plan.items) ? plan.items : [];
    for (const it of items) {
      if (orgSelectable(it) && it.status === 'ready' && !orgItemHasOverwrite(it)) org.selected.add(String(it.id));
    }
    org.selectionTouched = true;
    orgApplySelectionDom();
    orgUpdateSelUi();
  }

  function orgSelectNone() {
    const org = state.organize;
    const plan = org.plan;
    if (!plan || plan.state !== 'preview' || plan.stale) {
      toast('只有预览中且未过期的计划可以调整勾选', 'error');
      return;
    }
    org.selected.clear();
    org.selectionTouched = true;
    orgApplySelectionDom();
    orgUpdateSelUi();
  }

  function orgItemRowHtml(it, opts) {
    const org = state.organize;
    const selectable = orgSelectable(it);
    const id = String(it.id != null ? it.id : '');
    const checked = org.selected.has(id);
    const editable = Boolean(opts && opts.editable);
    const canPick = selectable && editable;
    const conflictText = orgItemConflictText(it);
    const errText = orgItemErrorText(it);
    const resultNote = it.result && it.result.note ? String(it.result.note) : '';
    const ow = orgItemHasOverwrite(it);
    const extraCount = Array.isArray(it.attachments) ? it.attachments.length : 0;
    const overriddenAuto = Boolean(it.overridden || it.categoryOverridden || it.targetOverridden);
    const isExcluded = it.status === 'excluded' || it.excluded === true;
    const typeLabel = it.mediaType === 'movie' ? '电影' : (it.mediaType === 'tv' ? '剧集' : '未识别');
    const typeTone = it.mediaType === 'movie' ? 'ok' : (it.mediaType === 'tv' ? 'plain' : 'warn');
    const confText = ORG_CONFIDENCE_TEXT[it.confidence] || '';
    const confTone = it.confidence === 'high' ? 'ok' : (it.confidence === 'low' ? 'danger' : 'warn');
    const epText = orgItemEpisodeText(it);
    const reasons = Array.isArray(it.reasons) && it.reasons.length ? it.reasons.map((r) => String(r)).join('；') : '';
    const catText = it.category || (it.extra ? '（额外/花絮）' : '');
    const dirText = it.targetDirPath || '';
    const nameText = it.targetName || '';
    const rowCls = [
      'org-item-row',
      checked ? 'sel' : '',
      conflictText || it.status === 'conflict' ? 'has-conflict' : '',
      ow ? 'has-overwrite' : '',
      isExcluded ? 'is-excluded' : '',
      ['failed', 'unknown', 'partial'].includes(it.status) ? 'is-failed' : '',
    ].filter(Boolean).join(' ');
    return `
      <tr class="${rowCls}" data-org-item="${esc(id)}">
        <td class="org-col-check">
          ${selectable
            ? `<input type="checkbox" data-org-select="${esc(id)}" ${checked ? 'checked' : ''} ${canPick ? '' : 'disabled'} aria-label="选择条目">`
            : `<span class="org-lock" title="${esc(isExcluded ? '已排除，不参与执行；可点「恢复自动」撤销' : '冲突条目不可选择；请先修正目标位置或排除')}">${isExcluded ? '🚫' : '⛔'}</span>`}
        </td>
        <td class="org-col-src">
          <div class="org-src-name" title="${esc(it.sourceName || '')}">${esc(it.sourceName || '（无文件名）')}</div>
          <div class="small muted" title="${esc(it.sourceRelPath || '')}">${esc(it.sourceRelPath || '')}</div>
          <div class="org-item-tags">
            ${it.fileExt ? `<span class="tag plain">${esc(it.fileExt)}</span>` : ''}
            ${it.size != null ? `<span class="small muted">${esc((Number(it.size) / (1024 * 1024)).toFixed(1))} MB</span>` : ''}
            ${extraCount ? `<span class="tag plain" title="会一并处理同目录的附件/字幕">附件 ${esc(extraCount)}</span>` : ''}
          </div>
        </td>
        <td class="org-col-recognize">
          <div class="org-rec-title">${esc(it.title || '（未识别标题）')}${it.year ? ` <span class="org-rec-year">(${esc(it.year)})</span>` : ''}</div>
          <div class="org-item-tags">
            <span class="tag ${typeTone}">${esc(typeLabel)}</span>
            ${epText ? `<span class="tag plain">${esc(epText)}</span>` : ''}
            ${it.extra ? '<span class="tag warn">额外/花絮</span>' : ''}
            ${confText ? `<span class="tag ${confTone}" title="${esc(reasons || '识别置信度')}">置信度：${esc(confText)}</span>` : ''}
            ${it.tmdbId ? `<span class="tag plain" title="TMDB ID">TMDB ${esc(it.tmdbId)}</span>` : ''}
          </div>
          ${reasons ? `<div class="small muted org-why" title="${esc(reasons)}">${esc(reasons)}</div>` : ''}
        </td>
        <td class="org-col-category">
          ${catText ? `<span class="org-cat-text">${esc(catText)}</span>` : '<span class="muted">—</span>'}
          ${it.categoryOverridden ? '<div><span class="tag warn">手动</span></div>' : ''}
        </td>
        <td class="org-col-target">
          <div class="mono org-target-dir" title="${esc(dirText)}">${esc(dirText || '—')}</div>
          <div class="mono org-target-name" title="${esc(nameText)}">${esc(nameText || '—')}</div>
          <div class="org-item-tags">
            ${it.targetOverridden ? '<span class="tag warn">手动目标</span>' : ''}
            ${ow ? '<span class="tag danger" title="执行时会覆盖目标位置已存在的同名文件，旧文件进入回收站">将覆盖</span>' : ''}
            ${it.action === 'copy' ? '<span class="tag plain">复制</span>' : ''}
          </div>
        </td>
        <td class="org-col-status">
          ${orgItemStatusTag(it.status)}
          ${conflictText ? `<div class="small org-danger-text org-conflict-text">⚠ ${esc(conflictText)}</div>` : ''}
          ${ow && it.status !== 'excluded' ? '<div class="small org-danger-text">覆盖旧文件（进回收站）</div>' : ''}
          ${errText ? `<div class="small org-danger-text">${esc(errText)}</div>` : ''}
          ${resultNote && !errText ? `<div class="small muted">${esc(resultNote)}</div>` : ''}
        </td>
        <td class="org-col-ops">
          ${editable ? `<button type="button" class="btn small" data-org-edit="${esc(id)}">修正</button>` : ''}
          ${editable && !isExcluded ? `<button type="button" class="btn small ghost" data-org-exclude="${esc(id)}" title="排除该条目，不参与整理">排除</button>` : ''}
          ${editable && (isExcluded || overriddenAuto) ? `<button type="button" class="btn small ghost" data-org-restore="${esc(id)}" title="丢弃手动修正与排除，恢复自动识别/路径">恢复自动</button>` : ''}
          ${!editable && !selectable ? '' : ''}
        </td>
      </tr>`;
  }

  function orgPreviewHtml() {
    const org = state.organize;
    const st = org.status || {};
    const plan = org.plan;
    const active = st.activeJob || null;
    const scanning = orgScanningNow();
    const deps = st.dependencies || {};
    const blocked = deps.loggedIn === false;
    const items = plan && Array.isArray(plan.items) ? plan.items : [];
    const executable = Boolean(plan && plan.state === 'preview' && !plan.stale && !active);
    const editing = Boolean(plan && plan.state === 'preview' && !plan.stale && !active);
    const selected = orgSelectedItems();
    const selectedOverwrite = selected.filter(orgItemHasOverwrite).length;
    const failedCount = items.filter((it) => ['failed', 'unknown', 'partial'].includes(it.status)).length;
    const stateName = plan ? plan.state || '' : '';
    const terminal = ['completed', 'failed', 'cancelled', 'interrupted', 'rate-limited'].includes(stateName);
    const activeOther = Boolean(active && !['queued', 'scanning'].includes(active.state));
    const progress = orgScanProgressInfo();
    const canScan = !scanning && !active && !org.scanBusy;
    let hint = '';
    if (!plan && !scanning) hint = '还没有扫描计划：点击「重新扫描」检查来源文件夹并生成整理预览，扫描不会改动网盘文件。';
    else if (scanning) hint = '正在扫描来源文件夹并识别视频，完成后会自动显示条目；可随时取消扫描。';
    else if (plan && plan.stale) hint = '当前计划已过期（设置、分类策略或来源发生变化），请重新扫描后再勾选执行。';
    else if (activeOther) hint = stateName === 'executing' || stateName === 'running' ? '任务正在执行：可在顶部控制台暂停 / 继续 / 取消；执行过程中不要关闭页面。' : '任务已暂停：可在顶部控制台继续或取消；暂停期间不能修改条目。';
    else if (terminal) hint = '本次任务已结束：已完成条目不会回滚；失败/部分完成/结果未知的条目可重试，或重新扫描来源继续整理。';
    else if (plan && plan.state === 'preview') hint = '预览已生成：默认只勾选「就绪、无覆盖、无冲突」的条目；可逐条修正分类/目标/排除，确认后执行选中项。';
    return `
      <div class="org-preview">
        <div class="org-preview-top">
          <div class="org-preview-actions">
            <button type="button" class="btn primary" data-org-action="scan" ${canScan ? '' : 'disabled'}>${scanning ? '扫描中…' : (plan ? '重新扫描' : '开始扫描')}</button>
            ${scanning ? '<button type="button" class="btn danger" data-org-action="cancel-job">取消扫描</button>' : ''}
            <label class="check-inline org-inline-check" title="勾选后忽略本地索引缓存，重新列举来源目录（更慢但更准确）"><input type="checkbox" id="orgRefreshSources" ${org.refreshSources ? 'checked' : ''} ${scanning ? 'disabled' : ''}> 忽略本地索引缓存，重新扫描来源目录</label>
          </div>
          <div class="small muted">扫描只读取目录与文件名（必要时联网 TMDB 识别），不会改动网盘文件；执行前可逐条人工修正。</div>
        </div>
        ${blocked ? `<div class="banner warn">115 网盘未登录或登录已过期：扫描、执行与目录浏览不可用，请先登录 115 网盘。</div>` : ''}
        ${org.scanBusy ? '<div class="banner org-result"><span class="tag warn">提交中</span> 正在启动扫描任务…</div>' : ''}
        ${org.actionError ? `<div class="banner warn">操作失败：${esc(org.actionError)}</div>` : ''}
        ${org.planError && !org.actionError ? `<div class="banner warn">计划加载失败：${esc(org.planError)} <button type="button" class="btn small" data-org-action="reload">重试</button></div>` : ''}
        ${plan ? orgPlanSummaryHtml(plan) : ''}
        ${hint ? `<div class="banner ${scanning || activeOther || (plan && plan.stale) ? 'warn' : 'org-result'} org-preview-hint">${esc(hint)}</div>` : ''}
        ${plan && !scanning ? orgResultHtml(plan) : ''}
        ${plan && (executable || activeOther || terminal) ? `
          <div class="org-execbar" id="orgExecBar">
            <div class="org-execbar-info" id="orgSelInfo">${orgSelectionInfoText()}</div>
            <div class="org-execbar-btns">
              <button type="button" class="btn small" data-org-action="select-ready" ${executable ? '' : 'disabled'}>全选就绪</button>
              <button type="button" class="btn small" data-org-action="select-none" ${executable ? '' : 'disabled'}>全不选</button>
              <button type="button" class="btn primary" id="orgExecBtn" data-org-action="execute" ${executable && selected.length && !org.execBusy ? '' : 'disabled'}>${org.execBusy ? '提交中…' : `执行选中（${selected.length}）`}</button>
              ${failedCount ? `<button type="button" class="btn" data-org-action="retry-failed" ${org.retryBusy || activeOther || scanning ? 'disabled' : ''}>${org.retryBusy ? '重试中…' : `重试失败项（${failedCount}）`}</button>` : ''}
            </div>
          </div>` : ''}
        ${items.length ? `
          <section class="card wide org-items-card">
            <div class="org-items-head">
              <div>
                <h3>条目列表（${items.length}）</h3>
                <div class="small muted">${editing ? '修正只影响当前计划；修改分类/目标目录/文件名后按当前勾选执行。' : (terminal ? '任务已结束，条目仅供查看；可重试失败项或重新扫描。' : '条目列表随扫描/执行进度自动更新。')}</div>
              </div>
              ${items.length > 40 ? `<div class="small muted">共 ${items.length} 条，已全部显示</div>` : ''}
            </div>
            <div class="org-items-scroll">
              <table class="org-items-table">
                <thead><tr>
                  <th class="org-col-check">选</th>
                  <th>源文件</th>
                  <th>识别信息</th>
                  <th>分类</th>
                  <th>目标位置</th>
                  <th>状态 / 冲突</th>
                  <th>操作</th>
                </tr></thead>
                <tbody>${items.map((it) => orgItemRowHtml(it, { editable: editing })).join('')}</tbody>
              </table>
            </div>
          </section>` : (scanning ? '' : (plan && !terminal && plan.state === 'preview' ? '<div class="empty"><p>扫描完成，但没有找到符合条件的视频文件。</p><p class="small muted">请检查来源文件夹、扩展名、最小大小、排除词与最大视频数等过滤设置。</p></div>' : ''))}
      </div>`;
  }

  // ============================================================ 影视整理 · 历史

  function orgHistoryRowHtml(e) {
    if (!e) return '';
    const jobId = String(e.jobId != null ? e.jobId : '');
    const c = e.counts || {};
    const stateName = e.state || '';
    const num = (v) => Number(v) || 0;
    const sources = Array.isArray(e.sources) ? e.sources.map((s) => orgSourceLabel(s)).filter(Boolean) : [];
    const errText = e.error ? (typeof e.error === 'string' ? e.error : (e.error.message || e.error.code || '')) : '';
    return `
      <div class="org-history-row">
        <div class="org-history-main">
          <div class="org-history-tags">
            <span class="tag ${orgToneForState(stateName)}">${esc(ORG_STATE_TEXT[stateName] || stateName || '—')}</span>
            <span class="tag ${e.auto ? 'warn' : 'plain'}">${e.auto ? '自动整理' : '手动扫描'}</span>
            ${e.stale ? '<span class="tag danger">已过期</span>' : ''}
            <span class="mono small org-history-id">${esc(jobId)}</span>
          </div>
          <div class="org-history-meta small muted">
            <span>时间：${esc(orgTime(e.createdAt))}${e.finishedAt ? ` → ${esc(orgTime(e.finishedAt))}` : ''}</span>
            ${sources.length ? `<span>来源：${esc(sources.slice(0, 3).join('、'))}${sources.length > 3 ? ` 等 ${sources.length} 个` : ''}</span>` : ''}
          </div>
          <div class="org-history-counts">
            <span class="tag plain">条目 ${esc(num(c.videos))}</span>
            <span class="tag ok">完成 ${esc(num(c.done))}</span>
            ${num(c.partial) ? `<span class="tag warn">部分 ${esc(num(c.partial))}</span>` : ''}
            ${num(c.failed) ? `<span class="tag danger">失败 ${esc(num(c.failed))}</span>` : ''}
            ${num(c.skipped) ? `<span class="tag plain">跳过 ${esc(num(c.skipped))}</span>` : ''}
            ${num(c.conflicts) ? `<span class="tag danger">冲突 ${esc(num(c.conflicts))}</span>` : ''}
            ${num(c.unknown) ? `<span class="tag warn">未知 ${esc(num(c.unknown))}</span>` : ''}
          </div>
          ${errText ? `<div class="small org-danger-text">错误：${esc(errText)}</div>` : ''}
        </div>
        <div class="org-history-btns">
          <button type="button" class="btn small" data-org-action="history-detail" data-job="${esc(jobId)}">查看详情</button>
        </div>
      </div>`;
  }

  function orgHistoryHtml() {
    const org = state.organize;
    const h = org.history || {};
    const items = Array.isArray(h.items) ? h.items : [];
    return `
      <div class="org-history">
        <div class="org-history-top">
          <div class="small muted">历史记录包含手动扫描与自动整理任务；点击「查看详情」查看条目明细与联动状态（索引 / STRM / 媒体反代缓存）。</div>
          <button type="button" class="btn small" data-org-action="history-reload" ${h.loading ? 'disabled' : ''}>${h.loading ? '刷新中…' : '刷新历史'}</button>
        </div>
        ${h.error ? `<div class="banner warn">加载历史失败：${esc(h.error)} <button type="button" class="btn small" data-org-action="history-reload">重试</button></div>` : ''}
        ${!h.loaded && h.loading ? '<div class="loading">正在加载历史记录…</div>' : ''}
        ${h.loaded && !items.length && !h.error ? `<div class="empty"><p>还没有历史记录。</p><p class="small muted">在「扫描预览」中执行一次整理，或开启自动整理后，任务记录会显示在这里。</p></div>` : ''}
        ${items.length ? `<div class="org-history-list">${items.map((e) => orgHistoryRowHtml(e)).join('')}</div>` : ''}
      </div>`;
  }

  function orgHistoryItemRow(it) {
    if (!it) return '';
    const conflictText = orgItemConflictText(it);
    const errText = orgItemErrorText(it);
    const resultNote = it.result && it.result.note ? String(it.result.note) : '';
    const target = `${it.targetDirPath || '?'}/${it.targetName || '?'}`;
    const epText = orgItemEpisodeText(it);
    return `
      <tr>
        <td>
          <div class="org-src-name">${esc(it.sourceName || '')}</div>
          <div class="small muted">${esc(it.sourceRelPath || '')}</div>
        </td>
        <td>
          <div>${esc(it.title || '—')}${it.year ? ` (${esc(it.year)})` : ''}</div>
          <div class="small muted">${esc(epText || '')}</div>
        </td>
        <td class="mono small">${esc(target)}</td>
        <td>
          ${orgItemStatusTag(it.status)}
          ${conflictText ? `<div class="small org-danger-text">${esc(conflictText)}</div>` : ''}
          ${errText ? `<div class="small org-danger-text">${esc(errText)}</div>` : ''}
          ${resultNote ? `<div class="small muted">${esc(resultNote)}</div>` : ''}
        </td>
      </tr>`;
  }

  function orgHistoryDetailHtml(plan, loading, error) {
    const org = state.organize;
    if (loading) return '<div class="loading">正在加载任务详情…</div>';
    if (error) return `<div class="banner warn">加载详情失败：${esc(error)}</div>`;
    if (!plan) return '<div class="empty">没有可显示的详情</div>';
    const items = Array.isArray(plan.items) ? plan.items : [];
    const c = plan.counts || {};
    const num = (v) => Number(v) || 0;
    const stateName = plan.state || '';
    const failed = items.filter((it) => ['failed', 'unknown', 'partial'].includes(it.status));
    const errText = plan.error ? (typeof plan.error === 'string' ? plan.error : (plan.error.message || plan.error.code || '')) : '';
    const stateHint = stateName === 'paused' || stateName === 'paused-by-throttle' ? `<div class="banner warn">该任务当前处于「${esc(ORG_STATE_TEXT[stateName] || stateName)}」状态，可在「扫描预览」顶部控制台继续或取消。</div>` : '';
    return `
      <div class="org-detail">
        <div class="org-plan-tags">
          <span class="tag ${orgToneForState(stateName)}">${esc(ORG_STATE_TEXT[stateName] || stateName || '—')}</span>
          <span class="tag ${plan.auto ? 'warn' : 'plain'}">${plan.auto ? '自动整理' : '手动扫描'}</span>
          ${plan.stale ? '<span class="tag danger">已过期</span>' : ''}
          <span class="mono small">${esc(plan.jobId || '')}</span>
        </div>
        <div class="org-detail-meta small muted">
          创建：${esc(orgTime(plan.createdAt))}${plan.finishedAt ? ` · 结束：${esc(orgTime(plan.finishedAt))}` : ''}${plan.updatedAt ? ` · 更新：${esc(orgTime(plan.updatedAt))}` : ''}
        </div>
        ${stateHint}
        <div class="org-history-counts org-detail-counts">
          <span class="tag plain">条目 ${esc(num(c.videos))}</span>
          <span class="tag ok">完成 ${esc(num(c.done))}</span>
          ${num(c.partial) ? `<span class="tag warn">部分 ${esc(num(c.partial))}</span>` : ''}
          ${num(c.failed) ? `<span class="tag danger">失败 ${esc(num(c.failed))}</span>` : ''}
          ${num(c.skipped) ? `<span class="tag plain">跳过 ${esc(num(c.skipped))}</span>` : ''}
          ${num(c.conflicts) ? `<span class="tag danger">冲突 ${esc(num(c.conflicts))}</span>` : ''}
          ${num(c.unknown) ? `<span class="tag warn">未知 ${esc(num(c.unknown))}</span>` : ''}
        </div>
        ${errText ? `<div class="banner warn">任务错误：${esc(errText)}</div>` : ''}
        ${orgLinkageHtml(plan.linkage)}
        ${orgPlanWarningsHtml(plan.warnings)}
        ${failed.length ? `<div class="banner warn">有 ${failed.length} 项失败 / 部分完成 / 结果未知，可重试失败项（仅重试未完成部分，已完成条目不会重复执行）。<button type="button" class="btn small" data-org-action="history-retry" data-job="${esc(plan.jobId || '')}" ${org.retryBusy ? 'disabled' : ''}>${org.retryBusy ? '重试中…' : '重试失败项'}</button></div>` : ''}
        ${items.length ? `
          <div class="org-items-scroll">
            <table class="org-items-table org-items-table-compact">
              <thead><tr><th>源文件</th><th>识别信息</th><th>目标位置</th><th>状态 / 结果</th></tr></thead>
              <tbody>${items.map((it) => orgHistoryItemRow(it)).join('')}</tbody>
            </table>
          </div>` : '<div class="small muted">该记录没有保存条目明细（仅保存了摘要）；可在任务仍为当前计划时到「扫描预览」查看。</div>'}
      </div>`;
  }

  async function orgOpenHistoryDetail(jobId) {
    const org = state.organize;
    const h = org.history;
    const id = String(jobId || '');
    if (!id) return;
    h.detailId = id;
    h.detail = null;
    h.detailError = '';
    h.detailLoading = true;
    const box = openModal(`
      <header><h2>任务详情 <span class="mono small">${esc(id)}</span></h2><button type="button" class="btn ghost" data-close>✕</button></header>
      <div class="body org-detail-body" id="orgHistoryDetailBody"><div class="loading">正在加载任务详情…</div></div>
      <footer>
        <button type="button" class="btn" data-close>关闭</button>
      </footer>`);
    if (box) box.classList.add('wide');
    modalOnClose = () => {
      if (state.organize && state.organize.history) {
        state.organize.history.detailId = '';
        state.organize.history.detail = null;
        state.organize.history.detailLoading = false;
        state.organize.history.detailError = '';
      }
    };
    try {
      const data = await api(`/api/organize/history/${enc(id)}`);
      if (!state.organize || !state.organize.history || state.organize.history.detailId !== id) return;
      const plan = data && data.plan ? data.plan : data;
      h.detail = plan && typeof plan === 'object' ? plan : null;
    } catch (err) {
      if (!state.organize || !state.organize.history || state.organize.history.detailId !== id) return;
      if (err && err.needLogin) { h.detailLoading = false; closeModal(null); showLogin(); return; }
      h.detailError = orgErrorText(err);
    }
    h.detailLoading = false;
    const body = document.getElementById('orgHistoryDetailBody');
    if (body) body.innerHTML = orgHistoryDetailHtml(h.detail, false, h.detailError);
    if (h.detail && Array.isArray(h.detail.items)) {
      const failed = h.detail.items.filter((it) => ['failed', 'unknown', 'partial'].includes(it.status));
      if (failed.length) {
        const foot = document.querySelector('#modalBox footer');
        if (foot) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn primary';
          btn.dataset.orgAction = 'history-retry';
          btn.dataset.job = id;
          btn.disabled = Boolean(org.retryBusy);
          btn.textContent = org.retryBusy ? '重试中…' : `重试失败项（${failed.length}）`;
          foot.insertBefore(btn, foot.firstChild);
        }
      }
    }
  }

  async function orgLoadHistory() {
    const org = state.organize;
    if (!org.history || typeof org.history !== 'object') {
      org.history = { loaded: false, loading: false, error: '', items: [], detailId: '', detail: null, detailLoading: false, detailError: '' };
    }
    const h = org.history;
    if (h.loading) return;
    h.loading = true;
    h.error = '';
    if (state.view === 'organize' && org.tab === 'history') renderOrganize();
    try {
      const data = await api('/api/organize/history?limit=50');
      const list = data && Array.isArray(data.items) ? data.items : (Array.isArray(data) ? data : []);
      h.items = list;
      h.loaded = true;
      h.error = '';
    } catch (err) {
      if (err && err.needLogin) {
        h.loading = false;
        h.loaded = true;
        showLogin();
        return;
      }
      h.error = orgErrorText(err);
      h.loaded = true;
    }
    h.loading = false;
    if (state.view === 'organize' && org.tab === 'history') renderOrganize();
  }

  // ============================================================ 影视整理 · 行内修正

  function orgEditShowError(msg) {
    const el = document.getElementById('orgEditError');
    if (!el) { toast(msg, 'error'); return; }
    el.hidden = false;
    el.innerHTML = `<div class="banner warn">${esc(msg)}</div>`;
  }

  function openOrgItemEditor(itemId) {
    const org = state.organize;
    const plan = org.plan;
    if (!plan || plan.state !== 'preview' || plan.stale) {
      toast('只有预览中且未过期的计划可以修正；请重新扫描后再试', 'error');
      return;
    }
    if (org.status && org.status.activeJob) {
      toast('任务运行中，暂不能修改条目；请等待结束或先取消任务', 'error');
      return;
    }
    const items = Array.isArray(plan.items) ? plan.items : [];
    const it = items.find((x) => String(x.id) === String(itemId));
    if (!it) { toast('条目不存在或计划已更新，请刷新后重试', 'error'); return; }
    const dirSet = [];
    for (const x of items) {
      const d = String(x.targetDirPath || '').trim();
      if (d && !dirSet.includes(d)) dirSet.push(d);
    }
    const planTarget = (plan && plan.targetRoot) || orgDefaultTargetDraft(org.settings);
    const targetBase = planTarget && planTarget.path && planTarget.path !== '/' ? String(planTarget.path).replace(/\/+$/, '') : '';
    for (const d of [`${targetBase}/电影`, `${targetBase}/电视剧`]) if (!dirSet.includes(d)) dirSet.push(d);
    const catSet = [];
    let cats = {};
    try {
      cats = orgCategoryNames((org.strategy && org.strategy.categories) || {});
    } catch (err) { cats = { movie: [], tv: [] }; }
    for (const c of (cats.movie || [])) if (c && !catSet.includes(String(c))) catSet.push(String(c));
    for (const c of (cats.tv || [])) if (c && !catSet.includes(String(c))) catSet.push(String(c));
    if (it.category && !catSet.includes(String(it.category))) catSet.push(String(it.category));
    const catOpts = catSet.map((c) => `<option value="${esc(c)}"></option>`).join('');
    const dirOpts = dirSet.map((d) => `<option value="${esc(d)}"></option>`).join('');
    const mediaType = it.mediaType === 'tv' ? 'tv' : (it.mediaType === 'movie' ? 'movie' : '');
    const conflictText = orgItemConflictText(it);
    org.editingId = String(it.id);
    const box = openModal(`
      <header><h2>修正条目 <span class="mono small">${esc(it.sourceName || '')}</span></h2><button type="button" class="btn ghost" data-close>✕</button></header>
      <div class="body org-edit-body">
        <div class="org-edit-src small muted">源文件：${esc(it.sourceRelPath || it.sourceName || '')}${it.sourceName ? ` · 文件名：${esc(it.sourceName)}` : ''}</div>
        ${it.conflict ? `<div class="banner warn">当前冲突：${esc(conflictText)}（修正目标目录/文件名或排除后自动重新检查）</div>` : ''}
        <div class="org-edit-grid">
          <div class="field">
            <label for="orgEditCategory">分类（留空表示不分类）</label>
            <input id="orgEditCategory" list="orgEditCategoryList" value="${esc(it.category || '')}" placeholder="如：动作 / 喜剧 / 悬疑">
            <datalist id="orgEditCategoryList">${catOpts}</datalist>
            <div class="hint">分类作为目标目录的子目录（启用分类时）；可填策略里没有的自定义分类。</div>
          </div>
          <div class="field">
            <label for="orgEditTargetDir">目标目录（必须在整理目标下的 /电影 或 /电视剧 开头）</label>
            <input id="orgEditTargetDir" list="orgEditDirList" value="${esc(it.targetDirPath || '')}" placeholder="${esc(`${targetBase}/电影`)}">
            <datalist id="orgEditDirList">${dirOpts}</datalist>
            <div class="hint">修改分类不会自动重算目标目录，请按需同步修改；目录不存在时执行会自动创建。</div>
          </div>
          <div class="field">
            <label for="orgEditTargetName">目标文件名（不含目录；可不带扩展名）</label>
            <input id="orgEditTargetName" value="${esc(it.targetName || '')}" placeholder="文件名.ext">
            <div class="hint">不能包含 \\ / : * ? " &lt; &gt; |；不带扩展名时自动补上源文件扩展名。</div>
          </div>
        </div>
        <div class="org-edit-grid org-edit-grid-2">
          <div class="field"><label for="orgEditTitle">标题</label><input id="orgEditTitle" value="${esc(it.title || '')}" placeholder="识别标题"></div>
          <div class="field"><label for="orgEditYear">年份</label><input id="orgEditYear" type="number" min="1900" max="2100" step="1" value="${esc(it.year != null && it.year !== '' ? it.year : '')}" placeholder="如 2024"></div>
          <div class="field">
            <label for="orgEditMediaType">媒体类型</label>
            <select id="orgEditMediaType">
              <option value="movie" ${mediaType === 'movie' ? 'selected' : ''}>电影（/电影）</option>
              <option value="tv" ${mediaType === 'tv' ? 'selected' : ''}>剧集（/电视剧）</option>
            </select>
          </div>
          <div class="field"><label for="orgEditSeason">季</label><input id="orgEditSeason" type="number" min="0" step="1" value="${esc(it.season != null && it.season !== '' ? it.season : '')}" placeholder="如 1"></div>
          <div class="field"><label for="orgEditEpisode">集</label><input id="orgEditEpisode" type="number" min="0" step="1" value="${esc(it.episode != null && it.episode !== '' ? it.episode : '')}" placeholder="如 3"></div>
          <div class="field"><label for="orgEditEpisodeEnd">结束集（多集合并，可空）</label><input id="orgEditEpisodeEnd" type="number" min="0" step="1" value="${esc(it.episodeEnd != null && it.episodeEnd !== '' ? it.episodeEnd : '')}" placeholder="如 4"></div>
        </div>
        <label class="check-inline org-check"><input type="checkbox" id="orgEditExcluded" ${it.status === 'excluded' || it.excluded === true ? 'checked' : ''}> 排除此条目（不整理、不移动；执行时不会包含它，可随时「恢复自动」撤销）</label>
        <div class="hint">只提交改动过的字段；「恢复自动」会丢弃该条目的所有手动修正与排除，按当前分类策略 + 命名模板重新计算目标位置。</div>
        <div id="orgEditError" hidden></div>
      </div>
      <footer>
        <button type="button" class="btn" data-close>取消</button>
        <button type="button" class="btn" id="orgEditRestore">恢复自动</button>
        <button type="button" class="btn primary" id="orgEditSave">保存修正</button>
      </footer>`);
    if (box) box.classList.add('wide');
    modalOnClose = () => {
      if (state.organize) state.organize.editingId = '';
      if (state.view === 'organize') orgRefreshPreview();
    };
    const saveBtn = document.getElementById('orgEditSave');
    if (saveBtn) saveBtn.addEventListener('click', () => { orgSaveItemEdit(String(it.id)); });
    const restoreBtn = document.getElementById('orgEditRestore');
    if (restoreBtn) restoreBtn.addEventListener('click', () => { orgRestoreItem(String(it.id), true); });
  }

  function orgReadEditPatch(it) {
    const val = (id) => {
      const el = document.getElementById(id);
      return el ? String(el.value == null ? '' : el.value).trim() : '';
    };
    const patch = {};
    const category = val('orgEditCategory');
    if (category !== String(it.category || '')) patch.category = category;
    const targetDir = val('orgEditTargetDir');
    if (targetDir !== String(it.targetDirPath || '')) patch.targetDirPath = targetDir;
    const targetName = val('orgEditTargetName');
    if (targetName !== String(it.targetName || '')) patch.targetName = targetName;
    const title = val('orgEditTitle');
    if (title !== String(it.title || '')) {
      if (!title) return { error: '标题不能为空；如不想整理该条目请勾选「排除此条目」' };
      patch.title = title;
    }
    const yearRaw = val('orgEditYear');
    const yearOld = it.year != null && it.year !== '' ? String(it.year) : '';
    if (yearRaw !== yearOld) {
      if (yearRaw && !/^\d{4}$/.test(yearRaw)) return { error: '年份必须是 4 位数字（或留空）' };
      patch.year = yearRaw ? Number(yearRaw) : null;
    }
    const mtype = val('orgEditMediaType');
    const mtypeOld = it.mediaType === 'tv' ? 'tv' : (it.mediaType === 'movie' ? 'movie' : '');
    if (mtype && mtype !== mtypeOld) patch.mediaType = mtype;
    const seasonRaw = val('orgEditSeason');
    const seasonOld = it.season != null && it.season !== '' ? String(it.season) : '';
    if (seasonRaw !== seasonOld) {
      if (seasonRaw && !/^\d+$/.test(seasonRaw)) return { error: '季必须是不小于 0 的整数（或留空）' };
      patch.season = seasonRaw ? Number(seasonRaw) : null;
    }
    const epRaw = val('orgEditEpisode');
    const epOld = it.episode != null && it.episode !== '' ? String(it.episode) : '';
    if (epRaw !== epOld) {
      if (epRaw && !/^\d+$/.test(epRaw)) return { error: '集必须是不小于 0 的整数（或留空）' };
      patch.episode = epRaw ? Number(epRaw) : null;
    }
    const epEndRaw = val('orgEditEpisodeEnd');
    const epEndOld = it.episodeEnd != null && it.episodeEnd !== '' ? String(it.episodeEnd) : '';
    if (epEndRaw !== epEndOld) {
      if (epEndRaw && !/^\d+$/.test(epEndRaw)) return { error: '结束集必须是不小于 0 的整数（或留空）' };
      patch.episodeEnd = epEndRaw ? Number(epEndRaw) : null;
    }
    const exEl = document.getElementById('orgEditExcluded');
    const excluded = Boolean(exEl && exEl.checked);
    const exOld = it.status === 'excluded' || it.excluded === true;
    if (excluded !== exOld) patch.excluded = excluded;
    return { patch };
  }

  async function orgOverrideItem(itemId, payload, okMsg) {
    const org = state.organize;
    const plan = org.plan;
    if (!plan || plan.state !== 'preview' || plan.stale) {
      toast('只有预览中且未过期的计划可以修正，请重新扫描', 'error');
      return false;
    }
    if (org.overrideBusy) return false;
    org.overrideBusy = true;
    org.actionError = '';
    try {
      const data = await api(`/api/organize/plan/${enc(plan.jobId)}/override`, { method: 'POST', body: Object.assign({ itemIds: [String(itemId)] }, payload) });
      const updated = data && data.plan ? data.plan : null;
      org.overrideBusy = false;
      if (updated) {
        const sig = `${updated.jobId}|${updated.state || ''}|${updated.updatedAt || 0}|${(updated.progress && updated.progress.done) || 0}`;
        orgApplyPlan(updated, sig);
      }
      if (state.view === 'organize') orgRefreshPreview();
      if (okMsg) toast(okMsg, 'ok');
      return true;
    } catch (err) {
      org.overrideBusy = false;
      if (err && err.needLogin) { showLogin(); return false; }
      const msg = orgErrorText(err);
      org.actionError = msg;
      toast(`修正失败：${msg}`, 'error');
      if (state.view === 'organize') orgRefreshPreview();
      if (err && ['plan_stale', 'invalid_state', 'not_found'].includes(String(err.code || ''))) {
        org.planSig = '';
        loadOrganize();
      }
      return false;
    }
  }

  function orgExcludeItem(itemId) {
    return orgOverrideItem(itemId, { patch: { excluded: true } }, '已排除该条目（执行时不会包含；可点「恢复自动」撤销）');
  }

  function orgRestoreItem(itemId, fromModal) {
    const org = state.organize;
    if (fromModal) {
      const plan = org.plan;
      const it = plan && Array.isArray(plan.items) ? plan.items.find((x) => String(x.id) === String(itemId)) : null;
      if (!it) { closeModal(null); toast('条目不存在或计划已更新', 'error'); return; }
    }
    return orgOverrideItem(itemId, { restoreAuto: true }, '已恢复自动识别与目标路径');
  }

  async function orgSaveItemEdit(itemId) {
    const org = state.organize;
    const plan = org.plan;
    if (!plan || plan.state !== 'preview' || plan.stale) {
      orgEditShowError('只有预览中且未过期的计划可以修正，请关闭后重新扫描');
      return;
    }
    if (org.overrideBusy) return;
    const it = Array.isArray(plan.items) ? plan.items.find((x) => String(x.id) === String(itemId)) : null;
    if (!it) { closeModal(null); toast('条目不存在或计划已更新，请刷新后重试', 'error'); return; }
    const parsed = orgReadEditPatch(it);
    if (parsed.error) { orgEditShowError(parsed.error); return; }
    const patch = parsed.patch || {};
    if (!Object.keys(patch).length) { toast('没有修改任何字段', 'ok'); closeModal(null); return; }
    org.overrideBusy = true;
    const errEl = document.getElementById('orgEditError');
    if (errEl) { errEl.hidden = true; errEl.innerHTML = ''; }
    const saveBtn = document.getElementById('orgEditSave');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = '保存中…'; }
    try {
      const data = await api(`/api/organize/plan/${enc(plan.jobId)}/override`, { method: 'POST', body: { itemIds: [String(itemId)], patch } });
      const updated = data && data.plan ? data.plan : null;
      org.overrideBusy = false;
      if (updated) {
        const sig = `${updated.jobId}|${updated.state || ''}|${updated.updatedAt || 0}|${(updated.progress && updated.progress.done) || 0}`;
        orgApplyPlan(updated, sig);
      }
      org.editingId = '';
      closeModal(null);
      if (state.view === 'organize') {
        org.actionError = '';
        toast('已保存修正', 'ok');
        orgRefreshPreview();
        if (state.organize.planStale || (state.organize.plan && state.organize.plan.stale)) loadOrganize();
      }
    } catch (err) {
      org.overrideBusy = false;
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = '保存修正'; }
      if (err && err.needLogin) { org.editingId = ''; closeModal(null); showLogin(); return; }
      const msg = orgErrorText(err);
      orgEditShowError(msg);
      if (err && ['plan_stale', 'invalid_state', 'not_found'].includes(String(err.code || ''))) {
        org.planSig = '';
        loadOrganize();
      }
    }
  }

  // ============================================================ 影视整理 · 动作

  function orgActiveJobId() {
    const org = state.organize;
    const st = org.status || {};
    if (st.activeJob && st.activeJob.jobId) return String(st.activeJob.jobId);
    if (org.plan && org.plan.jobId && ['queued', 'scanning', 'executing', 'running', 'paused', 'paused-by-throttle'].includes(org.plan.state)) {
      return String(org.plan.jobId);
    }
    return '';
  }

  function orgKickPoll(delay) {
    const org = state.organize;
    if (state.view !== 'organize') return;
    scheduleOrganizePoll(org.pollToken, delay == null ? 200 : delay);
  }

  function orgSwitchTab(tab) {
    const org = state.organize;
    if (!ORG_TABS.some((t) => t.id === tab)) return;
    if (org.tab === tab) {
      if (tab === 'history') orgLoadHistory();
      return;
    }
    if (org.editingId) org.editingId = '';
    org.tab = tab;
    renderOrganize();
    if (tab === 'history') orgLoadHistory();
    if (tab === 'preview') orgKickPoll(100);
  }

  async function orgDoScan() {
    const org = state.organize;
    if (org.scanBusy || orgScanningNow()) return;
    const st = org.status || {};
    if (st.activeJob) { toast('当前有任务运行中，请等待完成或取消后再扫描', 'error'); return; }
    const deps = st.dependencies || {};
    if (deps.loggedIn === false) { toast('115 网盘未登录，请先登录后再扫描', 'error'); return; }
    org.scanBusy = true;
    org.actionError = '';
    org.planError = '';
    org.pollError = '';
    org.scanPending = Date.now();
    if (state.view === 'organize' && org.tab === 'preview') orgRefreshPreview();
    else orgRefreshLive();
    try {
      await api('/api/organize/scan', { method: 'POST', body: { refreshSources: Boolean(org.refreshSources) } });
      org.scanBusy = false;
      org.planSig = '';
      org.planJobId = '';
      toast('已开始扫描来源文件夹…', 'ok');
      startOrganizePolling();
      orgKickPoll(150);
      if (state.view === 'organize' && org.tab === 'preview') orgRefreshPreview();
      else orgRefreshLive();
    } catch (err) {
      org.scanBusy = false;
      org.scanPending = 0;
      if (err && err.needLogin) { showLogin(); return; }
      const msg = orgErrorText(err);
      org.actionError = msg;
      toast(`扫描启动失败：${msg}`, 'error');
      if (state.view === 'organize' && org.tab === 'preview') orgRefreshPreview();
      else orgRefreshLive();
    }
  }

  async function orgDoPause(job) {
    const id = job || orgActiveJobId();
    if (!id) return;
    try {
      await api(`/api/organize/jobs/${enc(id)}/pause`, { method: 'POST', body: {} });
      toast('已请求暂停：当前批次完成后暂停', 'ok');
      orgKickPoll(200);
    } catch (err) {
      if (err && err.needLogin) { showLogin(); return; }
      toast(`暂停失败：${orgErrorText(err)}`, 'error');
    }
  }

  async function orgDoResume(job) {
    const id = job || orgActiveJobId();
    if (!id) return;
    try {
      await api(`/api/organize/jobs/${enc(id)}/resume`, { method: 'POST', body: {} });
      toast('已继续任务', 'ok');
      orgKickPoll(200);
    } catch (err) {
      if (err && err.needLogin) { showLogin(); return; }
      toast(`继续失败：${orgErrorText(err)}`, 'error');
    }
  }

  async function orgDoCancel(job) {
    const org = state.organize;
    const id = job || orgActiveJobId();
    if (!id) return;
    const st = org.status || {};
    const active = st.activeJob || null;
    const plan = org.plan;
    const scanning = Boolean((active && ['queued', 'scanning'].includes(active.state)) || (plan && ['queued', 'scanning'].includes(plan.state)));
    const ok = await confirmDialog(
      scanning ? '取消扫描' : '取消任务',
      scanning
        ? '取消后本次扫描会尽快停止，不会生成完整预览（已扫描的临时结果作废）。是否继续？'
        : '取消后已完成的条目不会回滚，未开始的条目会被跳过；之后可在预览/历史中重试失败项或重新扫描。是否继续？'
    );
    if (!ok) return;
    try {
      await api(`/api/organize/jobs/${enc(id)}/cancel`, { method: 'POST', body: {} });
      toast(scanning ? '已请求取消扫描' : '已请求取消任务', 'ok');
      orgKickPoll(200);
    } catch (err) {
      if (err && err.needLogin) { showLogin(); return; }
      toast(`取消失败：${orgErrorText(err)}`, 'error');
    }
  }

  async function orgDoExecute() {
    const org = state.organize;
    if (org.execBusy) return;
    const plan = org.plan;
    if (!plan || plan.state !== 'preview' || plan.stale || (org.status && org.status.activeJob)) {
      toast('当前计划不可执行：只有预览中且未过期的计划可以执行，请重新扫描', 'error');
      return;
    }
    const chosen = orgSelectedItems();
    if (!chosen.length) { toast('请先勾选要执行的条目', 'error'); return; }
    const ids = chosen.map((it) => String(it.id));
    const overwriteCount = chosen.filter(orgItemHasOverwrite).length;
    const actionText = chosen[0] && chosen[0].action === 'copy' ? '复制' : '移动';
    const ok1 = await confirmDialog(
      '执行整理',
      `将执行选中的 ${chosen.length} 项（计划 ${plan.jobId}）：按目标位置${actionText}，未勾选的 ${(plan.items || []).filter((it) => orgSelectable(it) && !org.selected.has(String(it.id))).length} 项会标记为「已跳过」；已完成条目不会回滚。是否继续？`
    );
    if (!ok1) return;
    if (overwriteCount > 0) {
      const ok2 = await confirmDialog(
        '再次确认：覆盖目标文件',
        `选中项中有 ${overwriteCount} 项会覆盖目标位置已存在的同名文件，旧文件将进入 115 网盘回收站（可在回收站恢复）。确认继续执行？`
      );
      if (!ok2) return;
    }
    org.execBusy = true;
    org.actionError = '';
    orgUpdateSelUi();
    try {
      await api('/api/organize/execute', { method: 'POST', body: { jobId: plan.jobId, itemIds: ids, confirm: true, confirmOverwrite: overwriteCount > 0 } });
      org.execBusy = false;
      toast(`已开始执行 ${chosen.length} 项`, 'ok');
      startOrganizePolling();
      orgKickPoll(150);
      orgUpdateSelUi();
    } catch (err) {
      org.execBusy = false;
      if (err && err.needLogin) { showLogin(); return; }
      const msg = orgErrorText(err);
      org.actionError = msg;
      toast(`执行失败：${msg}`, 'error');
      if (state.view === 'organize') orgRefreshPreview();
    }
  }

  async function orgDoRetryJob(jobId, failedItems) {
    const org = state.organize;
    if (org.retryBusy) return;
    const id = String(jobId || (org.plan && org.plan.jobId) || '');
    if (!id) { toast('没有可重试的任务', 'error'); return; }
    const st = org.status || {};
    if (st.activeJob) { toast('当前有任务运行中，请等待完成或取消后再重试', 'error'); return; }
    // 注意：confirmDialog 会替换/关闭当前弹窗，所以先取出失败项列表
    let list = Array.isArray(failedItems) ? failedItems : null;
    if (!list) {
      const detail = org.history && org.history.detail;
      if (detail && String(detail.jobId) === id && Array.isArray(detail.items)) list = detail.items;
      else if (org.plan && org.plan.jobId === id && Array.isArray(org.plan.items)) list = org.plan.items;
    }
    const retryable = list ? list.filter((it) => ['failed', 'unknown', 'partial'].includes(it.status)) : [];
    const hasList = retryable.length > 0;
    const overwriteCount = hasList ? retryable.filter(orgItemHasOverwrite).length : 0;
    const n = retryable.length;
    const ok1 = await confirmDialog(
      '重试失败项',
      hasList
        ? `将重试 ${n} 项失败 / 部分完成 / 结果未知的条目；已完成或已跳过的条目不会重复执行。是否继续？`
        : '将重试该任务中失败或结果未知的条目；已完成或已跳过的条目不会重复执行。是否继续？'
    );
    if (!ok1) return;
    if (overwriteCount > 0) {
      const ok2 = await confirmDialog(
        '再次确认：覆盖目标文件',
        `待重试的条目中有 ${overwriteCount} 项会覆盖目标位置已存在的同名文件，旧文件将进入 115 网盘回收站（可在回收站恢复）。确认继续重试？`
      );
      if (!ok2) return;
    }
    org.retryBusy = true;
    const body = { confirm: true };
    if (hasList) body.itemIds = retryable.map((it) => String(it.id));
    if (overwriteCount > 0) body.confirmOverwrite = true;
    try {
      await api(`/api/organize/jobs/${enc(id)}/retry`, { method: 'POST', body });
      org.retryBusy = false;
      org.actionError = '';
      org.tab = 'preview';
      if (state.view === 'organize') renderOrganize();
      startOrganizePolling();
      orgKickPoll(150);
      toast('已开始重试失败项', 'ok');
      return;
    } catch (err) {
      org.retryBusy = false;
      if (err && err.needLogin) { showLogin(); return; }
      const code = String((err && err.code) || '');
      if (code === 'overwrite_not_confirmed') {
        const ok2 = await confirmDialog('再次确认：覆盖目标文件', '重试项会覆盖目标位置已存在的同名文件，旧文件将进入 115 网盘回收站（可在回收站恢复）。确认继续重试？');
        if (ok2) {
          org.retryBusy = true;
          try {
            const body2 = { confirm: true, confirmOverwrite: true };
            if (hasList) body2.itemIds = retryable.map((it) => String(it.id));
            await api(`/api/organize/jobs/${enc(id)}/retry`, { method: 'POST', body: body2 });
            org.retryBusy = false;
            org.actionError = '';
            org.tab = 'preview';
            if (state.view === 'organize') renderOrganize();
            startOrganizePolling();
            orgKickPoll(150);
            toast('已开始重试失败项', 'ok');
            return;
          } catch (err2) {
            org.retryBusy = false;
            const msg2 = orgErrorText(err2);
            org.actionError = msg2;
            toast(`重试失败：${msg2}`, 'error');
            if (state.view === 'organize') {
              if (org.tab === 'preview') orgRefreshPreview();
              else orgRefreshLive();
            }
            return;
          }
        }
      }
      const msg = orgErrorText(err);
      org.actionError = msg;
      toast(`重试失败：${msg}`, 'error');
      if (state.view === 'organize') {
        if (org.tab === 'preview') orgRefreshPreview();
        else orgRefreshLive();
      }
    }
  }

  async function orgHandleReload() {
    await loadOrganize({ forceStrategy: true });
    startOrganizePolling();
  }

  function orgHandleAction(action, el) {
    const org = state.organize;
    const job = (el && el.dataset && el.dataset.job) || '';
    switch (action) {
      case 'reload': orgHandleReload(); break;
      case 'scan': orgDoScan(); break;
      case 'pause-job': orgDoPause(job); break;
      case 'resume-job': orgDoResume(job); break;
      case 'cancel-job': orgDoCancel(job); break;
      case 'select-ready': orgSelectAllReady(); break;
      case 'select-none': orgSelectNone(); break;
      case 'execute': orgDoExecute(); break;
      case 'retry-failed': orgDoRetryJob(job || (org.plan && org.plan.jobId) || '', null); break;
      case 'history-reload': orgLoadHistory(); break;
      case 'history-detail': orgOpenHistoryDetail(job); break;
      case 'history-retry': orgDoRetryJob(job, null); break;
      case 'pick-source': openOrgPicker(); break;
      case 'pick-target': openOrgPicker('target'); break;
      case 'reset-target-root':
        org.targetDraft = { cid: '0', name: '网盘根目录', path: '/' };
        orgRefreshTargetBox();
        toast('整理目标已恢复为网盘根目录（保存设置后生效）', 'ok');
        break;
      case 'remove-source': {
        const idx = Number(el && el.dataset ? el.dataset.orgIndex : -1);
        if (Number.isFinite(idx) && idx >= 0) {
          org.sourceDraft = (org.sourceDraft || []).filter((_, i) => i !== idx);
          orgRefreshSourceChips();
        }
        break;
      }
      case 'reset-movie-template': orgResetTemplate('movie'); break;
      case 'reset-tv-template': orgResetTemplate('tv'); break;
      case 'clear-tmdb-key':
        org.clearTmdbKey = !org.clearTmdbKey;
        orgRefreshTmdbUi();
        break;
      case 'clear-tmdb-proxy':
        org.clearTmdbProxy = !org.clearTmdbProxy;
        orgRefreshTmdbUi();
        break;
      case 'tmdb-test': testOrganizeTmdb(); break;
      case 'save-settings': saveOrganizeSettings(); break;
      case 'strategy-import': {
        const f = document.getElementById('orgStrategyFile');
        if (f) f.click();
        break;
      }
      case 'strategy-export': orgExportStrategy(); break;
      case 'strategy-validate': orgValidateStrategy(); break;
      case 'strategy-save': orgSaveStrategy(); break;
      case 'strategy-reset': orgResetStrategy(); break;
      case 'strategy-reload': orgReloadStrategy(); break;
      default: break;
    }
  }

  // ============================================================ 影视整理 · 事件绑定

  function bindOrganizeEvents() {
    const content = $('#content');
    const modalBox = $('#modalBox');
    if (!content || !modalBox) return;

    content.addEventListener('click', (e) => {
      if (state.view !== 'organize') return;
      const t = e.target;
      if (!t || !t.closest) return;
      const tabBtn = t.closest('[data-org-tab]');
      if (tabBtn && content.contains(tabBtn)) {
        e.preventDefault();
        orgSwitchTab(tabBtn.dataset.orgTab);
        return;
      }
      const goBtn = t.closest('[data-org-go]');
      if (goBtn && content.contains(goBtn)) {
        e.preventDefault();
        gotoView(goBtn.dataset.orgGo);
        return;
      }
      const actBtn = t.closest('[data-org-action]');
      if (actBtn && content.contains(actBtn)) {
        if (actBtn.disabled) return;
        e.preventDefault();
        orgHandleAction(actBtn.dataset.orgAction, actBtn);
        return;
      }
      const editBtn = t.closest('[data-org-edit]');
      if (editBtn && content.contains(editBtn)) {
        e.preventDefault();
        openOrgItemEditor(editBtn.dataset.orgEdit);
        return;
      }
      const exclBtn = t.closest('[data-org-exclude]');
      if (exclBtn && content.contains(exclBtn)) {
        e.preventDefault();
        orgExcludeItem(exclBtn.dataset.orgExclude);
        return;
      }
      const restBtn = t.closest('[data-org-restore]');
      if (restBtn && content.contains(restBtn)) {
        e.preventDefault();
        orgRestoreItem(restBtn.dataset.orgRestore, false);
        return;
      }
    });

    content.addEventListener('change', (e) => {
      if (state.view !== 'organize') return;
      const t = e.target;
      if (!t || !t.closest) return;
      if (t.id === 'orgRefreshSources') {
        state.organize.refreshSources = Boolean(t.checked);
        return;
      }
      if (t.id === 'orgStrategyFile') {
        const f = t.files && t.files[0];
        if (f) orgImportStrategyFile(f);
        t.value = '';
        return;
      }
      if (t.name === 'orgMode') { orgSyncModeUi(); return; }
      if (t.id === 'orgAutoEnabled' || t.id === 'orgAutoScheduleMode') { orgSyncAutoFields(); return; }
      if (t.id === 'orgTmdbEnabled') { orgRefreshTmdbUi(); return; }
      if (t.matches && t.matches('input[data-org-select]')) {
        orgToggleItem(t.dataset.orgSelect, Boolean(t.checked));
        return;
      }
      if (t.matches && t.matches('input[name="orgMediaTypes"]')) {
        // 仅用于样式，无需其它处理
        return;
      }
    });

    content.addEventListener('input', (e) => {
      if (state.view !== 'organize') return;
      const t = e.target;
      if (t && t.id === 'orgStrategyYaml') orgSyncStrategyDirty();
    });

    modalBox.addEventListener('click', (e) => {
      const t = e.target;
      if (!t || !t.closest) return;
      const done = t.closest('[data-org-pick-done]');
      if (done) { e.preventDefault(); orgPickDone(); return; }
      const enter = t.closest('[data-org-pick-enter]');
      if (enter) { e.preventDefault(); orgPickEnter(enter.dataset.orgPickEnter || '', enter.dataset.orgPickName || ''); return; }
      const crumb = t.closest('[data-org-pick-crumb]');
      if (crumb) { e.preventDefault(); orgPickCrumb(crumb.dataset.orgPickCrumb); return; }
      const toggle = t.closest('[data-org-pick-toggle]');
      if (toggle) {
        e.preventDefault();
        if (toggle.disabled) return;
        orgPickToggle(toggle.dataset.orgPickToggle || '', toggle.dataset.orgPickName || '');
        return;
      }
      const toggleCur = t.closest('[data-org-pick-toggle-cur]');
      if (toggleCur) {
        e.preventDefault();
        if (toggleCur.disabled) return;
        orgPickToggleCurrent();
        return;
      }
      const up = t.closest('[data-org-pick-up]');
      if (up) { e.preventDefault(); if (!up.disabled) orgPickUp(); return; }
      const refresh = t.closest('[data-org-pick-refresh]');
      if (refresh) { e.preventDefault(); orgPickLoad(); return; }
      const remove = t.closest('[data-org-pick-remove]');
      if (remove) { e.preventDefault(); orgPickRemove(remove.dataset.orgPickRemove || ''); return; }
      const act = t.closest('[data-org-action]');
      if (act) {
        const a = act.dataset.orgAction;
        if (a === 'history-retry') {
          e.preventDefault();
          if (act.disabled) return;
          orgDoRetryJob(act.dataset.job || '', null);
          return;
        }
      }
    });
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

  const VIEW_META = {
    home: ['工作台', '首页'],
    files: ['工作台', '我的文件'],
    downloads: ['工作台', '下载任务'],
    offline: ['传输与媒体', '离线下载'],
    playback: ['传输与媒体', 'STRM 媒体库'],
    play302: ['传输与媒体', '302 播放'],
    organize: ['整理与工具', '影视整理'],
    share: ['整理与工具', '分享链接'],
    junk: ['整理与工具', '垃圾清理'],
    recycle: ['整理与工具', '回收站'],
    sync: ['存储与系统', '目录同步'],
    settings: ['存储与系统', '设置'],
  };
  const PAGE_HEAD_DESC = {
    offline: '添加磁力 / ed2k / http 链接，由 115 云端离线完成，再下载到 NAS。',
    downloads: '把 115 网盘文件下载到 NAS；支持批量、断点续传、多账号加速与全局流控。',
    playback: '把 115 网盘里的影视写成 .strm 文件，Emby / Jellyfin / 飞牛影音直接扫描播放。',
    play302: '设置 STRM 播放地址与严格 302 策略，让播放器直连 115。',
    share: '浏览分享内容；登录后可将单个文件下载到本地，需要提取码时按提示填写。',
    junk: '按文件名规则筛选本机索引中的候选文件，确认后移入 115 回收站。',
    settings: '账号、存储位置、本地索引、下载与播放设置。',
  };

  function renderCrumbs() {
    const el = $('#crumbs');
    if (!el) return;
    const meta = VIEW_META[state.view] || ['', ''];
    el.innerHTML = meta[0]
      ? `<span class="crumb-group">${esc(meta[0])}</span><span class="crumb-sep">/</span><span class="crumb-cur">${esc(meta[1])}</span>`
      : '';
  }

  function renderPageHead() {
    const wrap = $('#pageHeadWrap');
    const el = $('#pageHead');
    if (!wrap || !el) return;
    const hide = ['home', 'organize', 'recycle', 'sync'].includes(state.view);
    wrap.hidden = hide;
    wrap.classList.toggle('hidden', hide);
    if (hide) {
      el.innerHTML = '';
      return;
    }
    const meta = VIEW_META[state.view] || ['', ''];
    let title = meta[1];
    let desc = PAGE_HEAD_DESC[state.view] || '';
    let actions = '';
    if (state.view === 'files') {
      const total = state.searchResults ? state.searchResults.length : state.total;
      const inPath = !state.search && state.crumbs && state.crumbs.length
        ? state.crumbs.map((c) => c.name || c.id).join(' / ')
        : '全部文件';
      const where = state.search ? `搜索「${state.search}」` : inPath;
      desc = `${where} · 共 ${Number(total) || 0} 项 · ${state.local ? '本地索引' : '云端列表'}`;
      actions = `<button class="btn primary" data-page-action="upload" type="button">${ico('upload', 'sm')} 上传文件</button>
        <button class="btn" data-page-action="mkdir" type="button">${ico('folder-plus', 'sm')} 新建文件夹</button>
        <button class="btn" data-page-action="refresh" type="button">${ico('refresh', 'sm')} 刷新</button>`;
    }
    el.innerHTML = `<div class="page-head-main"><h1>${esc(title)}</h1><p>${esc(desc)}</p></div><div class="page-head-actions">${actions}</div>`;
  }

  function renderToolbar() {
    const el = $('#toolbar');
    if (!el) return;
    if (state.view !== 'files') {
      el.innerHTML = '';
      return;
    }
    const hasSelection = state.selection.size > 0;
    if (!hasSelection) {
      el.innerHTML = '';
      return;
    }
    const files = currentFiles();
    const picked = files.filter((f) => state.selection.has(f.id));
    const bytes = picked.reduce((sum, f) => sum + (f.isDir ? 0 : Number(f.size) || 0), 0);
    const extra = state.selection.size > picked.length
      ? '含跨页选中'
      : bytes
        ? `· ${fmtSize(bytes)}`
        : '';
    el.innerHTML = `
      <div class="bulkbar">
        <div class="bulk-info">${ico('check', 'sm')} 已选择 ${state.selection.size} 项 <small>${esc(extra)}</small>
          <button class="bulk-clear" data-action="clear-selection" type="button">取消选择</button>
        </div>
        <div class="bulk-actions">
          <button class="btn" data-action="download" type="button">${ico('download', 'sm')} 下载</button>
          <button class="btn" data-action="move" type="button">${ico('move', 'sm')} 移动到</button>
          <button class="btn" data-action="copy" type="button">${ico('copy', 'sm')} 复制</button>
          <button class="btn" data-action="rename" type="button">${ico('file-text', 'sm')} 重命名</button>
          <button class="btn" data-action="star" type="button">${ico('star', 'sm')} 星标</button>
          <button class="btn" data-action="info" type="button">${ico('info', 'sm')} 详情</button>
          <button class="btn danger" data-action="remove" type="button">${ico('trash', 'sm')} 删除</button>
        </div>
      </div>`;
  }

  function fileVisual(file) {
    if (file.isDir) return { icon: 'folder', tone: 'blue' };
    const ext = (String(file.name || '').split('.').pop() || '').toLowerCase();
    if (['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'ts', 'm2ts', 'rmvb'].includes(ext)) return { icon: 'film', tone: 'violet' };
    if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic'].includes(ext)) return { icon: 'image', tone: 'green' };
    if (['mp3', 'flac', 'wav', 'aac', 'm4a', 'ape'].includes(ext)) return { icon: 'music', tone: 'green' };
    if (['zip', 'rar', '7z', 'tar', 'gz', 'iso'].includes(ext)) return { icon: 'box', tone: 'amber' };
    if (['txt', 'md', 'pdf', 'doc', 'docx', 'epub', 'xls', 'xlsx'].includes(ext)) return { icon: 'file-text', tone: 'red' };
    return { icon: 'file-text', tone: 'blue' };
  }

  function fileTag(file) {
    if (file.isDir) return '';
    const name = String(file.name || '');
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'ts', 'm2ts', 'rmvb'].includes(ext)) {
      if (/2160p|4K/i.test(name)) return '4K HDR';
      if (/1080p/i.test(name)) return '1080P';
      if (/720p/i.test(name)) return '720P';
    }
    return ext ? ext.toUpperCase() : '';
  }

  function renderFilePathbar(total) {
    const crumbs = state.crumbs || [];
    let inner = '';
    if (state.search) {
      const fromIndex = state.searchSource === 'index';
      inner = `<button class="p-root" data-path-root type="button">${ico('folder', 'xs')} 全部文件</button><span class="p-sep">/</span><span class="p-current">搜索：${esc(state.search)}</span>
        <span class="p-meta"><span class="chip ${fromIndex ? 'ok' : ''}">${fromIndex ? '本地索引搜索' : '云端搜索'}</span><span>共 ${Number(total) || 0} 项</span></span>`;
      return `<div class="pathbar">${inner}</div>`;
    }
    const atRoot = !crumbs.length || (crumbs.length === 1 && String(crumbs[0].id) === '0');
    if (atRoot) {
      inner = `<span class="p-current">${ico('folder', 'xs')} 全部文件</span>`;
    } else {
      inner = `<button class="p-root" data-path-root type="button">${ico('folder', 'xs')} 全部文件</button>`;
      const trail = String(crumbs[0] && crumbs[0].id) === '0' ? crumbs.slice(1) : crumbs;
      for (let i = 0; i < trail.length; i += 1) {
        const c = trail[i];
        const last = i === trail.length - 1;
        inner += `<span class="p-sep">/</span>${last
          ? `<span class="p-current">${esc(c.name || c.id)}</span>`
          : `<button class="p-crumb" data-path-cid="${esc(c.id)}" type="button">${esc(c.name || c.id)}</button>`}`;
      }
    }
    const watch = !state.search && Number(state.indexWatch) > 0
      ? `<span class="chip" title="正在看的目录每 ${Number(state.indexWatch)} 秒自动核对一次，没变不刷新；可在 设置 → 本地索引 关闭">自动核对 ${Number(state.indexWatch)}s</span>`
      : '';
    return `<div class="pathbar">${inner}<span class="p-meta"><span class="chip ${state.local ? 'ok' : ''}">${state.local ? '本地索引' : '云端列表'}</span>${watch}<span>共 ${Number(total) || 0} 项</span></span></div>`;
  }

  function renderFiles() {
    const el = $('#content');
    const files = currentFiles();
    const total = state.searchResults ? state.searchResults.length : state.total;
    const pathbar = renderFilePathbar(total);
    if (state.loading) {
      el.innerHTML = `<div class="file-card">${pathbar}<div class="loading">加载中…</div></div>`;
      return;
    }
    if (!files.length) {
      el.innerHTML = `<div class="file-card">${pathbar}<div class="empty">${state.search ? '没有找到匹配的文件' : '这个文件夹是空的'}</div></div>`;
      return;
    }
    const rows = files
      .map((file) => {
        const visual = fileVisual(file);
        const selected = state.selection.has(file.id);
        // 有缩略图就用缩略图，加载失败自动回退成图标（remove 后不会留白）。
        const thumb = !file.isDir && file.thumb
          ? `<img class="ico-thumb" src="${ROOT}api/thumb?u=${enc(file.thumb)}" alt="" loading="lazy" onerror="this.remove()" />`
          : '';
        const iconHtml = thumb
          ? `<div class="icon-type thumb">${thumb}</div>`
          : `<div class="icon-type ${visual.tone}">${ico(visual.icon)}</div>`;
        const tag = fileTag(file);
        return `
          <tr data-id="${esc(file.id)}" class="${selected ? 'selected' : ''}">
            <td style="width:38px"><input type="checkbox" data-select ${selected ? 'checked' : ''} /></td>
            <td class="name">
              ${iconHtml}
              <div class="file-text">
                <span class="label" data-open title="${esc(file.name)}">${esc(file.name)}</span>
                <div class="fmeta"><span>${file.isDir ? '文件夹' : '文件'}</span>${tag ? `<span class="tag">${esc(tag)}</span>` : ''}</div>
              </div>
            </td>
            <td style="width:100px" class="small muted">${file.isDir ? '—' : fmtSize(file.size)}</td>
            <td style="width:140px" class="small muted">${fmtTime(file.updatedAt)}</td>
            <td class="actions">
              ${file.isDir
                ? `<button class="act-btn" data-open title="打开文件夹">${ico('eye')}</button>`
                : `<button class="act-btn" data-nas="${esc(file.id)}" title="下载到 NAS">${ico('download')}</button>`}
            </td>
          </tr>`;
      })
      .join('');
    const more = !state.searchResults && state.hasMore
      ? `<tr class="more-row"><td colspan="5">
           <button class="btn" data-more type="button">加载更多（已显示 ${files.length} / ${state.total}）</button>
         </td></tr>`
      : '';
    el.innerHTML = `
      <div class="file-card">
        ${pathbar}
        <table class="file-table">
          <thead>
            <tr>
              <th style="width:38px"><input type="checkbox" id="selectAll" /></th>
              <th class="sortable" data-sort="file_name">名称${sortArrow('file_name')}</th>
              <th class="sortable" data-sort="file_size" style="width:100px">大小${sortArrow('file_size')}</th>
              <th class="sortable" data-sort="user_ptime" style="width:140px">修改时间${sortArrow('user_ptime')}</th>
              <th style="width:52px"></th>
            </tr>
          </thead>
          <tbody>${rows}${more}</tbody>
        </table>
      </div>`;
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

  const OFFLINE_DIR_KEY = 'drive_offline_dir';

  function offlineDest() {
    try {
      const saved = JSON.parse(localStorage.getItem(OFFLINE_DIR_KEY) || 'null');
      if (saved && /^\d+$/.test(String(saved.cid ?? ''))) {
        return { cid: String(saved.cid), path: String(saved.path || '全部文件') };
      }
    } catch { /* 隐私模式或旧数据：回到根目录 */ }
    return { cid: '0', path: '全部文件' };
  }

  function rememberOfflineDest(dest) {
    try {
      localStorage.setItem(OFFLINE_DIR_KEY, JSON.stringify({ cid: String(dest.cid), path: String(dest.path || '全部文件') }));
    } catch { /* ignore */ }
  }

  async function pickOfflineDir() {
    const dest = offlineDest();
    const picked = await pickDestFolder({
      title: '选择离线下载保存目录',
      confirmText: '保存到此处',
      currentCid: dest.cid,
      allowCurrent: true,
      verb: '保存',
    });
    if (!picked) return;
    const next = { cid: String(picked.cid), path: String(picked.path || '全部文件') };
    rememberOfflineDest(next);
    const label = $('#offlineDirLabel');
    if (label) label.textContent = next.path;
    toast(`离线任务将保存到「${next.path}」`, 'ok');
  }

  function renderOffline() {
    const dest = offlineDest();
    $('#content').innerHTML = `
      <div class="stat-grid">
        <div class="card"><h3>添加离线任务</h3>
          <div class="field">
            <label>每行一个链接（http / 磁力 / ed2k）</label>
            <textarea id="offlineUrls" placeholder="magnet:?xt=urn:btih:...&#10;https://example.com/file.iso"></textarea>
          </div>
          <div class="of-dest">
            <div class="of-dest-main">
              <div class="of-dest-label">保存目录</div>
              <div class="of-dest-path" id="offlineDirLabel" title="${esc(dest.path)}">${esc(dest.path)}</div>
            </div>
            <button class="btn small" type="button" id="offlinePickDir">选择目录</button>
          </div>
          <div class="row" style="margin-top:10px">
            <button class="btn primary" id="offlineAdd">提交任务</button>
            <button class="btn" id="offlineClear">清空已完成</button>
          </div>
        </div>
        <div class="card"><h3>任务统计</h3><div id="offlineStats" class="muted">加载中…</div></div>
      </div>
      <div id="offlineList" class="cards"><div class="loading">加载中…</div></div>`;
    const add = $('#offlineAdd');
    if (add) add.addEventListener('click', addOffline);
    const pick = $('#offlinePickDir');
    if (pick) pick.addEventListener('click', pickOfflineDir);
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
    const dirId = offlineDest().cid;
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
            <button class="btn" data-go="recycle" title="查看 115 回收站，可还原或彻底删除">🗑️ 前往回收站</button>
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
      else if (state.view === 'home') renderHome();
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
      if (state.view === 'playback' || state.view === 'play302') syncStrmDraftFromServer(strm);
      if (state.view === 'home') {
        renderHome();
        return;
      }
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

          <div class="strm-scope-card">
            <div id="strmScopeBox"></div>
          </div>

          <div class="field">
            <label>输出目录</label>
            <div class="row" style="gap:8px">
              <input id="strmDir" value="${esc(s.dir || '')}" placeholder="例如 /vol1/1000/影视/STRM" style="flex:1" />
              <button class="btn" id="strmPick">选择文件夹</button>
            </div>
            <div class="hint">必须在数据共享盘或已授权的目录里；留空则不生成。</div>
          </div>

          <div class="banner info" style="margin-bottom:12px">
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
          <div id="strmActionHint"></div>
          <div class="hint" style="margin-top:8px">「预览变更」只读，按已保存范围计算；「增量生成」按已保存范围执行，只比本地索引、不请求 115；「全量重建」清空清单后按已保存范围全量重来。范围修改后需先保存设置；生成中按钮会禁用。</div>
          <div class="hint" style="margin-top:8px">${esc(secretTip)}</div>
        </div>

        <div class="card">
          <h3>状态</h3>
          <div class="stat-list">
            <div class="stat"><div class="stat-k">已生成</div><div class="stat-v">${fmtCount(st.total || 0)}<span class="stat-s">个</span></div></div>
            <div class="stat"><div class="stat-k">已保存范围</div><div class="stat-v small">${st.scope === 'folders' ? `指定文件夹 ${(st.cids || []).length} 个` : '全部已索引视频'}</div></div>
            <div class="stat"><div class="stat-k">上次运行</div><div class="stat-v small">${st.lastRunAt ? esc(fmtDateTime(st.lastRunAt)) : '还没生成过'}${st.lastMode === 'full' ? '（全量）' : st.lastMode === 'incremental' ? '（增量）' : ''}</div></div>
            <div class="stat"><div class="stat-k">下次增量</div><div class="stat-v small">${st.schedule && st.schedule.enabled ? esc(fmtDateTime(st.schedule.nextIncrementalAt)) : '已关闭自动同步'}</div></div>
            <div class="stat"><div class="stat-k">下次全量</div><div class="stat-v small">${st.schedule && st.schedule.enabled ? esc(fmtDateTime(st.schedule.nextFullAt)) : '—'}</div></div>
          </div>
          <div class="field" style="margin-top:12px">
            <label>进度</label>
            <div class="progress" id="strmBarWrap"><span id="strmBar" style="width:${st.progress && st.progress.totalFiles ? Math.min(100, Math.round(((st.progress.done || 0) / st.progress.totalFiles) * 100)) : 0}%"></span></div>
            <div class="hint" id="strmProgress">${esc(strmProgressLine(st))}</div>
          </div>
          <div class="hint" id="strmError" style="color:var(--danger)">${esc(st.error || '')}</div>
          ${(st.samples || []).length
            ? `<div class="field" style="margin-top:12px"><label>最近生成（点开用外部播放器播放）</label>
                <div class="strm-samples">${st.samples
                  .map(
                    (it) =>
                      `<div class="strm-sample"><span class="mono small">${esc(it.relPath)}</span><a class="btn small ghost" href="${esc(it.url)}" target="_blank" rel="noopener">打开</a></div>`,
                  )
                  .join('')}</div></div>`
            : ''}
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

    paintStrmScope();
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
      ${lastError ? `<div class="stat"><div class="stat-k">最近错误</div><div class="stat-v small" style="color:var(--danger)">${esc(lastError)}</div></div>` : ''}`;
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
                ${row.error ? `<div class="hint" style="color:var(--danger)">${esc(row.error)}</div>` : ''}
              </div>`,
            )
            .join('')}
        </div>
        <div class="banner" style="background:var(--surface-2);border:1px solid var(--border);margin:10px 0">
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

  function strmScopePayload() {
    const d = state.strmScope || { scope: 'all', folders: [] };
    const scope = d.scope === 'folders' ? 'folders' : 'all';
    return {
      scope,
      cids: scope === 'folders' ? strmDraftCids() : [],
    };
  }

  async function saveStrmSettings() {
    const values = strmFormValues();
    const blocked = strmScopeSaveBlockReason();
    if (blocked) return toast(blocked, 'error');
    if (values.concurrency < 1 || values.concurrency > 8) return toast('同时换链要在 1–8 之间', 'error');
    if (values.minSizeMB < 0) return toast('最小体积不能是负数', 'error');
    if (values.intervalMinutes < 5 || values.intervalMinutes > 1440) return toast('增量间隔要在 5–1440 分钟之间', 'error');
    if (values.fullIntervalHours < 1 || values.fullIntervalHours > 168) return toast('全量间隔要在 1–168 小时之间', 'error');
    if (values.dir && !values.dir.startsWith('/')) return toast('输出目录要填绝对路径（以 / 开头）', 'error');
    const scope = strmScopePayload();
    values.scope = scope.scope;
    values.cids = scope.cids;
    try {
      const saved = await api('/api/strm/settings', { method: 'POST', body: values });
      const d = state.strmScope;
      // 保存成功后立即用服务端返回的 settings 更新当前范围，避免等待 loadStrm
      // 期间仍用旧 state.strm.cids，导致“刚保存就预览/生成”按旧范围执行。
      if (saved && saved.settings) {
        const savedCids = Array.isArray(saved.settings.cids) ? saved.settings.cids.map(String) : [];
        state.strm = {
          ...(state.strm || {}),
          settings: saved.settings,
          scope: savedCids.length ? 'folders' : 'all',
          cids: savedCids,
          scopeError: String(saved.scopeError || ''),
          scopeCode: String(saved.scopeCode || ''),
        };
      }
      if (d) {
        d.dirty = false;
        d.error = '';
      }
      state.strmScopePreview = null;
      const msg = saved && saved.regenerating
        ? '已保存，正在按新地址重写 STRM'
        : saved && saved.scopeChanged
          ? '已保存；生成范围已更新（不会自动生成；下次生成时不再属于新范围的旧 STRM 会被移除）'
          : '已保存';
      toast(msg, 'ok');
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
    const d = state.strmScope;
    const blocked = strmActionsBlockReason();
    if (blocked) return toast(blocked, 'error');
    if (!d) return;
    if (d.previewBusy) return;
    const st = state.strm || {};
    const scope = {
      scope: st.scope === 'folders' ? 'folders' : 'all',
      cids: Array.isArray(st.cids) ? st.cids.map(String) : [],
    };
    d.previewBusy = true;
    d.error = '';
    paintStrmScope();
    try {
      const baseUrl = (st.settings && st.settings.baseUrl) || '';
      const plan = await api('/api/strm/preview', { method: 'POST', body: { baseUrl } });
      if (state.strmScope !== d) return;
      state.strmScopePreview = {
        plan,
        at: Date.now(),
        scope: scope.scope,
        cids: scope.cids,
      };
      openStrmPreviewModal(plan, {
        scope: scope.scope,
        cids: scope.cids,
      });
    } catch (err) {
      if (state.strmScope === d) d.error = `预览失败：${err.message}`;
      toast(`预览失败：${err.message}`, 'error');
    } finally {
      if (state.strmScope === d) {
        d.previewBusy = false;
        paintStrmScope();
      }
    }
  }

  async function startStrm(dryRun, mode = 'incremental') {
    const d = state.strmScope;
    const blocked = strmActionsBlockReason();
    if (blocked) return toast(blocked, 'error');
    if (!d || d.scanBusy) return;
    const baseUrl = (state.strm && state.strm.settings && state.strm.settings.baseUrl) || '';
    d.scanBusy = true;
    d.error = '';
    paintStrmScope();
    try {
      await api('/api/strm/scan', { method: 'POST', body: { baseUrl, mode, dryRun: Boolean(dryRun) } });
      state.strmScopePreview = null;
      toast(dryRun ? '试运行完成（没有写文件）' : '已开始增量生成，可以离开这个页面');
      if (state.strmScope === d) d.scanBusy = false;
      await loadStrm();
    } catch (err) {
      if (state.strmScope === d) {
        d.scanBusy = false;
        d.error = `生成失败：${err.message}`;
        paintStrmScope();
      }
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
    const reason = strmRebuildBlockReason();
    if (reason) return toast(reason, 'error');
    const d = state.strmScope;
    const st = state.strm || {};
    const scopeText = st.scope === 'folders'
      ? `已保存的 ${(st.cids || []).length} 个文件夹范围`
      : '全部已索引视频';
    const ok = await confirmDialog(
      '全量重建 STRM',
      `全量重建只使用${scopeText}：会先清空现有 STRM 清单，再按本地索引重新生成；不再属于该范围的旧 STRM 文件也会被移除。继续吗？`,
    );
    if (!ok) return;
    if (!d || d.scanBusy) return;
    d.scanBusy = true;
    d.error = '';
    paintStrmScope();
    try {
      await api('/api/strm/rebuild', { method: 'POST' });
      state.strmScopePreview = null;
      toast('已开始全量重建');
      if (state.strmScope === d) d.scanBusy = false;
      await loadStrm();
    } catch (err) {
      if (state.strmScope === d) {
        d.scanBusy = false;
        d.error = `全量重建失败：${err.message}`;
        paintStrmScope();
      }
      toast(`全量重建失败：${err.message}`, 'error');
    }
  }

  async function rotateStrm() {
    const ok = await confirmDialog('更换密钥', '更换密钥后，所有已生成的 strm 播放地址都会失效，需要重建一次。继续吗？');
    if (!ok) return;
    try {
      const res = await api('/api/strm/rotate', { method: 'POST' });
      state.strmScopePreview = null;
      toast('已更换密钥，请重新生成 STRM');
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

  // ==================================================================
  // 2.5.0 回收站（115 回收站列表 / 还原 / 彻底删除 / 清空）
  // 安全约定：安全密钥只存在于弹窗的密码输入框里，随输入读取、随请求发送；
  // 不写入 state、localStorage/sessionStorage、URL 或日志。关闭弹窗即丢弃。
  // ==================================================================

  const RECYCLE_MAX_ITEMS = 2000;
  const RECYCLE_BATCH_MAX = 200;
  const RECYCLE_SECURITY_LINKS = {
    setup: 'https://115.com/?nav=safe&child=user&mode=my_set&type=superpwd',
    reset: 'https://115.com/?nav=safe&mode=my_set&open=forgot_superpwd',
  };
  // 当前密钥弹窗的上下文；password 不在这里，只在 #rbKeyPass 输入框中。
  let rbKeyCtx = null;

  /** 把接口/网络错误转成用户能看懂的中文提示（回收站、STRM 共用）。 */
  function uiErrorText(err, fallback = '请求失败，请稍后重试') {
    if (!err) return fallback;
    const raw = (typeof err === 'object' && err.data) || {};
    const msg = String((err && err.message) || raw.error || raw.message || err || '').trim();
    const code = String((err && err.code) || raw.code || '');
    if ((err && err.needLogin) || (err && err.status === 401) || code === 'AUTH_REQUIRED' || code === '401'
      || /未登录|登录.{0,6}(失效|过期|失效)|not logged/i.test(msg)) {
      return '登录已失效，请重新登录 115 后再试';
    }
    if ((err && err.status === 429) || code === 'RATE_LIMITED' || /操作过于频繁|too many requests|rate limit/i.test(msg)) {
      return msg && !/^HTTP 429$/.test(msg) ? msg : '操作过于频繁，请稍后重试';
    }
    if ((err && err.status === 0) || /failed to fetch|networkerror|load failed|network request failed|fetch failed|net::err/i.test(msg)) {
      return '网络错误：无法连接服务，请检查网络或确认应用正在运行后重试';
    }
    if (!msg || /^HTTP \d+$/.test(msg)) return msg ? `请求失败（${msg}）` : fallback;
    return msg;
  }

  function safeExternalUrl(url, fallback) {
    const raw = String(url || '').trim();
    if (/^https?:\/\//i.test(raw)) return raw;
    return fallback;
  }

  function normalizeRecycleSecurity(data) {
    const raw = data && typeof data === 'object' ? data : {};
    const allowed = ['not_required', 'ready', 'needs_setup', 'needs_reset', 'unknown'];
    const links = raw.links && typeof raw.links === 'object' ? raw.links : {};
    return {
      state: allowed.includes(raw.state) ? raw.state : 'unknown',
      rbPass: raw.rbPass === undefined ? null : raw.rbPass,
      isNew: raw.isNew === undefined ? null : raw.isNew,
      isSet: raw.isSet === undefined ? null : raw.isSet,
      links: {
        setup: safeExternalUrl(links.setup, RECYCLE_SECURITY_LINKS.setup),
        reset: safeExternalUrl(links.reset, RECYCLE_SECURITY_LINKS.reset),
      },
    };
  }

  function recycleSecurityInfo(sec) {
    const st = (sec && sec.state) || 'unknown';
    const links = (sec && sec.links) || RECYCLE_SECURITY_LINKS;
    if (st === 'not_required') {
      return {
        cls: 'ok', icon: '🔓', state: st,
        title: '未开启安全密钥',
        text: '当前 115 账号未开启安全密钥：彻底删除 / 清空回收站无需输入密钥，点击确认按钮即可。',
        linksHtml: `<a class="link" href="${esc(links.setup)}" target="_blank" rel="noopener">去 115 设置安全密钥</a>`,
      };
    }
    if (st === 'ready') {
      return {
        cls: 'ok', icon: '🔐', state: st,
        title: '已设置安全密钥',
        text: '彻底删除 / 清空回收站时需要输入 6 位安全密钥确认；密钥只在本次请求中使用，不会被保存或写入日志。',
        linksHtml: `<a class="link" href="${esc(links.setup)}" target="_blank" rel="noopener">去 115 设置</a><a class="link" href="${esc(links.reset)}" target="_blank" rel="noopener">忘记密钥？去重置</a>`,
      };
    }
    if (st === 'needs_setup') {
      return {
        cls: 'warn', icon: '⚠️', state: st,
        title: '需要先设置 115 安全密钥',
        text: '你的 115 账号已开启安全密钥保护但尚未设置密钥。请先到 115 设置 6 位安全密钥，再回来彻底删除；设置后返回本页会自动重新检测。',
        linksHtml: `<a class="btn small primary" href="${esc(links.setup)}" target="_blank" rel="noopener">去 115 设置安全密钥</a>`,
      };
    }
    if (st === 'needs_reset') {
      return {
        cls: 'warn', icon: '⚠️', state: st,
        title: '需要先重置 115 安全密钥',
        text: '你的 115 账号需要重置安全密钥（忘记原密钥）后才能彻底删除。请先到 115 重置/找回安全密钥；重置后返回本页会自动重新检测。',
        linksHtml: `<a class="btn small primary" href="${esc(links.reset)}" target="_blank" rel="noopener">去 115 重置安全密钥</a>`,
      };
    }
    return {
      cls: 'warn', icon: '❔', state: 'unknown',
      title: '安全密钥状态未知',
      text: '暂时无法确认 115 安全密钥状态（状态接口可能异常）。仍可尝试彻底删除：如需要密钥，会在弹窗中提示输入。',
      linksHtml: '',
    };
  }

  function recycleSecurityBannerHtml() {
    const rb = state.recycle;
    const retry = `<button class="btn small" id="rbSecurityRetry" ${rb.securityLoading ? 'disabled' : ''}>${rb.securityLoading ? '检测中…' : '重新检测'}</button>`;
    if (!rb.security) {
      if (rb.securityLoading) {
        return `<div class="banner rb-sec-banner"><span>🛡️ 正在检查 115 安全密钥状态…</span><span class="rb-sec-links">${retry}</span></div>`;
      }
      return `<div class="banner warn rb-sec-banner"><span>⚠️ 无法获取 115 安全密钥状态：${esc(rb.securityError || '未知错误')}。不影响查看与还原；彻底删除前会再次检测。</span><span class="rb-sec-links">${retry}</span></div>`;
    }
    const info = recycleSecurityInfo(rb.security);
    const stale = rb.securityError
      ? `<span class="small rb-sec-stale">（刷新状态失败，显示的是上次结果：${esc(rb.securityError)}）</span>`
      : '';
    return `<div class="banner ${info.cls} rb-sec-banner" data-sec-state="${esc(info.state)}"><span>${info.icon} <b>${esc(info.title)}</b>：${esc(info.text)}</span><span class="rb-sec-links">${info.linksHtml}${retry}</span>${stale}</div>`;
  }

  function paintRecycleSecurityBanner() {
    const el = $('#rbSecurityBanner');
    if (!el || state.view !== 'recycle') return;
    el.innerHTML = recycleSecurityBannerHtml();
  }

  /**
   * 读取 115 安全密钥状态。进入回收站 / 打开密钥弹窗 / 从 115 设置页切回时强制刷新。
   * 失败不阻塞列表；保留上次结果并展示可读错误。
   */
  function loadRecycleSecurity(opts = {}) {
    const rb = state.recycle;
    if (rb.securityPromise) return rb.securityPromise;
    rb.securityLoading = true;
    rb.securityError = '';
    if (state.view === 'recycle') paintRecycleSecurityBanner();
    const run = (async () => {
      try {
        const data = await api('/api/recycle/security' + (opts.force ? '?refresh=1' : ''));
        rb.security = normalizeRecycleSecurity(data);
        rb.securityError = '';
        return rb.security;
      } catch (err) {
        rb.securityError = uiErrorText(err, '无法获取安全密钥状态');
        return null;
      } finally {
        rb.securityLoading = false;
        rb.securityPromise = null;
        if (state.view === 'recycle') paintRecycleSecurityBanner();
      }
    })();
    rb.securityPromise = run;
    return run;
  }

  function recycleItemId(it) { return it && it.id != null ? String(it.id) : ''; }

  function normalizeRecycleItem(raw) {
    return {
      id: recycleItemId(raw),
      name: String(raw && raw.name != null ? raw.name : ''),
      type: raw && raw.type === 'folder' ? 'folder' : 'file',
      size: Number(raw && raw.size) || 0,
      deletedAt: raw && Number.isFinite(Number(raw.deletedAt)) && Number(raw.deletedAt) > 0 ? Number(raw.deletedAt) : null,
      expireAt: raw && Number.isFinite(Number(raw.expireAt)) && Number(raw.expireAt) > 0 ? Number(raw.expireAt) : null,
      cid: raw && raw.cid != null ? String(raw.cid) : '',
      parentName: raw && raw.parentName != null ? String(raw.parentName) : '',
      status: raw && raw.status === 'restoring' ? 'restoring' : 'normal',
    };
  }

  function appendRecycleItems(rawList) {
    const rb = state.recycle;
    const seen = new Set(rb.items.map(recycleItemId));
    for (const raw of (Array.isArray(rawList) ? rawList : [])) {
      if (!raw || raw.id == null) continue;
      const it = normalizeRecycleItem(raw);
      if (!it.id || seen.has(it.id)) continue;
      seen.add(it.id);
      rb.items.push(it);
    }
  }

  function filteredRecycleItems() {
    const rb = state.recycle;
    const q = String(rb.query || '').trim().toLowerCase();
    return rb.items.filter((it) => {
      if (rb.type === 'file' && it.type !== 'file') return false;
      if (rb.type === 'folder' && it.type !== 'folder') return false;
      if (!q) return true;
      const hay = [it.name, it.parentName, it.id, it.cid].map((v) => String(v == null ? '' : v).toLowerCase()).join(' ');
      return q.split(/\s+/).every((part) => hay.includes(part));
    });
  }

  /** 选中跨搜索/筛选保留；只剔除已不在已加载列表中的条目。 */
  function pruneRecycleSelection() {
    const rb = state.recycle;
    if (!rb.selected.size) return;
    const allowed = new Set(rb.items.map(recycleItemId));
    for (const id of Array.from(rb.selected)) {
      if (!allowed.has(String(id))) rb.selected.delete(id);
    }
  }

  function selectedRecycleItems() {
    const rb = state.recycle;
    return rb.items.filter((it) => rb.selected.has(recycleItemId(it)));
  }

  function recycleStats() {
    const rb = state.recycle;
    let files = 0; let folders = 0; let bytes = 0; let earliest = 0;
    for (const it of rb.items) {
      if (it.type === 'folder') folders += 1;
      else { files += 1; bytes += Number(it.size) || 0; }
      if (it.expireAt && (!earliest || it.expireAt < earliest)) earliest = it.expireAt;
    }
    return { files, folders, bytes, earliest, loaded: rb.items.length };
  }

  /** 按当前状态拉取回收站列表。mode: reset（重新从第 1 页）/ refresh（重新拉当前已加载范围）/ more（+1 页）/ all（最多 2000）。 */
  async function loadRecycle(opts = {}) {
    const rb = state.recycle;
    const mode = ['reset', 'refresh', 'more', 'all'].includes(opts.mode) ? opts.mode : 'reset';
    if (mode === 'reset' || mode === 'refresh') {
      if (rb.loading || rb.busy) return;
    } else if (rb.loading || rb.loadingMore) {
      return;
    }
    const token = ++rb.token;
    if (mode === 'reset') {
      rb.loading = true;
      rb.error = ''; rb.errorNeedLogin = false; rb.inlineError = ''; rb.moreError = '';
      rb.items = [];
      rb.total = 0; rb.hasMore = false;
      if (state.view === 'recycle') renderRecycle();
    } else if (mode === 'refresh') {
      rb.loading = true;
      rb.inlineError = ''; rb.moreError = '';
      if (state.view === 'recycle') renderRecycle();
    } else {
      rb.loadingMore = true;
      rb.inlineError = '';
      rb.moreError = '';
      rb.lastMoreMode = mode;
      if (state.view === 'recycle') paintRecycleList();
    }
    try {
      if (mode === 'reset' || mode === 'more') {
        const offset = mode === 'reset' ? 0 : rb.items.length;
        const page = await api(`/api/recycle/list?offset=${offset}&limit=${rb.limit}`);
        if (token !== rb.token) return;
        appendRecycleItems(page.items);
        const total = Number(page.total);
        rb.total = Number.isFinite(total) && total >= 0 ? Math.max(total, rb.items.length) : rb.items.length;
        rb.hasMore = Boolean(page.hasMore) && rb.items.length < RECYCLE_MAX_ITEMS;
        rb.offset = rb.items.length;
        rb.loaded = true;
        rb.error = '';
        rb.errorNeedLogin = false;
        rb.inlineError = '';
        pruneRecycleSelection();
      } else {
        // refresh：按当前已加载条数重新拉取（保持选中与分页）；all：一直加载到 2000 或没有更多。
        const target = mode === 'refresh' ? Math.min(RECYCLE_MAX_ITEMS, Math.max(rb.limit, rb.items.length)) : RECYCLE_MAX_ITEMS;
        const chunk = mode === 'refresh' ? rb.limit : 115;
        const fresh = [];
        const seen = new Set();
        let offset = 0; let total = 0; let hasMore = false;
        for (let guard = 0; guard < 60 && offset < RECYCLE_MAX_ITEMS; guard += 1) {
          const limit = Math.min(chunk, Math.max(1, RECYCLE_MAX_ITEMS - offset));
          const page = await api(`/api/recycle/list?offset=${offset}&limit=${limit}`);
          if (token !== rb.token) return;
          const list = Array.isArray(page.items) ? page.items : [];
          for (const raw of list) {
            if (!raw || raw.id == null) continue;
            const it = normalizeRecycleItem(raw);
            if (!it.id || seen.has(it.id)) continue;
            seen.add(it.id);
            fresh.push(it);
          }
          const t = Number(page.total);
          total = Number.isFinite(t) && t >= 0 ? Math.max(t, fresh.length) : Math.max(total, fresh.length);
          hasMore = Boolean(page.hasMore) && fresh.length < RECYCLE_MAX_ITEMS;
          const nextOffset = Number(page.offset);
          offset = (Number.isFinite(nextOffset) && nextOffset >= 0 ? nextOffset : offset) + list.length;
          if (!hasMore || !list.length) break;
          if (mode === 'refresh' && fresh.length >= target) break;
        }
        rb.items = fresh;
        rb.total = Math.max(total, fresh.length);
        rb.hasMore = hasMore && rb.items.length < RECYCLE_MAX_ITEMS;
        rb.offset = rb.items.length;
        rb.loaded = true;
        rb.error = '';
        rb.errorNeedLogin = false;
        rb.inlineError = '';
        pruneRecycleSelection();
      }
    } catch (err) {
      if (token !== rb.token) return;
      const msg = uiErrorText(err, '读取回收站失败');
      const needLogin = Boolean(err && (err.needLogin || err.status === 401 || err.code === 'AUTH_REQUIRED'));
      if (mode === 'more' || mode === 'all') {
        rb.moreError = (mode === 'all' ? '加载全部中断：' : '') + msg;
      } else if (rb.items.length) {
        // 刷新失败但已有列表：保留当前列表与已选项，在列表上方提示。
        rb.inlineError = `刷新失败：${msg}`;
        rb.error = '';
      } else {
        rb.error = msg;
        rb.errorNeedLogin = needLogin;
      }
    } finally {
      if (token === rb.token) {
        rb.loading = false;
        rb.loadingMore = false;
        if (state.view === 'recycle') renderRecycle();
      }
    }
  }

  function refreshRecycle() {
    const rb = state.recycle;
    if (rb.loading) return Promise.resolve();
    return loadRecycle({ mode: rb.items.length ? 'refresh' : 'reset' });
  }

  function recycleExpireText(sec) {
    const s = Number(sec) || 0;
    if (!s) return '—';
    const full = fmtTime(s);
    return full === '-' ? '—' : full.slice(0, 10);
  }

  function recycleRowHtml(it) {
    const rb = state.recycle;
    const id = recycleItemId(it);
    const selected = rb.selected.has(id);
    const restoring = it.status === 'restoring';
    const isDir = it.type === 'folder';
    const icon = isDir ? { cls: 'folder', glyph: '📁' } : iconFor({ isDir: false, name: it.name || '' });
    const sizeText = it.size > 0 ? fmtSize(it.size) : (isDir ? '—' : '0 B');
    const deleted = it.deletedAt ? fmtTime(it.deletedAt) : '—';
    const origin = it.parentName || '—';
    const expire = recycleExpireText(it.expireAt);
    return `
      <tr data-rb-id="${esc(id)}" class="${selected ? 'selected' : ''} ${restoring ? 'rb-restoring' : ''}">
        <td class="rb-col-check"><input type="checkbox" data-rb-select ${selected ? 'checked' : ''} aria-label="选择 ${esc(it.name || id)}" /></td>
        <td class="rb-name"><div class="icon-type ${icon.cls}">${icon.glyph}</div><div class="rb-name-text"><div class="rb-name-title" title="${esc(it.name)}">${esc(it.name || '(未命名)')}</div><div class="small muted mono rb-id">ID ${esc(id)}</div></div></td>
        <td class="small muted rb-kind">${isDir ? '文件夹' : '文件'}</td>
        <td class="small rb-size">${esc(sizeText)}</td>
        <td class="small muted rb-when">${esc(deleted)}</td>
        <td class="small rb-origin" title="${esc(origin)}">${esc(origin)}</td>
        <td class="small muted rb-expire" title="按删除时间 + 30 天估算，以 115 实际为准">${esc(expire)}</td>
        <td class="rb-status">${restoring ? '<span class="tag warn rb-tag">还原中</span>' : '<span class="tag ok rb-tag">正常</span>'}</td>
        <td class="rb-actions"><div class="rb-row-actions">
          <button class="btn small" data-rb-restore="${esc(id)}" ${restoring || rb.busy || rb.loading || rb.loadingMore ? 'disabled' : ''} title="${restoring ? '正在还原中，暂不可重复还原' : '还原到 115 原目录'}">↩ 还原</button>
          <button class="btn small danger-outline" data-rb-clean="${esc(id)}" ${rb.busy || rb.loading || rb.loadingMore ? 'disabled' : ''} title="彻底删除（不可恢复）">彻底删除</button>
        </div></td>
      </tr>`;
  }

  function recyclePagerHtml() {
    const rb = state.recycle;
    const loaded = rb.items.length;
    const total = Math.max(Number(rb.total) || 0, loaded);
    const busy = rb.loading || rb.loadingMore;
    const bits = [];
    if (rb.hasMore) {
      bits.push(`<span class="small muted">已加载 ${fmtCount(loaded)} 条${total ? ` / 共 ${fmtCount(total)} 条` : ''}</span>`);
      bits.push(`<button class="btn" id="rbMore" ${busy ? 'disabled' : ''}>${rb.loadingMore ? '加载中…' : '加载更多（每页 50）'}</button>`);
      bits.push(`<button class="btn" id="rbMoreAll" ${busy ? 'disabled' : ''} title="最多加载 2000 条">${rb.loadingMore ? '加载中…' : '加载全部（最多 2000）'}</button>`);
    } else {
      bits.push(`<span class="small muted">已加载全部 ${fmtCount(loaded)} 条${total > loaded ? `（共 ${fmtCount(total)} 条，已达单次上限 2000）` : ''}</span>`);
    }
    if (total > RECYCLE_MAX_ITEMS) {
      bits.push(`<span class="small rb-pager-warn">回收站条目较多（共 ${fmtCount(total)} 条），这里最多加载 ${RECYCLE_MAX_ITEMS} 条；更多条目请先在 115 网页端清理。</span>`);
    }
    return `<div class="rb-pager">${bits.join('')}</div>`;
  }

  function recycleListHtml() {
    const rb = state.recycle;
    if (rb.loading && !rb.items.length) return '<div class="loading rb-loading">正在加载回收站…</div>';
    if (rb.error) {
      return `<div class="rb-state rb-state-error"><div class="rb-state-icon">⚠️</div><div class="rb-state-title">回收站加载失败</div><div class="rb-state-msg">${esc(rb.error)}</div><div class="row rb-state-actions"><button class="btn primary" id="rbRetry">重试</button>${rb.errorNeedLogin ? '<button class="btn" id="rbRelogin">重新登录</button>' : ''}</div></div>`;
    }
    if (!rb.items.length) {
      return `<div class="rb-state rb-empty-state"><div class="rb-state-icon">🗑️</div><div class="rb-state-title">回收站是空的</div><div class="rb-state-msg muted small">115 回收站里目前没有可还原或删除的条目。删除的文件会先进入回收站，可在这里还原。</div></div>`;
    }
    const list = filteredRecycleItems();
    const inlineErr = rb.inlineError
      ? `<div class="banner danger rb-inline-error"><span>${esc(rb.inlineError)}</span><button class="btn small" id="rbRefreshAgain">重试刷新</button></div>`
      : '';
    const refreshing = rb.loading && rb.items.length ? '<div class="small muted rb-inline-loading">正在刷新回收站列表…</div>' : '';
    if (!list.length) {
      return `${inlineErr}${refreshing}<div class="rb-state rb-empty-state"><div class="rb-state-icon">🔍</div><div class="rb-state-title">没有匹配的条目</div><div class="rb-state-msg muted small">当前已加载 ${fmtCount(rb.items.length)} 条，没有符合搜索 / 类型筛选的条目。${rb.hasMore ? '可以先加载更多再搜索，或清除筛选。' : '可以清除筛选查看全部已加载条目。'}</div><div class="row rb-state-actions"><button class="btn" id="rbClearFilter">清除搜索与筛选</button></div></div>`;
    }
    const rows = list.map(recycleRowHtml).join('');
    const moreErr = rb.moreError
      ? `<div class="banner danger rb-inline-error"><span>${esc(rb.moreError)}</span><button class="btn small" id="rbMoreRetry">重试</button></div>`
      : '';
    return `${inlineErr}${refreshing}<div class="rb-table-wrap"><table class="rb-table">
        <thead><tr>
          <th class="rb-col-check"><input type="checkbox" id="rbHeadCheck" aria-label="全选已加载筛选结果" /></th>
          <th>名称</th><th>类型</th><th>大小</th><th>删除时间</th><th>原目录</th><th>预计保留至</th><th>状态</th><th class="rb-col-actions">操作</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table></div>${moreErr}${recyclePagerHtml()}`;
  }

  function paintRecycleList() {
    if (state.view !== 'recycle') return;
    const wrap = $('#rbListWrap');
    if (!wrap) return;
    wrap.innerHTML = recycleListHtml();
    paintRecycleSelection();
  }

  /** 只更新选中统计与工具栏按钮状态，不重绘表格（避免勾选时滚动位置跳动）。 */
  function paintRecycleSelection() {
    const rb = state.recycle;
    const sel = selectedRecycleItems();
    const bytes = sel.reduce((sum, it) => sum + (it.type === 'folder' ? 0 : (Number(it.size) || 0)), 0);
    const info = $('#rbSelInfo');
    if (info) info.innerHTML = `已选 <b>${fmtCount(sel.length)}</b> 项${sel.length ? ` · 合计 ${esc(fmtSize(bytes))}` : ''}`;
    const all = filteredRecycleItems();
    const allSelected = all.length > 0 && all.every((it) => rb.selected.has(recycleItemId(it)));
    const locked = rb.busy || rb.loading || rb.loadingMore;
    const selAllBtn = $('#rbSelectAll');
    if (selAllBtn) {
      selAllBtn.textContent = allSelected ? '取消全选已加载' : '全选已加载';
      selAllBtn.disabled = locked || !all.length;
    }
    const head = $('#rbHeadCheck');
    if (head) {
      head.checked = allSelected;
      head.indeterminate = !allSelected && all.some((it) => rb.selected.has(recycleItemId(it)));
      head.disabled = locked || !all.length;
    }
    const clearBtn = $('#rbClearSel');
    if (clearBtn) clearBtn.hidden = rb.selected.size === 0;
    const available = sel.filter((it) => it.status !== 'restoring');
    const restoreBtn = $('#rbRestoreSel');
    if (restoreBtn) {
      restoreBtn.disabled = locked || !available.length;
      restoreBtn.textContent = available.length && available.length !== sel.length ? `↩ 还原选中（${available.length}）` : '↩ 还原选中';
      restoreBtn.title = available.length ? '还原选中的正常状态条目到原目录' : '请选择状态正常的条目（还原中的条目暂不可选）';
    }
    const cleanBtn = $('#rbCleanSel');
    if (cleanBtn) {
      cleanBtn.disabled = locked || !sel.length;
      cleanBtn.textContent = sel.length ? `彻底删除选中（${sel.length}）` : '彻底删除选中';
    }
    const emptyBtn = $('#rbEmptyBtn');
    if (emptyBtn) emptyBtn.disabled = locked || (rb.items.length === 0 && !(Number(rb.total) > 0));
    const refreshBtn = $('#rbRefresh');
    if (refreshBtn) {
      refreshBtn.disabled = rb.loading || rb.busy;
      refreshBtn.textContent = rb.loading ? '刷新中…' : '⟳ 刷新';
    }
  }

  function renderRecycle() {
    const rb = state.recycle;
    const st = recycleStats();
    const loadedReady = rb.loaded || rb.items.length > 0;
    const totalText = loadedReady ? fmtCount(rb.total || rb.items.length) : '—';
    const splitText = loadedReady ? `${fmtCount(st.files)} <span class="rb-vs">/</span> ${fmtCount(st.folders)}` : '—';
    const bytesText = loadedReady ? (st.bytes ? fmtSize(st.bytes) : '0 B') : '—';
    const expireText = loadedReady && st.earliest ? fmtTime(st.earliest).slice(0, 10) : '—';
    const totalSub = Number(rb.total) > RECYCLE_MAX_ITEMS
      ? `共 ${fmtCount(rb.total)} 条，最多加载 ${RECYCLE_MAX_ITEMS} 条`
      : '115 回收站中的条目总数';
    $('#content').innerHTML = `
      <div class="recycle-page">
        <div class="rb-head">
          <div>
            <h2 class="rb-title">🗑️ 回收站</h2>
            <p class="muted small rb-sub">查看 115 网盘回收站中的已删除文件与文件夹，可还原到原目录或彻底删除。彻底删除后不可恢复，请谨慎操作；115 通常保留约 30 天（以 115 实际为准）。</p>
          </div>
          <div class="rb-head-actions">
            <button class="btn" id="rbRefresh" ${rb.loading || rb.busy ? 'disabled' : ''}>${rb.loading ? '刷新中…' : '⟳ 刷新'}</button>
          </div>
        </div>
        <div id="rbSecurityBanner">${recycleSecurityBannerHtml()}</div>
        <div class="rb-stats">
          <div class="stat"><div class="stat-k">回收站条目</div><div class="stat-v">${totalText}</div><div class="stat-s">${esc(totalSub)}</div></div>
          <div class="stat"><div class="stat-k">文件与文件夹</div><div class="stat-v">${splitText}</div><div class="stat-s">文件 / 文件夹（基于已加载 ${fmtCount(st.loaded)} 条）</div></div>
          <div class="stat"><div class="stat-k">已加载占用</div><div class="stat-v">${esc(bytesText)}</div><div class="stat-s">仅统计已加载文件；115 不返回文件夹大小</div></div>
          <div class="stat"><div class="stat-k">最早保留至</div><div class="stat-v">${esc(expireText)}</div><div class="stat-s">按已加载条目中最早的到期时间估算</div></div>
        </div>
        <div class="card rb-panel">
          <div class="rb-toolbar">
            <div class="rb-search"><span class="rb-search-ico">🔍</span><input id="rbSearch" type="search" value="${esc(rb.query)}" placeholder="搜索已加载条目：名称 / 原目录 / ID" autocomplete="off" /></div>
            <select id="rbType" class="rb-type" aria-label="类型筛选">
              <option value="all" ${rb.type === 'all' ? 'selected' : ''}>全部类型</option>
              <option value="file" ${rb.type === 'file' ? 'selected' : ''}>仅文件</option>
              <option value="folder" ${rb.type === 'folder' ? 'selected' : ''}>仅文件夹</option>
            </select>
            <button class="btn" id="rbSelectAll">全选已加载</button>
            <button class="btn ghost" id="rbClearSel" hidden>清空选择</button>
            <span class="rb-selinfo" id="rbSelInfo"></span>
            <span class="rb-flex"></span>
            <button class="btn" id="rbRestoreSel">↩ 还原选中</button>
            <button class="btn danger-outline" id="rbCleanSel">彻底删除选中</button>
            <button class="btn danger" id="rbEmptyBtn">清空回收站</button>
          </div>
          <div class="small muted rb-filter-hint">搜索与类型筛选只作用于已加载条目；选中可跨搜索/筛选与分页保留（按 ID 去重），批量操作作用于已加载的已选条目；「全选已加载」只勾选当前筛选结果。</div>
          <div id="rbListWrap">${recycleListHtml()}</div>
          <div class="rb-foot small muted">
            <span>还原会把条目放回 115 原目录（原目录不存在时以 115 实际结果为准），本地索引会随后刷新，可稍后刷新文件页查看。</span>
            <span>彻底删除 / 清空回收站不可恢复，也不会影响本地索引。</span>
            <span>列表不会自动轮询，操作后或需要最新状态时点「刷新」；安全密钥不会保存到浏览器，也不会写入日志。</span>
          </div>
        </div>
      </div>`;
    paintRecycleSelection();
  }

  function recycleKeyIsNeed(err) {
    if (!err) return false;
    const raw = (typeof err.data === 'object' && err.data) || {};
    const code = String(err.code || raw.code || '').toUpperCase();
    const msg = String(err.message || raw.error || raw.message || '');
    return code === 'NEED_KEY' || /需要.{0,4}密钥|请输入.{0,4}密钥|未(提供|填写).{0,4}密钥/.test(msg);
  }

  function recycleKeyIsWrong(err) {
    if (!err) return false;
    const raw = (typeof err.data === 'object' && err.data) || {};
    const code = String(err.code || raw.code || '').toUpperCase();
    const msg = String(err.message || raw.error || raw.message || '');
    if (recycleKeyIsNeed(err)) return false;
    if (err.needKey === true || raw.needKey === true || code === 'INVALID_PASSWORD') return true;
    return /安全密钥|安全密码|密钥不正确|密钥错误|安全码/.test(msg);
  }

  function recycleFailedEntryKind(entry) {
    if (!entry || typeof entry !== 'object') return '';
    const msg = String(entry.message || entry.error || '');
    if (/需要.{0,4}密钥|请输入.{0,4}密钥/.test(msg)) return 'need';
    if (entry.needKey === true || /不正确|错误|wrong|incorrect|invalid|安全密钥|安全密码|安全码|密钥/.test(msg)) return 'wrong';
    return '';
  }

  function keySecurityHtml(ctx) {
    if (!ctx) return '';
    if (ctx.loading) return '<div class="loading rb-key-loading">正在检查 115 安全密钥状态…</div>';
    const links = (ctx.security && ctx.security.links) || RECYCLE_SECURITY_LINKS;
    const passInput = '<input id="rbKeyPass" class="rb-key-input" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off" spellcheck="false" placeholder="请输入 6 位安全密钥" />';
    if (!ctx.security) {
      return `<div class="banner warn">⚠️ 无法获取 115 安全密钥状态：${esc(ctx.secError || '未知错误')}。请检查网络后重试。</div><div class="row"><button class="btn" id="rbKeyReload">重新检测</button></div>`;
    }
    const st = ctx.security.state;
    const stale = ctx.secError ? `<div class="small rb-sec-stale">刷新状态失败：${esc(ctx.secError)}（显示的是上次结果）</div>` : '';
    if (st === 'not_required') {
      return `<div class="banner ok">🔓 当前 115 账号未开启安全密钥：本次无需输入密钥，点击下方按钮确认即可。</div>${stale}`;
    }
    if (st === 'ready') {
      return `<div class="banner ok">🔐 已设置安全密钥：请输入 6 位安全密钥后确认本次操作。</div>
        <div class="field rb-key-field"><label for="rbKeyPass">安全密钥（6 位数字）</label>${passInput}
          <div class="hint">密钥只用于本次校验，不会被保存或写入日志。如已遗忘，请 <a class="link" href="${esc(links.reset)}" target="_blank" rel="noopener">去 115 重置安全密钥</a>；需要修改可 <a class="link" href="${esc(links.setup)}" target="_blank" rel="noopener">去 115 设置</a>。</div></div>${stale}`;
    }
    if (st === 'needs_setup') {
      return `<div class="banner warn">⚠️ 需要先设置 115 安全密钥：你的 115 账号已开启安全密钥保护但尚未设置 6 位密钥，暂时不能彻底删除。请先到 115 设置安全密钥，再回到这里重新检测。</div>
        <div class="row rb-key-links"><a class="btn primary" href="${esc(links.setup)}" target="_blank" rel="noopener">去 115 设置安全密钥</a><button class="btn" id="rbKeyReload">我已设置，重新检测</button></div>${stale}`;
    }
    if (st === 'needs_reset') {
      return `<div class="banner warn">⚠️ 需要先重置 115 安全密钥：你的 115 账号需要重置/找回安全密钥后才能彻底删除。请先到 115 重置安全密钥，再回到这里重新检测。</div>
        <div class="row rb-key-links"><a class="btn primary" href="${esc(links.reset)}" target="_blank" rel="noopener">去 115 重置安全密钥</a><button class="btn" id="rbKeyReload">我已重置，重新检测</button></div>${stale}`;
    }
    return `<div class="banner warn">❔ 暂时无法确认 115 安全密钥状态（状态接口可能异常）。如果账号已设置安全密钥，请在下面输入；如未设置可直接确认尝试，若后端要求密钥会再提示。</div>
      <div class="field rb-key-field"><label for="rbKeyPass">安全密钥（如需要，6 位数字）</label>${passInput}
        <div class="hint">如已遗忘，请 <a class="link" href="${esc(links.reset)}" target="_blank" rel="noopener">去 115 重置安全密钥</a>。</div></div>
      <div class="row"><button class="btn small" id="rbKeyReload">重新检测</button></div>${stale}`;
  }

  function keySubmitBlockReason(ctx) {
    if (!ctx) return '弹窗已关闭';
    if (ctx.busy) return '处理中…';
    if (ctx.loading) return '正在检查安全密钥状态…';
    if (!ctx.security) return '需要先获取安全密钥状态';
    const st = ctx.security.state;
    if (st === 'needs_setup') return '请先到 115 设置安全密钥';
    if (st === 'needs_reset') return '请先到 115 重置安全密钥';
    if (st === 'ready' || st === 'unknown') {
      const pass = $('#rbKeyPass');
      const value = pass ? String(pass.value || '').replace(/\s+/g, '') : '';
      if (st === 'ready' && !/^\d{6}$/.test(value)) return '请输入 6 位数字安全密钥';
      if (st === 'unknown' && value && !/^\d{6}$/.test(value)) return '安全密钥应为 6 位数字';
    }
    return '';
  }

  function paintKeySubmit() {
    const ctx = rbKeyCtx;
    if (!ctx) return;
    const btn = $('#rbKeySubmit');
    if (!btn) return;
    const reason = keySubmitBlockReason(ctx);
    btn.disabled = Boolean(reason);
    btn.title = reason || '';
    btn.textContent = ctx.busy ? (ctx.kind === 'empty' ? '正在清空…' : '正在删除…') : (ctx.kind === 'empty' ? '确认清空' : '确认彻底删除');
    const cancel = $('#rbKeyCancel');
    if (cancel) cancel.disabled = Boolean(ctx.busy);
  }

  function paintKeySecurity() {
    const ctx = rbKeyCtx;
    if (!ctx) return;
    const box = $('#rbKeySecurity');
    // 刷新安全密钥状态时保留用户已输入的内容，避免窗口 focus/visibility 切回后清空输入。
    const oldPass = $('#rbKeyPass');
    const keepPass = oldPass ? String(oldPass.value || '') : '';
    if (box) box.innerHTML = keySecurityHtml(ctx);
    if (keepPass) {
      const pass = $('#rbKeyPass');
      if (pass) pass.value = keepPass;
    }
    paintKeySubmit();
    if (!ctx.loading && !ctx.busy) {
      const pass = $('#rbKeyPass');
      if (pass) { try { pass.focus(); } catch (err) { /* 忽略聚焦失败 */ } }
      else {
        const submit = $('#rbKeySubmit');
        if (submit && !submit.disabled && document.activeElement !== submit) { try { submit.focus(); } catch (err) { /* 忽略聚焦失败 */ } }
      }
    }
  }

  function setKeyError(text, opts = {}) {
    const box = $('#rbKeyError');
    if (!box) return;
    const msg = $('#rbKeyErrorText');
    if (msg) msg.textContent = text || '';
    const relogin = $('#rbKeyRelogin');
    if (relogin) relogin.hidden = !opts.needLogin;
    box.hidden = !text;
  }

  async function reloadKeySecurityInModal() {
    const ctx = rbKeyCtx;
    if (!ctx || ctx.busy) return;
    ctx.loading = true;
    ctx.secError = '';
    paintKeySecurity();
    const sec = await loadRecycleSecurity({ force: true });
    if (rbKeyCtx !== ctx) return;
    ctx.loading = false;
    if (sec) {
      ctx.security = sec;
      ctx.secError = '';
    } else {
      ctx.security = state.recycle.security || ctx.security || null;
      ctx.secError = state.recycle.securityError || '无法获取安全密钥状态';
    }
    paintKeySecurity();
  }

  function openRecycleKeyModal(opts = {}) {
    const rb = state.recycle;
    const kind = opts.kind === 'empty' ? 'empty' : 'clean';
    const list = [];
    const seen = new Set();
    for (const t of (Array.isArray(opts.targets) ? opts.targets : [])) {
      if (!t || t.id == null) continue;
      const id = String(t.id);
      if (seen.has(id)) continue;
      seen.add(id);
      list.push(t);
    }
    if (kind === 'clean' && !list.length) {
      toast('请先选择要彻底删除的条目', 'error');
      return;
    }
    const isEmpty = kind === 'empty';
    const totalSize = list.reduce((sum, t) => sum + (t.type === 'folder' ? 0 : (Number(t.size) || 0)), 0);
    let scopeHtml;
    if (isEmpty) {
      const total = Number(rb.total) || rb.items.length;
      scopeHtml = `<div class="rb-key-scope"><div class="rb-key-scope-k">当前操作范围</div><div class="rb-key-scope-v">整个 115 回收站</div><div class="rb-key-scope-n">共 <b>${fmtCount(total)}</b> 项${total > rb.items.length ? `（已加载 ${fmtCount(rb.items.length)} 项，其余未加载条目也会一并清空）` : ''}</div></div>`;
    } else {
      const names = list.slice(0, 6).map((it) => `<li>${it.type === 'folder' ? '📁' : '📄'} ${esc(it.name || it.id)}</li>`).join('');
      scopeHtml = `<div class="rb-key-scope"><div class="rb-key-scope-k">当前操作范围</div><div class="rb-key-scope-v">已选 <b>${fmtCount(list.length)}</b> 项${totalSize ? `，其中文件合计约 <b>${esc(fmtSize(totalSize))}</b>` : ''}</div><ul class="rb-key-names">${names}${list.length > 6 ? `<li class="muted">…等共 ${fmtCount(list.length)} 项</li>` : ''}</ul></div>`;
    }
    if (rb.busy || rb.loading || rb.loadingMore) {
      toast('回收站正在处理其他操作，请稍候', 'info');
      return;
    }
    const ctx = { kind, targets: list, loading: true, security: null, secError: '', busy: false };
    rbKeyCtx = ctx;
    rb.busy = true;
    openModal(`
      <header><h2>${isEmpty ? '🗑️ 清空回收站' : '⚠️ 彻底删除'}</h2><button class="btn ghost" data-close>✕</button></header>
      <div class="body rb-key-modal">
        <div class="banner danger rb-danger-note"><b>不可恢复：</b>${isEmpty ? '清空回收站会彻底删除其中的全部条目，删除后无法找回，也无法还原。' : '彻底删除后这些条目将无法找回、无法还原，115 回收站也不会再保留它们。'}</div>
        ${scopeHtml}
        <div id="rbKeySecurity">${keySecurityHtml(ctx)}</div>
        <div class="banner danger rb-key-error" id="rbKeyError" hidden><span id="rbKeyErrorText"></span> <button class="btn small" id="rbKeyRelogin" hidden>重新登录</button></div>
      </div>
      <footer>
        <button class="btn" id="rbKeyCancel" data-close>取消</button>
        <button class="btn danger" id="rbKeySubmit" disabled>${isEmpty ? '确认清空' : '确认彻底删除'}</button>
      </footer>`);
    modalOnClose = () => {
      rbKeyCtx = null;
      if (rb.busy && !ctx.busy) {
        rb.busy = false;
        if (state.view === 'recycle') paintRecycleSelection();
      }
    };
    paintKeySubmit();
    // 打开弹窗时强制重新获取安全密钥状态（绕过 60 秒缓存）。
    loadRecycleSecurity({ force: true }).then((sec) => {
      if (rbKeyCtx !== ctx) return;
      ctx.loading = false;
      if (sec) {
        ctx.security = sec;
        ctx.secError = '';
      } else {
        ctx.security = rb.security || null;
        ctx.secError = rb.securityError || '无法获取安全密钥状态';
      }
      paintKeySecurity();
    });
  }

  async function submitRecycleKey() {
    const ctx = rbKeyCtx;
    if (!ctx || ctx.busy) return;
    const block = keySubmitBlockReason(ctx);
    if (block) {
      if (block !== '处理中…') toast(block, 'error');
      return;
    }
    const st = ctx.security ? ctx.security.state : 'unknown';
    const passInput = $('#rbKeyPass');
    let password = passInput ? String(passInput.value || '').replace(/\s+/g, '') : '';
    if (st === 'ready' || st === 'unknown') {
      if (st === 'ready' && !/^\d{6}$/.test(password)) {
        setKeyError('请输入 6 位数字安全密钥');
        if (passInput) { try { passInput.focus(); } catch (err) { /* 忽略 */ } }
        return;
      }
      if (password && !/^\d{6}$/.test(password)) {
        setKeyError('安全密钥应为 6 位数字');
        if (passInput) { try { passInput.focus(); } catch (err) { /* 忽略 */ } }
        return;
      }
    } else {
      password = '';
    }
    const rb = state.recycle;
    ctx.busy = true;
    rb.busy = true;
    setKeyError('');
    paintKeySubmit();
    try {
      if (ctx.kind === 'empty') {
        // 服务端要求 confirm:true（review P1-3：清空不可逆，禁止裸 POST 触发）。
        const body = { confirm: true };
        if (password) body.password = password;
        await api('/api/recycle/empty', { method: 'POST', body });
        if (rbKeyCtx !== ctx) { rb.busy = false; return; }
        ctx.busy = false; rb.busy = false; rbKeyCtx = null;
        closeModal(null);
        rb.selected.clear();
        toast('回收站已清空', 'ok');
        await refreshRecycle();
        return;
      }
      const names = new Map(ctx.targets.map((t) => [String(t.id), t.name || String(t.id)]));
      const cleaned = [];
      const failed = [];
      // 后端单次最多 200 项；选中更多时分批提交，统一汇总已删除与失败条目。
      for (let i = 0; i < ctx.targets.length; i += RECYCLE_BATCH_MAX) {
        const part = ctx.targets.slice(i, i + RECYCLE_BATCH_MAX);
        const body = { items: part.map((t) => ({ id: String(t.id) })), confirm: true };
        if (password) body.password = password;
        const res = await api('/api/recycle/clean', { method: 'POST', body });
        if (rbKeyCtx !== ctx) return;
        for (const id of (Array.isArray(res && res.cleaned) ? res.cleaned.map(String) : [])) {
          if (!cleaned.includes(id)) cleaned.push(id);
          rb.selected.delete(id);
        }
        const partFailed = Array.isArray(res && res.failed) ? res.failed : [];
        failed.push(...partFailed);
        const partKinds = partFailed.map(recycleFailedEntryKind);
        if (partKinds.includes('wrong') || partKinds.includes('need')) break;
      }
      const kinds = failed.map(recycleFailedEntryKind);
      const hasWrong = kinds.includes('wrong');
      const hasNeed = kinds.includes('need');
      if (hasWrong || hasNeed) {
        if (cleaned.length) {
          // 已成功删除的批次不能丢：先移除已删条目、刷新列表，再展示剩余失败项。
          ctx.busy = false; rb.busy = false; rbKeyCtx = null;
          closeModal(null);
          await refreshRecycle();
          openCleanFailedResultModal({ failed, names, cleanedCount: cleaned.length });
          return;
        }
        ctx.busy = false; rb.busy = false;
        if (hasWrong) {
          setKeyError('安全密钥不正确，请重试');
          if (passInput) { passInput.value = ''; try { passInput.focus(); } catch (err) { /* 忽略 */ } }
          paintKeySubmit();
          toast('安全密钥不正确，请重试', 'error');
        } else {
          setKeyError('需要输入 6 位安全密钥后重试');
          if (passInput) passInput.value = '';
          paintKeySubmit();
          await reloadKeySecurityInModal();
        }
        return;
      }
      if (failed.length) {
        ctx.busy = false; rb.busy = false;
        for (const id of cleaned) rb.selected.delete(id);
        rbKeyCtx = null;
        closeModal(null);
        await refreshRecycle();
        openCleanFailedResultModal({ failed, names, cleanedCount: cleaned.length });
        return;
      }
      const doneIds = cleaned.length ? cleaned : ctx.targets.map((t) => String(t.id));
      ctx.busy = false; rb.busy = false;
      for (const id of doneIds) rb.selected.delete(id);
      rbKeyCtx = null;
      closeModal(null);
      toast(cleaned.length ? `已彻底删除 ${fmtCount(cleaned.length)} 项` : '已彻底删除选中条目', 'ok');
      await refreshRecycle();
    } catch (err) {
      if (rbKeyCtx !== ctx) { rb.busy = false; return; }
      ctx.busy = false; rb.busy = false;
      const msg = uiErrorText(err, '操作失败，请稍后重试');
      const needLogin = Boolean(err && (err.needLogin || err.status === 401 || err.code === 'AUTH_REQUIRED'));
      const raw = (err && typeof err.data === 'object' && err.data) || {};
      const code = String((err && err.code) || raw.code || '').toUpperCase();
      if (recycleKeyIsWrong(err) || (raw.needKey === true && !recycleKeyIsNeed(err) && !/登录/.test(msg))) {
        setKeyError('安全密钥不正确，请重试');
        if (passInput) { passInput.value = ''; try { passInput.focus(); } catch (e) { /* 忽略 */ } }
        toast('安全密钥不正确，请重试', 'error');
      } else if (recycleKeyIsNeed(err) || code === 'NEED_KEY') {
        setKeyError('需要输入 6 位安全密钥后重试');
        if (passInput) passInput.value = '';
        await reloadKeySecurityInModal();
      } else {
        setKeyError(msg, { needLogin });
      }
      paintKeySubmit();
    }
  }

  function openRecycleResultModal(title, bodyHtml) {
    openModal(`
      <header><h2>${esc(title)}</h2><button class="btn ghost" data-close>✕</button></header>
      <div class="body">${bodyHtml}<div class="row" style="justify-content:flex-end"><button class="btn primary" data-close>知道了</button></div></div>`);
  }

  function openRestoreResultModal(opts = {}) {
    const restored = Array.isArray(opts.restored) ? opts.restored.map(String) : [];
    const failed = Array.isArray(opts.failed) ? opts.failed : [];
    const pending = Array.isArray(opts.refreshPending) ? opts.refreshPending : [];
    const names = opts.names instanceof Map ? opts.names : new Map();
    const failedHtml = failed.map((entry) => {
      const raw = entry && typeof entry === 'object' ? entry : { id: entry };
      const id = raw.id != null ? String(raw.id) : (raw.rid != null ? String(raw.rid) : '');
      const name = names.get(id) || id || '条目';
      const msg = raw.message || raw.error || raw.msg || '还原失败';
      const code = raw.code != null && raw.code !== '' ? `（${raw.code}）` : '';
      return `<li><b>${esc(name)}</b>：${esc(msg)}${esc(code)}</li>`;
    }).join('');
    const pendingText = pending.length
      ? `其中 ${pending.length} 个原目录的本地索引尚未刷新（目录 ID：${pending.map((c) => esc(String(c))).join('、')}），可稍后在文件页手动刷新。`
      : '本地索引会随后刷新；如原目录未自动更新，可稍后到文件页手动刷新。';
    const body = `
      <div class="banner ${failed.length ? 'warn' : 'ok'}">${failed.length
        ? `已还原 <b>${fmtCount(restored.length)}</b> 项，另有 <b>${fmtCount(failed.length)}</b> 项失败（失败条目仍保留在回收站且保持选中，可稍后重试）。`
        : `已还原 <b>${fmtCount(restored.length)}</b> 项到 115 原目录。`}</div>
      ${failed.length ? `<div class="rb-result-list"><div class="rb-result-title">失败明细</div><ul>${failedHtml}</ul></div>` : ''}
      <div class="small muted">索引提示：${pendingText}</div>`;
    openRecycleResultModal(failed.length ? '还原结果：部分失败' : '还原完成', body);
  }

  function openCleanFailedResultModal(opts = {}) {
    const failed = Array.isArray(opts.failed) ? opts.failed : [];
    const names = opts.names instanceof Map ? opts.names : new Map();
    const cleanedCount = Number(opts.cleanedCount) || 0;
    const items = failed.map((entry) => {
      const raw = entry && typeof entry === 'object' ? entry : { message: String(entry) };
      const ids = Array.isArray(raw.ids) ? raw.ids.map(String) : (raw.id != null ? [String(raw.id)] : []);
      const label = ids.length ? ids.map((id) => names.get(id) || `#${id}`).join('、') : '条目';
      const msg = raw.message || raw.error || '删除失败';
      return `<li><b>${esc(label)}</b>：${esc(msg)}</li>`;
    }).join('');
    const body = `
      <div class="banner warn">已彻底删除 <b>${fmtCount(cleanedCount)}</b> 项，<b>${fmtCount(failed.length)}</b> 组条目删除失败（失败条目仍保留在回收站并保持选中，可稍后重试）。</div>
      <div class="rb-result-list"><div class="rb-result-title">失败明细</div><ul>${items || '<li>未知条目</li>'}</ul></div>`;
    openRecycleResultModal('彻底删除结果：部分失败', body);
  }

  /** 还原：可用项才提交；还原中（restoring）的条目禁用/跳过；部分失败展示 failed 明细。 */
  async function restoreRecycleItems(list, opts = {}) {
    const rb = state.recycle;
    if (rb.busy || rb.loading || rb.loadingMore) return;
    const requested = Array.isArray(list) ? list.filter(Boolean) : [];
    const available = requested.filter((it) => it.status !== 'restoring');
    if (!available.length) {
      toast('选中的条目都在还原中，暂无可还原项', 'info');
      return;
    }
    const skipped = requested.length - available.length;
    rb.busy = true;
    paintRecycleSelection();
    let ok = false;
    if (available.length === 1 && opts.inline) {
      const it = available[0];
      ok = await confirmDialog('还原条目', `确定把「${it.name || it.id}」还原到 115 原目录${it.parentName ? `「${it.parentName}」` : ''}吗？${it.type === 'folder' ? '文件夹会连同其中的内容一起还原。' : ''}`);
    } else {
      ok = await confirmDialog('还原选中条目', `确定还原 ${available.length} 项到 115 原目录吗？${skipped ? `另有 ${skipped} 项正在还原中，会自动跳过。` : ''}还原后条目会回到原目录并从回收站移除。`);
    }
    if (!ok) {
      rb.busy = false;
      if (state.view === 'recycle') paintRecycleSelection();
      return;
    }
    const names = new Map(available.map((it) => [String(it.id), it.name || String(it.id)]));
    const restored = [];
    const failed = [];
    const pending = [];
    try {
      // 后端单次最多 200 项；选中更多时分批提交，逐批累积结果。
      for (let i = 0; i < available.length; i += RECYCLE_BATCH_MAX) {
        const part = available.slice(i, i + RECYCLE_BATCH_MAX);
        const res = await api('/api/recycle/restore', {
          method: 'POST',
          body: { items: part.map((it) => ({ id: String(it.id), cid: String(it.cid == null ? '' : it.cid) })) },
        });
        for (const id of (Array.isArray(res && res.restored) ? res.restored.map(String) : [])) {
          if (!restored.includes(id)) restored.push(id);
          rb.selected.delete(id);
        }
        if (Array.isArray(res && res.failed)) failed.push(...res.failed);
        for (const cid of (Array.isArray(res && res.refreshPending) ? res.refreshPending.map(String) : [])) {
          if (!pending.includes(cid)) pending.push(cid);
        }
      }
      rb.busy = false;
      await refreshRecycle();
      if (failed.length) {
        openRestoreResultModal({ restored, failed, refreshPending: pending, names });
        return;
      }
      const count = restored.length || available.length;
      const tail = pending.length
        ? `其中 ${pending.length} 个原目录的本地索引稍后刷新，可稍后刷新文件页查看`
        : '本地索引会随后刷新，可稍后刷新文件页查看';
      toast(`已还原 ${count} 项${skipped ? `（跳过 ${skipped} 项还原中）` : ''}；${tail}`, 'ok');
    } catch (err) {
      rb.busy = false;
      const msg = uiErrorText(err, '还原失败，请稍后重试');
      const needLogin = Boolean(err && (err.needLogin || err.status === 401 || err.code === 'AUTH_REQUIRED'));
      if (state.view === 'recycle') paintRecycleSelection();
      if (restored.length) {
        // 分批执行中途失败：已成功的条目必须先刷新并告知用户，不能当作整体失败。
        await refreshRecycle();
        openRestoreResultModal({ restored, failed: failed.concat([{ message: msg }]), refreshPending: pending, names });
        return;
      }
      if (needLogin) {
        toast(`还原失败：${msg}`, 'error');
        showLogin();
        return;
      }
      if (opts.inline) {
        toast(`还原失败：${msg}`, 'error');
      } else {
        openRecycleResultModal('还原失败', `<div class="banner danger">${esc(msg)}</div><div class="small muted">已选条目仍保留在回收站，可稍后重试。</div>`);
      }
    } finally {
      if (rb.busy) {
        rb.busy = false;
        if (state.view === 'recycle') paintRecycleSelection();
      }
    }
  }

  // ==================================================================
  // 2.5.0 STRM 按文件夹生成范围（只选文件夹；生成/重建仍走 2.4.1 原有逻辑）
  // ==================================================================

  /** 展示用的播放地址 origin（http://IP:端口），来自 GET /api/strm，只读。 */
  function strmPlayOrigin(strm) {
    const st = strm || {};
    const s = st.settings || {};
    const port = Number(s.port) || 8099;
    let raw = String(st.playUrl || '').trim();
    if (raw) {
      raw = raw.replace(/\/p\/?$/, '');
      try {
        const u = new URL(raw);
        return `${u.protocol}//${u.host}`;
      } catch (err) { /* 回退到 settings.baseUrl */ }
    }
    let base = String(s.baseUrl || '').trim();
    if (!base) return '';
    if (!/^https?:\/\//i.test(base)) base = `http://${base}`;
    try {
      const u = new URL(base);
      return `${u.protocol}//${u.hostname}:${port}`;
    } catch (err) {
      return '';
    }
  }

  function strmFolderView(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = raw.id != null ? raw.id : (raw.cid != null ? raw.cid : raw.value);
    if (id == null) return null;
    return {
      id: String(id),
      name: String(raw.name || raw.title || id),
      path: String(raw.path || raw.name || id),
    };
  }

  /**
   * 把 GET /api/strm 的范围同步到草稿：
   * - 未保存过修改（!dirty）时完全采用服务端范围；
   * - 有未保存修改时只补全已选文件夹的名称/路径，绝不覆盖用户选择。
   */
  function syncStrmDraftFromServer(strm) {
    if (!state.strmScope) state.strmScope = { dirty: false, scope: 'all', cids: [], folders: [] };
    const d = state.strmScope;
    const st = strm || {};
    const serverScope = st.scope === 'folders' ? 'folders' : 'all';
    const serverFolders = (Array.isArray(st.folders) ? st.folders : Array.isArray(st.scopeFolders) ? st.scopeFolders : []).map(strmFolderView).filter(Boolean);
    if (!d.dirty) {
      d.scope = serverScope;
      d.folders = serverScope === 'folders' ? serverFolders.map((f) => ({ ...f })) : [];
      d.cids = d.folders.map((f) => f.id);
      return;
    }
    const byId = new Map(serverFolders.map((f) => [f.id, f]));
    for (const f of d.folders) {
      const hit = byId.get(String(f.id));
      if (hit) {
        f.name = hit.name || f.name;
        f.path = hit.path || hit.name || f.path;
      }
    }
  }

  function strmDraftFolders() {
    const d = state.strmScope;
    return d && Array.isArray(d.folders) ? d.folders : [];
  }

  function strmDraftCids() {
    const d = state.strmScope;
    if (!d || d.scope !== 'folders') return [];
    return strmDraftFolders().map((f) => String(f.id));
  }

  /** 保存范围（来自最近一次 GET/POST）与当前草稿范围是否一致；顺序无关。 */
  function recomputeStrmDirty() {
    const d = state.strmScope;
    if (!d) return;
    const st = state.strm || {};
    const savedScope = st.scope === 'folders' ? 'folders' : 'all';
    const savedCids = Array.isArray(st.cids)
      ? st.cids.map(String)
      : savedScope === 'folders' && Array.isArray(st.folders)
        ? st.folders.map((f) => String(f.id))
        : [];
    const draftScope = d.scope === 'folders' ? 'folders' : 'all';
    const draftCids = draftScope === 'folders' ? strmDraftFolders().map((f) => String(f.id)) : [];
    const savedSet = new Set(savedCids);
    const draftSet = new Set(draftCids);
    d.dirty = savedScope !== draftScope
      || savedSet.size !== draftSet.size
      || [...draftSet].some((cid) => !savedSet.has(cid));
  }

  /** 草稿范围能否保存；返回可读原因或空串。 */
  function strmScopeSaveBlockReason() {
    const d = state.strmScope;
    if (!d) return '生成范围尚未加载';
    if (d.scope === 'folders') {
      const n = strmDraftFolders().length;
      if (!n) return '请先选择 1–30 个文件夹作为生成范围（点「选择文件夹…」）';
      if (n > 30) return '生成范围最多选择 30 个文件夹，请移除部分后再试';
    }
    return '';
  }

  /** 当前页面草稿范围是否可用于预览/增量生成；返回可读原因或空串。 */
  function strmActionsBlockReason() {
    const d = state.strmScope;
    if (!d) return '生成范围尚未加载';
    const saveBlocked = strmScopeSaveBlockReason();
    if (saveBlocked) return saveBlocked;
    if (d.dirty) return '范围已修改但尚未保存：请先点「保存设置」，再预览、生成或全量重建（2.4.1 的预览/生成只读取已保存范围）';
    const st = state.strm || {};
    if (st.scopeError) return String(st.scopeError);
    if (d.scope === 'folders' && Array.isArray(st.cids) && st.cids.length === 0 && st.scope === 'folders') {
      return '已保存的生成范围为空，请重新选择文件夹并保存';
    }
    return '';
  }

  /** 全量重建使用已保存范围：草稿未保存时禁用并说明。 */
  function strmRebuildBlockReason() {
    const d = state.strmScope;
    const st = state.strm || {};
    if (!d) return '生成范围尚未加载';
    const blocked = strmActionsBlockReason();
    if (blocked) return blocked;
    if (st.scopeError) return String(st.scopeError);
    return '';
  }

  function strmScopeHtml() {
    const d = state.strmScope || { dirty: false, scope: 'all', cids: [], folders: [] };
    const st = state.strm || {};
    const isFolders = d.scope === 'folders';
    const dirty = Boolean(d.dirty);
    const serverErr = String(st.scopeError || '');
    const folders = strmDraftFolders();
    const outDir = String((st.settings && st.settings.dir) || st.dir || '') || '/输出目录';
    const chips = folders.map((f) => {
      const label = f.path || f.name || String(f.id);
      return `<span class="strm-chip" title="${esc(label)}"><span class="strm-chip-ico">📁</span><span class="strm-chip-name">${esc(label)}</span><button type="button" class="strm-chip-x" data-strm-remove="${esc(String(f.id))}" aria-label="移除 ${esc(label)}" title="移除">✕</button></span>`;
    }).join('');
    const savedInvalid = Boolean(serverErr) && !dirty;
    return `
      <div class="strm-scope-head">
        <div>
          <h4 class="strm-scope-title">生成范围</h4>
          <div class="small muted">决定哪些已索引视频会生成 STRM；修改范围并保存后，下次预览/生成会按新范围计算，不再属于新范围的旧 STRM 会被移除。</div>
        </div>
        <span class="strm-scope-state ${dirty ? 'dirty' : 'saved'}">${dirty ? '● 范围未保存' : '✓ 已保存'}</span>
      </div>
      <div class="strm-scope-options">
        <label class="strm-scope-opt ${!isFolders ? 'active' : ''}"><input type="radio" name="strmScopeMode" value="all" ${!isFolders ? 'checked' : ''} /><span class="strm-scope-opt-body"><b>全部已索引视频</b><span class="small muted">按本地索引生成全部视频（默认，与旧版一致）</span></span></label>
        <label class="strm-scope-opt ${isFolders ? 'active' : ''}"><input type="radio" name="strmScopeMode" value="folders" ${isFolders ? 'checked' : ''} /><span class="strm-scope-opt-body"><b>指定文件夹</b><span class="small muted">只生成所选文件夹及其子文件夹，可多选（最多 30 个）</span></span></label>
      </div>
      ${isFolders ? `<div class="strm-scope-folders">
        <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">
          <span class="small muted">已选文件夹（${folders.length}/30）：</span>
          <button type="button" class="btn small" id="strmScopePick" data-strm-pick>📁 选择文件夹…</button>
          ${folders.length ? '<button type="button" class="btn small ghost" data-strm-clear>清空</button>' : ''}
        </div>
        <div class="strm-chips" id="strmScopeChips">${chips || '<span class="small muted strm-chips-empty">还没有选择文件夹。请点「选择文件夹…」；根目录（全部文件）不能作为生成范围。</span>'}</div>
        <div class="hint">输出保留网盘相对路径，例如 <code>${esc(outDir)}/电影/动作/…</code>；最多选择 30 个文件夹，父子文件夹同时选择时不会重复生成。</div>
      </div>` : ''}
      ${serverErr ? `<div class="banner ${savedInvalid ? 'danger' : 'warn'} strm-scope-error">${dirty ? '已保存的范围无效：' : '生成范围无效：'}${esc(serverErr)}${dirty ? '（保存当前选择后才会生效；新范围校验通过前不会执行生成）' : '。请重新选择文件夹并保存后再预览/生成/重建。'}</div>` : ''}
      ${dirty ? '<div class="banner warn strm-scope-dirty">范围已修改但尚未保存：<b>不会自动生成</b>，也暂时不能预览/生成/重建；请先点「保存设置」。保存后，下次生成会按新范围处理，不再属于新范围的旧 STRM 会被移除。</div>' : ''}
    `;
  }

  function syncStrmActionButtons() {
    if (state.view !== 'playback') return;
    const st = state.strm || {};
    const running = st.state === 'running';
    const d = state.strmScope || {};
    const blocked = strmActionsBlockReason();
    const rebuildReason = strmRebuildBlockReason();
    const previewBtn = $('#strmPreview');
    if (previewBtn) {
      previewBtn.disabled = Boolean(blocked) || Boolean(d.previewBusy);
      previewBtn.textContent = d.previewBusy ? '预览中…' : '预览变更';
      previewBtn.title = blocked || '按已保存的生成范围预览（不写文件）';
    }
    const scanBtn = $('#strmScan');
    if (scanBtn) {
      scanBtn.disabled = running || Boolean(blocked) || Boolean(d.scanBusy);
      scanBtn.title = blocked || (running ? '已有 STRM 任务在运行，请等待完成' : '按已保存的生成范围执行增量生成');
    }
    const rebuildBtn = $('#strmRebuild');
    if (rebuildBtn) {
      rebuildBtn.disabled = running || Boolean(rebuildReason);
      rebuildBtn.title = rebuildReason || (running ? '已有 STRM 任务在运行，请等待完成' : '按已保存的生成范围全量重建');
    }
    const hint = $('#strmActionHint');
    if (hint) {
      const err = String(d.error || '');
      const warn = rebuildReason && d.dirty && !blocked ? rebuildReason : '';
      hint.innerHTML = `${err ? `<div class="banner danger strm-action-error">${esc(err)}</div>` : ''}${blocked ? `<div class="banner warn strm-action-warn">${esc(blocked)}</div>` : ''}${!blocked && warn ? `<div class="small muted strm-action-note">${esc(warn)}</div>` : ''}`;
    }
  }

  function paintStrmScope() {
    const scopeBox = $('#strmScopeBox');
    if (scopeBox) scopeBox.innerHTML = strmScopeHtml();
    syncStrmActionButtons();
  }

  function setStrmActionError(msg) {
    if (!state.strmScope) return;
    state.strmScope.error = String(msg || '');
    paintStrmScope();
  }

  function onStrmScopeModeChange(value) {
    const d = state.strmScope;
    if (!d) return;
    const next = value === 'folders' ? 'folders' : 'all';
    if (d.scope === next) {
      paintStrmScope();
      return;
    }
    d.scope = next;
    d.error = '';
    d.cids = next === 'folders' ? strmDraftFolders().map((f) => String(f.id)) : [];
    state.strmScopePreview = null;
    recomputeStrmDirty();
    paintStrmScope();
  }

  function onStrmScopeRemoveCid(id) {
    const d = state.strmScope;
    if (!d) return;
    const key = String(id);
    d.folders = strmDraftFolders().filter((f) => String(f.id) !== key);
    d.cids = d.folders.map((f) => String(f.id));
    d.error = '';
    state.strmScopePreview = null;
    recomputeStrmDirty();
    paintStrmScope();
  }

  function onStrmScopeClear() {
    const d = state.strmScope;
    if (!d) return;
    d.folders = [];
    d.cids = [];
    d.error = '';
    state.strmScopePreview = null;
    recomputeStrmDirty();
    paintStrmScope();
  }

  // ---------- STRM 预览统计与样例（容错读取 stats / top-level 字段） ----------

  function strmCountValue(v) {
    if (Array.isArray(v)) return v.length;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }

  function strmPreviewCounts(plan) {
    const p = plan && typeof plan === 'object' ? plan : {};
    const s = p.stats && typeof p.stats === 'object' ? p.stats : {};
    const pick = (key, alt) => {
      if (s[key] !== undefined && s[key] !== null) return strmCountValue(s[key]);
      if (alt && p[alt] !== undefined && p[alt] !== null) return strmCountValue(p[alt]);
      return 0;
    };
    return {
      create: pick('create', 'created'),
      update: pick('update', 'updated'),
      remove: pick('remove', 'removed'),
      unchanged: pick('unchanged', 'unchanged'),
      filtered: pick('filtered', 'filtered'),
    };
  }

  function strmRelPathOf(item) {
    if (!item) return '';
    if (typeof item === 'string') return item;
    return String(item.relPath || item.oldRelPath || item.path || item.file || '');
  }

  function strmPreviewItems(plan) {
    const p = plan || {};
    if (Array.isArray(p.items) && p.items.length) return p.items;
    const created = Array.isArray(p.created) ? p.created : [];
    const updated = Array.isArray(p.updated) ? p.updated : [];
    const merged = [...created, ...updated];
    if (merged.length) return merged;
    if (Array.isArray(p.sample) && p.sample.length) return p.sample;
    return [];
  }

  function strmSampleList(list, n = 20) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, n).map((it) => strmRelPathOf(it)).filter(Boolean);
  }

  function strmPreviewSampleHtml(plan, limit = 20) {
    const p = plan || {};
    const created = Array.isArray(p.created) ? p.created : [];
    const createdIds = new Set(created.map((it) => (it && it.id != null ? String(it.id) : '')));
    return strmPreviewItems(p).slice(0, limit).map((it) => {
      const rel = strmRelPathOf(it);
      const isNew = Boolean(it && it.id != null && createdIds.has(String(it.id)));
      return `<div class="mono small strm-pv-item"><span class="strm-pv-op ${isNew ? 'new' : 'upd'}">${isNew ? '＋' : '~'}</span> ${esc(rel || '(未知路径)')}</div>`;
    }).join('');
  }

  /** STRM 页预览结果弹窗。opts: { scope, cids, dirty } */
  function openStrmPreviewModal(plan, opts = {}) {
    const c = strmPreviewCounts(plan);
    const items = strmPreviewItems(plan);
    const samples = strmPreviewSampleHtml(plan, 20);
    const removed = strmSampleList(plan.removedSample || plan.removed, 20);
    const scope = opts.scope || 'all';
    const cids = Array.isArray(plan.cids) ? plan.cids : (Array.isArray(opts.cids) ? opts.cids : []);
    const baseWarn = plan.baseUrl === ''
      ? '<div class="banner warn">还没填「访问地址」，生成的 strm 会缺少播放前缀，播放器可能打不开。</div>'
      : '';
    openModal(`
      <header><h2>预览变更：新建 ${fmtCount(c.create)} · 更新 ${fmtCount(c.update)} · 移除 ${fmtCount(c.remove)}</h2><button class="btn ghost" data-close>✕</button></header>
      <div class="body strm-pv">
        <div class="small muted strm-pv-sub">生成范围：${scope === 'folders' ? `指定文件夹（${cids.length} 个）` : '全部已索引视频'} · 预览为只读，不会写入或删除任何文件</div>
        ${baseWarn}
        <div class="strm-pv-stats">
          <div class="strm-pv-stat"><div class="strm-pv-k">预计新增</div><div class="strm-pv-v new">${fmtCount(c.create)}</div></div>
          <div class="strm-pv-stat"><div class="strm-pv-k">预计更新</div><div class="strm-pv-v upd">${fmtCount(c.update)}</div></div>
          <div class="strm-pv-stat"><div class="strm-pv-k">预计移除</div><div class="strm-pv-v del">${fmtCount(c.remove)}</div></div>
          <div class="strm-pv-stat"><div class="strm-pv-k">未变化</div><div class="strm-pv-v">${fmtCount(c.unchanged)}</div></div>
          <div class="strm-pv-stat"><div class="strm-pv-k">被过滤</div><div class="strm-pv-v">${fmtCount(c.filtered)}</div></div>
        </div>
        <div class="strm-pv-notes">
          <div>· 移除仅包含<strong>已保存生成范围</strong>内已不存在的 STRM；不再属于当前范围的旧 STRM 也会被移除。</div>
          ${c.filtered > 0 ? `<div class="small muted">· 被过滤规则排除 ${fmtCount(c.filtered)} 个文件。</div>` : ''}
        </div>
        ${samples ? `<div class="strm-pv-list"><div class="strm-pv-list-title">新建 / 更新样例（共 ${fmtCount(items.length)} 项${items.length > 20 ? '，最多显示 20 条' : ''}）</div>${samples}</div>` : '<div class="empty strm-pv-empty">没有需要新建或更新的文件</div>'}
        ${removed.length ? `<details class="strm-pv-details" open><summary>移除样例（${fmtCount(c.remove)} 项）</summary>${removed.map((rel) => `<div class="mono small strm-pv-item del">－ ${esc(rel)}</div>`).join('')}</details>` : ''}
        <div class="row strm-pv-actions">
          <button class="btn" data-close>关闭</button>
          <button class="btn primary" id="strmConfirmScan">确认生成</button>
        </div>
      </div>`);
    const confirmBtn = $('#strmConfirmScan');
    if (confirmBtn) {
      confirmBtn.addEventListener('click', () => {
        if (typeof opts.onConfirm === 'function') { opts.onConfirm(); return; }
        closeModal(null);
        startStrm(false, 'incremental');
      });
    }
  }

  // ---------- STRM 文件夹多选弹窗（复用 /api/index/tree 浏览逻辑） ----------

  function openStrmScopePicker() {
    return new Promise((resolve) => {
      const d = state.strmScope || { folders: [] };
      let selected = (Array.isArray(d.folders) ? d.folders : []).map((f) => ({
        id: String(f.id), name: String(f.name || f.id), path: String(f.path || f.name || f.id),
      }));
      let trail = [];
      let current = '0';
      let currentName = '全部文件';
      let currentDirs = [];
      let loading = false;
      let loadingMore = false;
      let dirTotal = 0;
      let listSeq = 0;
      let listError = '';
      let pickError = '';
      const ROOT_HINT = '根目录（全部文件）不能作为生成范围，请进入子文件夹后再选择。';
      const box = openModal(`
        <header><h2>选择生成范围文件夹</h2><button class="btn ghost" data-close>✕</button></header>
        <div class="body fs-picker">
          <div class="small muted">选择「指定文件夹」时需要生成 STRM 的目录（含其子文件夹）。可多选，最多 30 个；根目录不能作为范围。选完点「确定」只回填到页面，不会自动保存。</div>
          <div class="fs-picked" id="fsPicked"></div>
          <div class="fs-browse">
            <div class="dirbar fs-dirbar">
              <button class="btn small" id="fsUp" type="button">← 上一级</button>
              <span class="dirpath fs-path" id="fsPath">全部文件</span>
              <button class="btn small primary" id="fsPickCurrent" type="button">选择当前文件夹</button>
            </div>
            <div class="small fs-current-hint" id="fsCurrentHint"></div>
            <div class="dirlist fs-dirlist" id="fsList"><div class="empty">加载中…</div></div>
          </div>
          <div class="small fs-hint" id="fsHint"></div>
        </div>
        <footer>
          <span class="small muted fs-count" id="fsCount"></span>
          <button class="btn" data-close>取消</button>
          <button class="btn primary" id="fsOk">确定（只回填，不保存）</button>
        </footer>`);
      box.classList.add('wide');
      modalResolve = resolve;

      const modalAlive = () => Boolean(box.querySelector('#fsList'));
      const trailNames = () => trail.filter((t) => t.id !== '0' && t.name !== '全部文件').map((t) => t.name);
      const relPathOfCurrent = () => {
        const parts = trailNames();
        if (currentName && currentName !== '全部文件') parts.push(currentName);
        return parts.join('/');
      };
      const joinRel = (base, name) => (base ? `${base}/${name}` : name);
      const displayPath = () => {
        const parts = trail.map((t) => t.name);
        if (currentName !== '全部文件' || !parts.length) parts.push(currentName);
        return parts.join(' / ');
      };
      const byId = (id) => selected.find((s) => s.id === String(id));
      const sortSelected = () => { selected.sort((a, b) => String(a.path || a.name).localeCompare(String(b.path || b.name), 'zh-CN')); };
      const addPicked = (folder) => {
        if (!folder || folder.id === '0') { pickError = ROOT_HINT; return; }
        const path = String(folder.path || folder.name || folder.id);
        if (byId(folder.id)) {
          selected = selected.filter((s) => s.id !== String(folder.id));
          pickError = '';
          return;
        }
        const ancestor = selected.find((s) => s.path && path.startsWith(`${s.path}/`));
        if (ancestor) {
          pickError = `上级「${ancestor.path || ancestor.name}」已在已选列表中，子文件夹会自动合并为上级，无需重复选择。`;
          return;
        }
        const descendants = selected.filter((s) => s.path && s.path.startsWith(`${path}/`));
        if (selected.length - descendants.length >= 30) {
          pickError = '最多只能选择 30 个文件夹，请先移除部分已选文件夹。';
          return;
        }
        selected = selected.filter((s) => !descendants.includes(s));
        selected.push({ id: String(folder.id), name: String(folder.name || folder.id), path });
        sortSelected();
        pickError = descendants.length ? `已选择上级文件夹，自动移除了其下的 ${descendants.length} 个子文件夹（父子重叠合并为上级）。` : '';
      };
      const renderList = () => {
        const el = box.querySelector('#fsList');
        if (!el) return;
        if (loading) { el.innerHTML = '<div class="empty">正在读取目录…</div>'; return; }
        if (listError) { el.innerHTML = `<div class="empty">读取目录失败：${esc(listError)} <button class="btn small" type="button" data-fs-retry>重试</button></div>`; return; }
        if (!currentDirs.length) { el.innerHTML = '<div class="empty">这个目录下没有子文件夹。可以点「上一级」返回，或选择当前文件夹。</div>'; return; }
        const more = currentDirs.length < dirTotal
          ? `<div class="fs-more-row"><button type="button" class="btn small" data-fs-more ${loadingMore ? 'disabled' : ''}>${loadingMore ? '加载中…' : `加载更多（已显示 ${currentDirs.length} / ${dirTotal}）`}</button></div>`
          : '';
        el.innerHTML = currentDirs.map((dir) => `<div class="fs-row"><button type="button" class="fs-enter" data-fs-enter="${esc(dir.id)}"><span class="fs-ico">📁</span><span class="label">${esc(dir.name)}</span><span class="fs-arrow">›</span></button><button type="button" class="btn small ghost fs-row-pick" data-fs-pick="${esc(dir.id)}" title="选择这个子文件夹（不进入）">选择</button></div>`).join('') + more;
      };
      const paint = () => {
        if (!modalAlive()) return;
        const pickedEl = box.querySelector('#fsPicked');
        if (pickedEl) {
          pickedEl.innerHTML = selected.length
            ? selected.map((f) => `<span class="strm-chip fs-chip" title="${esc(f.path || f.name)}"><span class="strm-chip-ico">📁</span><span class="strm-chip-name">${esc(f.path || f.name)}</span><button type="button" class="strm-chip-x" data-fs-unpick="${esc(f.id)}" title="移除">✕</button></span>`).join('')
            : '<span class="small muted">还没有选择文件夹</span>';
        }
        const pathEl = box.querySelector('#fsPath');
        if (pathEl) pathEl.textContent = displayPath();
        const upBtn = box.querySelector('#fsUp');
        if (upBtn) upBtn.disabled = trail.length === 0;
        const atRoot = current === '0';
        const currentPicked = Boolean(byId(current));
        const pickBtn = box.querySelector('#fsPickCurrent');
        if (pickBtn) {
          pickBtn.disabled = atRoot;
          pickBtn.textContent = atRoot ? '选择当前文件夹' : (currentPicked ? '取消选择当前文件夹' : '选择当前文件夹');
          pickBtn.title = atRoot ? ROOT_HINT : '选择当前目录（包含其子文件夹）';
        }
        const curHint = box.querySelector('#fsCurrentHint');
        if (curHint) curHint.textContent = atRoot ? ROOT_HINT : `当前文件夹：${relPathOfCurrent()}（含其所有子文件夹）`;
        const hintEl = box.querySelector('#fsHint');
        if (hintEl) {
          hintEl.textContent = pickError || `可多选，已选 ${selected.length}/30 个文件夹；父子文件夹同时选择时会自动合并为上级（保留父级）；选完点「确定」只回填，不会自动保存。`;
          hintEl.classList.toggle('warn', Boolean(pickError));
        }
        const countEl = box.querySelector('#fsCount');
        if (countEl) countEl.textContent = selected.length ? `已选 ${selected.length} 个文件夹` : '';
      };
      const load = async (cid) => {
        const target = String(cid || '0');
        current = target;
        const seq = ++listSeq;
        loading = true; loadingMore = false; listError = ''; currentDirs = []; dirTotal = 0;
        renderList(); paint();
        try {
          const page = await api(`/api/index/tree?cid=${encodeURIComponent(target)}&limit=500`);
          if (!modalAlive() || seq !== listSeq || current !== target) return;
          currentDirs = (Array.isArray(page.files) ? page.files : [])
            .filter((f) => f && f.isDir && f.id != null)
            .map((f) => ({ id: String(f.id), name: String(f.name || f.id) }));
          dirTotal = Math.max(currentDirs.length, Number(page.total) || 0);
          loading = false;
          renderList(); paint();
        } catch (err) {
          if (!modalAlive() || seq !== listSeq || current !== target) return;
          loading = false;
          listError = uiErrorText(err, '读取目录失败，请稍后重试');
          renderList(); paint();
        }
      };
      const loadMore = async () => {
        if (loading || loadingMore || currentDirs.length >= dirTotal) return;
        const target = current;
        const seq = listSeq;
        loadingMore = true;
        pickError = '';
        renderList(); paint();
        try {
          const page = await api(`/api/index/tree?cid=${encodeURIComponent(target)}&offset=${currentDirs.length}&limit=500`);
          if (!modalAlive() || seq !== listSeq || current !== target) return;
          const seen = new Set(currentDirs.map((dir) => dir.id));
          for (const f of (Array.isArray(page.files) ? page.files : [])) {
            if (!f || !f.isDir || f.id == null) continue;
            const id = String(f.id);
            if (seen.has(id)) continue;
            seen.add(id);
            currentDirs.push({ id, name: String(f.name || f.id) });
          }
          dirTotal = Math.max(currentDirs.length, Number(page.total) || 0);
          loadingMore = false;
          renderList(); paint();
        } catch (err) {
          if (!modalAlive() || seq !== listSeq || current !== target) return;
          loadingMore = false;
          pickError = `加载更多失败：${uiErrorText(err, '请稍后重试')}`;
          renderList(); paint();
        }
      };
      box.addEventListener('click', (e) => {
        const t = e.target && typeof e.target.closest === 'function' ? e.target : null;
        if (!t || !modalAlive()) return;
        if (t.closest('#fsUp')) {
          if (!trail.length) return;
          const parent = trail.pop();
          currentName = parent.name;
          pickError = '';
          load(parent.id);
          return;
        }
        if (t.closest('#fsPickCurrent')) {
          if (current === '0') { pickError = ROOT_HINT; paint(); return; }
          addPicked({ id: current, name: currentName, path: relPathOfCurrent() });
          paint();
          return;
        }
        if (t.closest('#fsOk')) {
          closeModal({ folders: selected.map((f) => ({ id: f.id, name: f.name, path: f.path })) });
          return;
        }
        if (t.closest('[data-fs-retry]')) { load(current); return; }
        if (t.closest('[data-fs-more]')) { loadMore(); return; }
        const unpick = t.closest('[data-fs-unpick]');
        if (unpick) {
          selected = selected.filter((s) => s.id !== String(unpick.dataset.fsUnpick));
          pickError = '';
          paint();
          return;
        }
        const enter = t.closest('[data-fs-enter]');
        if (enter) {
          const dir = currentDirs.find((x) => x.id === String(enter.dataset.fsEnter));
          if (!dir) return;
          trail.push({ id: current, name: currentName });
          currentName = dir.name;
          pickError = '';
          load(dir.id);
          return;
        }
        const pickDir = t.closest('[data-fs-pick]');
        if (pickDir) {
          const dir = currentDirs.find((x) => x.id === String(pickDir.dataset.fsPick));
          if (!dir) return;
          addPicked({ id: dir.id, name: dir.name, path: joinRel(relPathOfCurrent(), dir.name) });
          paint();
        }
      });
      load('0');
    });
  }

  async function pickStrmScopeFolders() {
    const result = await openStrmScopePicker();
    if (!result || state.view !== 'playback') return;
    const d = state.strmScope;
    if (!d) return;
    const folders = (Array.isArray(result.folders) ? result.folders : []).map((f) => ({
      id: String(f.id), name: String(f.name || f.id), path: String(f.path || f.name || f.id),
    })).slice(0, 30);
    if (!folders.length && d.scope !== 'folders') return;
    d.scope = 'folders';
    d.folders = folders;
    d.cids = folders.map((f) => f.id);
    d.error = '';
    state.strmScopePreview = null;
    recomputeStrmDirty();
    paintStrmScope();
    if (folders.length) toast(`已选择 ${folders.length} 个文件夹（范围尚未保存，点「保存设置」后生效）`, 'ok');
    else toast('已清空文件夹选择；请至少选择一个文件夹后再保存或生成', 'info');
  }

  // ---------- 回收站 / STRM 范围的事件委托 ----------

  function toggleRecycleSelectAll(force) {
    const rb = state.recycle;
    if (rb.busy || rb.loading || rb.loadingMore) return;
    const all = filteredRecycleItems();
    const allSelected = all.length > 0 && all.every((it) => rb.selected.has(recycleItemId(it)));
    const check = typeof force === 'boolean' ? force : !allSelected;
    for (const it of all) {
      if (check) rb.selected.add(recycleItemId(it));
      else rb.selected.delete(recycleItemId(it));
    }
    syncRecycleRowChecks();
    paintRecycleSelection();
  }

  function syncRecycleRowChecks() {
    const rb = state.recycle;
    $$('#rbListWrap tr[data-rb-id]').forEach((tr) => {
      const id = tr.dataset.rbId;
      const on = rb.selected.has(id);
      tr.classList.toggle('selected', on);
      const box = $('[data-rb-select]', tr);
      if (box) box.checked = on;
    });
  }

  function onRecycleReturn() {
    if (document.hidden || !state.loggedIn) return;
    if (rbKeyCtx) { reloadKeySecurityInModal(); return; }
    if (state.view === 'recycle') loadRecycleSecurity({ force: true });
  }

  function bindRecycleStrmEvents() {
    if (state.recycleBound) return;
    state.recycleBound = true;
    document.addEventListener('click', (e) => {
      const el = e.target && typeof e.target.closest === 'function' ? e.target : null;
      if (!el) return;
      if (el.closest('#overviewRetry')) { loadOverview(); return; }
      // 弹窗里的 data-go（#content 上的委托只覆盖页面内容；弹窗位于 #modalBox）
      const mgo = el.closest('#modalBox [data-go]');
      if (mgo) {
        e.preventDefault();
        const view = mgo.dataset.go;
        closeModal(null);
        gotoView(view);
        return;
      }
      // ---- 回收站 ----
      if (el.closest('#rbRefresh')) { refreshRecycle(); return; }
      if (el.closest('#rbSecurityRetry')) { loadRecycleSecurity({ force: true }); return; }
      if (el.closest('#rbSelectAll')) { toggleRecycleSelectAll(); return; }
      if (el.closest('#rbClearSel')) {
        state.recycle.selected.clear();
        syncRecycleRowChecks();
        paintRecycleSelection();
        return;
      }
      if (el.closest('#rbRestoreSel')) { restoreRecycleItems(selectedRecycleItems()); return; }
      if (el.closest('#rbCleanSel')) {
        const sel = selectedRecycleItems();
        if (!sel.length) { toast('请先选择要彻底删除的条目', 'error'); return; }
        openRecycleKeyModal({ kind: 'clean', targets: sel });
        return;
      }
      if (el.closest('#rbEmptyBtn')) { openRecycleKeyModal({ kind: 'empty' }); return; }
      if (el.closest('#rbRetry')) { loadRecycle({ mode: 'reset' }); return; }
      if (el.closest('#rbRelogin')) { showLogin(); return; }
      if (el.closest('#rbRefreshAgain')) { refreshRecycle(); return; }
      if (el.closest('#rbMore')) { loadRecycle({ mode: 'more' }); return; }
      if (el.closest('#rbMoreAll')) { loadRecycle({ mode: 'all' }); return; }
      if (el.closest('#rbMoreRetry')) { loadRecycle({ mode: state.recycle.lastMoreMode === 'all' ? 'all' : 'more' }); return; }
      if (el.closest('#rbClearFilter')) {
        state.recycle.query = '';
        state.recycle.type = 'all';
        const q = $('#rbSearch');
        if (q) q.value = '';
        const ty = $('#rbType');
        if (ty) ty.value = 'all';
        paintRecycleList();
        return;
      }
      const inlineRestore = el.closest('[data-rb-restore]');
      if (inlineRestore) {
        const id = String(inlineRestore.dataset.rbRestore || '');
        const it = state.recycle.items.find((x) => recycleItemId(x) === id);
        if (it) restoreRecycleItems([it], { inline: true });
        return;
      }
      const inlineClean = el.closest('[data-rb-clean]');
      if (inlineClean) {
        const id = String(inlineClean.dataset.rbClean || '');
        const it = state.recycle.items.find((x) => recycleItemId(x) === id);
        if (it) openRecycleKeyModal({ kind: 'clean', targets: [it] });
        return;
      }
      // ---- 密钥弹窗 ----
      if (el.closest('#rbKeySubmit')) { submitRecycleKey(); return; }
      if (el.closest('#rbKeyReload')) { reloadKeySecurityInModal(); return; }
      if (el.closest('#rbKeyRelogin')) { closeModal(null); showLogin(); return; }
      // ---- STRM 范围 ----
      if (el.closest('#strmScopePick')) { pickStrmScopeFolders(); return; }
      if (el.closest('[data-strm-clear]')) { onStrmScopeClear(); return; }
      const removeChip = el.closest('[data-strm-remove]');
      if (removeChip) { onStrmScopeRemoveCid(removeChip.dataset.strmRemove); return; }
    });
    document.addEventListener('change', (e) => {
      const t = e.target;
      if (!t || !t.matches) return;
      if (t.id === 'rbType') {
        state.recycle.type = ['all', 'file', 'folder'].includes(t.value) ? t.value : 'all';
        pruneRecycleSelection();
        paintRecycleList();
        return;
      }
      if (t.matches('[data-rb-select]')) {
        const tr = t.closest('tr[data-rb-id]');
        if (!tr) return;
        const id = tr.dataset.rbId;
        if (t.checked) state.recycle.selected.add(id);
        else state.recycle.selected.delete(id);
        tr.classList.toggle('selected', t.checked);
        paintRecycleSelection();
        return;
      }
      if (t.id === 'rbHeadCheck') { toggleRecycleSelectAll(t.checked); return; }
      if (t.name === 'strmScopeMode') { onStrmScopeModeChange(t.value); return; }
    });
    document.addEventListener('input', (e) => {
      const t = e.target;
      if (!t || !t.id) return;
      if (t.id === 'rbSearch') {
        state.recycle.query = String(t.value || '');
        pruneRecycleSelection();
        paintRecycleList();
        return;
      }
      if (t.id === 'rbKeyPass') {
        const digits = String(t.value || '').replace(/\D+/g, '').slice(0, 6);
        if (digits !== t.value) t.value = digits;
        const errBox = $('#rbKeyError');
        if (errBox && !errBox.hidden) setKeyError('');
        paintKeySubmit();
        return;
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const t = e.target;
      if (t && t.id === 'rbKeyPass') {
        e.preventDefault();
        const btn = $('#rbKeySubmit');
        if (btn && !btn.disabled) submitRecycleKey();
      }
    });
    // 从 115 设置/重置安全密钥页面切回本页（或弹窗开着）时重新获取状态。
    window.addEventListener('focus', onRecycleReturn);
    document.addEventListener('visibilitychange', onRecycleReturn);
  }

  function render() {
    renderCrumbs();
    renderPageHead();
    renderToolbar();
    if (state.view === 'home') renderHome();
    else if (state.view === 'files') renderFiles();
    else if (state.view === 'offline') renderOffline();
    else if (state.view === 'downloads') renderDownloads();
    else if (state.view === 'share') renderShare();
    else if (state.view === 'junk') renderJunk();
    else if (state.view === 'recycle') renderRecycle();
    else if (state.view === 'playback') renderPlayback();
    else if (state.view === 'play302') renderPlay302();
    else if (state.view === 'sync') renderSync();
    else if (state.view === 'organize') renderOrganize();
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

  /**
   * 通用目标文件夹选择器：使用网盘真实目录树（只列文件夹），不再让用户手填文件夹 ID。
   * - 从当前所在目录开始；可点面包屑 / 上一级 / 进入子目录 / 刷新。
   * - 当前所在目录不能作为目标；已选中的文件夹自身及其子目录不能作为目标。
   */
  function pickDestFolder({ title = '选择目标文件夹', confirmText = '选择', currentCid = '0', blockedIds = new Set(), verb = '移动', allowCurrent = false } = {}) {
    return new Promise((resolve) => {
      const root = { id: '0', name: '全部文件' };
      const crumbs = Array.isArray(state.crumbs) && state.crumbs.length
        ? state.crumbs.map((c) => ({ id: String(c.id), name: c.name || '全部文件' }))
        : [root];
      let trail = crumbs[crumbs.length - 1] && String(crumbs[crumbs.length - 1].id) === String(currentCid)
        ? crumbs.slice()
        : [root];
      if (trail[0].id !== '0') trail = [root, ...trail];
      let current = String(trail[trail.length - 1].id);
      let seq = 0;
      const box = openModal(`
        <header><h2>${esc(title)}</h2><button type="button" class="btn ghost" data-close>✕</button></header>
        <div class="body dest-picker">
          <div class="dest-bar">
            <div class="dest-crumbs" id="destCrumbs"></div>
            <div class="dest-bar-btns">
              <button type="button" class="btn small" id="destUp">上一级</button>
              <button type="button" class="btn small ghost" id="destReload">刷新</button>
            </div>
          </div>
          <div class="dest-current" id="destCurrent"></div>
          <div class="dest-list" id="destList"><div class="dest-state">正在加载文件夹…</div></div>
          <div class="dest-note" id="destNote"></div>
        </div>
        <footer>
          <button type="button" class="btn" data-close>取消</button>
          <button type="button" class="btn primary" id="destOk">${esc(confirmText)}</button>
        </footer>`);
      modalResolve = resolve;

      const pathText = () => trail.map((t) => t.name || '全部文件').join(' / ');
      const sameDir = () => !allowCurrent && String(current) === String(currentCid || '0');
      const blockedNow = () => blockedIds.has(String(current));

      const paintChrome = () => {
        const crumbsBox = $('#destCrumbs', box);
        if (crumbsBox) {
          crumbsBox.innerHTML = trail.map((t, i) => `${i ? '<span class="dest-sep">/</span>' : ''}<button type="button" class="dest-crumb" data-dest-crumb="${i}">${esc(t.name || '全部文件')}</button>`).join('');
        }
        const cur = $('#destCurrent', box);
        if (cur) cur.innerHTML = `当前位置：<b>${esc(pathText())}</b>`;
        const up = $('#destUp', box);
        if (up) up.disabled = trail.length <= 1;
        const ok = $('#destOk', box);
        if (ok) ok.disabled = sameDir() || blockedNow();
        const note = $('#destNote', box);
        if (note) {
          if (sameDir()) {
            note.innerHTML = `当前所在文件夹不能作为${esc(verb)}目标，请进入子文件夹或选择其他文件夹。`;
          } else if (blockedNow()) {
            note.innerHTML = '不能把文件夹移动到它自己或它的子目录里，请选择其他文件夹。';
          } else {
            note.innerHTML = `将${esc(verb)}到：<b>${esc(pathText())}</b>`;
          }
        }
      };

      const paintDirs = (dirs, loading) => {
        const list = $('#destList', box);
        if (!list) return;
        if (loading) {
          list.innerHTML = '<div class="dest-state">正在加载文件夹…</div>';
          return;
        }
        if (!dirs.length) {
          list.innerHTML = '<div class="dest-state">这个文件夹下没有子文件夹，可直接点击下方「' + esc(confirmText) + '」选择当前文件夹。</div>';
          return;
        }
        list.innerHTML = dirs.map((d) => {
          const id = String(d.id);
          const blocked = blockedIds.has(id);
          return `<button type="button" class="dest-row" data-dest-enter="${esc(id)}" data-dest-name="${esc(d.name || '')}" ${blocked ? 'disabled title="这是已选中的文件夹，不能移动到自身或其子目录"' : ''}>
            <span class="dest-row-ic">${ico('folder', 'sm')}</span>
            <span class="dest-row-name">${esc(d.name || '(未命名)')}</span>
            <span class="dest-row-go">${blocked ? '不可选择' : '进入 →'}</span>
          </button>`;
        }).join('');
      };

      const load = async (cid) => {
        const my = ++seq;
        current = String(cid);
        paintChrome();
        paintDirs([], true);
        try {
          const data = await api(`/api/organize/dirs?cid=${enc(current)}`);
          if (!document.body.contains(box) || !$('#destList', box)) return;
          if (my !== seq) return;
          const dirs = Array.isArray(data && data.dirs) ? data.dirs.map((d) => ({ id: String(d.id), name: String(d.name || '') })) : [];
          paintDirs(dirs, false);
          paintChrome();
        } catch (err) {
          if (!document.body.contains(box) || !$('#destList', box)) return;
          if (my !== seq) return;
          const list = $('#destList', box);
          if (list) list.innerHTML = `<div class="dest-state">加载文件夹失败：${esc(err.message || '未知错误')} <button type="button" class="btn small" id="destRetry">重试</button></div>`;
          paintChrome();
        }
      };

      box.addEventListener('click', (event) => {
        const crumb = event.target.closest('[data-dest-crumb]');
        if (crumb) {
          const idx = Number(crumb.dataset.destCrumb);
          if (!Number.isInteger(idx) || idx < 0 || idx >= trail.length) return;
          trail = trail.slice(0, idx + 1);
          load(trail[trail.length - 1].id);
          return;
        }
        const enter = event.target.closest('[data-dest-enter]');
        if (enter && !enter.disabled) {
          const id = enter.dataset.destEnter;
          trail.push({ id, name: enter.dataset.destName || id });
          load(id);
          return;
        }
        if (event.target.closest('#destUp')) {
          if (trail.length <= 1) return;
          trail.pop();
          load(trail[trail.length - 1].id);
          return;
        }
        if (event.target.closest('#destReload') || event.target.closest('#destRetry')) {
          load(current);
          return;
        }
        if (event.target.closest('#destOk')) {
          if (sameDir() || blockedNow()) return;
          closeModal({ cid: String(current), path: pathText() });
        }
      });

      load(current);
    });
  }

  async function moveSelected(isCopy) {
    const ids = selectedIds();
    if (!ids.length) return;
    const selectedDirs = new Set((state.files || [])
      .filter((f) => state.selection.has(String(f.id)) && f.isDir)
      .map((f) => String(f.id)));
    const dest = await pickDestFolder({
      title: isCopy ? '复制到' : '移动到',
      confirmText: isCopy ? '复制到此处' : '移动到此处',
      currentCid: String(state.cid || '0'),
      blockedIds: selectedDirs,
      verb: isCopy ? '复制' : '移动',
    });
    if (!dest) return;
    const target = String(dest.cid);
    try {
      await api(isCopy ? '/api/copy' : '/api/move', { method: 'POST', body: { ids, pid: target } });
      toast(`${isCopy ? '已复制' : '已移动'}到「${dest.path}」`, 'ok');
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

  const nasActive = new Set();

  /**
   * 上传来源菜单：浏览器本地文件，或飞牛 NAS 上的文件。
   * 选 NAS 时优先系统文件选择器；独立浏览器 / 宿主不可用时退回内置浏览。
   */
  function chooseUploadSource() {
    return new Promise((resolve) => {
      const box = openModal(`
        <header><h2>选择上传来源</h2><button type="button" class="btn ghost" data-close>✕</button></header>
        <div class="body upload-source">
          <button type="button" class="upload-source-opt" data-upload-src="local">
            <span class="upload-source-ic">${ico('upload', 'md')}</span>
            <span><b>本地文件</b><small>从当前浏览器 / 电脑选择文件上传到「${esc((state.crumbs || []).map((c) => c.name).filter(Boolean).join(' / ') || '全部文件')}」</small></span>
          </button>
          <button type="button" class="upload-source-opt" data-upload-src="nas">
            <span class="upload-source-ic">${ico('folder', 'md')}</span>
            <span><b>NAS 文件</b><small>直接上传飞牛 NAS 上的文件，不经过浏览器；支持多选</small></span>
          </button>
        </div>
        <footer><button type="button" class="btn" data-close>取消</button></footer>`);
      modalResolve = resolve;
      box.addEventListener('click', (event) => {
        const opt = event.target.closest('[data-upload-src]');
        if (opt) closeModal(opt.dataset.uploadSrc);
      });
    }).then(async (source) => {
      if (source === 'local') {
        $('#filePicker').click();
        return;
      }
      if (source !== 'nas') return;
      const paths = await pickNasUploadFiles();
      if (paths && paths.length) uploadNasFiles(paths);
    });
  }

  async function pickNasUploadFiles() {
    const sdk = await loadHostSdk();
    if (sdk) {
      try {
        const result = await sdk.pickUserFile({
          directory: false,
          multiple: true,
          title: '选择 NAS 文件',
          okText: '上传所选文件',
        });
        const parsed = normalizePickerResult(result);
        if (!result || parsed.code === -1 || /cancel|取消/i.test(parsed.msg)) return null;
        if (parsed.code === 0 && parsed.data.length) {
          // 系统选择器可能选到尚未授权的目录：逐个尝试授权；失败不阻塞，上传接口会再次校验白名单。
          const parents = [...new Set(parsed.data.map((p) => String(p).replace(/[\\/][^\\/]+$/, '')).filter(Boolean))];
          for (const parent of parents) {
            try { await api('/api/nas/grant', { method: 'POST', body: { path: parent } }); } catch { /* 白名单由上传接口兜底 */ }
          }
          return parsed.data.map((p) => String(p)).filter(Boolean);
        }
      } catch (err) {
        if (/cancel|取消/i.test(String((err && err.message) || err))) return null;
        console.warn('[picker] nas upload picker failed', err);
      }
    }
    return pickNasFilesLocal();
  }

  /** 内置 NAS 文件浏览：系统选择器不可用时的兜底。 */
  function pickNasFilesLocal() {
    return new Promise((resolve) => {
      let seq = 0;
      let data = { path: '', parent: null, dirs: [], files: [] };
      const picked = new Map();
      const box = openModal(`
        <header><h2>选择 NAS 文件</h2><button type="button" class="btn ghost" data-close>✕</button></header>
        <div class="body dest-picker nas-picker">
          <div class="dest-bar">
            <div class="dest-crumbs" id="nasPath"></div>
            <div class="dest-bar-btns">
              <button type="button" class="btn small" id="nasUp">上一级</button>
              <button type="button" class="btn small ghost" id="nasReload">刷新</button>
            </div>
          </div>
          <div class="dest-list" id="nasList"><div class="dest-state">正在加载 NAS 文件…</div></div>
          <div class="dest-note" id="nasNote">只能上传应用已授权的 NAS 目录；不支持上传文件夹。</div>
        </div>
        <footer>
          <button type="button" class="btn" data-close>取消</button>
          <button type="button" class="btn primary" id="nasOk" disabled>上传所选（0）</button>
        </footer>`);
      modalResolve = resolve;
      const paint = () => {
        const pathEl = $('#nasPath', box);
        if (pathEl) pathEl.textContent = data.path || 'NAS';
        const up = $('#nasUp', box);
        if (up) up.disabled = !data.parent;
        const ok = $('#nasOk', box);
        if (ok) { ok.disabled = !picked.size; ok.textContent = `上传所选（${picked.size}）`; }
        const list = $('#nasList', box);
        if (!list) return;
        const rows = [];
        for (const d of data.dirs || []) {
          rows.push(`<button type="button" class="dest-row" data-nas-enter="${esc(d.path)}"><span class="dest-row-ic">${ico('folder', 'sm')}</span><span class="dest-row-name">${esc(d.name)}</span><span class="dest-row-go">进入 →</span></button>`);
        }
        for (const f of data.files || []) {
          const on = picked.has(f.path);
          rows.push(`<label class="dest-row nas-file-row"><input type="checkbox" data-nas-file="${esc(f.path)}" ${on ? 'checked' : ''} /><span class="dest-row-name">${esc(f.name)}</span><span class="dest-row-go">${fmtSize(f.size)}</span></label>`);
        }
        list.innerHTML = rows.length ? rows.join('') : '<div class="dest-state">这个目录下没有可上传的文件</div>';
      };
      const load = async (target = '') => {
        const my = ++seq;
        const list = $('#nasList', box);
        if (list) list.innerHTML = '<div class="dest-state">正在加载 NAS 目录…</div>';
        try {
          const result = await api(`/api/nas/files${target ? `?path=${enc(target)}` : ''}`);
          if (!document.body.contains(box) || my !== seq) return;
          data = result || { path: '', parent: null, dirs: [], files: [] };
          paint();
        } catch (err) {
          if (!document.body.contains(box) || my !== seq) return;
          const el = $('#nasList', box);
          if (el) el.innerHTML = `<div class="dest-state">读取 NAS 目录失败：${esc(err.message || '未知错误')} <button type="button" class="btn small" id="nasRetry">重试</button></div>`;
        }
      };
      box.addEventListener('click', (event) => {
        const enter = event.target.closest('[data-nas-enter]');
        if (enter) { load(enter.dataset.nasEnter); return; }
        if (event.target.closest('#nasUp')) { if (data.parent) load(data.parent); return; }
        if (event.target.closest('#nasReload') || event.target.closest('#nasRetry')) { load(data.path); return; }
        if (event.target.closest('#nasOk')) { closeModal([...picked.keys()]); return; }
      });
      box.addEventListener('change', (event) => {
        const cb = event.target.closest('[data-nas-file]');
        if (!cb) return;
        if (cb.checked) picked.set(cb.dataset.nasFile, true);
        else picked.delete(cb.dataset.nasFile);
        paint();
      });
      load('');
    });
  }

  function uploadNasFiles(paths) {
    const list = Array.from(paths || []).filter(Boolean);
    if (!list.length) return;
    const dirId = state.cid;
    toast(`已提交 ${list.length} 个 NAS 文件，正在上传`);
    api('/api/upload/nas', { method: 'POST', body: { paths: list, dirId } })
      .then((res) => {
        for (const job of (res && res.jobs) || []) trackNasJob(job);
      })
      .catch(handleError);
  }

  function trackNasJob(job) {
    if (!job || !job.id) return;
    nasActive.add(job.id);
    const item = document.createElement('div');
    item.className = 'upload-item';
    item.dataset.nasJob = job.id;
    item.innerHTML = `
      <div class="row"><span class="name">${esc(job.name || 'NAS 文件')}</span><span class="pct">0%</span></div>
      <div class="progress"><span style="width:0%"></span></div>`;
    $('#uploads').appendChild(item);
    const bar = $('.progress span', item);
    const pct = $('.pct', item);
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      nasActive.delete(job.id);
      updateUploadBadge();
      setTimeout(() => item.remove(), ok ? 600 : 1500);
    };
    const tick = async () => {
      if (settled) return;
      try {
        const cur = await api(`/api/upload/nas/${enc(job.id)}`);
        const p = Math.max(0, Math.min(100, Math.round(Number(cur.progress) || 0)));
        if (bar) bar.style.width = `${p}%`;
        if (cur.status === 'done') {
          if (bar) bar.style.width = '100%';
          if (pct) pct.textContent = cur.rapid ? '秒传' : '完成';
          toast(`${cur.name} 上传完成${cur.rapid ? '（秒传）' : ''}`, 'ok');
          scheduleUploadRefresh();
          finish(true);
          return;
        }
        if (cur.status === 'failed') {
          if (pct) pct.textContent = '失败';
          toast(`${cur.name} 上传失败：${cur.error || '未知错误'}`, 'error');
          finish(false);
          return;
        }
        if (pct) pct.textContent = `${p}%`;
        setTimeout(tick, 500);
      } catch (err) {
        if (pct) pct.textContent = '失败';
        toast(`${job.name || 'NAS 文件'} 上传状态获取失败：${(err && err.message) || '网络错误'}`, 'error');
        finish(false);
      }
    };
    updateUploadBadge();
    tick();
  }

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
    const waiting = uploadQueue.length + uploadRunning + nasActive.size;
    const el = $('#uploadBadge');
    if (!el) return;
    el.textContent = waiting ? `上传中 ${uploadRunning + nasActive.size} · 排队 ${uploadQueue.length}` : '';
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
    bindOrganizeEvents();
    bindRecycleStrmEvents();

    const themeBtn = $('#themeBtn');
    if (themeBtn) themeBtn.addEventListener('click', toggleTheme);

    const pageHead = $('#pageHead');
    if (pageHead) {
      pageHead.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-page-action]');
        if (!btn) return;
        const action = btn.dataset.pageAction;
        if (action === 'upload') chooseUploadSource();
        else if (action === 'mkdir') mkdir();
        else if (action === 'refresh') refreshCurrent();
      });
    }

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
        setTimeout(() => chooseUploadSource(), 60);
        return;
      }
      if (action === 'newfolder') {
        gotoView('files');
        setTimeout(() => mkdir(), 80);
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
      if (name === 'upload') chooseUploadSource();
      else if (name === 'mkdir') mkdir();
      else if (name === 'refresh') refreshCurrent();
      else if (name === 'clear-selection') {
        state.selection.clear();
        renderFiles();
        renderToolbar();
      }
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
      if (e.target.closest('[data-path-root]')) {
        loadFiles('0');
        return;
      }
      const pathCrumb = e.target.closest('[data-path-cid]');
      if (pathCrumb) {
        loadFiles(pathCrumb.dataset.pathCid);
        return;
      }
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
      if (e.target.closest('[data-open]') && row) {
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
      if (e.target.closest('[data-nas]') && row) {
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
