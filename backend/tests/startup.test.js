/**
 * 启动回归测试：真机上报「应用无法启动」，日志里是
 *   TypeError: Cannot read properties of undefined (reading 'dir') at allowedStrmRoots
 * 触发条件是 config.json 里已经存了 strmSettings.dir（用户配过 STRM 输出目录）。
 *
 * 这里真的把 server.js 拉起来，断言：
 *   1. 存了合法 strmSettings.dir 也能启动；
 *   2. 存了一堆坏配置（越界目录、非法深度、坏缓存目录）也不会把进程拖死。
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const SERVER = path.join(__dirname, '..', 'server.js');

async function freePort() {
  for (let i = 0; i < 40; i += 1) {
    const port = 20000 + Math.floor(Math.random() * 9000);
    const ok = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
    });
    if (ok) return port;
  }
  throw new Error('找不到空闲端口');
}

async function waitFor(url, child, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`server exited early with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(url);
      if (res.ok) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server did not become ready: ${lastErr && lastErr.message}`);
}

async function withServer(config, fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), '115drive-boot-'));
  const dataDir = path.join(dir, 'data');
  await fsp.mkdir(dataDir, { recursive: true });
  if (config) {
    await fsp.writeFile(path.join(dataDir, 'config.json'), JSON.stringify(config), 'utf8');
  }
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), TRIM_SERVICE_PORT: String(port), SOCKET_PATH: '', GATEWAY_PREFIX: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (b) => { output += b.toString(); });
  child.stderr.on('data', (b) => { output += b.toString(); });

  try {
    const res = await waitFor(`http://127.0.0.1:${port}/api/status`, child);
    const body = await res.json();
    await fn({ body, port, output: () => output });
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
    if (child.exitCode === null) child.kill('SIGKILL');
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

test('启动：已保存合法 STRM 目录时也能起来（历史崩溃点）', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), '115drive-strm-'));
  try {
    await withServer(
      {
        strmSettings: { dir: path.join(dir, 'strm-out'), mode: 'redirect' },
        downloadSettings: { dir: path.join(dir, 'dl'), concurrency: 3 },
      },
      async ({ body }) => {
        assert.equal(body.loggedIn, false);
        assert.ok(body.version, '应返回版本号');
      },
    );
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('启动：坏配置不会阻塞启动（越界目录 / 非法深度 / 坏缓存目录）', async () => {
  await withServer(
    {
      strmSettings: { dir: '/definitely/not/allowed/strm' },
      downloadSettings: { dir: '/definitely/not/allowed/dl', cacheDir: 'Z:\\nope', concurrency: 99 },
      index: { maxDepth: 'abc', enabled: 'yes', hours: -5, time: '99:99' },
      limits: { concurrency: 999, minIntervalMs: -1, maxPerMinute: 1 },
    },
    async ({ body, output }) => {
      assert.equal(body.loggedIn, false);
      assert.ok(body.version);
      // 允许降级，但不能崩
      assert.match(output(), /115drive/);
      assert.doesNotMatch(output(), /fatal: TypeError/);
    },
  );
});
