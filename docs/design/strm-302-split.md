# STRM 与 302 拆分方案（设计稿）

## 1. 现在的问题

- 一个「STRM 媒体库」页同时管三件事：生成 `.strm`、选择播放方式（302/代理）、看播放统计。
- 用户选「只要 302」后，代码仍会在探测失败时降级到代理：
  - `backend/lib/routes.js:2037` 起，`mode=redirect` 也走 `probeRedirect()`；
  - 探测失败后 `useRedirect=false`，直接落到 `playStats.proxy += 1`；
  - 播放器 UA 换链失败时还会先退回服务端 UA 再代理（`routes.js:1952`）。
- 从用户视角，这就是“强制 302 被偷偷改成了代理”。
- 另外 `publicStrmSettings()` 把非 `redirect` 都归一成 `proxy`（`routes.js:1621`），`auto` 在设置回显里也会显示成代理。

## 2. 拆分原则

1. **STRM 页只负责“生成文件”**：输出目录、过滤规则、定时任务、生成进度。
2. **302 页只负责“怎么把 /p/<id> 变成 302”**：播放地址、失败策略、探测、缓存、统计。
3. **两页共享同一份 `strm.settings`**，不新增两套配置，避免迁移。
4. **严格 302 必须真正严格**：探测失败/UA 换链失败直接报错，不降级、不静默改代理。

## 3. 信息架构

侧边栏在「STRM 媒体库」下面新增一级入口：

```text
🎬 STRM 媒体库     生成 .strm 文件
▶️ 302 播放        换链、探测、302/代理策略
```

不采用“同一页两个 Tab”的原因：Tab 仍然把两件事放在一个页面里，状态和错误容易混；独立入口更符合“单独做一栏”，也方便以后单独给 302 做日志/测试。

## 4. 页面设计

### 4.1 STRM 媒体库（只生成）

- 顶部提示条：播放方式已拆到「302 播放」。
- 生成设置：
  - 输出目录
  - 播放地址（只读，显示“去 302 播放修改”）
  - 同时处理文件数
  - 最小体积
  - 视频扩展名
  - 排除词
  - 自动同步 + 增量/全量间隔
- 操作：保存设置、预览变更、增量生成、全量重建、更换密钥。
- 右侧状态：已生成、上次运行、下次增量/全量、进度、最近生成文件。
- **移除**：播放模式下拉框、播放方式统计、播放地址编辑。

### 4.2 302 播放（只播放）

- 顶部：当前策略标签（严格 302 / 自动回退 / 始终代理）。
- 302 策略卡：
  - 播放地址（可编辑，写入 STRM 的前缀）
  - 失败策略三选一：
    - 严格 302：探测失败直接 502，不降级
    - 自动回退代理：能 302 就 302，失败才代理
    - 始终代理：不 302
  - 匿名探测 CDN 直链（默认开）
  - 探测超时（默认 4000ms）
  - 换链缓存（默认 120s，按文件+UA）
  - 播放器 UA 不可用时是否允许服务端 UA 兜底（严格模式默认关）
- 播放链路图：STRM 文件 → GET /p/<id> → 校验 sig/exp → 换链 → 匿名探测 → 302/代理。
- 最近播放表：时间、文件、方式、结果（302/206/502）。
- 右侧状态：302 成功率、302 次数、代理次数、失败次数、最近错误、最近一次、服务信息。
- 测试：输入文件 ID，按当前策略换链+探测，只显示结果不写统计。

## 5. 播放语义（关键）

| 策略 | mode | 302 探测失败 | 播放器 UA 换链失败 | 服务端 UA 兜底 |
|---|---|---|---|---|
| 严格 302 | `redirect` | **502，不代理** | **502，不换 UA** | 禁止 |
| 自动回退 | `auto` | 代理 | 服务端 UA 换链后代理 | 允许 |
| 始终代理 | `proxy` | 不探测，直接代理 | 服务端 UA 换链 | 允许 |

严格模式失败响应建议：

```http
HTTP/1.1 502 Bad Gateway
Content-Type: text/plain; charset=utf-8
Cache-Control: no-store
X-115Drive-Play-Mode: redirect
```

正文写明：`严格 302 失败：CDN 直链不可匿名访问（HTTP 403），未降级代理。可切换到“自动回退代理”或检查播放器 UA。`

302 成功响应增加 `X-115Drive-Play-Mode: redirect`，方便日志/排障；保留 `Content-Length: 0`、`Cache-Control: no-store`。

## 6. 后端改动

1. `playStrm` 增加严格判断：
   - `mode === 'redirect'` 时，不允许 `usedServerFallback`；
   - `probe` 失败直接 502，`playStats.error += 1`，记录 `lastError`；
   - 不再执行 `playStats.proxy += 1` 分支。
2. `publicStrmSettings()` 保留 `auto`，修正当前把 `auto` 显示成 `proxy` 的问题。
3. 统计区分：
   - `redirect`、`proxy`、`fallback`（仅 auto）、`error`、`retry`、`lastMode/lastError/lastAt`。
   - 严格模式失败计入 `error`，不增加 `fallback`。
4. 设置接口保持 `POST /api/strm/settings`，两页都提交完整设置对象；不新增接口、不迁移旧数据。
5. 播放地址仍在 `strm.settings.baseUrl`，修改后沿用现有“自动重写已生成 STRM”的逻辑。

## 7. 兼容与迁移

- 旧配置 `mode=auto/redirect/proxy` 原样保留，不需要重建 STRM。
- 旧的 `redirect` 用户升级后行为会变严格：以前失败会代理，之后会 502；需要在 changelog/升级说明里写明。
- 旧的 `proxy` 用户行为不变。
- `auto` 仍是默认，适合大多数播放器。

## 8. 验收

- 选严格 302，CDN 探测 403 时返回 502，日志无“改用代理”，统计 `fallback` 不增加。
- 选自动回退，探测 403 时正常代理，统计 `fallback +1`。
- 选始终代理，不发起 302 探测，直接代理。
- 两页分别保存互不覆盖；改播放地址仍会触发 STRM 重写。
- 284+ 测试全过；新增严格 302 不降级、auto 降级、public settings 保留 auto 的用例。

## 9. 预览

- 302 播放：`docs/design/preview-302.png`
- STRM 媒体库：`docs/design/preview-strm.png`
- HTML 源稿：`docs/design/preview-302.html`、`docs/design/preview-strm.html`

预览只是设计稿，尚未改产品代码。
