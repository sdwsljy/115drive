'use strict';

// 端口模式的安全边界：管理接口只走飞牛网关，TCP 默认只提供播放。
// 这里真的起一个 server.js 进程来验证，而不是只测路由函数。
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const SERVER = path.join(__dirname, '..', 'server.js');
const WEB_DIR = path.join(__dirname, '..', '..', 'web');
const TOKEN = 'tcp-test-token';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'drive-tcp-'));
}

function request(base, pathname, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(pathname, base), { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startServer(env, storePatch) {
  // 2.3.0：端口来自安装向导注入的 TRIM_SERVICE_PORT；测试也允许指定安装端口。
  const port = Number((env && env.TRIM_SERVICE_PORT) || 0) || 20100 + Math.floor(Math.random() * 800);
  const base = `http://127.0.0.1:${port}`;
  const dataDir = tmpDir();
  if (storePatch) {
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(storePatch, null, 2));
  }
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      WEB_DIR,
      PORT: String(port),
      TRIM_SERVICE_PORT: String(port),
      SOCKET_PATH: '',
      GATEWAY_PREFIX: '/app/115drive',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (c) => { logs += c; });
  child.stderr.on('data', (c) => { logs += c; });

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const res = await request(base, '/api/status', { headers: { Authorization: `Bearer ${TOKEN}` } });
      if (res.status === 200) return { child, base, logs: () => logs, dataDir };
    } catch {
      /* not up yet */
    }
    await sleep(120);
  }
  child.kill('SIGKILL');
  throw new Error(`server did not start: ${logs}`);
}

async function stopServer(ctx) {
  ctx.child.kill('SIGTERM');
  await Promise.race([once(ctx.child, 'exit'), sleep(3000)]);
  if (ctx.child.exitCode === null) ctx.child.kill('SIGKILL');
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
}

test('2.3.0 安装端口来自 TRIM_SERVICE_PORT，不是写死 8099', async () => {
  const installPort = 20900 + Math.floor(Math.random() * 400);
  const ctx = await startServer({ TRIM_SERVICE_PORT: String(installPort) });
  try {
    assert.equal(Number(new URL(ctx.base).port), installPort);
    const status = await request(ctx.base, '/api/status');
    assert.equal(status.status, 200);
    assert.ok(ctx.logs().includes(String(installPort)), `startup log should contain install port:\n${ctx.logs()}`);
  } finally {
    await stopServer(ctx);
  }
});

test('端口模式默认只提供播放：管理 API 在 TCP 上返回 403', async () => {
  const ctx = await startServer({ DRIVE_TCP_MODE: 'play' });
  try {
    const status = await request(ctx.base, '/api/status');
    assert.equal(status.status, 200);
    assert.equal(status.headers['referrer-policy'], 'no-referrer');

    // 播放路径是端口模式的唯一公开面：即使签名不对，也不能被端口闸门 403 TCP_PLAY_ONLY 挡掉。
    const play = await request(ctx.base, '/p/123?sig=00');
    let playCode = '';
    try {
      playCode = JSON.parse(play.body).code || '';
    } catch {
      playCode = '';
    }
    assert.notEqual(playCode, 'TCP_PLAY_ONLY');

    const limits = await request(ctx.base, '/api/limits');
    assert.equal(limits.status, 403);
    assert.equal(JSON.parse(limits.body).code, 'TCP_PLAY_ONLY');

    const write = await request(ctx.base, '/api/limits', { method: 'POST', headers: { 'content-type': 'application/json' } });
    assert.equal(write.status, 403);
    assert.equal(JSON.parse(write.body).code, 'TCP_PLAY_ONLY');
  } finally {
    await stopServer(ctx);
  }
});

test('端口模式 full：没有令牌返回 401，带令牌才能访问管理 API', async () => {
  const ctx = await startServer({ DRIVE_TCP_MODE: 'full', DRIVE_TCP_TOKEN: TOKEN });
  try {
    const denied = await request(ctx.base, '/api/limits');
    assert.equal(denied.status, 401);
    assert.equal(JSON.parse(denied.body).code, 'TCP_UNAUTHORIZED');

    const bearer = await request(ctx.base, '/api/limits', { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(bearer.status, 200);
    assert.ok(JSON.parse(bearer.body).limits);

    const query = await request(ctx.base, `/api/limits?token=${TOKEN}`);
    assert.equal(query.status, 200);
    assert.match(String(query.headers['set-cookie'] || ''), /drive_tcp_token=/);
  } finally {
    await stopServer(ctx);
  }
});

test('端口模式 + 媒体反代：非公开路径转发给上游，/p/ 仍由本应用处理', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`upstream:${req.url}`);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamBase = `http://127.0.0.1:${upstream.address().port}`;
  // 媒体反代设置走登录态接口，这里直接把设置写进 store，再启动进程，模拟用户已保存。
  const ctx = await startServer(
    { DRIVE_TCP_MODE: 'full', DRIVE_TCP_TOKEN: TOKEN },
    { mediaProxy: { enabled: true, type: 'emby', upstream: upstreamBase } },
  );
  try {
    const forwarded = await request(ctx.base, '/emby/web/index.html');
    assert.equal(forwarded.status, 200);
    assert.equal(forwarded.body, 'upstream:/emby/web/index.html');

    // 媒体反代开启后，/p/ 仍走本应用，不能被转发到 Emby。
    const play = await request(ctx.base, '/p/123?sig=00');
    assert.match(play.body, /播放地址无效|BAD_SIGNATURE/);
    assert.doesNotMatch(play.body, /upstream:/);
  } finally {
    await stopServer(ctx);
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('端口模式 + 媒体反代：强制复用安装端口，旧 extra port 被忽略', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`upstream:${req.url}`);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamBase = `http://127.0.0.1:${upstream.address().port}`;
  const ctx = await startServer(
    { DRIVE_TCP_MODE: 'play' },
    {
      mediaProxy: {
        // 2.3.0：配置里的端口字段已废弃；不管旧配置写什么，都必须复用主安装端口。
        emby: { enabled: true, upstream: upstreamBase, port: 6553 },
        fntv: { enabled: true, upstream: 'http://127.0.0.1:8005', port: 8098 },
      },
    },
  );
  try {
    const forwarded = await request(ctx.base, '/hello');
    assert.equal(forwarded.status, 200);
    assert.equal(forwarded.body, 'upstream:/hello');
    assert.match(ctx.logs(), /listening on http:\/\/0\.0\.0\.0:\d+/);
  } finally {
    await stopServer(ctx);
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('端口模式 full：token 连续失败会退避为 429', async () => {
  const ctx = await startServer({ DRIVE_TCP_MODE: 'full', DRIVE_TCP_TOKEN: TOKEN });
  try {
    for (let i = 0; i < 10; i += 1) {
      const denied = await request(ctx.base, '/api/limits');
      assert.equal(denied.status, 401);
    }
    const blocked = await request(ctx.base, '/api/limits');
    assert.equal(blocked.status, 429);
    assert.equal(JSON.parse(blocked.body).code, 'TCP_TOO_MANY_TRIES');
    // 退避期间即使带对令牌也不放行，避免爆破窗口内被绕过。
    const stillBlocked = await request(ctx.base, '/api/limits', { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(stillBlocked.status, 429);
  } finally {
    await stopServer(ctx);
  }
});
