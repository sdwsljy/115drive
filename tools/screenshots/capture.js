'use strict';

// 用 Edge headless + CDP 给 web/ 拍 8 张 1920×1080 的应用内截图。
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = `http://127.0.0.1:${process.env.SHOT_PORT || 18086}`;
const OUT = path.resolve(__dirname, '..', '..', 'docs', 'screenshots', process.env.SHOT_DIR || '2.0.3');
const SHOT_ONLY = String(process.env.SHOT_ONLY || '');
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), '115shots-'));
const DEBUG_PORT = 9338;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(url, tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(url);
      if (res.ok) return res.json();
    } catch {
      // Edge 还没起来
    }
    await sleep(250);
  }
  throw new Error(`CDP not ready: ${url}`);
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}`));
      else entry.resolve(msg.result);
      return;
    }
    const list = listeners.get(msg.method);
    if (list) {
      listeners.delete(msg.method);
      for (const fn of list) fn(msg.params);
    }
  };
  ws.onerror = (err) => {
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject, method });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const once = (method) =>
    new Promise((resolve) => {
      const list = listeners.get(method) || [];
      list.push(resolve);
      listeners.set(method, list);
    });
  return { ws, send, once };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });

  const mock = spawn(process.execPath, [path.join(__dirname, 'mock-server.js')], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SHOT_PORT: String(process.env.SHOT_PORT || 18086) },
  });
  mock.stdout.on('data', (d) => process.stdout.write(`[mock] ${d}`));
  mock.stderr.on('data', (d) => process.stderr.write(`[mock] ${d}`));

  const edge = spawn(EDGE, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--window-size=1920,1080',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    'about:blank',
  ], { stdio: 'ignore' });

  const cleanup = () => {
    try { edge.kill(); } catch {}
    try { mock.kill(); } catch {}
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
  };

  try {
    const version = await fetchJson(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
    const targets = await fetchJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) || targets[0];
    if (!page) throw new Error('no page target');
    const cdp = connect(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      cdp.ws.onopen = resolve;
      cdp.ws.onerror = reject;
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false,
    });

    const evaluate = async (expression) => {
      const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      return res && res.result ? res.result.value : undefined;
    };

    const waitFor = async (expression, timeoutMs = 15000) => {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        if (await evaluate(expression).catch(() => false)) return true;
        await sleep(200);
      }
      throw new Error(`timeout waiting for: ${expression}`);
    };

    const shoot = async (name) => {
      const { data } = await cdp.send('Page.captureScreenshot', {
        format: 'png', fromSurface: true, captureBeyondViewport: false,
      });
      const file = path.join(OUT, name);
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      const size = fs.statSync(file).size;
      console.log(`${name}  ${size} bytes`);
    };

    const go = async (query, readyExpr, { beforeShot } = {}) => {
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url: `${BASE}/${query}` });
      await Promise.race([loaded, sleep(5000)]);
      await waitFor('document.readyState === "complete" && !document.querySelector("#app").hidden');
      if (readyExpr) await waitFor(readyExpr);
      await sleep(700);
      if (beforeShot) await beforeShot();
      await sleep(500);
      return shoot;
    };

    const shots = [
      ['01-home.png', '?view=home', 'document.querySelector(".home-hero")'],
      ['02-files.png', '?view=files', 'document.querySelectorAll(".file-table tbody tr").length > 8'],
      ['03-downloads.png', '?view=downloads', 'document.querySelectorAll(".file-table tbody tr").length >= 5'],
      ['04-sync.png', '?view=sync', 'document.querySelectorAll(".sync-table tbody tr").length >= 3'],
      ['05-playback.png', '?view=playback', 'document.querySelector(".strm-grid")'],
      ['07-offline.png', '?view=offline', 'document.querySelectorAll("#offlineList .card").length >= 8'],
    ];
    for (const [name, query, ready] of shots) {
      if (SHOT_ONLY && !name.includes(SHOT_ONLY)) continue;
      const run = await go(query, ready);
      await run(name);
    }
    if (process.env.SHOT_PLAY302 && (!SHOT_ONLY || '09-play302'.includes(SHOT_ONLY))) {
      const run = await go('?view=play302', 'document.querySelector(".mp-targets")', {
        beforeShot: async () => {
          await evaluate(`(() => {
            document.querySelector('.mp-targets').scrollIntoView({ block: 'end' });
            return true;
          })()`);
          await sleep(300);
        },
      });
      await run('09-play302.png');
    }
    // 2.4.0 影视整理：设置页 + 扫描预览页 + 历史页（SHOT_ONLY=10-organize 可只拍这三张）
    if (!SHOT_ONLY || SHOT_ONLY.includes('organize')) {
      if (!SHOT_ONLY || '10-organize-settings.png'.includes(SHOT_ONLY)) {
        const settingsRun = await go('?view=organize', 'document.querySelector("#orgTab .org-settings")');
        await settingsRun('10-organize-settings.png');
      }
      if (process.env.SHOT_ORG_EXTRA && (!SHOT_ONLY || '10-organize-tmdb.png'.includes(SHOT_ONLY))) {
        const tmdbRun = await go('?view=organize', 'document.querySelector("#orgTab .org-settings")', {
          beforeShot: async () => {
            await evaluate(`(() => {
              const el = document.querySelector('#orgTmdbKey');
              if (el) el.closest('section').scrollIntoView({ block: 'center' });
              return true;
            })()`);
            await sleep(300);
          },
        });
        await tmdbRun('10-organize-tmdb.png');
      }
      if (process.env.SHOT_ORG_EXTRA && (!SHOT_ONLY || '10-organize-target.png'.includes(SHOT_ONLY))) {
        const targetRun = await go('?view=organize', 'document.querySelector("#orgTargetBox")', {
          beforeShot: async () => {
            await evaluate(`(() => {
              const btn = document.querySelector('[data-org-action="pick-target"]');
              if (btn) btn.click();
              return true;
            })()`);
            await waitFor('document.querySelectorAll("#orgPickerBox .org-pick-row").length >= 2');
            await sleep(300);
          },
        });
        await targetRun('10-organize-target.png');
      }
      if (!SHOT_ONLY || '10-organize-preview.png'.includes(SHOT_ONLY)) {
        const previewRun = await go('?view=organize', 'document.querySelector("#orgTab .org-settings")', {
          beforeShot: async () => {
            await evaluate(`(() => {
              const btn = document.querySelector('[data-org-tab="preview"]');
              if (btn) btn.click();
              return true;
            })()`);
            await waitFor('document.querySelectorAll("#orgTab .org-items-table tbody tr").length >= 6');
            await evaluate(`(() => {
              window.scrollTo(0, 0);
              const content = document.querySelector('#content') || document.scrollingElement;
              if (content && content.scrollTo) content.scrollTo(0, 0);
              return true;
            })()`);
          },
        });
        await previewRun('10-organize-preview.png');
      }
      if (!SHOT_ONLY || '10-organize-history.png'.includes(SHOT_ONLY)) {
        const historyRun = await go('?view=organize', 'document.querySelector("#orgTab .org-settings")', {
          beforeShot: async () => {
            await evaluate(`(() => {
              const btn = document.querySelector('[data-org-tab="history"]');
              if (btn) btn.click();
              return true;
            })()`);
            await waitFor('document.querySelectorAll("#orgTab .org-history-row").length >= 2');
            await evaluate(`(() => {
              window.scrollTo(0, 0);
              const content = document.querySelector('#content') || document.scrollingElement;
              if (content && content.scrollTo) content.scrollTo(0, 0);
              return true;
            })()`);
          },
        });
        await historyRun('10-organize-history.png');
      }
    }
    // 2.5.0 回收站
    if (process.env.SHOT_RECYCLE && (!SHOT_ONLY || '11-recycle.png'.includes(SHOT_ONLY))) {
      const rbRun = await go('?view=recycle', 'document.querySelectorAll("#rbListWrap .rb-table tbody tr").length >= 4');
      await rbRun('11-recycle.png');
    }
    // 2.5.0 STRM 生成范围（文件夹选择）
    if (process.env.SHOT_FOLDER_STRM && (!SHOT_ONLY || '12-folder-strm.png'.includes(SHOT_ONLY))) {
      const scopeRun = await go('?view=playback', 'document.querySelector(".strm-scope-head")');
      await scopeRun('12-folder-strm.png');
    }
    if (SHOT_ONLY) {
      cdp.ws.close();
      return;
    }

    const shareRun = await go('?view=share', 'document.querySelector("#shareCode")', {
      beforeShot: async () => {
        await evaluate(`(() => {
          document.querySelector('#shareCode').value = 'kz9ft9';
          document.querySelector('#sharePassword').value = '8f2a';
          document.querySelector('#shareOpen').click();
          return true;
        })()`);
        await waitFor('document.querySelectorAll("#shareList .file-table tbody tr").length >= 4');
      },
    });
    await shareRun('06-share.png');

    const junkRun = await go('?view=junk', 'document.querySelector("#junkScan")', {
      beforeShot: async () => {
        await evaluate('document.querySelector("#junkScan").click(); true');
        await waitFor('document.querySelectorAll("#junkTable .file-table tbody tr").length >= 8');
      },
    });
    await junkRun('08-junk.png');

    cdp.ws.close();
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
