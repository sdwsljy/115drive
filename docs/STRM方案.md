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

**最终实现是 C 的加强版**：默认 `auto`，用**播放器自己的 UA** 换链并探测，能匿名取才 302，否则代理；302 失败不盲跳，代理遇到 403 还会重新换链重试一次。

## 2. 播放端点设计（2.3.0 实际实现）

```
GET/HEAD  http://<本机IP>:<安装端口>/p/<fileId>?sig=<hmac>&exp=<到期秒>&v=2
```

2.3.0 起播放地址必须是「本机 IP + 安装端口」的绝对地址，端口**显式写出、不能省略**；应用内不再允许填写完整 URL、旧端口或反代路径。端口来自安装向导 `wizard_port`（`TRIM_SERVICE_PORT`），默认 8099，范围 1024–65535。

- `sig = HMAC-SHA256(secret, 'strm:' + fileId + ':' + exp)` 前 32 位 hex；`exp` 按 90 天窗口取整到窗口末尾，抓不到 strm 的人无法伪造，旧链接最多 90 天后自然失效。设置页「更换密钥」会让所有链接立即失效，需要重建。
- 校验：`exp` 缺失/非法/已过期，或 `sig` 不匹配 → 403 `BAD_SIGNATURE`；不再接受 1.6.3 的 `v=1` 旧签名。
- 换链必须**用播放器请求的 User-Agent**：115 CDN 的直链签名绑定取链 UA（`f=1`），拿服务端 UA 换链再 302 给播放器会 403。`auto` 模式播放器 UA 换链失败时可退回服务端 UA，但只能走代理；`redirect` 严格模式不允许这次回退。
- 行为：
  1. `resolvePlayLink(fileId, ua)` 换链；结果按「文件 + UA」缓存（默认 120 秒，可在 302 页改）并单飞；失败结果短缓存 30 秒，避免坏文件反复打 115。
  2. `auto`：播放器 UA 换链成功后，用同一 UA 对直链做一次匿名 HEAD/Range 探测（默认 4 秒），能匿名取才 `302 Location: <原始直链>`；探测失败回退代理，服务端 UA 兜底可关。
  3. `redirect`（严格 302）：播放器没带 UA、播放器 UA 换链失败、探测失败，任一情况直接 502，不降级代理；只有换链成功且探测通过才 302。
  4. `proxy`：始终走代理，不 302。
  5. `proxyStream`：带 `Cookie`（登录 + CDN Cookie）和换链 UA，透传 `Range` / `If-Range` / `If-None-Match`，回 206 与 `Content-Range`，并透出 `accept-ranges: bytes`。上游 403/410 时清缓存、强制重新换链、再代理一次（最多一次）。
- HEAD 探活：即使严格 302 也不要求播放器 UA；换链失败返回空 200（带 `Accept-Ranges`），避免 Emby/飞牛影音把探活失败当成文件不可播。
- 并发：`strmSlots = Semaphore(config.strm.concurrency)`（1–8，默认 3），超过排队。
- 统计：`playStats` 暴露 302 / 代理 / 降级 / 重试 / 失败 / 最近模式与错误，在「302 播放」页状态卡展示；媒体反代的 `mediaPlayStats` 单独统计 302 / 回退 / 失败 / 最近一次，并给出 `targets.emby`，页面每 3 秒自动刷新。
- 可调项：`DRIVE_PLAY_PROBE_TIMEOUT_MS`、`DRIVE_PLAY_PROXY_TIMEOUT_MS`、`DRIVE_PLAY_SKIP_PROBE`、`DRIVE_PLAY_HEAD_302`（见 README）。

### 2.1 媒体服务器反代（2.3.0 Emby / Jellyfin）

`.strm` 里的 `/p/` 地址可能由 Emby / Jellyfin 的**媒体服务进程**请求，而不是播放器，这个进程不一定带播放器 UA；因此严格 302 在这种链路上会 502。媒体服务器反代把 302 提前到“播放器 → 媒体服务器”这一层：

```
播放器 → NAS:<安装端口>（本应用反代） → 上游 Emby / Jellyfin
                 ↓ 命中 stream 请求
        用播放器的 UA 换 115 直链 → 302
```

- 2.3.0 起产品只暴露 Emby / Jellyfin 一个目标：`config.mediaProxy.emby = {enabled,upstream}`，监听端口**强制等于安装端口**，应用内不能修改。旧单目标 `{enabled,type,upstream,port}` 自动迁移到 `emby`，旧 `port` 被忽略；`fntv` 字段仅为旧配置兼容，页面不提供，升级启动和保存时都会忽略。
- Emby：拦截 `/videos/<id>/(stream|original)`，从 query/header 取 `api_key`、`MediaSourceId`、播放器 UA；查上游 `/emby/Items?Fields=Path,MediaSources`，从 `MediaSource.Path` 识别本地 `.strm`、我们的 `/p/<fileId>`、115 `/d/<pickcode>`，换链后 302。
- Emby PlaybackInfo 改写（2.1.2）：缓冲 `POST/GET /Items/<id>/PlaybackInfo` 的 JSON（gzip/br/deflate 解码，上限 2MB），对 strm 源设置 `SupportsDirectPlay=true`、`SupportsDirectStream=true`、`SupportsTranscoding=false`，删除 `TranscodingUrl` 等转码字段；`DirectStreamUrl` 改为 `/Videos/<id>/stream?MediaSourceId=…&Static=true&api_key=…`，**`Path` 保持 Emby 原来的值不动**（可能是本地 `.strm` 路径，也可能是 Emby 解析后的播放 URL）。如果改 `Path`，Emby 服务端会拿它自己 fetch，产生没有播放器 UA/token 的请求。改写时缓存原始 Path 与客户端 UA；stream 的 token 支持 `X-Emby-Token`、`X-MediaBrowser-Token`、`Authorization`、`X-Emby-Authorization`、`api_key`，丢 token/UA 时用缓存兜底。解析失败/超过上限时原样转发。
- 飞牛影音不由本应用反代：客户端直接请求 `.strm` 里的 `/p/` URL，自己跟随 302 并保留播放器 UA。若飞牛影音服务端代请求导致 403，需要另做独立端口反代，不能和 Emby 共用入口。
- 通用转发：流式请求/响应、Range/If-*、X-Forwarded-*、WebSocket `upgrade` 隧道、60 秒上游超时。
- 任何失败（查不到 Path、没有 UA、换链失败、上游异常）都回退原样转发，不返回 5xx；不启用时安装端口行为不变。
- 复用安装端口，不新增额外 `service_port`；`/p/`、`/api/status`、`/api/about` 仍由本应用处理，其余路径转发给上游。管理界面仍只走飞牛应用入口。
- 限制：上游支持 http/https；需要 `DRIVE_TCP_MODE` 不是 `off`。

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
- 内容：**一行** `http://<本机IP>:<安装端口>/p/<fileId>?sig=<签名>&exp=<到期秒>&v=2`；IP 取自设置（只允许本机局域网 IP），端口固定取安装端口并显式写出，**不能省略、不能依赖播放器默认端口**；旧配置的完整 URL 只提取 IP，旧端口/路径丢弃；
- 写盘：先写 `<file>.tmp` 再 `rename`（原子），已存在且内容一致则**不写**（避免 Emby 反复扫库）。

### 3.4 增量与清理

- 增量：与索引的 `updatedAt` 比较（记录在 `strm/state.json`：`{fileId: {path, mtime, size}}`），只处理新增/变化；
- 清理：索引里已不存在的文件 → 删除对应 strm（`dryRun` 模式先列出），删空目录；
- 全量重建：手动按钮；
- 安装端口变化：`applyStrmSettings` 比较旧 `installPort` / 旧 baseUrl 端口与当前 `TRIM_SERVICE_PORT`，变化时写 `migration.required`；启动 8 秒后若未在跑，自动执行一次全量重建（端口没变但地址变则增量），成功后清除迁移标记，失败下次启动重试；页面展示迁移提示；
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

## 5. UI（侧边栏「STRM 媒体库」+「302 播放」两页）

- **STRM 媒体库**：只负责生成文件
  - 输出目录（用飞牛自带的目录选择器）
  - 过滤：扩展名、最小体积、排除关键词、包含目录
  - 播放地址只读，提示去「302 播放」页修改
  - 按钮：预览（dry-run）、开始、停止、全量重建、重新生成密钥
  - 进度：`已生成 / 新增 / 删除 / 跳过`，当前文件
- **302 播放**：只负责播放链路
  - 播放地址、失败策略（严格 302 / 自动回退代理 / 始终代理）
  - 匿名探测开关、探测超时、换链缓存、服务端 UA 兜底
  - 状态：成功率、302/代理/降级/重试/失败、最近一次与最近错误、服务信息
  - 严格模式失败直接 502，不降级；自动模式才回退代理
  - 底部「媒体服务器 302 反代（Emby / Jellyfin）」：启用开关、上游地址、播放器应填地址（`http://本机IP:<安装端口>`）与 302/回退次数；端口固定安装端口，不提供监听端口输入；飞牛影音客户端直连，不提供反代选项
- 播放地址只输入本机 IP，页面预览和生成的 STRM 都显示完整 `:安装端口`；安装端口变化时显示迁移提示并自动重建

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
| 115 直链 403（Cookie/UA 绑定） | 用播放器 UA 换链；302 前匿名探测；`auto` 探测/代理 403 回退代理并重试一次；`redirect` 严格模式直接 502 暴露问题；媒体服务器代请求没有 UA 时启用媒体反代 |
| 媒体反代把外部请求转给媒体服务器 | 仅启用时转发；管理 API 不经过安装端口；失败回退原样转发；WebSocket 独立隧道 |
| NAS 带宽/CPU 被打满 | 播放并发默认 3、可降到 1；统计里能看到代理字节数 |
| 大量小文件拖慢 SMB | 分批写入、稳定 mtime、避免重写；单目录文件数过多时提示用户分区 |
| Emby 反复扫库 | 内容不变不重写；变更集中在增量末尾一次性落盘 |
| 签名泄露 | 内网限制 + 密钥轮换按钮 + 可选 IP 白名单 |
| 路径非法字符/超长 | 生成前统一清洗、截断（保留扩展名） |
| 索引与盘上不一致 | 以索引为准生成，清理只删"自己写过"的 strm（状态文件里有记录） |

## 8. 测试计划

- 单测：签名生成/校验、路径清洗、过滤规则、增量判定（内容一致不写）、清理 dry-run、`state.json` 往返、超长路径；2.3.0 增加安装端口 8100 时 `normalizeBase`/STRM 必须显式带 `:8100`、旧 URL 端口路径丢弃、`basePortOf` 迁移判断。
- 打包：`packaging.test.js` 断言 `service_port = ${wizard_port}`、`checkport = true`、`os_min_version = 1.2.1200`，并校验 `wizard/install`、`wizard/upgrade` 的 `wizard_port` 默认 8099、数字与 1024–65535 规则；`cmd/main` 不再回退 8099。
- 集成：本地假 CDN（复用 `downloads.test.js` 的 `fakeCdn`）+ 假 api，验证 `/p/:id` 的 302/代理/Range/403；`mediaproxy.test.js` 用假 Emby 上游验证 302、回退、PlaybackInfo 改写和播放器 UA；`server-tcp.test.js` 验证安装端口转发、`/p/` 不被转发、媒体反代强制复用安装端口、旧 extra port 被忽略。
- 真机：安装向导选自定义端口（例如 18115）→ 确认 STRM 内容是 `:18115` → Emby 添加媒体库 → 扫库 → 播放 → 拖进度 → 断点续播；启用媒体反代后再验证一遍 302 是否生效。

## 9. 需要你确认的三件事

1. **输出目录**：建议 `<某个共享目录>/媒体库/strm`（Emby 指向这里），你希望放哪个路径？
2. **播放模式**：默认「代理」（最稳，吃 NAS 带宽）还是「302 优先」（省带宽，可能 403）？
3. **要不要 NFO**：默认不生成（交给 Emby/tMM 刮削）；如果你希望顺带生成 `tvshow.nfo` / 剧集 nfo，我加进 M4。
