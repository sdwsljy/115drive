# 回收站与按文件夹 STRM 方案（2.5.0 草案，2.5.3 实现说明）

- 日期：2026-12-26
- 状态：**2.5.0 草案已合并进 2.5.1，2.5.3 完成范围行为统一与安全/稳定性修复**（2026-12-26）：回收站完整实现；STRM 仅新增「生成范围」选择（全部已索引视频 / 指定文件夹），未实现本文档中的「一次性快捷任务」和 STRM 引擎改造部分。**最终行为：移出范围的旧 `.strm` 会按当前范围清理删除，没有 `cleanupOutside` 开关，也不保留范围外条目。** 预览图保留为最初方案稿，实际界面以 2.5.3 为准。
- 目标版本：**2.5.3**
- 关联界面预览：
  - [preview-recycle.html](./preview-recycle.html) / [preview-recycle.png](./preview-recycle.png)：回收站页
  - [preview-recycle-key.html](./preview-recycle-key.html) / [preview-recycle-key.png](./preview-recycle-key.png)：彻底删除的安全密钥弹窗
  - [preview-folder-strm.html](./preview-folder-strm.html) / [preview-folder-strm.png](./preview-folder-strm.png)：STRM 生成范围
  - [preview-folder-strm-quick.html](./preview-folder-strm-quick.html) / [preview-folder-strm-quick.png](./preview-folder-strm-quick.png)：文件夹行「STRM」快捷生成

---

## 0. 结论摘要

本次新增两个能力：

1. **115 回收站**
   - 新增「回收站」页面，读取 115 网盘回收站，支持还原、彻底删除、清空、分批加载与本地搜索/筛选。
   - 彻底删除和清空需要 115 安全密钥；应用只把密钥随当次请求转交 115，**不保存、不写日志**。
   - 还原后自动刷新对应目录的本地索引；垃圾清理页增加「去回收站」入口。

2. **按文件夹生成 STRM**
   - STRM 新增持久「生成范围」：全部已索引视频 / 指定文件夹（多选）。
   - **移出范围的旧 STRM 会按当前范围清理删除**；保存范围本身不删文件，预览/增量/重建执行时才按新范围清理，没有 `cleanupOutside` 开关。
   - 文件夹范围的保存、预览、生成、重建都会先校验范围；范围未展开、失效或索引扫描中时中止，不误删已有 `.strm`。
   - 修复一个现有隐患：所选文件夹全部不在索引时，`collectFiles` 不能退化成「全部文件」。

两个功能都只操作现有 115 网盘能力与本地 STRM 文件，不引入新依赖、不新增监听端口、不改变现有安装端口与 302 逻辑。

---

## 1. 需求

用户原始要求：

> 准备添加功能，回收站功能，以及单独对选择某个文件夹进行 STRM, 先出方案！

拆解为：

### 1.1 回收站

- 能看到 115 回收站里已删除的文件/文件夹。
- 能把误删条目还原到原目录。
- 能彻底删除选中条目，或清空回收站。
- 支持批量选择、加载更多、按名称搜索、按类型筛选。
- 安全密钥的输入、错误提示、未设置/忘记密钥的引导要完整。
- 回收站数据量大时不能一次拉全量；操作失败要能看懂。

### 1.2 按文件夹 STRM

- 可以只对网盘里的某个/某些文件夹生成 STRM，而不是只能对全部已索引视频生成。
- 可以从文件列表的文件夹行直接发起「只为这个文件夹生成」。
- 修改范围、预览、执行的结果要清楚；范围失效/未展开时不能误删已有 STRM；移出范围的旧 STRM 按当前范围清理。
- 不破坏现有 STRM 的地址格式、密钥、302 播放、自动同步和手动重建。

### 1.3 非目标

- 不做 115 网页端的完整回收站替代（不管理 115 账号安全设置本身）。
- 不实现「回收站自动清空」「到期前提醒」等定时任务；仅在列表估算 30 天保留时间，实际以 115 为准。
- 不改变 115 回收站的保留策略、不绕过 115 的 VIP/空间限制。
- 不把回收站条目缓存到本地数据库；列表以 115 实时数据为准。
- 不改变 STRM 的播放策略（严格 302/自动回退/始终代理）和媒体反代端口。

---

## 2. 现状与差距

### 2.1 回收站现状

- 应用现在只有「垃圾清理」：`POST /api/junk/delete` 调用 `api.remove(fileIds)`。
- 115 的 `rb/delete` 本身就是「移入回收站」，不是永久删除；当前垃圾清理提示「移入 115 回收站」是对的，但应用里看不到回收站，也不能还原。
- `api115.js` 目前只有目录/文件/上传/下载相关方法和 `remove()`；没有回收站列表、还原、彻底删除、清空、安全密钥状态的方法。
- 回收站不是普通目录，不能走本地索引树；必须直接请求 115 回收站接口，并按 115 的 `rb_pass`/安全密钥规则处理。

### 2.2 STRM 现状

- `backend/lib/strm.js` 的 `plan()` 现在把所有“不在本次 want 里的已跟踪条目”都算作 `removed`。如果直接把 `cids` 暴露成范围，只选一个文件夹会把其它文件夹已生成的 STRM 全部删掉。
- `collectFiles({cids})` 有一个必须修的边界：当 `cids` 非空、但全部不在本地索引时，当前会退化成「全部文件」。对一个“只处理选中文件夹”的功能，这是危险行为。
- `DEFAULT_STRM_SETTINGS` 已有 `cids: []`，但：
  - `publicStrmSettings()` 不返回 `cids`；
  - `POST /api/strm/settings` 不接收 `cids`；
  - UI 没有「生成范围」；
  - `adoptExisting()`、`reset()`、全量重建都按“全部”处理。
- 现有预览/扫描接口不接受范围参数；一次只能按保存的设置扫描全部。
- 文件列表的文件夹行只有下载操作，没有「为这个文件夹生成 STRM」的快捷入口。

### 2.3 现有可复用的东西

- 全局 115 请求限流器（`RateLimiter`）与 `api.call()`，回收站与 STRM 请求都走它，不需要新增独立流控。
- 文件夹选择弹窗（`pickJunkFolder` / `pickSyncCloud`）的目录树、面包屑、选择逻辑。
- `web/index.html` 的侧栏导航、`gotoView`/`refreshView` 的视图切换、`loadStrm` 的轮询。
- STRM 的 `contentKey`（baseUrl + secret）变更检测，已经能在 base/密钥变化时标记重写；本次只需把重写范围扩展到范围外条目。
- 现有 `.file-table`、`.card`、`.banner`、`.tag`、`.modal`、`.dirlist`、`.org-*` 等样式。

---

## 3. 回收站方案

### 3.1 入口与导航

- 侧栏在「垃圾清理」下方新增「回收站」，图标使用垃圾桶/回收样式，位于影视整理之后或垃圾清理之后（建议顺序：首页、我的文件、离线下载、下载任务、STRM 媒体库、302 播放、影视整理、分享链接、垃圾清理、**回收站**、目录同步、设置）。
- 垃圾清理页顶部增加「去回收站」按钮，文案说明「垃圾清理只是移入回收站，可在回收站还原或彻底删除」。
- 新增视图 `recycle`：
  - `refreshView()` 在 `state.view === 'recycle'` 时调用 `loadRecycle()`；
  - `render()` 分发到 `renderRecycle()`；
  - 离开页面时清理选择状态和轮询，不保留后台定时器。

### 3.2 页面结构

沿用现有应用的卡片式布局，从上到下：

1. **页头**
   - 标题「回收站」，说明「115 网盘回收站：还原误删文件，或彻底删除 / 清空。115 通常保留约 30 天。」
   - 右侧按钮：`刷新`、`清空回收站`（危险按钮，红色/描边）。
2. **安全提示条**
   - 左侧：「还原不需要安全密钥；彻底删除 / 清空需要 115 安全密钥，密钥只在本次操作中提交，不会保存。」
   - 右侧：安全密钥状态标签（`无需密钥` / `已设置安全密钥` / `未设置安全密钥` / `状态未知`），点击可查看说明/去 115 设置。
3. **统计卡（4 个）**
   - `回收站条目`：115 返回的 `count`，副标题「已加载 24 / 共 37」。
   - `文件 / 文件夹`：已加载范围内的数量，例「21 文件 · 3 文件夹」。
   - `已加载占用`：已加载条目的文件大小合计；文件夹为 `—`（115 不返回文件夹大小），副标题「仅统计已加载文件」。
   - `最早保留至`：已加载条目中 `dtime + 30 天` 最早的一项，副标题「按 30 天估算，以 115 为准」。
4. **工具栏**
   - 搜索框：按名称在**已加载**条目中过滤（提示「搜索已加载条目」；未加载的条目需继续加载）。
   - 类型筛选：全部 / 文件 / 文件夹。
   - 批量区：「全选已加载」「取消选择」；已选数量与合计大小；`还原选中（N）`、`彻底删除选中（N）`（红色危险按钮）。
5. **列表**
   - 列：复选框、名称（文件夹/文件图标 + 名称）、大小（文件显示大小，文件夹 `—`）、删除时间、原目录（优先显示 `parentName`，否则 `cid`）、预计保留至（`dtime + 30 天`）、状态（正常 / 还原中）、操作（还原 / 彻底删除）。
   - 已删除的行保持显示；还原中（`status === -1`）行禁用操作，并显示「还原中…」。
   - 点击名称可展开/打开详情？第一版不做详情弹窗；名称过长省略并 `title` 显示完整名称。
   - 操作结果：
     - 还原成功：从当前选择中移除，行内显示「已还原」短暂状态，刷新列表/统计；同时刷新对应目录索引。
     - 彻底删除成功：从列表移除，统计更新。
     - 失败：保留选择，行内/顶部显示失败原因；可重试。
6. **分页/加载**
   - 列表底部：`已加载 24 / 37`，`加载更多`（每次 50 条，直到 115 返回空/达到上限），`加载全部`（最多 2000 条，分页循环，带进度）。
   - 加载更多失败保留已加载内容，显示重试。
7. **空/错误状态**
   - 回收站为空：图标 + 「回收站是空的」+ 说明；不显示批量按钮。
   - 未登录/115 会话失效：沿用现有「请先登录」提示。
   - 115 请求失败：显示错误横幅 + 重试；不把错误伪装成空列表。

### 3.3 安全密钥流程

原则：

- **不保存**：密钥只存在页面输入框变量/请求体中，不写 localStorage、不写 config、不写日志；服务端也不缓存。
- **只在需要时问**：以 115 `security_key_status` 的 `is_new` / `is_set` 为准；`rb_pass` 只是辅助，不能单独用 `rb_pass=0` 判为未开启（2.5.1 修复）。
- **先确认内容，再输密钥**：彻底删除弹窗先展示将永久删除的条目与不可恢复警告，再显示密钥输入框。

状态机（服务端 `/api/recycle/security` 统一算好，前端按状态渲染）：

| 状态 | 条件 | 弹窗行为 |
| --- | --- | --- |
| `not_required` | `is_new = 0` 且 `is_set = 0` 且 `rb_pass = 0`（完全未开启） | 只显示确认，不显示密钥输入；提交时使用 115 默认密钥 `000000` |
| `ready` | `is_new = 1`（新版安全密钥已开启，即使 `rb_pass = 0` / `is_set = 0`） | 显示 6 位数字输入框；提交带 `password` |
| `needs_reset` | `is_new = 0` 且（`is_set = 1` 或 `rb_pass = 1`） | 显示说明与重置链接；不调用 clean |
| `unknown` | 安全状态接口失败/字段缺失 | 仍允许尝试输入密钥；显示设置/重置链接；失败后按 115 返回提示 |

> 说明：2.5.1 起不再产生 `needs_setup` 状态（前端保留兼容分支）；旧逻辑以 `rb_pass=0` 直接判 `not_required`，会误报已开启新密钥的账号，已废弃。

115 安全密钥相关链接：

- 首次设置：`https://115.com/?nav=safe&child=user&mode=my_set&type=superpwd`
- 重置：`https://115.com/?nav=safe&mode=my_set&open=forgot_superpwd`

弹窗细节：

- 标题：`彻底删除 2 项` / `清空回收站`。
- 列出前 5 项名称，其余显示「另有 N 项」；显示不可恢复警告。
- 6 位密钥输入：`type=password`、`inputmode=numeric`、`maxlength=6`、`autocomplete=off`；只允许数字。
- 未满 6 位不能提交；错误后清空输入并聚焦；不自动关闭弹窗。
- 清空回收站与彻底删除一样只展示警告 + 密钥；**不再要求输入确认文字**，点击确认按钮即可（2.5.1）。
- 提交中按钮禁用并显示「正在彻底删除…」；防止重复提交。
- 关闭弹窗（取消/遮罩/Esc）时清空输入框与错误；不影响已加载列表。
- 无需密钥（`not_required`）时，彻底删除仍需确认点击，但不弹密钥输入。
- 失败处理：
  - 115 返回密码错误/密钥缺失：`needKey` 标为 true，弹窗内提示「安全密钥不正确或未提供，请重试」；保留弹窗与已选项。
  - 115 返回空间/VIP 等其他错误：直接展示 115 的 message（做敏感信息清理），不重试。
  - 如果服务端返回 `needs_setup`/`needs_reset`，显示对应链接。

### 3.4 后端接口

全部挂现有登录守卫（未登录返回 `needLogin`），不新增认证方式。

#### `GET /api/recycle/list`

查询参数：

| 参数 | 说明 | 默认 |
| --- | --- | --- |
| `offset` | 已加载偏移，0–2000 | 0 |
| `limit` | 本次拉取数量，1–115 | 50 |

响应：

```json
{
  "ok": true,
  "total": 37,
  "offset": 0,
  "limit": 50,
  "hasMore": true,
  "rbPass": 1,
  "items": [
    {
      "id": "123456",
      "name": "流浪地球.2019.2160p.mkv",
      "type": "file",
      "size": 19964887040,
      "deletedAt": 1766742500,
      "expireAt": 1769334500,
      "cid": "998877",
      "parentName": "/电影/科幻",
      "status": "normal"
    }
  ]
}
```

- `type`：`file` | `folder`（由 115 的 `"1"`/`"2"` 归一化）。
- `status`：`normal` | `restoring`（`"0"`/`"-1"`）。
- `deletedAt`/`expireAt`：秒级 Unix 时间；`expireAt = deletedAt + 30 天`，仅展示估算，前端显示为本地时间；无 `dtime` 时为 `null`。
- `parentName` 优先取 115 返回的 `parent_name`；缺失时回退 `cid` 或 `—`。
- 115 的 `data` 缺失/空：返回 `items: []`、`total: 0`，不报错。
- 列表接口**不接收** `keyword`/`type`：搜索与类型筛选在已加载数据上做，保证「加载更多」语义简单、不会在后端扫全量。

#### `GET /api/recycle/security`

查询参数：`refresh=1` 强制重新读 115（默认可短缓存，如 60 秒；密钥提交失败后可传 refresh）。

响应：

```json
{
  "ok": true,
  "rbPass": 1,
  "state": "ready",
  "isNew": false,
  "isSet": true,
  "links": {
    "setup": "https://115.com/?nav=safe&child=user&mode=my_set&type=superpwd",
    "reset": "https://115.com/?nav=safe&mode=my_set&open=forgot_superpwd"
  }
}
```

- 先读回收站列表（`limit=1`）拿 `rb_pass`，**无论 `rb_pass` 是 0 还是 1 都查 `security_key_status`**。
- 判定：
  - `is_new = 1` → `ready`（新版密钥已开启；`rb_pass=0` 也不能判未开启）；
  - `is_new = 0` 且（`is_set = 1` 或 `rb_pass = 1`）→ `needs_reset`；
  - `is_new = 0` 且 `is_set = 0` 且 `rb_pass = 0` → `not_required`；
  - 状态接口失败/字段异常 → `unknown`（列表仍可用，删除时再试）。
- 兼容 115 把布尔返回成 `0/1` 或字符串的情况；统一转成布尔后再判断。

#### `POST /api/recycle/restore`

请求：

```json
{ "items": [{ "id": "123456", "cid": "998877" }] }
```

- 校验：`items` 1–200 项（页面按 100 条分批提交）；`id` 为非空数字字符串；`cid` 可选。
- 调用 115 `/rb/revert`（`rid[i]`，不需要密码），按每批 20 个提交，走全局限流。
- 还原后，对已知 `cid` 去重后尝试刷新本地索引：`index.refreshDir(cid)`；`cid` 为根/缺失/刷新失败记录到 `refreshPending`，不阻塞还原结果。
- 响应（200，允许部分失败）：

```json
{
  "ok": true,
  "restored": ["123456"],
  "failed": [{ "id": "123457", "message": "空间不足", "code": 300001 }],
  "refreshPending": ["998877"]
}
```

- `300001` 映射为「115 空间不足，无法还原」；`4500032` 映射为「需要 115 VIP 才能还原」；其余用 115 message。
- 不得因为某批失败就丢掉已完成的结果；前端按 `restored` 从列表移除。

#### `POST /api/recycle/clean`

请求：

```json
{ "items": [{ "id": "123456" }], "password": "123456", "confirm": true }
```

- 校验：`confirm === true`；`items` 1–200 项（页面按 100 条分批提交）；`password` 若提供必须 6 位数字（字符串），不写日志。
- 未带密码时先刷新安全密钥状态（绕过 60s 缓存）：
  - `not_required`（完全未开启）→ 使用 115 默认密钥 `000000`；
  - `ready` / `needs_reset` / `unknown` / 状态读取失败 → `400 { error:'需要安全密钥', code:'NEED_KEY', needKey:true }`；
  - 只有确认完全未开启才自动用 `000000`；已开启密钥的账号绝不静默使用默认密钥。
- 调用 115 `/rb/clean`（`rid[i]` + `password`），按每批 20 个提交；115 对一批返回单个 `state`，所以一批要么整批成功、要么整批失败。
- 响应：

```json
{
  "ok": true,
  "cleaned": ["123456"],
  "failed": [
    { "ids": ["123457"], "message": "安全密钥错误", "code": 990001, "needKey": true }
  ]
}
```

- 如果 115 错误信息包含密码/密钥/安全码关键词，统一映射 `needKey:true`，不把密码回显到 message。
- 清理成功后不需要刷新本地索引（这些文件此前已移出索引）。

#### `POST /api/recycle/empty`

请求：

```json
{ "password": "123456" }
```

- 校验：不再检查 `confirmText`；`password` 规则同 clean；`rb_pass=0` 且确认账号未开启安全密钥时可省略。
- 调用 115 `/rb/clean`（不传 `rid`），不带任何条目参数。
- 响应：`{ ok: true, emptied: true }` 或带 `needKey` 的错误；失败时列表不清空。

### 3.5 115 映射与错误码

| 场景 | 115 调用 | 应用处理 |
| --- | --- | --- |
| 列表 | `GET https://webapi.115.com/rb` `{aid:7, cid:0, offset, limit, source:'', format:'json'}` | 归一化字段；`data` 缺失按空 |
| 还原 | `POST /rb/revert` `rid[i]` | 不需密码；分批；刷新索引 |
| 彻底删除 | `POST /rb/clean` `rid[i]` + `password` | 需密码；分批；失败保留选择 |
| 清空 | `POST /rb/clean` 无 `rid` + `password` | 无需确认文字（仅按钮确认/密钥）；失败不清空列表 |
| 安全状态 | `GET passportapi.115.com/.../security_key_status` | 映射 5 种状态；失败不阻塞列表 |

错误码映射（至少）：

| 错误 | 提示 |
| --- | --- |
| 115 未登录/401 | 沿用登录失效处理，提示重新登录 |
| `300001` | 115 空间不足，无法还原 |
| `4500032` | 需要 115 VIP 才能还原 |
| 密码/密钥错误 | 安全密钥不正确，请重试（保留弹窗；不写日志） |
| 115 超时/网络 | 操作失败，请稍后重试；保留已选项 |
| 115 返回未知 message | 原样展示（过滤密码等敏感片段） |

### 3.6 索引与页面联动

- 还原成功后：`index.refreshDir(cid)` 刷新原目录；`broadcastFiles` 让文件页/搜索/垃圾清理看到新文件（若对应页面打开）。
- 如果原目录不在本地索引：不强制递归建整棵树，标记 `refreshPending`，在结果提示「部分目录未刷新，可稍后手动刷新」；用户可在文件页刷新。
- 还原的文件夹条目：以 115 返回的 `parentName`/`cid` 为准；如果父目录不在，115 可能还原到上级或根，应用不臆造目标路径，按 115 结果提示。
- 彻底删除/清空：不影响本地索引（已删除文件本来不在索引里）。
- 垃圾清理页：删除后跳转/提示「可在回收站还原」；增加「去回收站」按钮。
- 列表页打开期间不轮询；手动刷新即可；操作后局部刷新列表（重新拉当前已加载范围）。

### 3.7 边界与限制

- 115 回收站可能保留 30 天（以 115 实际为准）；列表上的「预计保留至」只是 `dtime + 30 天` 估算。
- 115 不返回文件夹大小，占用统计只统计已加载文件；分页加载后统计会变。
- 搜索/类型筛选只作用于已加载条目；未加载的条目需要「加载更多」后再搜。
- 列表上限 2000 条，避免拉取过多；超过时提示「回收站条目较多，请先在 115 网页端清理」。
- 115 接口可能调整；若 `/rb` 或安全状态接口失败，页面给出明确错误，不静默。
- 不自动重试删除/还原，避免误操作和重复扣配额；用户可手动重试。
- 安全密钥在局域网 HTTP 下传输，无法做到端到端加密；应用层只保证不存储、不写日志、不出现在 URL 和报错中。建议用户在可信局域网使用 115 网页端管理安全设置。

---

## 4. STRM 按文件夹方案

### 4.1 使用场景

1. **只要一个目录的 STRM**：比如只把 `/电影/动作` 生成到 NAS 的 STRM 目录，其它目录不生成。
2. **临时给一个文件夹补 STRM**：在文件列表某个文件夹行点「STRM」，只预览/生成这个文件夹，不改全局设置。
3. **从全部改成指定文件夹**：以前全量生成过；现在只想保留某几个文件夹，但不能把其它旧 STRM 一把删光。
4. **只清理范围外**：确认要只保留当前范围时，显式清理范围外条目。

### 4.2 设置模型与兼容

`strmSettings` 新增两个字段（保存在现有 `strmSettings` 中，不新增存储文件）：

```json
{
  "scope": "folders",
  "cids": ["111", "222"]
}
```

| 字段 | 说明 |
| --- | --- |
| `scope` | `all`（全部已索引视频，默认）或 `folders`（指定文件夹） |
| `cids` | `scope=folders` 时选中的文件夹节点 id，1–30 个；`scope=all` 时清空 |

兼容与迁移：

- 旧配置没有 `scope`：
  - `cids` 非空 → 视为 `scope='folders'`（保留原有 `cids` 语义）；
  - `cids` 为空/缺失 → 视为 `scope='all'`。
- 旧 UI/旧客户端保存设置时若没带 `scope`：保留现有 `scope`；只保存旧字段时行为与旧版一致（`all`）。
- 选择文件夹的校验：
  - 只接受目录节点（`index.nodes.get(cid)` 存在且 `isDir`）；
  - 禁止根目录（`'0'`/索引根 id）；
  - 去掉重复；父子同时选中时保留父级（在 UI 与保存时都做归一化），避免子目录文件被重复计算；
  - `scope=folders` 且 `cids` 为空 → 400，不允许退化成 `all`。
- `GET /api/strm` 返回 `scope`、`cids`、`scopeFolders`（由索引派生的 `{id,name,path}`）、`scopeError`、`outsideCount`（当前已跟踪条目中不在范围内的数量）。

### 4.3 范围语义与输出路径

- `scope=all`：范围 = 全部已索引视频，和当前行为一致。
- `scope=folders`：范围 = 所选文件夹及其所有子文件夹下的视频。
- 输出路径继续保留网盘相对路径：
  - 选中 `/电影/动作`，文件 `/电影/动作/流浪地球/流浪地球.mkv` → `<输出目录>/电影/动作/流浪地球/流浪地球.strm`。
  - 不把选中目录“拍平”到输出根，避免不同目录同名文件冲突，也保留现有的 `index` 路径约定。
- 范围前缀匹配：
  - 用选中文件夹在索引中的相对路径（去掉根/`全部文件` 段）作为前缀；
  - 条目的 `relPath` 必须规范化为 `/` 分隔后做前缀判断（兼容 Windows 路径分隔符）；
  - 范围只影响“哪些条目归本次管理”，不改变 `strmContent()` 的 URL 格式（`http://IP:端口/p/...`，端口始终带）。
- 索引状态要求：
  - 运行前校验所有 `cids` 仍在索引中；任一无效则拒绝运行、**不删除任何 STRM**，报错「所选文件夹不在本地索引，请刷新索引或重新选择」。
  - 不能因为索引未加载/目录被删就退化成 `scope=all` 或删全部。

### 4.4 预览与删除策略（2.5.3 最终行为）

`plan()` 的 `removed = 所有 entries 中不在 want 的条目`，**不区分范围内外**：

| 保存范围 | 预览时的 `removed` | 执行时删除 | 说明 |
| --- | --- | --- | --- |
| `all` | 所有不在 want 的已跟踪条目 | 与预览一致 | 与旧版一致 |
| `folders` | 所有不在 want 的已跟踪条目（含移出范围的旧条目） | 与预览一致 | 移出范围的旧 `.strm` 会被清理 |

- 修改保存的 `scope/cids` **本身不会删除**任何 STRM；只更新设置，提示「下次预览/生成时不再属于新范围的旧 STRM 会被移除」。
- 预览会列出将被移除的条目；增量生成/全量重建按当前保存范围执行，执行时删除不在 want 的旧 `.strm`。
- 范围校验（`resolveScope`/`assertScope`）先于 `collectFiles` 与任何删除：范围为空、含失效目录、含未展开目录或索引正在扫描时，预览/增量/重建直接失败并保留已有文件。
- 不实现 4.5 的“一次性文件夹快捷任务”，也不提供 `cleanupOutside` 开关。

### 4.5 一次性文件夹任务（文件页快捷「STRM」）

入口：

- `renderFiles` 的文件夹行操作区新增 `STRM` 按钮（文件夹行；文件行不显示）；点击打开「为 /路径 生成 STRM」弹窗。
- 弹窗也允许从文件页多选？第一版一个文件夹一个入口，不做多选文件夹批量快捷；多选文件夹走 STRM 页的「选择文件夹」。

弹窗内容：

- 标题：`为 /电影/动作 生成 STRM`。
- 标签：`一次性任务`（说明「只处理此文件夹，不修改全局生成范围与设置」）。
- 展示：输出目录、播放地址（来自当前 STRM 设置，只读）、所选文件夹路径、文件夹内视频数量（来自本地索引）。
- 操作：
  - `预览变更`：调用 `POST /api/strm/preview`，`oneOff:true, cids:[folderId]`；展示新建/更新/删除（仅此文件夹内）/范围外保留，以及样例。
  - `开始生成`：调用 `POST /api/strm/scan`，`oneOff:true, cids:[folderId]`；后台运行；弹窗切换为进度并轮询 `/api/strm`；完成后显示「已完成：新建 x / 更新 y / 删除 z / 跳过 n / 失败 f」。
- 若当前有 STRM 任务在运行：返回 409「已有 STRM 任务在运行，请等待完成」；不打断/不排队。
- 若未设置输出目录/播放地址：提示先去「STRM 媒体库」设置，并给跳转按钮。
- 若文件夹不在索引：按钮禁用或报错「该文件夹未在本地索引中」。
- 任务完成后不修改 `strmSettings.scope/cids`；范围外条目完全不动；`runScope` 记录 `{oneOff:true, cids:[folderId]}` 供状态/日志。
- 关闭弹窗不取消已在运行的任务；任务继续，可在 STRM 页查看状态。

### 4.6 基础 URL/密钥变化：所有已跟踪条目都要重写

当前 `contentKey` 只影响 `want` 里的条目。加入范围后，如果 `scope=folders` 而 baseUrl 或 secret 变化，范围外旧 STRM 仍会保留旧的 `http://旧IP:旧端口` 或旧签名，必须处理：

- `plan()` 计算 `contentChanged` 后：
  - 范围内 `want` 条目照旧 `updated`（全部重写）；
  - 范围外已跟踪条目加入 `rekeyOutside`：按原 `relPath` 重写内容（新 base/secret），不改变路径、不因为“不在范围”而跳过；可以当作“范围外重写”，不计入 `created/updated` 的范围内统计，单列 `stats.rekeyOutside`（失败计入 failed）。
  - 如果范围外条目文件已丢失：重写时重新创建（和 `updated` 一样按 `relPath` 写入），不删除条目；用户之后可用「清理范围外」清掉。
- 如果 `contentChanged=false`：范围外条目完全不碰。
- `rotate`（更换 STRM 密钥）：触发 `contentChanged`；同样重写全部已跟踪条目（含范围外），然后按保存的 scope 继续增量；范围外条目得到新密钥。
- 如果用户显式清理范围外后再改 base，范围外已无条目，自然无需处理。
- 预览要显示：`将重写范围外旧地址 12 项`（当 base/secret 变化且存在范围外条目时），避免用户以为范围外没更新。

### 4.7 全量重建、自动同步与索引边界

- **全量重建**（`POST /api/strm/rebuild`）：
  - `scope=all`：与现有行为一致（清空本地 ledger 后全量）。
  - `scope=folders`：只认领/重建范围内磁盘上的现有 STRM；范围外条目保留，并在 base/secret 变化时重写；不因为没有范围外配置而删除范围外文件。
  - `adoptExisting()` 必须按范围过滤：`all` 扫描全部；`folders` 只认领前缀内文件；范围外已有 ledger 保留。
  - 先校验范围，再执行（绝不先 `reset()` 再发现范围无效）。
- **自动同步**（`schedule` / 定时）：按保存的 `scope` 执行；范围无效/索引未就绪 → 任务报错并保留旧 STRM，不删除、不退化为全部；状态显示 `scopeError`。
- **`collectFiles` 修正**：
  - `cids` 非空且全部无效时返回空数组（不再 fallback 到全部）；
  - `pathOf`/范围解析对缺失 cid 返回空路径；
  - 调用方（STRM/回收站/垃圾清理）在空结果时不要误判为“全量”。
- **文件夹路径变化**：如果 115 上文件夹被重命名/移动，本地索引更新后，范围内条目 relPath 变化 → 旧路径条目按范围规则删除、新路径写入；范围外仅因 base/secret 变化才重写。
- **`cids` 上限**：30 个（与影视整理来源上限一致）；父/子重叠自动保留父级。

### 4.8 接口变更

#### `GET /api/strm`

在现有 `settings/playUrl/playMode/playStats/mediaPlayStats` 基础上增加：

```json
{
  "scope": "folders",
  "cids": ["111", "222"],
  "scopeFolders": [
    { "id": "111", "name": "动作", "path": "/电影/动作" },
    { "id": "222", "name": "日番", "path": "/电视剧/日番" }
  ],
  "scopeError": "",
  "outsideCount": 126
}
```

- `scopeFolders` 对已不在索引的 cid 仍返回占位（`name: '（不在索引）'`, `path: ''`），并设置 `scopeError`；UI 显示错误并可编辑。

#### `POST /api/strm/settings`

新增接受 `scope`、`cids`；校验与归一化见 4.2。

- `scope` 只接受 `all`/`folders`；缺省保留旧值（旧客户端）。
- 保存范围变化：不自动扫描/不删除；返回 `scopeChanged: true`。
- `baseUrl` 变化：保持现有行为（后台增量扫描，重写所有条目，含范围外）。
- 响应包含更新后的 `scope/cids/scopeFolders/outsideCount`。

#### `POST /api/strm/preview`

请求体（都可选，缺省用保存的设置）：

```json
{
  "scope": "folders",
  "cids": ["111"],
  "cleanupOutside": false,
  "oneOff": false
}
```

- `oneOff:true`：必须提供 `cids`（1–30），按这些文件夹预览一次性任务；不读取/不修改保存的 `scope/cids`；忽略 `cleanupOutside`（或强制 false）。
- 非 oneOff：`scope/cids` 提供则按临时值预览（不保存），否则用已保存设置。
- 校验规则同 4.2；无效 → 400，不返回可执行计划。
- 响应在现有 `stats/sample/removedSample/at` 基础上增加：
  - `scope`, `cids`, `oneOff`, `cleanupOutside`
  - `outsideKept`, `outsideRemoved`, `rekeyOutside`
  - `stats` 增加对应计数
- 预览不限制必须已有输出目录/播放地址？为与现有行为一致：预览也要求 `baseUrl`，但 dry-run 不写文件；输出目录未设置时提示先设置。

#### `POST /api/strm/scan`

请求体：

```json
{
  "scope": "folders",
  "cids": ["111"],
  "cleanupOutside": false,
  "oneOff": false,
  "mode": "incremental"
}
```

- `oneOff:true`：必须带 `cids`（1 个文件夹，或 1–30 个由快捷入口扩展）；不持久化；不自动同步；不提供 `full` 重建；任务运行中返回 409。
- 非 oneOff：使用/临时覆盖 `scope/cids`；保存的设置仍以 settings 接口为准。
- 校验范围后再执行；无效 400，不删除。
- 响应沿用任务受理（`state/runScope` 等），状态可通过 `GET /api/strm` 轮询。
- `POST /api/strm/rebuild`：使用已保存范围；oneOff 不可用；无效范围 400 且不 reset。
- `POST /api/strm/cancel`：保持现有；一次性任务同样可取消。
- `POST /api/strm/rotate`：轮换密钥后按保存范围增量；所有已跟踪条目（含范围外）重写。

### 4.9 UI 结构

STRM 页（`renderPlayback`）新增/调整：

1. **生成范围与输出卡**（新增，放在现有设置上方，左右并排；左侧范围、右侧输出与地址）
   - 单选卡片：
     - `全部已索引视频`（默认；副标题「按本地索引生成全部视频」）。
     - `指定文件夹`（副标题「只生成所选文件夹及其子文件夹」；可多选，最多 30 个）。
   - 选中「指定文件夹」后显示：
     - 已选 chips（文件夹图标 + 相对路径 + 删除 ×）；空时显示「还没有选择文件夹」。
     - `选择文件夹…` 按钮 → 多选目录弹窗：
       - 目录树/面包屑（复用 `pickSyncCloud` 风格）、勾选目录、已选栏、父/子重叠自动合并；
       - 禁止选择根目录（按钮禁用/提示「请选择子文件夹」）；
       - 确定后回填 chips。
     - 提示「输出保留网盘相对路径，例如 <输出目录>/电影/动作/…」。
   - 范围外提示（仅 `scope=folders`）：
     - 范围卡提示「移出范围后，下次生成/重建时不再属于新范围的旧 STRM 会被移除」；保存范围本身不删除文件。
   - `保存设置` 按钮：保存 scope/cids；保存后提示「已保存；下次生成时不再属于新范围的旧 STRM 会被移除」；保存后立即按新范围生效。
2. **预览结果区**
   - 按当前保存范围列出新增/更新/不变/移除；移出范围的旧条目会进入「移除」。
   - 说明「预览只读；增量生成/全量重建按已保存范围执行，并移除不再属于范围的旧 STRM」。
3. **现有设置**（输出目录、播放地址、密钥、过滤规则、302 策略等）保持。
4. **文件页快捷入口**
   - 文件夹行增加 `STRM` 按钮；
   - 弹窗见 4.5；预览/进度/结果均在该弹窗内；
   - 运行中如果切换到 STRM 页，可看到进行中的任务状态（`runScope.oneOff` 提示「来自文件夹快捷任务：/电影/动作」）。

### 4.10 边界与限制

- 选择文件夹上限 30 个；`cids` 中无效/已删除的文件夹不会被静默忽略，必须由用户重新选择。
- 一次性任务使用全局输出目录和播放地址；不支持单独指定输出目录（避免文件散落和清理困难）。
- 一次性任务和其它 STRM 任务共用单任务锁；不能并发运行。
- 移出范围的旧 `.strm` 只会在预览/增量/重建执行时被清理；保存范围本身不删文件。不再有“默认保留范围外”或 `cleanupOutside` 开关。
- 修改 `scope` 后，自动同步也按当前保存范围执行；范围非法/未展开时中止，不删除已有文件。
- 输出目录/基础 URL 的校验、路径越界防护、名称清洗沿用现有 STRM 逻辑。
- 文件夹 STRM 仍只生成 `.strm` 文件，不生成媒体元数据/NFO；分类策略属于影视整理，不作用于 STRM。

### 4.11 兼容性

- 现有保存的 `strmSettings` 无需手工迁移；旧 `cids` 非空自动视为 `folders`。
- 现有 `strm` ledger 的 `relPath` 格式不变；范围前缀按既有相对路径匹配。
- 现有 API 调用方不传 `scope/cids/oneOff` 时行为与 2.4.1 一致（`all`、保留范围外不适用）。
- 不改变 STRM URL 的格式与端口强制规则（`http://IP:安装端口/p/...`）。

---

## 5. 改动清单

### 5.1 后端

| 文件 | 改动 |
| --- | --- |
| `backend/lib/api115.js` | 新增 `recycleList({offset,limit})`、`recycleSecurityStatus()`、`recycleRevert(ids)`、`recycleClean(ids,password)`、`recycleEmpty(password)` 等封装；保留全局 limiter、`call` 缓存/错误处理；密码只出现在 form 参数，不进入日志/缓存 key |
| `backend/lib/routes.js` | 新增 `/api/recycle/list`、`/security`、`/restore`、`/clean`、`/empty`；扩展 `/api/strm`、`/api/strm/settings`、`/api/strm/preview`、`/api/strm/scan` 的 scope/cids/cleanupOutside/oneOff；`rebuild` 走保存范围；不改 `/p/` 播放逻辑 |
| `backend/lib/strm.js` | 范围解析与校验（`resolveScope`/前缀）；`plan` 支持范围/cleanupOutside/rekeyOutside；`run` 处理范围外重写、`adoptExisting` 按范围、`mode:'full'` 不全局清空；`status` 增加 scope/cids/scopeFolders/scopeError/outsideCount/runScope；`runScheduled` 使用保存范围；`rebuild` 范围化；`rotate` 重写全部条目 |
| `backend/lib/index.js` | `collectFiles` 对非空无效 cids 返回 `[]`，不再退化成全部；`pathOf` 缺失返回空；确保其它调用方（垃圾清理/影视整理）仍正常 |
| `backend/server.js` | 若需要，`DEFAULT_STRM_SETTINGS` 保留 `cids`、加 `scope` 默认 `'all'`；`applyStrmSettings` 持久化并校验；无需新端口/新服务 |
| `backend/lib/recycle.js`（新增，可选） | 若路由层过厚，可抽出回收站参数校验/错误码映射/分批逻辑；纯函数便于测试 |

### 5.2 前端

| 文件 | 改动 |
| --- | --- |
| `web/index.html` | 侧栏新增「回收站」导航项（SVG 图标） |
| `web/app.js` | state/view 增加 `recycle`；`loadRecycle`/`renderRecycle`/密钥弹窗/加载更多/选择/搜索/筛选/操作；`refreshView` 支持 recycle；`gotoView`/`render` 分发；STRM 页范围卡、文件夹多选弹窗、范围外清理确认、预览统计；文件页文件夹行 `STRM` 按钮 + 快捷弹窗；垃圾清理页「去回收站」 |
| `web/style.css` | 回收站表格/批量栏/密钥弹窗/状态标签；STRM 范围卡/chips/多选目录；快捷弹窗进度；响应式（1100px/760px 与现有风格一致） |

### 5.3 文档/测试

- `backend/tests/recycle.test.js`（API 封装、错误映射、参数校验、分批、安全状态、密码不落日志）。
- `backend/tests/recycle.test.js` 同时覆盖路由 JSON、未登录、`confirm`/密码校验与索引刷新调用（未单独建 `recycle-routes.test.js`）。
- STRM 测试扩展：`strm.test.js`/`strm-scope.test.js`（范围前缀、范围外保留、cleanupOutside、rekeyOutside、adopt/reset 范围、collectFiles 不退化、无效范围不删除）。
- `backend/tests/organize-routes.test.js`/`routes.test.js` 回归（路由数量/接口列表、`/api/strm` 响应结构）。
- 前端静态回归：`web-refresh.test.js` 增加 recycle/STRM 范围文案断言；真实浏览器或 mock 截图验收。
- README、`docs/STRM方案.md`、changelog、i18n、manifest 版本说明在实现阶段更新（本轮只写方案，不改版本/文档正文）。

---

## 6. 测试计划

### 6.1 回收站

- 列表：正常返回、`data` 缺失、`type`/`status` 映射、`dtime`/`expireAt` 计算、分页 offset/limit、`rb_pass` 透传。
- 安全状态：`is_new=1` → ready（即使 `rb_pass=0`）；`is_new=0 && (is_set=1 || rb_pass=1)` → needs_reset；三者均 0 → not_required；接口失败/字段缺失 → unknown（2.5.1 修正）。
- 还原：无密码调用、分批、部分失败、`300001`/`4500032` 映射、`cid` 去重刷新、`refreshPending`。
- 彻底删除：缺密码 → `NEED_KEY`；错误密钥 → `needKey`；`rb_pass=0` 默认 `000000`；`confirm !== true` → 400；密码不出现在响应/日志。
- 清空：不再要求 `confirmText`；无 rid；失败不清空；只校验密钥与操作范围。
- 安全：密码不写 localStorage/日志/错误详情；未登录拒绝；超长列表限制。
- 索引联动：还原后 `refreshDir` 被调用、失败不阻塞、广播文件刷新。

### 6.2 STRM 范围

- 设置：旧配置无 scope 的迁移；`all` 清空 cids；`folders` 空 cids 报错；根/文件节点拒绝；重复/父子归一化；上限 30；保存范围不触发删除。
- 预览：`all` 与现状一致；`folders` 只统计范围内；范围外保留；`cleanupOutside:true` 删除范围外；前缀匹配（含 Windows 分隔符/中文/嵌套）；范围外重写计数（base/secret 变化）。
- 执行：`folders` 增量只删范围内 stale；范围外文件与 ledger 不动；`cleanupOutside` 才删范围外；base/secret 变化时范围外全部重写；rotated secret 后范围外新密钥；失败计数不丢条目。
- 全量/重建：`all` 旧行为；`folders` 不清范围外；`adoptExisting` 不认领范围外；先校验后执行。
- 一次性任务：oneOff 不修改 settings；只处理指定文件夹；锁冲突 409；不能 rebuild；取消；结果不影响范围外。
- `collectFiles`：非空无效 cids 返回 `[]`；不破坏垃圾清理/影视整理。
- 自动同步：保存 scope；无效 scope 时报错且不删除；索引未就绪不执行。
- 回归：`GET /api/strm` 原有字段不变；302/媒体反代/STRM URL 带端口格式不变。

### 6.3 前端验收

- 回收站：空态/加载/加载更多/加载全部/搜索/筛选/全选/部分选择/还原成功/部分失败/彻底删除密钥错误重试/清空确认/无密钥状态。
- 密钥弹窗：6 位校验、自动聚焦、错误清空、取消清空输入、Esc/遮罩、提交防重。
- STRM：范围切换、目录多选与父子合并、根目录不可选、保存后刷新保留、范围外清理二次确认、预览计数、快捷弹窗预览→执行→进度→完成、任务运行中冲突。
- 响应式：1920/1440/1100/760 宽度；不出现横向溢出。

---

## 7. 实施顺序与版本

目标版本 **2.5.0**（不改变安装端口、媒体反代、2302/STRM URL 规则）。建议两个阶段，可分两次提交、同一个版本发布：

1. **阶段 A：回收站**
   - API 封装与路由（含安全状态/错误映射）→ 单元/路由测试。
   - 回收站页面、密钥弹窗、垃圾清理入口 → 浏览器/截图验收。
   - 索引联动与失败恢复。
2. **阶段 B：按文件夹 STRM**
   - 先修 `collectFiles` 退化、范围解析、`plan` 范围/cleanupOutside/rekeyOutside、adopt/reset、`runScheduled`、`rotate` → 单元测试。
   - 扩展 STRM API → 路由/回归测试。
   - STRM 范围卡/目录多选/范围外清理；文件页快捷 STRM 弹窗 → 浏览器/截图验收。
3. **收尾**
   - 全量测试、文档（README/STRM 方案/changelog/i18n）、`bump.js 2.5.0`、build-fpk、verify-fpk、fnpack 签名、release notes、真机测试清单。

如果希望先上线回收站，可把阶段 A 作为 **2.5.0**，阶段 B 作为 **2.5.1**；默认建议一个 2.5.0 一起交付（两者共用 STRM 设置/索引边界修复，一起回归更稳）。

---

## 8. 待确认问题（请拍板）

1. **回收站入口**：侧栏单独「回收站」+ 垃圾清理页「去回收站」，可以吗？（推荐）
2. **范围外 STRM 清理**：已确认（2.5.3）移出范围的旧 `.strm` 会按当前范围清理删除；保存范围本身不删文件，执行预览/增量/重建时清理。
3. **文件夹快捷 STRM**：只生成该文件夹、使用全局输出目录/播放地址，不改全局范围；一个文件夹一个快捷任务。是否还需要“多选文件夹后一键生成”？（第一版可在 STRM 页多选）
4. **回收站彻底删除/清空**：需要 115 安全密钥；未设置/忘记时只给 115 网页链接，不在应用内设置。可以吗？（115 没有设置密钥的 API）
5. **搜索/筛选范围**：只搜已加载条目，加载更多后再搜；是否需要“搜索全部（自动翻完 115 列表，最多 2000）”？第一版推荐只搜已加载，避免慢请求。
6. **一次只跑一个 STRM 任务**：快捷任务与自动同步/手动扫描共用现有单任务锁，运行中会提示等待。可以吗？（保持现状）
7. **发布拆分**：已确定合并发布为 2.5.1（2.5.0 未单独发布）。

---

## 9. 验收清单

- [ ] 回收站页能列出 115 回收站条目；空回收站/加载失败显示正确。
- [ ] 还原成功条目消失、原目录索引刷新、文件页能看到还原文件（父目录存在时）。
- [ ] 彻底删除/清空必须经过确认弹窗；密钥错误不丢失选择、不泄露密钥；清空不再要求输入确认文字。
- [ ] 安全密钥未设置/需重置时给出 115 链接，不发送 clean 请求。
- [ ] 选 2 个文件夹生成 STRM，两个文件夹（含各自子目录）都生成；移出范围的旧 STRM 在执行预览/增量/重建时被清理。
- [ ] 范围未展开/失效/索引扫描中时，预览/生成/重建报错中止，不删除任何已有 STRM。
- [ ] 保存范围本身不删除文件；未保存修改改回原值会清除 dirty；保存后立即按新范围生效。
- [ ] 所选文件夹全部不在索引时，预览/扫描报错且不删除任何 STRM（不能退化成全部）。
- [ ] 旧配置（无 scope）升级后行为不变；现有 STRM 播放 URL 仍带安装端口。
- [ ] 全量测试、打包、签名、真机验证通过。

---

## 10. 参考

- 115 回收站接口说明：<https://github.com/cbingb666/115master/blob/5aa9b43129d174793f1f1d30dadfb3c2061b1017/packages/drive115/docs/rb-api.md>
- 现有 STRM 方案：`docs/STRM方案.md`
- 现有 STRM 实现：`backend/lib/strm.js`、`backend/lib/routes.js`、`web/app.js`（`renderPlayback`/`loadStrm`）
- 现有垃圾清理：`backend/lib/junk.js`、`web/app.js`（`renderJunk`）
- 现有目录选择：`web/app.js`（`pickJunkFolder`、`pickSyncCloud`）
