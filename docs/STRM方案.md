# STRM 生成方案

> 目标：把 115 网盘里的影视文件"变成" NAS 上的一个小 `.strm` 文本文件，Emby / Jellyfin / Infuse 扫这个目录就能播放，NAS 上不存实体视频。
>
> 现状：已有本地索引（`backend/lib/index.js`）、换链（`api115.downloadUrl`）、代理流（`proxyStream`，支持 Range/206）、NAS 下载队列（`downloads.js`）、定时调度（`schedule.js`）。STRM 是这些能力的组合应用。

## 1. 同类怎么做（决定架构的关键证据）

QMediaSync（`.ref/qmediasync/`）并不是把 115 直链写进 strm，而是：

- `cache_memory.go:80-86` `GetPickCode()` → `helpers.MakeOpenListUrl(openlistBaseUrl, sign, fileId)` —— **strm 内容是一个指向 OpenList（alist）的稳定 URL**，带签名和 fileId；
- `sync.go:166-184`：115/百度网盘同步路径必须配置「STRM 直连地址」（`StrmBaseUrl`）；
- `cache_memory.go:115-121`：视频文件名 `xxx.mkv` → `xxx.strm`，非视频（nfo、图片、字幕等）按需下载实体文件。

也就是说：**播放链路交给一个"能自己续期的中转服务"**，strm 里只放稳定 URL。直链写死必然过期（115 直链带时效），这是死路。

我们有两条路可以当这个中转：

| 方案 | 做法 | 优点 | 缺点 |
| --- | --- | --- | --- |
| **A. 302 跳转** | strm 里放 `http://nas:端口/app/115drive/p/<fileId>?sig=…`，访问时 302 到新鲜直链 | NAS 几乎零带宽 | 115 CDN 会校验**签发时的 Cookie + UA**，Emby/Infuse 跟随 302 后不带这些 → 大概率 403 |
| **B. 代理流** | 同上 URL，但不 302，由 NAS 拉 CDN 再转发给客户端 | 一定可播，支持 Range/拖动 | NAS 出带宽翻倍（CDN→NAS→客户端），4K 原盘对 NAS 网络/CPU 有压力 |
| **C. 混合** | 默认 B，若某条直链允许匿名访问则自动 302（A） | 能省就省 | 需要探测与缓存判定 |

**推荐 C**：默认代理，302 作为优化开关（`strm.mode = proxy | redirect`，默认 `proxy`）。

## 2. 播放端点设计

```
GET/HEAD  /app/115drive/p/<fileId>?sig=<hmac>&v=1
```

- `sig = HMAC-SHA256(secret, fileId + ':' + v)`，只签 fileId（**不设过期**）：strm 是长期文件，设过期就要定期批量重写；安全性靠「内网 + 可选密钥轮换」——设置页提供「重新生成密钥」按钮，点了必须重建 strm。
- 校验：`sig` 不匹配 → 403；`fileId` 不在索引里 → 404。
- 行为：
  1. `api.downloadUrl(pickCode)` 拿新鲜直链（已有 120s 缓存 + 走风控限流）；
  2. `mode=redirect` 或探测到直链匿名可访问 → `302 Location: <直链>`；
  3. 否则走 `proxyStream`：带上 `Cookie`（登录 + CDN Cookie）和签发时的 UA，透传 `Range`，回 206 与 `Content-Range`，并透出 `accept-ranges: bytes`（Emby 靠这个判断能不能拖进度条）。
- 并发：新增 `strmSlots = Semaphore(3)`（可配 1–8），超过就排队——避免一屋子人同时拉 4K 把 NAS 打满。
- 统计：命中数、代理字节数、302 次数、403 次数，在设置页展示。

## 3. 生成器

### 3.1 输入

来自本地索引（不重新请求 115）：`index.collectFiles({ cids })`，带 `pathOf()` 得到的可读路径。

### 3.2 过滤规则（可配）

| 规则 | 默认 |
| --- | --- |
| 扩展名白名单 | `mkv mp4 avi ts m2ts mov wmv flv webm mpg mpeg iso rmvb` |
| 最小体积 | 100 MB（过滤预告片/花絮；可设 0 关闭） |
| 排除关键词（文件名） | `sample`、`trailer`、`预告`、`花絮` |
| 包含目录 | 可选（默认整个索引） |
| 跳过已存在的非 strm 文件 | 是（不覆盖用户真实文件） |

### 3.3 输出

- 目录镜像网盘结构：`<输出目录>/<网盘路径>/<文件名>.strm`；
- 文件名清洗：替换 `\ / : * ? " < > |` 与控制字符（SMB/Windows 客户端兼容），超长截断（保留扩展名）；
- 内容：**一行** `http://<host>:<port>/app/115drive/p/<fileId>?sig=…&v=1`，`host` 取自设置（默认按请求的 `Host` 头生成，也允许填固定域名/IP，便于反向代理）；
- 写盘：先写 `<file>.tmp` 再 `rename`（原子），已存在且内容一致则**不写**（避免 Emby 反复扫库）。

### 3.4 增量与清理

- 增量：与索引的 `updatedAt` 比较（记录在 `strm/state.json`：`{fileId: {path, mtime, size}}`），只处理新增/变化；
- 清理：索引里已不存在的文件 → 删除对应 strm（`dryRun` 模式先列出），删空目录；
- 全量重建：手动按钮；
- 限速：本地写盘为主，不需要 115 请求；但 `pathOf()` 对每个文件要算路径，10 万级文件用批量预计算（按目录缓存路径前缀）。

### 3.5 触发

- 手动：设置页「开始生成 / 停止 / 全量重建」；
- 定时：复用 `schedule.js`（默认每天 04:00，可改每隔 N 小时）；
- 跟随索引：索引扫描完成后自动跑一次增量（可关）。

## 4. 数据与接口

- 状态文件：`<dataDir>/strm/state.json`（`{version, updatedAt, entries: {fileId: [relPath, mtime, size]}}`）；10 万条约 8–12 MB，可接受；超过 30 万条再考虑 SQLite。
- API：
  - `GET /api/strm` → 配置 + 统计（已生成 / 新增 / 删除 / 跳过 / 失败、上次运行时间、是否在跑）
  - `POST /api/strm/scan`（`{dryRun}`）→ 开始增量；`POST /api/strm/cancel`
  - `POST /api/strm/rebuild` → 清状态重生成
  - `POST /api/strm/settings` → 输出目录、过滤规则、mode、并发、host、密钥轮换
  - `GET /api/strm/preview` → 前 N 条「将生成/将删除」列表（UI 用）
- 权限：输出目录必须在 `TRIM_DATA_SHARE_PATHS` / 已授权目录内（复用 `confine()`），否则 403。

## 5. UI（设置页新增「STRM 媒体库」卡片）

- 输出目录（用飞牛自带的目录选择器，已有 `pickUserDir`）
- 过滤：扩展名、最小体积、排除关键词、包含目录
- 播放模式：代理 / 302 / 自动
- 播放并发与 host
- 按钮：预览（dry-run）、开始、停止、全量重建、重新生成密钥
- 进度：`已生成 / 新增 / 删除 / 跳过`，当前文件

## 6. 里程碑

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| **M1** 播放端点 | `/p/:fileId` + `sig` 校验 + 代理 Range + 302 开关 + 并发闸 + 统计 | 浏览器直接打开 URL 能播；`Range` 请求回 206；错误 sig 回 403 |
| **M2** 生成器 | 过滤 + 命名 + 原子写 + 增量 + 清理 + 状态文件 + `dryRun` | 10,000 条索引生成 < 60s；重复执行 0 写入；删除文件后 strm 同步删除 |
| **M3** 接入 UI/调度 | 设置卡片、预览、进度、定时、索引联动、密钥轮换 | 设置改完立即生效；定时到点自动跑；密钥轮换后旧 strm 403 |
| **M4** 媒体库实测 | Emby / Jellyfin 实测清单、NFO 可选生成 | Emby 扫库识别、播放、拖进度、字幕外挂正常 |

## 7. 风险与对策

| 风险 | 对策 |
| --- | --- |
| 115 直链 403（Cookie/UA 绑定） | 默认代理模式；302 仅作可选优化 |
| NAS 带宽/CPU 被打满 | 播放并发默认 3、可降到 1；统计里能看到代理字节数 |
| 大量小文件拖慢 SMB | 分批写入、稳定 mtime、避免重写；单目录文件数过多时提示用户分区 |
| Emby 反复扫库 | 内容不变不重写；变更集中在增量末尾一次性落盘 |
| 签名泄露 | 内网限制 + 密钥轮换按钮 + 可选 IP 白名单 |
| 路径非法字符/超长 | 生成前统一清洗、截断（保留扩展名） |
| 索引与盘上不一致 | 以索引为准生成，清理只删"自己写过"的 strm（状态文件里有记录） |

## 8. 测试计划

- 单测：签名生成/校验、路径清洗、过滤规则、增量判定（内容一致不写）、清理 dry-run、`state.json` 往返、超长路径。
- 集成：本地假 CDN（复用 `downloads.test.js` 的 `fakeCdn`）+ 假 api，验证 `/p/:id` 的 302/代理/Range/403。
- 真机：Emby 添加媒体库 → 扫库 → 播放 → 拖进度 → 断点续播。

## 9. 需要你确认的三件事

1. **输出目录**：建议 `<某个共享目录>/媒体库/strm`（Emby 指向这里），你希望放哪个路径？
2. **播放模式**：默认「代理」（最稳，吃 NAS 带宽）还是「302 优先」（省带宽，可能 403）？
3. **要不要 NFO**：默认不生成（交给 Emby/tMM 刮削）；如果你希望顺带生成 `tvshow.nfo` / 剧集 nfo，我加进 M4。
