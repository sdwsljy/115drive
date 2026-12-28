'use strict';

/**
 * 3.0.0 Aurora（单色）UI 重构的静态回归：
 * - 新壳层分组、12 页导航、主题切换入口与参考样式
 * - 首页/文件页新结构、单色设计令牌与浅/暗主题
 * - 截图脚本已改用新首页选择器
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('3.0 壳层：分组导航、12 页与主题切换', () => {
  const html = read('web/index.html');
  assert.match(html, /href="aurora\.css"/, '应加载 Aurora 样式');
  assert.match(html, /src="icons\.js"/, '应加载内联 SVG 图标库');
  assert.match(html, /id="themeBtn"/, '顶栏应有主题切换按钮');
  assert.match(html, /class="nav-label">工作台</, '工作台分组');
  assert.match(html, /class="nav-label">传输与媒体</, '传输与媒体分组');
  assert.match(html, /class="nav-label">整理与工具</, '整理与工具分组');
  assert.match(html, /class="nav-label">存储与系统</, '存储与系统分组');
  const views = [...html.matchAll(/data-view="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(views).size, 12, '3.0 首版应覆盖 12 个页面入口');
  for (const view of ['home', 'files', 'downloads', 'offline', 'playback', 'play302', 'organize', 'share', 'junk', 'recycle', 'sync', 'settings']) {
    assert.ok(views.includes(view), `缺少页面入口: ${view}`);
  }
  // 保留 2.5.2 的默认首页回归点（web-startup.test.js 也依赖）
  assert.match(html, /<button data-view="home" class="active">/);
  assert.match(html, /<button data-view="files">/);
});

test('3.0 前端：主题、页头与首页/文件页新结构', () => {
  const app = read('web/app.js');
  assert.match(app, /function applyTheme\(/);
  assert.match(app, /function toggleTheme\(/);
  assert.match(app, /localStorage\.setItem\('drive_theme'/);
  assert.match(app, /function renderPageHead\(/);
  assert.match(app, /class="hero"/);
  assert.match(app, /function fileVisual\(/);
  assert.match(app, /class="bulkbar"/);
  assert.match(app, /data-page-action="mkdir"/);
  assert.match(app, /renderHome\(\);[\s\S]{0,200}loadHomeExtras|loadHomeExtras\(\);/, '首页应后台加载队列/媒体数据');
  assert.match(app, /function pickDestFolder\(/, '移动/复制应使用可视化目标文件夹选择器');
  assert.match(app, /data-dest-enter=/, '目标选择器应可进入子文件夹');
  assert.match(app, /\/api\/organize\/dirs\?cid=/, '目标选择器应读取真实目录树');
  const moveCopyBlock = app.slice(app.indexOf('async function moveSelected'), app.indexOf('async function starSelected'));
  assert.ok(!moveCopyBlock.includes('目标文件夹 ID'), '移动/复制不应再让用户手填文件夹 ID');
  assert.ok(!moveCopyBlock.includes('askText('), '移动/复制不应再使用文本输入弹窗');
});

test('3.0 样式：Aurora 令牌、深浅主题与自绘勾选控件', () => {
  const css = read('web/aurora.css');
  assert.match(css, /--primary:/);
  assert.match(css, /--primary-2:/);
  assert.match(css, /\[data-theme="dark"\]\s*\{/);
  assert.match(css, /\.sidebar\s*\{/);
  assert.match(css, /\.hero\s*\{/);
  assert.match(css, /\.file-table\s*\{/);
  assert.match(css, /\.page-head\s*\{/);
  assert.match(css, /input\[type="checkbox"\], input\[type="radio"\]/, '应自绘 checkbox/radio，避免暗色原生白块');
  assert.match(css, /\.banner\.info\s*\{/, '保留概览加载提示样式（web-startup 回归）');
});

test('3.0.0 单色：灰阶令牌、同底色壳层与内联色清理', () => {
  const css = read('web/aurora.css');
  const app = read('web/app.js');
  assert.match(css, /3\.0\.0 Mono/, '应有 3.0.0 单色覆盖段');
  assert.match(css, /--bg: #F3F3F3;/, '浅色底应为中性灰');
  assert.match(css, /--primary: #1F1F1F;/, '浅色主色应为黑');
  assert.match(css, /--bg: #101010;/, '深色底应为中性深灰');
  assert.match(css, /--primary: #EDEDED;/, '深色主色应为白');
  assert.match(css, /--on-primary:/, '应有主色上的反色令牌');
  assert.match(css, /html, body, \.app, \.main \{ background: var\(--bg\) !important; \}/, '侧栏/顶栏/内容区应共用底色');
  assert.match(css, /\.sidebar::after \{ display: none !important; \}/, '应移除侧栏彩色光晕');
  assert.match(css, /\.file-table thead th, \.rb-table thead th/, '表头在暗色下应使用中性底色');
  assert.ok(!app.includes('#c0392b'), '前端不应残留旧错误红色内联样式');
  assert.ok(!app.includes('#49e2a4'), '首页状态点不应使用旧青绿色');
  assert.ok(!app.includes('#eef4ff'), '提示条不应使用旧蓝色内联样式');
});

test('3.0 截图工具：新首页选择器', () => {
  const capture = read('tools/screenshots/capture.js');
  assert.match(capture, /document\.querySelector\("\.hero"\)/, '首页截图等待 .hero，不再使用已删除的 .home-hero');
  assert.ok(!capture.includes('.home-hero'), '截图脚本不应残留旧首页选择器');
});

test('3.1.0：离线保存目录用选择器、上传支持本地与 NAS 两种来源', () => {
  const app = read('web/app.js');
  const css = read('web/aurora.css');
  assert.match(app, /function pickOfflineDir\(\)/, '离线下载应有目录选择器');
  assert.match(app, /offlineDirLabel/, '离线页应显示当前保存目录');
  assert.ok(!app.includes('id="offlineDir"'), '离线页不应再出现手填文件夹 ID 输入框');
  assert.match(app, /function offlineDest\(\)/, '离线目录应记住上次选择');
  assert.match(app, /function chooseUploadSource\(\)/, '上传前应让用户选择本地 / NAS 来源');
  assert.match(app, /function pickNasUploadFiles\(\)/, 'NAS 上传应优先系统文件选择器');
  assert.match(app, /function pickNasFilesLocal\(\)/, '应提供内置 NAS 文件浏览兜底');
  assert.match(app, /function uploadNasFiles\(paths\)/, 'NAS 上传应创建异步任务');
  assert.match(app, /\/api\/upload\/nas/, '应调用 NAS 上传任务接口');
  assert.match(app, /\/api\/nas\/files/, '应调用 NAS 文件浏览接口');
  assert.match(app, /allowCurrent/, '文件夹选择器应支持离线场景选择根/当前目录');
  assert.match(css, /\.upload-source-opt/, '应上传来源选项样式');
  assert.match(css, /\.of-dest\b/, '应有离线保存目录样式');
});
