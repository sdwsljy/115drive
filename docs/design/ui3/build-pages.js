/* Generates the static UI 3.0 concept pages. Run: node build-pages.js */
const fs = require('fs');
const path = require('path');

const OUT = __dirname;
const ic = (name, cls = '') => `<svg class="ic ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
const check = (on) => `<span class="check${on ? ' checked' : ''}"></span>`;
const pill = (text, cls = 'gray', dot = false) => `<span class="pill ${cls}">${dot ? '<span class="dot"></span>' : ''}${text}</span>`;
const tag = (text, cls = 'gray') => `<span class="tag ${cls}">${text}</span>`;

const NAV = [
  { group: '工作台', items: [
    { key: 'home', label: '首页', icon: 'home' },
    { key: 'files', label: '我的文件', icon: 'folder' },
    { key: 'downloads', label: '下载任务', icon: 'download', badge: '3' },
  ] },
  { group: '传输与媒体', items: [
    { key: 'offline', label: '离线下载', icon: 'cloud-download' },
    { key: 'playback', label: 'STRM 媒体库', icon: 'film' },
    { key: 'play302', label: '302 播放', icon: 'play' },
  ] },
  { group: '整理与工具', items: [
    { key: 'organize', label: '影视整理', icon: 'organize' },
    { key: 'share', label: '分享链接', icon: 'share' },
    { key: 'junk', label: '垃圾清理', icon: 'trash' },
    { key: 'recycle', label: '回收站', icon: 'recycle' },
  ] },
  { group: '存储与系统', items: [
    { key: 'sync', label: '目录同步', icon: 'sync' },
    { key: 'settings', label: '设置', icon: 'settings' },
  ] },
];

const SIDEBAR = (active) => `
<aside class="sidebar">
  <div class="brand">
    <div class="brand-logo">115</div>
    <div><div class="brand-name">115 网盘助手</div><div class="brand-sub">FNOS DRIVE SUITE</div></div>
    <span class="collapse">${ic('panel-left')}</span>
  </div>
  <div class="nav-wrap">
    ${NAV.map(g => `<div class="nav-label">${g.group}</div>${g.items.map(it => `<a class="nav-item${active === it.key ? ' active' : ''}" href="#">${ic(it.icon)}<span>${it.label}</span>${it.badge ? `<span class="badge">${it.badge}</span>` : ''}</a>`).join('')}`).join('')}
  </div>
  <div class="side-foot">
    <div class="side-storage">
      <div class="row1"><span>存储空间</span><b>14.68 / 28.01 TB</b></div>
      <div class="bar"><i></i></div>
      <div class="row2"><span>已用 52%</span><span>剩余 13.33 TB</span></div>
    </div>
    <div class="side-user">
      <div class="avatar">胖</div>
      <div><div class="u-name">胖啥胖 <span class="vip">VIP</span></div><div class="u-sub">UID 343920771</div></div>
      <span class="more">${ic('more')}</span>
    </div>
  </div>
</aside>`;

const TOPBAR = (crumb, title, theme = 'light') => `
<header class="topbar">
  <div class="page-title"><div class="crumb">${crumb}</div><h1>${title}</h1></div>
  <div class="top-actions">
    <div class="global-search">${ic('search')}<span>搜索文件、任务、媒体…</span><kbd>⌘ K</kbd></div>
    <button class="icon-btn plain">${ic('bell')}</button>
    <button class="icon-btn">${ic(theme === 'dark' ? 'sun' : 'moon')}</button>
  </div>
</header>`;

const PAGE = (body, { theme = 'light', title = '115 网盘助手 · UI 3.0' } = {}) => `<!doctype html>
<html lang="zh-CN" data-theme="${theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="stylesheet" href="preview.css">
</head>
<body>
${body}
<script src="icons.js"></script>
</body>
</html>`;

const APP = (active, crumb, title, content, theme = 'light') => `
<div class="app">
  ${SIDEBAR(active)}
  <div class="main">
    ${TOPBAR(crumb, title, theme)}
    <div class="content">${content}</div>
  </div>
</div>`;

/* ============================== 01 HOME ============================== */
function home(theme = 'light') {
  const stat = (icon, tone, label, value, unit, sub, badge, badgeCls) => `
  <div class="stat card">
    <div class="stat-top"><span class="stat-ico ${tone}">${ic(icon)}</span>${pill(badge, badgeCls, true)}</div>
    <div class="stat-label">${label}</div>
    <div class="stat-value">${value}<small>${unit}</small></div>
    <div class="stat-sub">${sub}</div>
  </div>`;
  const dl = (icon, title, tags, size, speed, pct, eta, tone = '') => `
  <div class="dl-row">
    <div class="ftile video">${ic(icon)}</div>
    <div class="dl-main">
      <div class="dl-title">${title} ${tags}</div>
      <div class="dl-meta"><span>${size}</span><span>·</span><span>${speed}</span></div>
      <div class="dl-progress"><i class="${tone}" style="width:${pct}%"></i></div>
    </div>
    <div class="dl-eta">${eta}</div>
  </div>`;
  const quick = (icon, tone, bg, name, sub) => `
  <a class="quick" href="#">
    <div class="quick-ico" style="background:${bg};color:${tone}">${ic(icon)}</div>
    <div><div class="quick-name">${name}</div><div class="quick-sub">${sub}</div></div>
  </a>`;
  const body = `
<div class="home-page">
  <div class="home-grid">
    <section class="hero">
      <div class="hero-status"><span class="dot"></span> 所有服务运行正常</div>
      <div class="hero-inner">
        <span class="hero-eyebrow">${ic('sparkles', 'xs')} SATURDAY · 12月26日 · 晚上好</span>
        <h2>晚上好，胖啥胖</h2>
        <p>今天有 2 个任务在下载，12 部影片已整理入库。<br>115 连接稳定，媒体直链命中率 96%。</p>
        <div class="hero-actions"><a class="btn white" href="#">${ic('upload')}上传文件</a><a class="btn glass" href="#">${ic('folder')}浏览我的文件</a></div>
        <div class="hero-chips"><span><i class="dot green"></i>115 云盘 已连接</span><span><i class="dot blue"></i>本地索引 18,234 项</span><span><i class="dot green"></i>13.33 TB 可用</span></div>
      </div>
    </section>
    <section class="storage card">
      <div class="card-head"><div class="card-title">存储空间</div><span class="link">管理空间 ${ic('arrow-right')}</span></div>
      <div class="storage-body">
        <div class="donut"><div><b>52%</b><span>已使用</span></div></div>
        <div class="storage-info">
          <div class="kv"><small>已用</small><b>14.68 TB</b></div>
          <div class="bar"><i></i></div>
          <div class="kv"><small>总容量</small><b>28.01 TB</b></div>
          <div class="total">剩余 13.33 TB · 本月新增 96.4 GB</div>
        </div>
      </div>
    </section>
    <div class="stats4">
      ${stat('download', 'amber', '下载任务', '3', '个', '2 个下载中 · 1 个排队', '运行中', 'blue')}
      ${stat('cloud-download', 'teal', '离线下载', '37', '/ 50', '本月已用 13 个 · 配额充足', '配额正常', 'green')}
      ${stat('film', 'violet', '媒体库', '1,286', '个', '本周新增 12 · 302 直链 96%', '已索引', 'green')}
      ${stat('organize', 'blue', '自动整理', '8', '项', '待确认 1 · 冲突 1', '已开启', 'green')}
    </div>
    <section class="card home-lower">
      <div class="card-head"><div><div class="card-title">下载队列 <span class="pill blue" style="margin-left:4px">${ic('download', 'xs')} 2 个进行中</span></div><div class="card-sub">实时速度与进度，全部任务走全局 115 流控</div></div><span class="link">查看全部 ${ic('arrow-right')}</span></div>
      ${dl('film', '流浪地球 3：数字生命 (2027)', tag('4K HDR', 'violet'), '18.6 GB / 42.0 GB', '12.4 MB/s', 44, '剩余 32 分钟')}
      ${dl('film', '三体 S01E01–E08', tag('1080P', 'blue'), '6.8 GB / 12.0 GB', '8.7 MB/s', 57, '剩余 11 分钟')}
      ${dl('film', '沙丘 2 (2024)', tag('4K DV', 'violet'), '11.2 GB / 23.4 GB', '排队中 · 8.2 MB/s', 48, '等待中', 'green')}
      ${dl('film', '老电影修复版 (2026)', tag('修复版', 'green'), '1.2 GB / 1.2 GB', '已完成 · 12.4 MB/s', 100, '已完成', 'green')}
      <div class="dl-foot"><span>并发 3 · 请求间隔 400ms · 每分钟 60 次 · 全局限流生效中</span><span class="link">队列设置 ${ic('chevron-right')}</span></div>
    </section>
    <div class="home-side">
      <section class="card media-card">
        <div class="card-head"><div><div class="card-title">最近媒体</div><div class="card-sub">STRM 媒体库与整理结果</div></div><span class="link">管理媒体库 ${ic('arrow-right')}</span></div>
        <div class="media-row">
          <div class="ftile folder">${ic('film')}</div>
          <div class="media-main"><div class="media-name">电影</div><div class="media-sub">32 部 · 1,102 个 STRM</div></div>
          <div class="media-val">96%<small>302 直链</small></div>
        </div>
        <div class="media-row">
          <div class="ftile video">${ic('play-circle')}</div>
          <div class="media-main"><div class="media-name">电视剧</div><div class="media-sub">18 部 · 184 个 STRM</div></div>
          <div class="media-val">94%<small>302 直链</small></div>
        </div>
        <div class="media-row">
          <div class="ftile archive">${ic('organize')}</div>
          <div class="media-main"><div class="media-name">影视整理</div><div class="media-sub">本周新增 12 部 · 最近 12-26 15:31</div></div>
          <div class="media-val">8 项<small>待确认</small></div>
        </div>
      </section>
      <section class="card health-card">
        <div class="card-head"><div class="card-title">服务状态</div><span class="link">查看全部 ${ic('arrow-right')}</span></div>
        <div class="health-grid">
          <div class="health-item"><span class="dot green"></span>115 网盘<b>已连接</b></div>
          <div class="health-item"><span class="dot green"></span>本地索引<b>已就绪</b></div>
          <div class="health-item"><span class="dot green"></span>媒体反代<b>已启用</b></div>
          <div class="health-item"><span class="dot green"></span>自动整理<b>已开启</b></div>
        </div>
      </section>
    </div>
    <section class="card quick-row">
      ${quick('upload', 'var(--primary)', 'var(--primary-soft)', '上传文件', '上传到 /下载')}
      ${quick('cloud-download', 'var(--cyan)', 'var(--cyan-soft)', '离线下载', '添加磁力 / ed2k')}
      ${quick('folder-plus', 'var(--violet)', 'var(--violet-soft)', '新建文件夹', '整理网盘目录')}
      ${quick('share', 'var(--success)', 'var(--success-soft)', '分享链接', '保存分享内容')}
      ${quick('trash', '#D97A06', 'var(--warn-soft)', '垃圾清理', '5 项待清理')}
      ${quick('film', 'var(--pink)', 'var(--pink-soft)', '媒体库', '扫描 STRM')}
    </section>
  </div>
</div>`;
  return PAGE(APP('home', '工作台 / 首页', '首页', body, theme), { theme, title: '首页 · 115 网盘助手 UI 3.0' });
}

/* ============================== 02 FILES ============================== */
function files() {
  const rows = [
    { type: 'folder', name: '电影', sub: '文件夹 · 32 项', size: '—', time: '12-26 16:39', sel: false },
    { type: 'folder', name: '剧集', sub: '文件夹 · 18 项', size: '—', time: '12-26 15:39', sel: false },
    { type: 'folder', name: '照片与家庭录像', sub: '文件夹 · 1,204 项', size: '—', time: '12-25 17:39', sel: false },
    { type: 'folder', name: '音乐', sub: '文件夹 · 486 项', size: '—', time: '12-24 17:39', sel: false },
    { type: 'folder', name: '工作文档', sub: '文件夹 · 92 项', size: '—', time: '12-23 17:39', sel: false },
    { type: 'folder', name: '软件与镜像', sub: '文件夹 · 14 项', size: '—', time: '12-22 17:39', sel: false },
    { type: 'file', name: '山海之间.2026.2160p.HDR.mkv', sub: '来自 /下载', tags: [tag('4K HDR', 'violet')], size: '18.60 GB', time: '12-26 17:09', sel: true, tile: 'video', icon: 'film' },
    { type: 'file', name: '城市漫游.2025.1080p.mp4', sub: '来自 /下载', tags: [tag('1080P', 'blue')], size: '4.20 GB', time: '12-26 16:09', sel: true, tile: 'video', icon: 'film' },
    { type: 'file', name: '周末露营照片.zip', sub: '来自 /照片与家庭录像', tags: [tag('ZIP', 'amber')], size: '862 MB', time: '12-26 15:09', sel: false, tile: 'archive', icon: 'archive' },
    { type: 'file', name: '项目资料汇总.pdf', sub: '来自 /工作文档', tags: [tag('PDF', 'red')], size: '12.40 MB', time: '12-26 14:19', sel: false, tile: 'pdf', icon: 'file-text' },
    { type: 'file', name: '轻音乐合辑.flac', sub: '来自 /音乐', tags: [tag('FLAC', 'green')], size: '486 MB', time: '12-26 12:05', sel: false, tile: 'audio', icon: 'music' },
    { type: 'file', name: 'fnOS-2.0-安装镜像.iso', sub: '来自 /软件与镜像', tags: [tag('ISO', 'blue')], size: '2.10 GB', time: '12-26 09:19', sel: false, tile: 'iso', icon: 'box' },
  ];
  const row = (r) => `
  <tr class="${r.sel ? 'selected' : ''}">
    <td>${check(r.sel)}</td>
    <td><div class="file-cell"><div class="ftile ${r.type === 'folder' ? 'folder' : r.tile}">${ic(r.type === 'folder' ? 'folder' : r.icon)}</div><div class="file-main"><div class="file-name">${r.name}</div><div class="file-sub">${r.type === 'folder' ? r.sub : r.sub + (r.tags ? ' ' + r.tags.join('') : '')}</div></div></div></td>
    <td>${r.size}</td>
    <td class="muted">${r.time}</td>
    <td><div class="row-actions"><button class="row-btn btn-icon-sm">${ic(r.type === 'folder' ? 'eye' : 'play-circle')}</button><button class="row-btn btn-icon-sm">${ic('more')}</button></div></td>
  </tr>`;
  const body = `
<div class="page">
  <div class="page-head">
    <div><h2>我的文件</h2><p>全部文件 · 共 12 项 · 本地索引已建立（12-26 16:39）</p></div>
    <div class="page-actions">
      <a class="btn primary" href="#">${ic('upload')}上传文件</a>
      <a class="btn ghost" href="#">${ic('folder-plus')}新建文件夹</a>
      <button class="btn ghost">${ic('refresh')}刷新</button>
    </div>
  </div>
  <section class="card table-card">
    <div class="bulkbar">
      ${check(true)}<span>已选择 <b>2</b> 项</span><span>· 22.8 GB</span><a class="link" href="#">取消选择</a>
      <span class="spacer"></span>
      <button class="btn sm ghost">${ic('download')}下载</button>
      <button class="btn sm ghost">${ic('move')}移动到</button>
      <button class="btn sm ghost">${ic('copy')}复制</button>
      <button class="btn sm danger-ghost">${ic('trash')}删除</button>
    </div>
    <div class="table-toolbar">
      <div class="crumbs">${ic('folder')}<span>全部文件</span>${ic('chevron-right')}<b>下载</b></div>
      <div class="toolbar-right">
        <button class="sortbtn">${ic('sort')}名称 ${ic('chevron-down')}</button>
        <button class="sortbtn">${ic('filter')}筛选</button>
        <button class="icon-btn plain" style="width:28px;height:28px">${ic('grid')}</button>
        <button class="icon-btn" style="width:28px;height:28px">${ic('list')}</button>
      </div>
    </div>
    <div class="table-scroll">
      <table class="ui-table">
        <colgroup><col style="width:42px"><col><col style="width:112px"><col style="width:144px"><col style="width:96px"></colgroup>
        <thead><tr><th></th><th>名称</th><th>大小</th><th>修改时间</th><th style="text-align:right">操作</th></tr></thead>
        <tbody>${rows.map(row).join('')}</tbody>
      </table>
    </div>
    <div class="table-foot"><span>显示 1–12 项，共 12 项 · <b>已选择 2 项</b> · 22.8 GB</span><span>每页 50 条 <span style="margin-left:8px">${ic('chevron-left', 'xs')} <b>1</b> ${ic('chevron-right', 'xs')}</span></span></div>
  </section>
</div>`;
  return PAGE(APP('files', '工作台 / 我的文件', '我的文件', body), { title: '我的文件 · UI 3.0' });
}

/* ============================== 03 MEDIA ============================== */
function media() {
  const preview = [
    { op: '新增', cls: 'green', target: '电影/流浪地球 (2027)/流浪地球 (2027).strm', source: '下载/电影/流浪地球 (2027).2160p.HDR.mkv', note: '范围内 · 新增' },
    { op: '新增', cls: 'green', target: '电影/沙丘 2 (2024)/沙丘 2 (2024).strm', source: '下载/电影/沙丘 2 (2024).2160p.DV.mkv', note: '范围内 · 新增' },
    { op: '新增', cls: 'green', target: '剧集/蓝色星球 (2006)/Season 01/蓝色星球 - S01E01.strm', source: '下载/剧集/蓝色星球.S01E01.1080p.mkv', note: '范围内 · 新增' },
    { op: '更新', cls: 'blue', target: '剧集/三体 (2023)/Season 01/三体 - S01E01.strm', source: '下载/剧集/三体.S01E01.2160p.mkv', note: '范围内 · 地址已更新' },
    { op: '更新', cls: 'blue', target: '剧集/三体 (2023)/Season 01/三体 - S01E02.strm', source: '下载/剧集/三体.S01E02.2160p.mkv', note: '范围内 · 地址已更新' },
    { op: '移除', cls: 'red', target: '电影/旧版/旧片.strm', source: '—', note: '范围内 · 源视频已不存在' },
    { op: '移除', cls: 'red', target: '电影/动画/进击的巨人.strm', source: '—', note: '范围外 · 待清理' },
    { op: '新增', cls: 'green', target: '剧集/蓝色星球 (2006)/Season 01/蓝色星球 - S01E02.strm', source: '下载/剧集/蓝色星球.S01E02.1080p.mkv', note: '范围内 · 新增' },
  ];
  const pRow = (r) => `
  <tr>
    <td><span class="op" style="color:var(--${r.cls === 'green' ? 'success' : r.cls === 'blue' ? 'primary' : r.cls === 'red' ? 'danger' : 'muted'})"><i class="dot" style="background:currentColor"></i>${r.op}</span></td>
    <td class="mono" style="font-size:9.8px;color:var(--text-2)">${r.target}</td>
    <td class="muted" style="font-size:9.8px">${r.source}</td>
    <td class="muted" style="font-size:9.5px">${r.note}</td>
  </tr>`;
  const body = `
<div class="media-page">
  <div class="page-head">
    <div><h2>STRM 媒体库</h2><p>让 115 网盘里的影视，直接出现在 Emby / Jellyfin / 飞牛影音里。</p></div>
    <div class="page-actions"><button class="btn ghost">${ic('refresh')}重新生成</button><button class="btn primary">${ic('check')}保存设置</button><button class="icon-btn">${ic('more')}</button></div>
  </div>
  <div class="kpi-row">
    <div class="kpi card"><div class="kpi-ico" style="background:var(--primary-soft);color:var(--primary)">${ic('film')}</div><div><div class="kpi-label">已生成 STRM</div><div class="kpi-value">1,286<small>个文件</small></div><div class="kpi-sub">目录 /vol1/1000/影视/STRM</div></div></div>
    <div class="kpi card"><div class="kpi-ico" style="background:var(--success-soft);color:var(--success)">${ic('zap')}</div><div><div class="kpi-label">播放方式</div><div class="kpi-value">302<small>直链 · 96%</small></div><div class="kpi-sub">严格 302 优先 · 失败自动回退代理</div></div></div>
    <div class="kpi card"><div class="kpi-ico" style="background:var(--violet-soft);color:var(--violet)">${ic('clock')}</div><div><div class="kpi-label">最近生成</div><div class="kpi-value" style="font-size:18px">12-26 15:31<small>成功 12 项</small></div><div class="kpi-sub">增量更新 · 下次 16:31</div></div></div>
  </div>
  <div class="media-grid">
    <div class="media-left">
      <section class="card range-card">
        <div class="range-head">
          <div><div class="card-title">生成范围 ${pill('已保存', 'green', true)}</div><div class="card-sub">只对选中的文件夹生成 STRM；范围外旧 STRM 在下一次增量/全量时清理。</div></div>
          <div class="seg"><button class="on">指定文件夹</button><button>全部已索引视频</button></div>
        </div>
        <div class="range-row">
          <span class="folder-chip">${ic('folder')}电影 <span class="x">${ic('x', 'xs')}</span></span>
          <span class="folder-chip">${ic('folder')}剧集 <span class="x">${ic('x', 'xs')}</span></span>
          <span class="add-chip">${ic('plus', 'xs')}选择文件夹</span>
          <span class="range-count">已选 2 / 30 · 父文件夹同时选择时只保留父级</span>
        </div>
        <div class="field-grid">
          <div class="field"><label>输出目录</label><div class="input-box">${ic('folder')}<span class="path">/vol1/1000/影视/STRM</span><span class="pick">选择目录</span></div></div>
          <div class="field"><label>播放地址（安装端口，只读）</label><div class="input-box">${ic('lock')}<span class="path">http://192.168.31.205:8099</span><span class="pick">来自安装</span></div></div>
        </div>
        <div class="range-row" style="margin-top:10px">
          <span class="switch on"></span><span style="font-size:10.5px;color:var(--text-2);font-weight:600">自动同步</span><span style="font-size:9.5px;color:var(--faint)">增量每 30 分钟 · 全量每 24 小时</span><span class="link" style="margin-left:auto">更多设置 ${ic('chevron-right')}</span>
        </div>
      </section>
      <section class="card preview-card">
        <div class="preview-head">
          <div class="card-head"><div><div class="card-title">本次预览</div><div class="card-sub">范围：电影、剧集 · 只读，不会修改网盘或本地 STRM</div></div><button class="btn ghost sm">${ic('refresh')}刷新预览</button></div>
          <div class="preview-chips">
            <span class="cp green">新增 <b>134</b></span><span class="cp blue">更新 <b>3</b></span><span class="cp gray">不变 <b>1,085</b></span><span class="cp red">移除 <b>14</b></span><span class="cp amber">范围外清理 <b>214</b></span>
            <span style="font-size:9.5px;color:var(--faint);margin-left:4px">范围外旧 STRM 将在执行时按新范围清理</span>
          </div>
        </div>
        <div class="preview-body">
          <table class="mini-table">
            <colgroup><col style="width:70px"><col style="width:41%"><col style="width:33%"><col></colgroup>
            <thead><tr><th>动作</th><th>目标 STRM</th><th>来源视频</th><th>说明</th></tr></thead>
            <tbody>${preview.map(pRow).join('')}</tbody>
          </table>
        </div>
        <div class="preview-foot"><span>上次生成 12-26 14:02 · 成功 12 · 更新 3 · 失败 0</span><span class="link">查看生成日志 ${ic('arrow-right')}</span></div>
      </section>
    </div>
    <div class="media-right">
      <section class="card run-card">
        <div class="card-head"><div><div class="card-title">上次运行 ${pill('成功', 'green', true)}</div><div class="card-sub">增量生成 · 12-26 14:02 – 14:04</div></div><button class="btn ghost sm">${ic('play')}立即生成</button></div>
        <div class="run-stats"><div class="run-stat"><small>新增</small><b class="green">12</b></div><div class="run-stat"><small>更新</small><b>3</b></div><div class="run-stat"><small>失败</small><b>0</b></div></div>
        <div class="progress" style="margin-top:11px"><i style="width:100%"></i></div>
        <div class="run-meta"><span>100% · 1,286 / 1,286 个文件</span><span>耗时 2 分 14 秒</span></div>
        <div class="run-next"><span>下次增量 <b>12-26 16:31</b></span><span>下次全量 <b>12-27 15:31</b></span></div>
      </section>
      <section class="card service-card">
        <div class="card-head"><div class="card-title">服务状态</div><span class="link">去 302 播放 ${ic('arrow-right')}</span></div>
        <div class="svc-row"><span class="k">服务状态</span><span class="v" style="color:var(--success)">● 运行中</span></div>
        <div class="svc-row"><span class="k">监听端口</span><span class="v mono">8099 · 来自安装设置</span></div>
        <div class="svc-row"><span class="k">上游 Emby</span><span class="v mono">http://192.168.31.205:8096</span></div>
        <div class="svc-row"><span class="k">媒体反代</span><span class="v">${pill('已启用', 'green', true)} <span style="font-weight:500;color:var(--muted);font-size:9.5px">302 126 · 回退 3</span></span></div>
        <div class="svc-row"><span class="k">安全密钥</span><span class="v">${pill('保护中', 'green', true)} <span style="font-weight:500;color:var(--muted);font-size:9.5px">回收站已受保护</span></span></div>
      </section>
      <section class="card service-card">
        <div class="card-head"><div class="card-title">最近生成</div><span class="link">全部记录 ${ic('arrow-right')}</span></div>
        <div class="svc-row"><span class="k">${ic('film', 'xs')} 电影 / 流浪地球 (2027)</span><span class="v mono" style="font-size:9.5px">14:03 <span style="color:var(--primary);font-family:inherit">打开</span></span></div>
        <div class="svc-row"><span class="k">${ic('film', 'xs')} 剧集 / 三体 / S01E01</span><span class="v mono" style="font-size:9.5px">14:03 <span style="color:var(--primary);font-family:inherit">打开</span></span></div>
        <div class="svc-row"><span class="k">${ic('film', 'xs')} 剧集 / 蓝色星球 / S01E02</span><span class="v mono" style="font-size:9.5px">14:02 <span style="color:var(--primary);font-family:inherit">打开</span></span></div>
      </section>
      <section class="card note-card">
        <div class="ico">${ic('info')}</div>
        <p><b>STRM 地址固定</b>为 <code>http://&lt;本机IP&gt;:&lt;安装端口&gt;/p/&lt;fileId&gt;?sig=…</code>，端口来自安装设置，应用内不可修改。播放器直读 <code>.strm</code>，由本应用 302 到 115 直链。</p>
      </section>
    </div>
  </div>
</div>`;
  return PAGE(APP('playback', '媒体中心 / STRM 媒体库', 'STRM 媒体库', body), { title: 'STRM 媒体库 · UI 3.0' });
}

/* ============================== 04 ORGANIZE ============================== */
function organize() {
  const rows = [
    { sel: true, file: '山海之间.2026.2160p.HDR.mkv', path: '下载/电影/山海之间.2026.2160p.HDR.mkv', size: '18.6 GB', tile: 'video', icon: 'film', title: '山海之间 (2026)', tags: [tag('电影', 'blue'), tag('额外 / 花絮', 'amber')], conf: '高', line: '标题「山海之间」/ 年份 2026 · TMDB 已匹配', cat: '科幻', catSub: '按分类策略', target: '/电影/科幻', targetSub: '山海之间 (2026).mkv', state: '就绪', scls: 'green' },
    { sel: true, file: '城市漫游.2025.1080p.mp4', path: '下载/电影/城市漫游.2025.1080p.mp4', size: '4.3 GB', tile: 'video', icon: 'film', title: '城市漫游 (2025)', tags: [tag('电影', 'blue'), tag('额外 / 花絮', 'amber')], conf: '高', line: '标题「城市漫游」/ 年份 2025 · TMDB 已匹配', cat: '剧情', catSub: '按分类策略', target: '/电影/剧情', targetSub: '城市漫游 (2025).mp4', state: '就绪', scls: 'green' },
    { sel: true, file: '蓝色星球.S01E01.1080p.mkv', path: '下载/剧集/蓝色星球.S01E01.1080p.mkv', size: '2.9 GB', tile: 'video', icon: 'film', title: '蓝色星球 (2006)', tags: [tag('剧集', 'violet'), tag('S01E01', 'gray')], conf: '高', line: '剧集识别：S01E01 · TMDB 已匹配 蓝色星球 (2006)', cat: '纪录片', catSub: '按分类策略', target: '/电视剧/纪录片', targetSub: '蓝色星球 - S01E01.mkv', state: '就绪', scls: 'green' },
    { sel: true, file: '蓝色星球.S01E02.1080p.mkv', path: '下载/剧集/蓝色星球.S01E02.1080p.mkv', size: '2.9 GB', tile: 'video', icon: 'film', title: '蓝色星球 (2006)', tags: [tag('剧集', 'violet'), tag('S01E02', 'gray')], conf: '高', line: '剧集识别：S01E02 · TMDB 已匹配 蓝色星球 (2006)', cat: '纪录片', catSub: '按分类策略', target: '/电视剧/纪录片', targetSub: '蓝色星球 - S01E02.mkv', state: '就绪', scls: 'green' },
    { sel: false, file: '蓝色星球.S01E03.1080p.mkv', path: '下载/剧集/蓝色星球.S01E03.1080p.mkv', size: '2.9 GB', tile: 'video', icon: 'film', title: '蓝色星球 (2006)', tags: [tag('剧集', 'violet'), tag('S01E03', 'gray')], conf: '高', line: '剧集识别：S01E03 · TMDB 已匹配 蓝色星球 (2006)', cat: '纪录片', catSub: '按分类策略', target: '/电视剧/纪录片', targetSub: '蓝色星球 - S01E03.mkv', state: '就绪', scls: 'green' },
    { sel: false, file: '老电影修复版.mkv', path: '下载/电影/老电影修复版.mkv', size: '1.2 GB', tile: 'video', icon: 'film', title: '老电影修复版', tags: [tag('电影', 'blue')], conf: '低', line: '标题「老电影修复版」· 缺少年份与 TMDB 匹配', cat: '其他', catSub: '待人工确认', target: '/电影/其他', targetSub: '老电影修复版 (年份待定).mkv', state: '待确认', scls: 'amber' },
    { sel: false, file: '旧片.mkv', path: '下载/电影/旧片.mkv', size: '800 MB', tile: 'video', icon: 'film', title: '旧片 (2024)', tags: [tag('电影', 'blue')], conf: '高', line: '标题「旧片」/ 年份 2024 · TMDB 已匹配', cat: '剧情', catSub: '按分类策略', target: '/电影/剧情', targetSub: '旧片 (2024).mkv', state: '冲突', scls: 'red' },
    { sel: false, file: '预告片.mp4', path: '下载/电影/预告片.mp4', size: '88.2 MB', tile: 'video', icon: 'film', title: '预告片', tags: [tag('电影', 'blue')], conf: '低', line: '未识别到影片信息 · 排除规则命中', cat: '—', catSub: '—', target: '—', targetSub: '排除规则：文件名包含「预告」', state: '已排除', scls: 'gray' },
  ];
  const row = (r) => `
  <tr class="${r.sel ? 'selected' : ''}">
    <td>${check(r.sel)}</td>
    <td><div class="src-file"><div class="ftile ${r.tile}">${ic(r.icon)}</div><div class="src-main"><div class="src-name">${r.file}</div><div class="src-path">${r.path} · ${r.size}</div></div></div></td>
    <td><div class="recog-title">${r.title}</div><div class="recog-meta">${r.tags.join('')}<span class="conf ${r.conf === '高' ? '' : r.conf === '中' ? 'mid' : 'low'}">${ic('shield', 'xs')}置信度：${r.conf}</span></div><div class="recog-line">${r.line}</div></td>
    <td><div class="cat-main">${r.cat}</div><div class="cat-sub">${r.catSub}</div></td>
    <td><div class="target-main">${r.target}</div><div class="target-sub">${r.targetSub}</div></td>
    <td>${pill(r.state, r.scls, true)}</td>
    <td><div class="row-actions"><button class="btn sm ghost" style="height:26px;padding:0 7px;font-size:9.5px">${r.state === '已排除' ? '恢复' : '修正'}</button><button class="btn-icon-sm">${ic('more')}</button></div></td>
  </tr>`;
  const stat = (label, value, cls = '') => `<div class="org-stat"><span>${label}</span><b class="${cls}">${value}</b></div>`;
  const body = `
<div class="org-page">
  <div class="page-head">
    <div><h2>影视整理</h2><p>识别来源文件夹里的电影 / 剧集，按模板重命名并移动或复制到 /电影 /电视剧；支持扫描预览、人工修正、自动整理。</p></div>
    <div class="page-actions"><button class="btn ghost">${ic('zap')}风控与限流</button><button class="btn ghost">${ic('refresh')}刷新</button></div>
  </div>
  <div class="card org-tabs-card">
    <div class="tabs"><button class="tab">设置</button><button class="tab active">扫描预览 <span class="cnt">8</span></button><button class="tab">历史 <span class="cnt">2</span></button></div>
    <div class="page-actions"><span class="pill green">${ic('clock', 'xs')} 自动整理 12-15 03:16</span><a class="link" href="#">风控与限流设置 ${ic('arrow-right')}</a></div>
  </div>
  <div class="org-stats">${stat('条目', '8')}${stat('就绪', '5', 'green')}${stat('待确认', '1', 'amber')}${stat('冲突', '1', 'red')}${stat('已排除', '1', 'gray')}${stat('已完成', '0', 'green')}${stat('失败', '0', 'red')}${stat('已跳过 / 未知', '0', 'gray')}</div>
  <div class="notice">${ic('alert')}<span><b>「老电影修复版.mkv」</b>缺少年份信息，已归入「其他」分类，请人工确认。</span><a class="link" href="#">去处理 ${ic('arrow-right')}</a></div>
  <section class="card org-table-card">
    <div class="org-toolbar"><span>当前计划 <b style="color:var(--text)">job-demo-preview</b></span><span class="pill amber">手动扫描 · 待执行</span><span style="margin-left:2px">创建于 12-14 22:13 · 更新于 12-14 22:13</span><span class="spacer"></span><button class="btn sm ghost">全选就绪</button><button class="btn sm ghost">全不选</button><button class="btn sm primary">${ic('play')}执行选中（4）</button></div>
    <div class="table-scroll">
      <table class="ui-table">
        <colgroup><col style="width:38px"><col><col style="width:250px"><col style="width:118px"><col style="width:250px"><col style="width:88px"><col style="width:104px"></colgroup>
        <thead><tr><th></th><th>源文件</th><th>识别信息</th><th>分类</th><th>目标位置</th><th>状态</th><th style="text-align:right">操作</th></tr></thead>
        <tbody>${rows.map(row).join('')}</tbody>
      </table>
    </div>
    <div class="org-more">${ic('check', 'xs')} 已显示全部 8 / 8 条 · 1 条冲突不可选</div>
    <div class="table-foot"><span>已选 <b>4 / 8</b> 项 · 冲突 1 项不可选 · 未选项执行时标记为「已跳过」</span><span>修正只影响当前计划；修改分类/目标/文件名后按当前勾选执行</span></div>
  </section>
</div>`;
  return PAGE(APP('organize', '媒体中心 / 影视整理', '影视整理', body), { title: '影视整理 · UI 3.0' });
}

/* ============================== 05 RECYCLE ============================== */
function recycle() {
  const rows = [
    { sel: false, type: 'folder', name: '旧版电影合集', id: 'r1', size: '—', time: '2026-12-25 16:13', from: '电影/动作', keep: '2027-01-24', state: '正常', scls: 'green' },
    { sel: true, type: 'file', name: '流浪地球.2019.2160p.mkv', id: 'r2', size: '18.60 GB', time: '2026-12-25 14:13', from: '电影/科幻', keep: '2027-01-24', state: '正常', scls: 'green' },
    { sel: true, type: 'file', name: '三体.S01E01.2160p.mkv', id: 'r3', size: '6.80 GB', time: '2026-12-25 11:13', from: '电视剧/三体/Season 01', keep: '2027-01-24', state: '正常', scls: 'green' },
    { sel: false, type: 'file', name: 'sample.mkv', id: 'r4', size: '12.40 MB', time: '2026-12-26 14:13', from: '电视剧/三体/Season 01', keep: '2027-01-25', state: '正常', scls: 'green' },
    { sel: false, type: 'folder', name: '进击的巨人', id: 'r5', size: '—', time: '2026-12-26 13:13', from: '电视剧/日番', keep: '2027-01-25', state: '还原中', scls: 'amber', busy: true },
    { sel: false, type: 'file', name: '预告片.mp4', id: 'r6', size: '88.20 MB', time: '2026-12-26 12:13', from: '电影/预告', keep: '2027-01-25', state: '正常', scls: 'green' },
    { sel: false, type: 'file', name: '新建文本文档.txt', id: 'r7', size: '1.20 KB', time: '2026-12-26 11:13', from: '备份', keep: '2027-01-25', state: '正常', scls: 'green' },
  ];
  const row = (r) => `
  <tr class="${r.sel ? 'selected' : ''}">
    <td>${check(r.sel)}</td>
    <td><div class="src-file"><div class="ftile ${r.type === 'folder' ? 'folder' : 'video'}">${ic(r.type === 'folder' ? 'folder' : 'film')}</div><div class="src-main"><div class="rb-name">${r.name}</div><div class="rb-id">ID ${r.id}</div></div></div></td>
    <td>${r.type === 'folder' ? '文件夹' : '文件'}</td>
    <td>${r.size}</td>
    <td class="muted">${r.time}</td>
    <td><div class="rb-path">${r.from}</div></td>
    <td class="muted">${r.keep}</td>
    <td>${pill(r.state, r.scls, true)}</td>
    <td><div class="rb-ops"><button class="rb-op" ${r.busy ? 'style="opacity:.4"' : ''}>${ic('refresh')}还原</button><button class="rb-op danger" ${r.busy ? 'style="opacity:.4"' : ''}>${ic('trash')}彻底删除</button></div></td>
  </tr>`;
  const body = `
<div class="recycle-page">
  <div class="page-head">
    <div><h2>回收站</h2><p>查看 115 网盘回收站中的已删除文件与文件夹，可还原到原目录或彻底删除。彻底删除后不可恢复，请谨慎操作；115 通常保留约 30 天（以 115 实际为准）。</p></div>
    <div class="page-actions"><button class="btn ghost">${ic('refresh')}刷新</button></div>
  </div>
  <div class="card sec-card">
    <div class="sec-ico">${ic('shield')}</div>
    <div class="sec-main"><div class="sec-title">已设置安全密钥 ${pill('保护中', 'green', true)}</div><div class="sec-sub">彻底删除 / 清空回收站时需要输入 6 位密钥确认；密钥只在本次请求中使用，不会被保存或写入日志。</div></div>
    <a class="link" href="#">去 115 设置 ${ic('external')}</a>
    <a class="link" href="#">忘记密钥？去重置</a>
    <button class="btn ghost sm">${ic('refresh')}重新检测</button>
  </div>
  <div class="recycle-stats">
    <div class="rstat card"><div class="stat-ico blue">${ic('archive')}</div><div><div class="rstat-label">回收站条目</div><div class="rstat-value">7<small>条</small></div><div class="rstat-sub">115 回收站中的条目总数</div></div></div>
    <div class="rstat card"><div class="stat-ico violet">${ic('box')}</div><div><div class="rstat-label">文件 / 文件夹</div><div class="rstat-value">5 <small>/</small> 2</div><div class="rstat-sub">基于已加载的 7 条</div></div></div>
    <div class="rstat card"><div class="stat-ico teal">${ic('hard-drive')}</div><div><div class="rstat-label">已加载占用</div><div class="rstat-value">25.50<small>GB</small></div><div class="rstat-sub">仅统计已加载文件 · 文件夹不计</div></div></div>
    <div class="rstat card"><div class="stat-ico amber">${ic('clock')}</div><div><div class="rstat-label">最早保留至</div><div class="rstat-value" style="font-size:16.5px;letter-spacing:0">2027-01-24</div><div class="rstat-sub">按已加载条目中最早到期时间估算</div></div></div>
  </div>
  <section class="card recycle-card">
    <div class="rb-toolbar">
      <div class="rb-search">${ic('search')}<span>搜索已加载条目：名称 / 原目录 / ID</span></div>
      <div class="seg"><button class="on">全部</button><button>文件</button><button>文件夹</button></div>
      <button class="btn sm ghost">全选已加载</button>
      <button class="btn sm ghost">清空选择</button>
      <span class="rb-count">已选 <b style="color:var(--text)">2</b> 项 · 18.6 GB</span>
      <button class="btn sm ghost">${ic('refresh')}还原选中（2）</button>
      <button class="btn sm danger">${ic('trash')}彻底删除选中（2）</button>
      <button class="btn sm danger-ghost">${ic('trash')}清空回收站</button>
    </div>
    <div class="rb-hint">搜索与类型筛选只作用于已加载条目；选中、全选与批量操作只针对当前已加载结果（跨页加载后已选条目按 ID 去重保留）。</div>
    <div class="table-scroll">
      <table class="ui-table">
        <colgroup><col style="width:38px"><col><col style="width:74px"><col style="width:96px"><col style="width:140px"><col style="width:170px"><col style="width:110px"><col style="width:78px"><col style="width:146px"></colgroup>
        <thead><tr><th></th><th>名称</th><th>类型</th><th>大小</th><th>删除时间</th><th>原目录</th><th>预计保留至</th><th>状态</th><th style="text-align:right">操作</th></tr></thead>
        <tbody>${rows.map(row).join('')}</tbody>
      </table>
    </div>
    <div class="rb-foot"><span>已加载全部 7 条 · 已选 <b style="color:var(--text)">2</b> 项</span><span>还原后恢复原目录；彻底删除 / 清空需安全密钥，成功后刷新列表</span></div>
  </section>
  <div class="rb-help">
    <div class="rb-help-item">${ic('refresh')}<div><b>还原到原目录</b>恢复成功后自动刷新列表，原目录不存在时以 115 结果为准</div></div>
    <div class="rb-help-item">${ic('trash')}<div><b>彻底删除不可恢复</b>仅对选中的回收站条目生效，不会删除未选中的内容</div></div>
    <div class="rb-help-item">${ic('lock')}<div><b>密钥只用于本次请求</b>不保存、不写入日志；输入错误会提示重新输入</div></div>
  </div>
</div>`;
  return PAGE(APP('recycle', '存储与工具 / 回收站', '回收站', body), { title: '回收站 · UI 3.0' });
}

/* ============================== 07 DESIGN SYSTEM ============================== */
function designSystem() {
  const swatches = [
    ['#3B6CFF', 'Primary'], ['#6B5BFF', 'Violet'], ['#12B5D6', 'Cyan'], ['#12B76A', 'Success'], ['#F79009', 'Warning'], ['#F04438', 'Danger'],
  ];
  const tokens = [
    ['圆角 · Card', '18px'], ['投影 · Card', '0 14 36 -18'], ['间距基准', '8px'],
    ['主字号 · H2', '22 / 730'], ['正文', '12 / 400'], ['数据数字', '25 / 750'],
  ];
  const typeRows = [
    ['晚上好，胖啥胖', '29px / 730 · Display', 'font-size:29px;font-weight:730;letter-spacing:-.03em'],
    ['我的文件', '22px / 730 · H2', 'font-size:22px;font-weight:730;letter-spacing:-.025em'],
    ['下载队列', '13px / 700 · Card', 'font-size:13px;font-weight:700'],
    ['只对选中的文件夹生成 STRM；范围外旧 STRM 在下一次增量/全量时清理。', '11px / 400 · Body', 'font-size:11px;color:#A8B8D2'],
    ['范围：电影、剧集 · 只读，不会修改网盘或本地 STRM', '10px / 500 · Caption', 'font-size:10px;color:#7E93B8'],
  ];
  const iconNames = ['home', 'folder', 'download', 'cloud-download', 'film', 'play', 'organize', 'share', 'trash', 'recycle', 'sync', 'settings', 'search', 'upload', 'plus', 'refresh', 'sun', 'moon', 'bell', 'shield', 'zap', 'calendar', 'lock', 'hard-drive', 'database', 'grid', 'list', 'filter', 'sort', 'server', 'clock', 'star', 'check', 'alert', 'info', 'external', 'link', 'archive', 'music', 'image', 'box', 'monitor', 'user', 'command', 'chevron-down', 'chevron-right', 'more', 'move', 'copy', 'eye', 'play-circle', 'trend-up', 'wifi', 'sparkles'];
  const body = `
<div class="ds-page">
  <div class="ds-glow a"></div><div class="ds-glow b"></div>
  <div class="ds-head">
    <div class="ds-brand"><div class="brand-logo">115</div><div><div class="ds-title">Aurora · 设计系统总览</div><div class="ds-sub">115 网盘助手 3.0 / 全量 UI 重构提案 · 2026-12-26</div></div></div>
    <div class="ds-ver"><span class="dot green"></span> v3.0.0 Concept · 从 2.5.3 出发 · 保留全部功能与深链</div>
  </div>
  <div class="ds-grid">
    <div class="ds-col">
      <section class="ds-card">
        <h3>Brand & Color</h3>
        <div class="ds-swatches">${swatches.map(([c, n]) => `<div class="ds-swatch" style="background:${c}"><span>${n}<br>${c}</span></div>`).join('')}</div>
        <div class="ds-tokens">${tokens.map(([k, v]) => `<div class="ds-token"><span>${k}</span><span class="mono">${v}</span></div>`).join('')}</div>
      </section>
      <section class="ds-card">
        <h3>Typography</h3>
        ${typeRows.map(([s, m, st]) => `<div class="ds-type-row"><span class="sample" style="${st}">${s}</span><span class="meta">${m}</span></div>`).join('')}
        <div class="ds-note"><b>系统字体栈</b>：Segoe UI Variable / PingFang SC / Microsoft YaHei；不加载外部字体。数字与路径使用 Cascadia Code 等宽回退。</div>
      </section>
      <section class="ds-card">
        <h3>Controls & Feedback</h3>
        <div class="ds-light">
          <div class="ds-row"><button class="btn primary">${ic('upload')}上传文件</button><button class="btn ghost">${ic('refresh')}刷新</button><button class="btn soft">${ic('sparkles')}AI 整理</button><button class="btn danger-ghost">${ic('trash')}彻底删除</button></div>
          <div class="ds-row"><span class="pill green"><span class="dot"></span>运行正常</span><span class="pill blue"><span class="dot"></span>已索引</span><span class="pill amber"><span class="dot"></span>待确认</span><span class="pill red"><span class="dot"></span>冲突</span><span class="pill violet">302 直链</span><span class="pill gray">已排除</span></div>
          <div class="ds-row"><span class="tag blue">4K HDR</span><span class="tag violet">DV</span><span class="tag amber">ZIP</span><span class="tag green">FLAC</span><span class="tag red">PDF</span><span class="tag gray">S01E01</span><span class="check checked"></span><span class="switch on"></span><span class="switch"></span></div>
          <div class="ds-row"><div class="input-box" style="width:220px">${ic('search')}<span class="path">搜索文件、任务、媒体…</span></div><div class="progress" style="width:160px"><i style="width:64%"></i></div><span class="conf">${ic('shield', 'xs')}置信度：高</span></div>
        </div>
        <div class="ds-note"><b>状态语义</b>：绿色=正常/完成，蓝色=进行中/可操作，琥珀=待确认/需要人工，红色=冲突/危险，灰色=不处理/已排除；所有可点击控件保留 hover 与 focus 样式。</div>
      </section>
    </div>
    <div class="ds-col">
      <section class="ds-card">
        <h3>Two Themes · 浅色 / 暗色</h3>
        <div class="ds-themes">
          <div class="ds-theme light">
            <div class="theme-tag">Light · 默认</div>
            <div class="mini-row"><div><div class="lbl">下载任务</div><div class="val">3 <span style="font-size:10px;font-weight:600;color:var(--muted)">个</span></div></div><span class="stat-ico amber" style="width:30px;height:30px">${ic('download', 'sm')}</span></div>
            <div class="progress" style="margin-top:8px"><i style="width:52%"></i></div>
            <div class="mini-row"><span class="lbl">存储 14.68 / 28.01 TB</span><span class="lbl">52%</span></div>
          </div>
          <div class="ds-theme">
            <div class="theme-tag">Dark · 夜间</div>
            <div class="mini-row"><div><div class="lbl">媒体库</div><div class="val">1,286 <span style="font-size:10px;font-weight:600;color:var(--muted)">个</span></div></div><span class="stat-ico violet" style="width:30px;height:30px">${ic('film', 'sm')}</span></div>
            <div class="progress" style="margin-top:8px"><i style="width:96%"></i></div>
            <div class="mini-row"><span class="lbl">302 直链命中率</span><span class="lbl">96%</span></div>
          </div>
        </div>
        <div class="ds-note"><b>主题切换</b>：顶栏按钮切换 light / dark，写入本地偏好；首屏无闪烁；色彩 token 集中在 <span class="mono">:root</span> 与 <span class="mono">[data-theme="dark"]</span>，组件不写死颜色。</div>
      </section>
      <section class="ds-card">
        <h3>Icon System · 线性 24px / 1.8 stroke</h3>
        <div class="ds-icons">${iconNames.slice(0, 36).map(n => `<div class="ds-icon" title="${n}">${ic(n)}</div>`).join('')}</div>
        <div class="ds-note"><b>内联 SVG sprite</b>，无图标库/CDN 依赖；导航、按钮、表格操作与状态保持同一套图标语义，替代现有 emoji 导航。</div>
      </section>
      <section class="ds-card">
        <h3>Design Principles</h3>
        <div class="ds-principles">
          <div class="ds-principle"><b>01 · 先内容，后装饰</b><small>主色只用于行动与焦点；大数字、任务状态、媒体封面优先。</small></div>
          <div class="ds-principle"><b>02 · 一致的操作位置</b><small>主操作在页面右上，批量操作在表格工具条，危险操作红色系。</small></div>
          <div class="ds-principle"><b>03 · 状态可见</b><small>加载/空态/错误/降级都有明确反馈；概览加载不阻塞文件页。</small></div>
          <div class="ds-principle"><b>04 · 可访问与可回退</b><small>对比度、键盘焦点、44px 点击区；旧版 2.5.3 可回滚。</small></div>
        </div>
        <div class="ds-note"><b>技术约束</b>：3.0.0 只重构表现层——保持后端 API、数据模型、STRM 地址、Emby 反代与 <span class="mono">?view=</span> 深链不变；不引入框架、CDN 或外部字体，原生 JS + CSS tokens，按模块拆分 <span class="mono">web/app.js</span>。</div>
      </section>
    </div>
  </div>
  <section class="ds-card ds-map">
    <h3>Page Map · 12 个视图全覆盖 · 保留现有 ?view= 深链</h3>
    <div class="ds-page-map">
      ${[
        ['home', '首页', 'home'], ['folder', '我的文件', 'files'], ['download', '下载任务', 'downloads'], ['cloud-download', '离线下载', 'offline'],
        ['film', 'STRM 媒体库', 'playback'], ['play', '302 播放', 'play302'], ['organize', '影视整理', 'organize'], ['share', '分享链接', 'share'],
        ['trash', '垃圾清理', 'junk'], ['recycle', '回收站', 'recycle'], ['sync', '目录同步', 'sync'], ['settings', '设置', 'settings'],
      ].map(([icon, name, view]) => `<div class="ds-page-tile">${ic(icon)}<div>${name}<small>?view=${view}</small></div></div>`).join('')}
    </div>
  </section>
  <div class="ds-footer"><span>115drive · UI 3.0 Aurora concept · 1920 × 1080 · 静态设计稿，不代表已实现</span><span>pages: home · files · media · organize · recycle · dark · system</span></div>
</div>`;
  return PAGE(body, { theme: 'dark', title: 'Aurora 设计系统 · UI 3.0' });
}

const pages = {
  '01-home.html': home('light'),
  '02-files.html': files(),
  '03-media.html': media(),
  '04-organize.html': organize(),
  '05-recycle.html': recycle(),
  '06-home-dark.html': home('dark'),
  '07-design-system.html': designSystem(),
};

for (const [name, html] of Object.entries(pages)) {
  fs.writeFileSync(path.join(OUT, name), html, 'utf8');
  console.log('wrote', name, html.length);
}
