'use strict';
// 端到端烟测：真起本地假 CDN，跑一遍 2 段下载，确认拼出的文件与源一致。
const http = require('node:http');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DownloadManager } = require('../backend/lib/downloads');

const body = Buffer.from('live-segment-'.repeat(4000));

const server = http.createServer((req, res) => {
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const start = m ? Number(m[1]) : 0;
  const end = m && m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
  const chunk = body.subarray(start, end + 1);
  const partial = Boolean(m);
  const headers = { 'Content-Length': String(chunk.length), 'Accept-Ranges': 'bytes' };
  if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${body.length}`;
  res.writeHead(partial ? 206 : 200, headers);
  res.end(chunk);
});

server.listen(0, '127.0.0.1', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'smoke-'));
  const url = `http://127.0.0.1:${server.address().port}/f.bin`;
  const manager = new DownloadManager({
    dir,
    getApi: () => ({ cookieHeader: '', downloadUrl: async () => ({ url }), getFileInfo: async () => [] }),
  });
  manager.setSegments(2);
  manager.setSegmentThreshold(1024);

  const task = await manager.add({ pickCode: 'x', name: 'f.bin', total: body.length });
  for (let i = 0; i < 400; i += 1) {
    const view = manager.get(task.id);
    if (view.status === 'done' || view.status === 'error') {
      const saved = await fsp.readFile(view.target);
      console.log(
        JSON.stringify({
          status: view.status,
          mode: view.mode,
          percent: view.percent,
          bytes: saved.length,
          equal: saved.equals(body),
        }),
      );
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  server.close();
});
