const { makeRouter, createHandler } = require("./backend/lib/routes");
const http = require("node:http");
const path = require("node:path");
const ctx = {
  config: { version: "t", prefix: "", webDir: path.join(__dirname, "web"), limits: { downloadConcurrency: 2 } },
  store: { get: () => ({}), set: async () => {}, save: async () => {} },
  getApi: () => ({ cookie: { UID: "1" }, loggedIn: true, cookieHeader: "UID=1", limiter: { snapshot: () => ({ stats: {} }) }, cache: { size: 0 },
    async listDir(cid) { return { cid: String(cid), total: 1, offset: 0, files: [{ id: "x1", name: "cloud.mkv", isDir: false, pickCode: "p1" }] }; } }),
  getUploader: () => null,
  applyLimits: async () => ({}), applyIndexSettings: async () => ({}),
  hasCookie: () => true,
  index: { ready: true, status: () => ({}), isExpanded: (c) => ["0","1"].includes(String(c)), node: () => undefined,
    refreshDir: async () => true, childrenOf: () => [{ id: "7", name: "local.mkv", isDir: false, size: 5, updatedAt: 1 }],
    toFileView: (n) => ({ id: n.id, name: n.name, isDir: n.isDir }), pathOf: () => [{ id: "0", name: "全部文件" }] },
  login: {},
};
ctx.router = makeRouter(ctx);
const srv = http.createServer(createHandler(ctx));
srv.listen(0, "127.0.0.1", async () => {
  const port = srv.address().port;
  for (const p of ["/api/index/tree?cid=1", "/api/index/tree?cid=2"]) {
    const r = await new Promise((res) => http.get(`http://127.0.0.1:${port}${p}`, (x) => { let b=""; x.on("data",(c)=>b+=c); x.on("end",()=>res({s:x.statusCode,b})); }));
    console.log(p, r.s, r.b.slice(0, 300));
  }
  srv.close();
});

