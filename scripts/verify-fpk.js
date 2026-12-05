'use strict';

/**
 * Verify the built fpk: list members, extract it the way fnOS would and run the
 * packaged server, checking the gateway prefix routing.
 *
 * fnOS runs the app over a unix socket; Windows has no AF_UNIX in Node, so this
 * script starts the packaged server on a TCP port with the same GATEWAY_PREFIX
 * (which exercises the same prefix/static/api code paths).
 *
 *   node scripts/verify-fpk.js [path/to/file.fpk]
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');

/** 默认取 dist 下最新的 fpk：版本号一变就不用改脚本。 */
function latestFpk() {
  const dir = path.join(ROOT, 'dist');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.fpk'));
  } catch {
    return path.join(dir, '115drive_0.1.0_all.fpk');
  }
  if (!names.length) return path.join(dir, '115drive_0.1.0_all.fpk');
  names.sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs);
  return path.join(dir, names[0]);
}

const FPK = process.argv[2] || latestFpk();
const TITLE = /115\s*\u7f51\u76d8/u; // "115 网盘"

function parseTar(buf) {
  const entries = [];
  let off = 0;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const name = prefix ? `${prefix}/${rawName}` : rawName;
    const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8) || 0;
    const type = String.fromCharCode(header[156] || 0x30);
    const body = buf.subarray(off + 512, off + 512 + size);
    entries.push({ name, size, type, body });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function extract(entries, dir) {
  for (const entry of entries) {
    const dest = path.join(dir, entry.name);
    if (entry.type === '5' || entry.name.endsWith('/')) {
      fs.mkdirSync(dest, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, entry.body);
  }
}

const VERIFY_TOKEN = 'fpk-verify-token';

function request(base, pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      new URL(pathname, base),
      { method, headers: { Authorization: `Bearer ${VERIFY_TOKEN}`, ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!fs.existsSync(FPK)) throw new Error(`fpk not found: ${FPK}`);
  const buf = fs.readFileSync(FPK);
  const members = parseTar(zlib.gunzipSync(buf));
  console.log(`fpk ${path.basename(FPK)} (${buf.length} bytes), ${members.length} members:`);
  for (const m of members) console.log(`  ${m.type === '5' ? 'dir ' : 'file'} ${String(m.size).padStart(8)}  ${m.name}`);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fpk-verify-'));
  const target = path.join(work, 'target');
  const pkgVar = path.join(work, 'var');
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(pkgVar, { recursive: true });

  const appTgz = members.find((m) => m.name === 'app.tgz');
  if (!appTgz) throw new Error('app.tgz missing from package');
  extract(parseTar(zlib.gunzipSync(appTgz.body)), target);

  const manifest = members.find((m) => m.name === 'manifest').body.toString('utf8');
  const checksum = (/^checksum\s*=\s*(.+)$/m.exec(manifest) || [])[1];
  const actual = crypto.createHash('md5').update(appTgz.body).digest('hex');
  console.log(`checksum: manifest=${checksum} app.tgz=${actual} ${checksum === actual ? 'OK' : 'MISMATCH'}`);
  if (checksum !== actual) throw new Error('manifest checksum does not match app.tgz');

  for (const required of ['server/server.js', 'web/index.html', 'ui/config']) {
    if (!fs.existsSync(path.join(target, required))) throw new Error(`missing in package: ${required}`);
  }
  console.log(`app.tgz contents: ${fs.readdirSync(target).sort().join(', ')}`);

  const port = 19000 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(target, 'server', 'server.js')], {
    env: {
      ...process.env,
      DATA_DIR: path.join(pkgVar, 'data'),
      WEB_DIR: path.join(target, 'web'),
      PORT: String(port),
      GATEWAY_PREFIX: '/app/115drive',
      DRIVE_TCP_MODE: 'full',
      DRIVE_TCP_TOKEN: VERIFY_TOKEN,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (c) => { logs += c; });
  child.stderr.on('data', (c) => { logs += c; });

  async function waitForPort(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await request(base, '/api/status');
        if (res.status === 200) return;
      } catch {
        /* not up yet */
      }
      await sleep(150);
    }
    throw new Error(`server did not answer within ${timeoutMs}ms`);
  }

  try {
    await waitForPort();
    const checks = [
      ['GET', '/', 200, (r) => TITLE.test(r.body.toString('utf8'))],
      ['GET', '/api/status', 200, (r) => JSON.parse(r.body.toString('utf8')).loggedIn === false],
      ['GET', '/style.css', 200, () => true],
      ['GET', '/app/115drive', 302, (r) => String(r.headers.location || '').endsWith('/app/115drive/')],
      ['GET', '/app/115drive/', 200, (r) => TITLE.test(r.body.toString('utf8'))],
      ['GET', '/app/115drive/api/status', 200, () => true],
      ['GET', '/app/115drive/api/limits', 200, (r) => JSON.parse(r.body.toString('utf8')).limits.concurrency >= 1],
      ['GET', '/app/115drive/style.css', 200, () => true],
      // 系统目录选择器的 SDK 必须能从静态目录取到，否则前端只能退回内置浏览。
      ['GET', '/app/115drive/vendor/trim-web-app.js', 200, (r) => /TrimApp/.test(r.body.toString('utf8'))],
    ];
    let failed = 0;
    for (const [method, pathname, expected, validate] of checks) {
      const res = await request(base, pathname, { method });
      const ok = res.status === expected && validate(res);
      if (!ok) failed++;
      console.log(`  ${ok ? 'PASS' : 'FAIL'} ${method} ${pathname} -> ${res.status}`);
    }
    if (failed) throw new Error(`${failed} check(s) failed`);
    console.log('all package checks passed');
  } finally {
    child.kill('SIGTERM');
    await sleep(300);
    fs.rmSync(work, { recursive: true, force: true });
    if (logs.trim()) console.log('--- server log ---\n' + logs.trim());
  }
}

main().catch((err) => {
  console.error('verify failed:', err.message);
  process.exit(1);
});
