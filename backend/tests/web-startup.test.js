'use strict';

// 启动体验回归：默认进入首页；概览（/api/overview）慢或被限流时，不能把整个壳子
// 卡在空白页。这里做静态约束，真实超时行为由 routes.test.js 覆盖。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const APP = fs.readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8');
const INDEX = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
const STYLE = fs.readFileSync(path.join(ROOT, 'web', 'style.css'), 'utf8');

test('默认页：HTML 默认高亮首页，而不是我的文件', () => {
  assert.match(INDEX, /<button data-view="home" class="active">/, '首页必须是默认 active 导航');
  assert.match(INDEX, /<button data-view="files">/, '我的文件不应默认 active');
  assert.doesNotMatch(INDEX, /<button data-view="files" class="active">/, '旧默认“我的文件”高亮必须去掉');
});

test('启动：先渲染首页/深链，不 await 概览接口', () => {
  assert.doesNotMatch(APP, /await\s+loadOverview\(\)/, 'boot 不能再等待 loadOverview 才继续渲染');
  const boot = APP.match(/async function boot\(\)\s*\{[\s\S]*?\n\s*\}\n\n\s*\/\*\* 版本号/);
  assert.ok(boot, '应能定位 boot() 函数体');
  const body = boot[0];
  assert.match(body, /bindShell\(\);[\s\S]*?if \(wanted && views\.includes\(wanted\)\)/, 'bindShell 后必须立刻进入页面路由');
  assert.match(
    body,
    /else\s*\{\s*state\.view = 'home';\s*render\(\);\s*loadOverview\(\);\s*startOverviewTimer\(\);\s*\}/,
    '默认路径必须先 state.view=home + render，再在后台 loadOverview',
  );
  assert.match(body, /if \(wanted !== 'home'\) loadOverview\(\);/, '?view= 深链也应在后台加载概览，不阻塞页面');
});

test('概览请求：有客户端超时，超时映射为 TIMEOUT；首页可展示加载/失败/降级状态', () => {
  assert.match(APP, /timeoutMs = Number\(opts\.timeoutMs\) \|\| 0/, 'api() 必须支持 timeoutMs');
  assert.match(APP, /new AbortController\(\)/, 'api() 必须用 AbortController 中止超时请求');
  assert.match(APP, /err\.name === 'AbortError'[\s\S]{0,700}?timeoutErr\.code = 'TIMEOUT'/, '超时必须映射为 TIMEOUT 错误');
  assert.match(APP, /api\('\/api\/overview',\s*\{\s*timeoutMs:\s*8000[^}]*\}\)/, '首页概览请求必须带客户端超时');
  assert.match(APP, /state\.overviewLoading = true/, 'loadOverview 应标记加载状态');
  assert.match(APP, /state\.overviewError = err && err\.timeout \? '加载超时' : '加载失败'/, 'loadOverview 应记录失败原因');
  assert.match(APP, /overviewLoading: false,\s*overviewError: ''/, 'state 应包含 overviewLoading/overviewError');
  assert.match(APP, /data\.degraded\.map/, 'renderHome 应能展示后端降级项');
  assert.match(APP, /正在加载概览数据… 文件浏览与其他页面不受影响。/, '加载态应明确提示不影响文件浏览');
  assert.match(STYLE, /\.banner\.info\s*\{/, '缺少概览加载态 banner.info 样式');
});

test('概览失败/降级：提供可点击的重试入口，点击后重新加载概览', () => {
  assert.match(APP, /id="overviewRetry"[^>]*>重试<\/button>/, '失败/降级 banner 应提供“重试”按钮');
  assert.match(APP, /el\.closest\('#overviewRetry'\)\)\s*\{\s*loadOverview\(\);\s*return;\s*\}/, '点击重试按钮应重新加载概览');
  assert.match(APP, /稍后会自动重试。<button[^>]*id="overviewRetry"/, '失败 banner 应保留自动重试提示并紧邻重试按钮');
});

test('概览定时器：只在已登录且处于首页时刷新，离开首页/登录页停止', () => {
  assert.match(APP, /if \(document\.hidden \|\| !state\.loggedIn \|\| state\.view !== 'home'\) return;/, '定时器回调只应在首页触发');
  assert.match(APP, /if \(view !== 'home'\) stopOverviewTimer\(\);/, '离开首页应停止概览定时器');
  assert.match(APP, /if \(view === 'home'\)\s*\{[\s\S]{0,220}?startOverviewTimer\(\);/, '回到首页应重新启动定时器');
  assert.match(APP, /function showLogin\(\)\s*\{\s*stopOverviewTimer\(\);/, '退出/登录失效时应停止概览定时器');
});
