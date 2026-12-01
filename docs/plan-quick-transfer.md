# 快速转存（秒传式跨账号转存）方案

> 目标：把「主账号限速 → 转存到辅助账号」的链路，从现在的「建分享 → receive → 轮询认领」
> 改成 CloudDrive2 那种「读源文件哈希 → 目标账号秒传 → 直接拿到 pickCode」。
> 基线版本：1.1.4。本文件只是方案，代码未改。

## 1. CloudDrive2 是怎么做的

CloudDrive2 官方说明（features 页「Fast cross-cloud copying」）：

- 靠各家网盘**自带的秒传（instant transfer / hash 去重）**：客户端把文件哈希给服务端，
  服务端发现池子里已有同样的内容，就**一个字节都不收**，直接建一条指向已有内容的新文件记录。
- 关键点：**CloudDrive2 能直接从源云盘读出文件哈希**，所以当目标端用同一套哈希算法时，
  连本地算哈希都省了，复制是真正的瞬时；数据从不落到 CloudDrive2 所在磁盘上。
- 跨云矩阵里 **115 → 115 是支持的**（115 → 阿里云盘、115 → 123 也支持）。
- 没命中时退化成「云到云流式直传」；这对我们没有意义（我们要的就是同云跨账号），
  所以未命中就回退到现有的分享转存。

也就是说，CD2 的做法本质是：

```
源云盘文件 ──(读哈希)──▶ 目标账号 initupload(sha1, size, name, 目标目录)
                              │
                    命中(status=2) ──▶ 直接拿到 pickCode / 新文件记录
                              │
                    未命中(status=1/7) ──▶ 走保守路径（分享转存）
```

## 2. 我们现在的做法与差距

现在 `backend/lib/transfer.js` 的流水线是：

1. 主账号 `share/send` 建分享（**两次分享之间必须隔 30 秒**）
2. 辅助账号 `share/receive` 收下到 `115drive转存/<时间戳-批次>/`
3. **115 不返回新文件 id**，只能每 1.5 秒轮询目标目录、按「名字 + 大小」认领（最长 90 秒）
4. 用认领到的 pickCode 建下载任务
5. 下完删副本 + `share/updateshare` 取消分享

痛点（都是这两周真踩到的）：

| 问题 | 后果 |
| --- | --- |
| 分享有 30 秒间隔 | 一个批次至少要 30 秒，多批次排队 |
| receive 不返回 id，只能轮询认领 | 慢（1.5s × N，最坏 90s），且可能认领失败 |
| 115 会拒绝「疑似违规」内容建分享 | 这类文件完全转存不了 |
| 分享有次数配额、有风控 | 大批量转存容易被掐 |
| 认领靠名字匹配（同名会变 `xxx (1).ext`） | 偶发认错 / 认不出 |

## 3. 可行性：这套东西我们的代码里已经有一半了

### 3.1 initupload 秒传（已有）

`backend/lib/upload.js:131` 的 `initUpload({ fileName, fileSize, fileId, dirId, ... })` 就是 115 v4.0 的
秒传入口：

- `fileId` 传的就是**内容 SHA1**，`target = U_1_<目标目录 id>`
- 签名：`sig = signature(userId, userKey, fileId, target)`、`token = uploadToken(...)`、
  请求体用 ECDH（`k_ec`）加密
- 返回 `status`：
  - `2` = **秒传命中**，响应里直接有 `pickcode`，文件记录已经建在 `target` 目录里（不用再提交）
  - `1` = 未命中，需要走 OSS 真上传
  - `7` = `sign_check`，要求提供本地文件的区间 SHA1（我们拿不到 → 当「未命中」）
- 现在 `uploadFile()` 的写法是「先对本地文件算 sha1 → initUpload」，所以 **status 2 那条分支
  已经是生产可用的**（重复上传同一个文件走的就是它），只是没人从「别的账号的文件」触发过。

### 3.2 源文件的 SHA1（已有，且大多零成本）

- **本地索引里就存着**：`backend/lib/index.js:10` 的节点结构是
  `[id, pid, name, isDir, size, sha1, updatedAt]`，`:48` 写 `sha1: isDir ? '' : String(file.sha1 || '')`。
  也就是说，凡是走索引扫出来的文件，**转存时 0 次 115 API 就能拿到 sha1**。
- 索引里没有的（刚上传、刚转存、索引深度没覆盖到）→ `Api115.getFileInfo(fileId)`
  = `GET https://webapi.115.com/files/get_info?file_id=<id>`，返回 `data[].sha1`，带 15 秒缓存；
  它只接受单个 id，所以要逐个查（并发 1–2 + 失败跳过）。
- Go 参考实现印证：`.ref/115driver-main/pkg/driver/response.go:287` 的 `GetFileInfoResponse`
  有 `Files []*FileInfo`，`file.go:22` 注释「SHA1 hash of file content」。

### 3.3 每个账号一个 Uploader（要小改）

`Uploader`（`backend/lib/upload.js:89`）是按 `api` 实例绑定的，`getUploadInfo()` 用
`proapi.115.com/app/uploadinfo` 换 `userid/userkey` 并按 UID 缓存（注释写着「换账号后 userkey
必须重新拉，否则签名全错」）。所以只要**给每个辅助账号建一个 Uploader 实例**（按 accountId 缓存）即可。

## 4. 新流程（rapid 模式）

```
任务要下载（新建或运行中被判限速）
  │
  ├─ accounts.route() 选辅助账号（沿用现有策略：auto/manual/wait/off）
  │
  ├─ 取元数据：sha1 / size / name        ← 索引优先，getFileInfo 兜底
  │
  ├─ 辅助账号 ensureDir(115drive转存/<时间戳>-<批次>)   ← 每个批次 1 次
  │
  ├─ 辅助账号 rapidAdd({ name, size, sha1, dirId })
  │     ├─ status 2  ──▶ { ok:true, pickCode }        ← 单文件 1 次请求，<1s
  │     └─ status 1/7 ─▶ { ok:false, reason }        ← 回退分享链路
  │
  ├─ ok  → downloads.add({ accountId, pickCode, ... })（或 migrate 已存在任务）
  │        下载完按策略删副本
  └─ 未命中 → 走现有 transfer.js 的分享流水线 → 再失败回主账号慢速
```

数据模型上：批次加 `mode: 'rapid' | 'share'`，每个文件记录 `claimedBy: 'hash' | 'share'`，
UI 和日志都能看出走的是哪条路。批次目录仍然保留（便于「下载完删副本」和失败清理）。

## 5. 代码改造清单

| 文件 | 改动 | 规模 |
| --- | --- | --- |
| `backend/lib/upload.js` | 新增 `rapidAdd({ fileName, fileSize, sha1, dirId })`：不读本地盘，只做一次 `initUpload`（每次新建 `Ec115Cipher`）；`status 2` → `{ok:true,pickCode}`；`1/7/其他` → `{ok:false,reason:'not_deduped'}`；失败重试 2 次（指数退避） | ~50 行 |
| `backend/lib/transfer.js` | 批次加 `mode`；`step()` 先走 rapid，未命中再走现有 share 流程；新增 `rapidBatch()`；`snapshot()` 暴露 `mode`/命中统计 | ~120 行 |
| `backend/server.js` | `getUploader(accountId)` 按账号缓存（主账号沿用现有实例）；`ctx` 暴露给 transfer | ~20 行 |
| `backend/lib/routes.js` | 不改接口（`POST /api/accounts/transfer` 已有）；`GET /api/accounts` 快照里带 `mode` 统计 | ~5 行 |
| `web/app.js` | 批次与任务显示「秒传 / 分享」小标；多账号卡片显示今日转存命中数 | ~30 行 |
| 测试 | `upload`：status 2/1/7 三条；`transfer`：rapid 命中不建分享、未命中自动回退、回退后仍失败则回主账号；`accounts` 不变 | ~120 行 |

## 6. 风险与对策

| 风险 | 说明 | 对策 |
| --- | --- | --- |
| 秒传未命中 | 115 池子里没有这个内容（极罕见：文件本来就在主账号的 115 上） | 自动回退分享链路，再回退主账号慢速 |
| `status 7` sign_check | 需要本地文件区间 SHA1 | 直接当未命中；后续可选「用主账号 Range 下那一小段（通常 128KB）算 SHA1 再重试」 |
| initupload 风控 | 短时间内大量 init | 串行 + 每文件间隔 300ms，失败退避；断点重试 2 次即放弃换分享 |
| `getFileInfo` 限频 | 单 id 查询 | 索引优先（0 次）；未命中才查，并发 1–2，失败跳过 |
| 老任务没有 `fileId` | 1.1.0 之前的任务没存 file_id | 提示「重新添加一次下载再转存」（分享链路同样做不到） |
| 同名冲突 | 115 会自动加 ` (1)` | 无影响：我们直接用 pickCode 下载 |
| 容量 | 秒传同样占用辅助账号空间 | 沿用「下载完删副本」策略 |

## 7. 里程碑（估算 2 天，按你的节奏可拆）

- **M0 验证探针（0.5 天）**：`tools/probe-rapid.js` —— 输入主账号 Cookie、辅助账号 Cookie、一个
  主账号文件 id，输出：sha1 是否取到 → `initupload` 返回 status → 命中时能否用辅助账号换链播放/下载。
  **先证明 115 对跨账号秒传真的放行**，再动主体代码。跑完自动删辅助账号里的测试副本。
- **M1 `rapidAdd`（0.5 天）**：`upload.js` 新方法 + 单测（假 initupload 返回 2/1/7）。
- **M2 转存快速通道（0.5 天）**：`transfer.js` rapid 优先 + 回退 + 单测（命中不建分享、未命中回退、
  回退失败回主账号）；`server.js` 按账号 Uploader。
- **M3 收口（0.5 天）**：UI 标识、README、`bump 1.1.5`、打包、`verify-fpk`、真机走一遍。

验收标准：同一个文件（主账号已在盘上）转存到辅助账号后——API 调用 ≤ 2 次、耗时 < 2 秒、
辅助账号里出现同名文件、能用辅助账号下载、下载完副本被删、批次状态显示「秒传」。

## 8. 收益

| 指标 | 现在的分享转存 | 秒传转存 |
| --- | --- | --- |
| 单文件 API 次数 | ≥3（send / receive / 轮询 1..N） | **1**（initupload） |
| 单批次最短耗时 | ≥30 秒（分享间隔） | **<1 秒/文件** |
| 100 个文件 | ≥25–50 分钟 | **约 1–2 分钟**（串行 300ms 间隔） |
| 违规内容 | 直接失败 | 不受影响（不依赖分享） |
| 分享配额/风控 | 消耗 | **不消耗** |

## 9. 需要你确认的三件事

1. **转存目录**：继续用独立的 `115drive转存/<时间戳>-<批次>`（推荐，便于清理、看得出是哪次转存），
   还是镜像原路径（`/电影/2024/xxx.mkv`）？镜像更像「真·复制」，但清理时要逐目录判断。
2. **是否保留分享回退**：建议保留（秒传没命中时兜底），代价是 `transfer.js` 里两条路并存。
3. **M0 探针**：需要你的主账号 + 一个辅助账号 Cookie 在 NAS 上跑一次（脚本只读 + 建 1 条记录，
   跑完删掉）；如果你不想给，我也可以把它做成应用里的一个「测试转存链路」按钮，你自己点。
