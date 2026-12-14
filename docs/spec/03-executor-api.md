# 03 入口、工作台与执行器接口

| 调用方 | 接口与权限 |
|---|---|
| 入口 Agent | [入口 MCP](#入口-agent) 使用客户管理令牌。项目、执行单、运营数据、[职位 JD](#入口-agent-上传职位-jd) |
| 工作台与管理程序 | [管理员登录](#工作台管理员登录) · [执行单与证据](#工作台任务) · [取消](#项目执行单取消) · [项目](#项目与员工运行) · [日程](#任务执行看板和日程编排) · [每日计划](#每日执行计划) |
| DSH 原生插件 | [设备 MCP](#dsh-直连与工作台在线状态) · [领取与回写](#dsh-原生插件领取与工作流) · [并发与会话](#原生执行插件并发协议) · [脚本](#执行脚本下发) · [维护](#dsh-连接检测同步与更新) |
| HTTP worker | 以下第 1 至 5 节。使用执行器令牌注册、领取、续租、上传证据和回写 |

业务规则见[小红书](#小红书业务)、[Windows 历史复盘](#windows-dsh-定向复盘)及[项目核对](#windows-项目核对与自动化入口)。状态变化统一遵循 [02 任务状态机](02-task-state-machine.md)。

## 通用约定
- 基础路径为 `/api/v1`。常规 REST 请求和响应使用 JSON，文件上传、下载及 MCP 按各自协议传输。
- 管理 Bearer 令牌绑定一个客户，执行器 Bearer 令牌绑定一个客户和一个执行器名。工作台管理接口也接受下文的管理员会话。两类 MCP 各自要求对应令牌。
- 错误响应：`{"error": {"code": "...", "message": "..."}}`。
- HTTP 状态：401 令牌无效，403 无权访问，404 不存在，409 状态冲突或锁已丢失，422 参数不合法。

## 1. 注册 `POST /executors/register`

[样例 worker](../../worker-dsh/worker.ts) 启动时使用绑定的设备名称注册，重复注册更新设备。请求示例如下。

```json
{"name": "pc-01", "kinds": ["sample"], "version": "0.1.0"}
```

响应中的轮询和心跳间隔以秒计。

```json
{"executor_id": "exe_...", "poll_interval": 10, "heartbeat_interval": 30}
```

## 2. 领取 `POST /executors/{executor_id}/claim`

发送 `{}`。无任务时返回 `{"task": null}`。以下是 [sample_echo](../../definitions/task-types/sample_echo.json) 的领取响应节选。实际 `definition` 返回本单锁定的完整模板。

```json
{
  "task": {
    "id": "task_...",
    "client_id": "cli_...",
    "task_type_id": "sample_echo",
    "task_type_version": 1,
    "attempt": 1,
    "claim_id": "evt_...",
    "params": {"text": "hello"},
    "definition": {"id": "sample_echo", "version": 1},
    "account": null,
    "site": {"id": "local_sample", "notes": "本地样例执行环境。"},
    "lease_expires_at": "2026-12-05T08:02:00Z"
  }
}
```

有账号时 `account` 包含 `id` 和 `label`。中台在同一事务内按下列条件选取和加锁。

1. status 为 pending，scheduled_at 不晚于当前时间。
2. 任务的 executor_kind 在该执行器的 kinds 内。
3. 任务有 account_id 时：账号的 executor_id 是该执行器，且账号状态为 active。
4. 该账号当前 running 的任务数小于站点的并发上限。
5. 该账号最近一小时内开始的任务数小于站点上限，且距上次任务开始已超过最小间隔。
6. 多个任务满足时，按 priority 降序、scheduled_at 升序取第一个。

## 3. 心跳 `POST /tasks/{task_id}/heartbeat`

提交本次领取的执行器与领取编号，可附带 `progress`。

```json
{"executor_id": "exe_...", "claim_id": "evt_..."}
```

成功时刷新执行器的 `last_heartbeat_at` 并返回新租约。

```json
{"lease_expires_at": "2026-12-05T08:02:30Z", "cancel_requested": false}
```

失锁或任务离开 `running` 时返回 409。worker 收到失锁响应或 `cancel_requested: true` 时立即停止该任务，不再回写。

## 4. 上传证据 `POST /tasks/{task_id}/artifacts`
multipart 表单包含 `executor_id`、`claim_id`、`kind`、`file`。响应为 `{"artifact_id": "art_..."}`。

## 5. 回写 `POST /tasks/{task_id}/complete`

以下示例回写同一笔样例任务。

```json
{
  "executor_id": "exe_...",
  "claim_id": "evt_...",
  "outcome": "succeeded",
  "result": {"text": "hello"},
  "error": null,
  "wait_reason": null
}
```
- outcome 取值：`succeeded` / `failed` / `waiting_human`。
- failed 时必须带 `error`：`{"code": "...", "message": "...", "retryable": true}`。
- waiting_human 时必须带 `wait_reason`。
- 心跳、证据和回写使用本次领取返回的 `claim_id`。只有当前持有者可以提交，锁或领取标识失效返回 409。
- 同一持有者重复提交已处理的回写，返回第一次处理得到的状态。服务重启、任务重新排队或重领后仍遵守此规则。
- 响应为 `{"status": "<本次回写处理后的状态>"}`。

## 标准错误码

**页面异常复核。** 首次遇到验证提示时，在原页面刷新一次再判定，避免把网络波动和加载失败误报成验证。仍有验证就停止并转人工。频控不刷新。提交结果不明确时只读核对，不重新提交。下表列出判定后的通用回写方式，业务模块的具体错误码见相应章节。

| 错误码 | 含义 | 处理 |
|---|---|---|
| LOGIN_EXPIRED | 登录失效 | 用 waiting_human 回写 |
| CAPTCHA | 复核后仍有验证码或安全验证 | 用 waiting_human 回写 |
| PAGE_CHANGED | 页面结构与预期不符 | failed，不可重试 |
| TIMEOUT | 超过最长执行时间 | failed，可重试 |
| OUTPUT_INVALID | 输出不符合结构 | failed，可重试 |
| EXECUTOR_ERROR | 执行器自身异常 | failed，可重试 |
| SCRIPT_UNAVAILABLE | 领取锁定的脚本无法取得 | waiting_human |
| SCRIPT_API_UNSUPPORTED | 脚本接口版本与执行器不兼容 | waiting_human |

## HTTP worker 执行约定

1. 基础 HTTP worker 同一时间只执行一个任务。支持下列并发协议的原生插件使用独立会话和浏览器资源。
2. 需要浏览器的任务在领取前检查浏览器是否在线，离线时不领取。
3. 执行期间按间隔发心跳，心跳失败连续 3 次则停止任务。
4. 只把执行器输出的 JSON 作为结果提交，不做修改。

## 基础 HTTP 建单与查询

以下请求适用于 `sample_echo` 等直接传入 `params` 的模板。需要指定设备的模板使用[指派建单](#工作台任务)，两种建单共用幂等键与详情查询。
- `POST /tasks` 接收 `client_id`、`task_type_id`、`params`、可空的 `account_id` 和 `idempotency_key`。客户与管理令牌一致，创建时锁定已载入的最高版本。首次返回 201，例如 `{"task_id":"task_...","status":"pending"}`。同一客户和幂等键再次提交返回 200、原任务 ID 和当前状态。
- `GET /tasks/{task_id}` 使用管理令牌确定客户，返回 `task`、按时间排列的 `events`、`artifacts`。一个新任务的详情外形为 `{"task":{"id":"task_...","status":"pending","params":{"text":"hello"},"result":null},"events":[],"artifacts":[]}`，其中 task 的完整字段见 01。查询不到该客户的任务时返回 404。

## DSH 直连与工作台在线状态

- DSH 通过官方 MCP SDK 支持的 Streamable HTTP 连接 `/api/v1/mcp`，使用执行器 Bearer 令牌。配置中在客户的执行器绑定上指定 `mcp_kind: "dsh"`。身份和名称取自令牌绑定。该绑定只用于 MCP 直连。
- 完成初始化后登记执行器。同一绑定的多次连接共用执行器 ID。工具 `beacon_status` 返回本机的 ID、名称、类型和在线状态。
- 服务每 30 秒向空闲会话发起 MCP ping。完成握手、收到有效的工具请求或探测应答时记录 UTC 确认时间。最后一个有效会话明确断开，或最近 90 秒无法确认连接时，状态为 offline。重启后需要重新握手才能显示在线。
- `GET /api/v1/executors` 接受客户管理令牌，只返回当前客户绑定且实际接入过的设备。响应为 `{"executors":[{"id":"exe_…","name":"…","kinds":["dsh"],"status":"online","last_heartbeat_at":"…"}]}`。工作台轮询列表不会刷新设备的确认时间。

### 设备 MCP 工具

普通连接只提供 `beacon_status`。原生插件连接按版本提供下列[专用工具](../../task-center/native-tools.ts)，可用集合以连接返回的 `tools/list` 为准。较早版本可能没有报错或远程维护工具。DSH 对话另有[本机工具](../dsh-posting-plugin-integration.md#先分清调用方)。

| 用途 | 原生插件工具 |
|---|---|
| 能力登记与在线状态 | `beacon_register`、`beacon_presence` |
| 查看本机指派单、发起指定单 | `beacon_list_assigned_tasks`、`beacon_dispatch_task` |
| 领取、专用会话与续租 | `beacon_claim`、`beacon_session`、`beacon_heartbeat` |
| 步骤、计量、证据与回写 | `beacon_step`、`beacon_progress`、`beacon_artifact`、`beacon_complete` |
| 账号、运营资料与锁定脚本 | `beacon_account_list`、`beacon_content_list`、`beacon_content_get`、`beacon_script_get` |
| 兼容性、报错与维护 | `beacon_sync_status`、`beacon_report_error`、`beacon_remote_maintenance` |

## 工作台管理员登录

- 网页使用账号和密码登录。每名用户有独立的 `usr_ULID`、账号名、角色和明确授权的客户 ID 列表。新增客户时，已有用户的授权范围由这份列表决定。
- `BEACON_WEB_USERS` 环境变量配置用户数组，每项包括 `id`、`username`、`role`（当前为 `admin`）、`password_hash` 和 `client_ids`。服务以加盐 scrypt 哈希校验密码。用户与站点登录账号分别管理。
- `POST /api/v1/session` 接收 `username` 和 `password`。成功后设置 `HttpOnly`、`Secure`、`SameSite=Strict` 的会话 Cookie。响应包含当前用户的 ID、账号名、角色和获授权的工作台 ID、名称。凭据错误返回 401，短时间内多次失败返回 429。
- `GET /api/v1/session` 恢复会话，响应与登录一致。刷新网页保留登录，`DELETE /api/v1/session` 退出并立即撤销该会话。会话有效期为 12 小时，由单实例服务在内存中管理，服务重启后重新登录。
- 管理接口接受网页会话或原有的管理 Bearer 令牌。网页通过 `X-Beacon-Workspace` 指定工作台，缺省使用首个授权工作台。服务端逐次检查授权并按选定的客户过滤。基于浏览器会话的写操作校验请求来源。执行器接口继续要求相应的机器令牌。

## DSH 原生插件领取与工作流

- 插件启动及重新连接时通过 `resources/subscribe` 订阅 `beacon://queue` 并读取当前资源。资源只返回当前设备是否有可自动领取的任务。创建立即执行单后发送资源更新。设备满载、浏览器离线或网络中断时，任务留在队列。插件释放资源或重连时补查，并保留轮询兜底。
- 原生插件通过 `beacon_claim` 领取。`mode: "automatic"` 只领取 `immediate`，`mode: "manual"` 也可领 `enqueue`。两种路径复用执行器、账号、频率限制、排序和原子加锁。`request_id` 使用每次领取生成的 UUID，重发同一键返回同一仍有效的领取。该领取已结束时返回冲突。普通 DSH MCP 连接继续提供 `beacon_status`。
- 在 DSH 聊天输入「领取 Beacon 下一单」调用插件的本机工具，返回任务编号、无单、忙或浏览器离线。两种领取模式均创建 Beacon 专用 DSH 会话，使用当前 Profile 的默认业务模型。任务会话隐去全部全局工具，只保留插件在该会话作用域注册的任务入口工具；模块需要的能力由模块以同一会话作用域的工具提供。插件在首个浏览器操作前检查租约，运行期间用 `beacon_heartbeat` 续租，失锁、取消或心跳连续三次失败即停止。所有原生工作流提交按设备令牌、任务和本次 `claim_id` 校验。
- `beacon_step` 保存 `task_id`、`claim_id`、`step_id`、`status`（`running` / `completed` / `waiting_human` / `failed`）和可选 `summary`。时间由服务记录。同次领取的相同步骤与状态重发不会重复记录或改写已有时间。`beacon_artifact` 在指定的执行中步骤上传 PNG，带 `upload_key` 防止重复文件和证据条目。`beacon_complete` 沿用原有回写及回执规则。

## 原生插件能力与业务计量

- 原生插件初始化后用 `beacon_register` 登记 `plugin_version` 与 `supported_task_types`。每项含 `id`、`version` 和布尔值 `ready`。可附带执行器 `platform`（`darwin` / `win32` / `linux`）、`arch` 和 `script_api`。服务按令牌绑定核对客户与设备并更新同一执行器记录。`GET /executors` 返回已登记的能力及原有在线信息。插件不登记站点参数、Profile ID 或账号凭据。
- 本次 MCP 会话只有声明为就绪的任务版本可以领取该版本的指定执行器任务。两种领取模式和队列资源查询都匹配 `target_executor_id`。已有无指定执行器的任务沿用原领取规则。
- `beacon_claim.task` 可带 `script`，为领取时锁定的脚本引用 `{name, version, platform, entry, sha256, api_version}`。执行器用 `beacon_script_get` 按本次领取读取中台源码并执行；为空时使用插件内置脚本。
- `beacon_progress` 接收 `task_id`、`claim_id`、`completed_count`，返回本次领取累计确认的 `completed_count`。数量为非负安全整数，单位来自锁定的任务定义，写入校验沿用当前领取与租约规则。

## 执行脚本下发

- 脚本与运营数据分开：脚本是代码，不写入任务定义，也不走 `beacon_content_*` 通道。
- 管理员用 `POST /api/v1/scripts` 上传脚本包，字段为 `name`、`version`、`platform`、`entry`、`api_version`、`source`。服务计算 `sha256` 并按 `(client_id, name, version, platform)` 唯一保存。当前发布内容重复上传幂等。同一版本修改内容或重传历史版本返回 409。
- `GET /api/v1/scripts` 只返回当前发布版本的元数据。历史源码仅留在中台内部备份。
- 管理员用 `PUT /api/v1/task-types/{task_type_id}/scripts` 绑定模板版本，字段为 `task_type_version`、`script_name`、`api_version`。旧调用可携带 `pinned_version: null`，固定版本请求返回 422。`DELETE` 同一路径并带 `version` 查询参数解除绑定。
- 领取时只从当前发布版本选择脚本，先找精确平台，再回退同版本的 `any`。选中的脚本引用锁入 `tasks.script`。新版发布时沿用 02 文档的在途切换规则。建单检查当前版的兼容性。目标设备没有兼容包时拒绝建单或领取。
- 执行器领取后调用 `beacon_script_get`（参数为 `task_id`、`claim_id`）读取源码。只有当前领取能读自己的脚本。执行器通过已鉴权的 MCP 读取并执行本次领取的源码。摘要保留用于识别脚本，执行器无需按摘要拒绝源码或保留本机版本库。`api_version` 须与执行器的 `script_api` 兼容。
- 执行器按本次领取下发的脚本运行。脚本无法取得或接口版本不兼容时用 `waiting_human` 回写。

## 工作台任务

- `GET /tasks?limit=…&before=…&status=…` 按创建时间倒序返回当前客户的任务、翻页游标 `next_before` 和跨分页及状态筛选的 `summary.completed_tasks`。`GET /task-catalog` 返回最新定义、其业务目标与节点，以及现有调用所需的客户账号目录。
- 工作台任务首页展示已有模板的目标与指标。进入模板后，按模板 ID 查看各版本的执行单和当前实际执行的设备。`GET /tasks` 可传 `task_type_id`，此时列表、完成单数和 `active_executors` 均按该模板及当前客户统计，正在执行的设备统计覆盖全部分页和状态筛选。
- 新版 `POST /tasks` 接收 `client_id`、`task_type_id`、`task_name`、`target_executor_id` 和 `idempotency_key`。锁定最新可建单的任务类型版本，目标执行器须属于当前客户且已登记该版本就绪。任务为 `pending` / `enqueue`。需要本机配置的版本只接受新版创建请求。其他任务类型继续接受原输入格式与 `dispatch_mode`。
- 带 `goal` 元数据的模板允许建单指定 `goal: {"target_count": 50, "due_at": "…Z"}`。计量单位、默认数量、是否固定数量由模板确定。截止时间是业务目标，单独展示，沿用原领取和结果状态规则。
- 管理入口 `POST /tasks/{task_id}/dispatch` 接受空 JSON 对象，允许当前客户把已指派的 `pending` 任务转入自动队列并通知指定设备。重发已发起的任务返回其当前状态和执行方式。
- `GET /tasks/{task_id}` 返回锁定的 `definition` 和按领取区分的 `runs`。工作台刷新列表与详情，并显示目标 Agent、实际节点、业务完成量、时间和证据。
- `GET /tasks/{task_id}/artifacts/{artifact_id}` 同时校验管理角色、客户、任务和证据归属，PNG 截图可预览，其他文件按附件下载。

### 项目执行单取消

- 管理员在项目执行记录、执行单详情和今日看板确认后，可通过 `POST /api/v1/tasks/{task_id}/cancel` 提交空对象，按单停止当前工作台内的项目任务。仅允许 pending、running 和 waiting_human 转为 canceled。已取消时返回相同的任务编号和状态，不重复记录事件。非项目单或其他状态返回 409。
- 按 02 状态机，中台立即结束本单、当前领取和执行中的步骤，释放租约并在同一事务写入人工取消事件，保留已有历史和计数。旧领取在下一次心跳或更早的步骤提交收到 409 时立即停止，不再回写。正常心跳仍返回 cancel_requested 为 false。取消不撤销已发生的站点动作，不影响其他单和每日计划。前端不得把中台取消成功表示为本机已确认停止。

## 任务执行看板和日程编排

- 工作台管理员可用 `GET /api/v1/execution-board?from=…&until=…` 查询当前客户的任务执行看板。工作台用本地日历的今日零点与次日零点产生 UTC 半开区间。接口分别返回 `running`（全量有效租约运行）与 `planned`（原计划时间在区间内，含已结束与待发起），提供项目、目标或实际执行器、当前节点、业务完成量和执行单 ID。正在执行且今日计划的单可同时出现在两组。AI 员工页仍按设备出卡。
- 日程编排按已登记设备分组，为选中的待发起执行单设定当天的执行时分。看板添加 `include_drafts=true` 时还返回 `drafts`，含已指派且仍待发起的执行单。行项目返回 `target_executor_id` 和实际或目标执行器名称。无当日任务的设备也可显示空日程。
- 工作台拖放、改时和移回待安排时，管理员通过 `PATCH /api/v1/tasks/{task_id}/schedule` 自动保存。请求必填 `planned_at` 和 `expected_planned_at`，分别为新时间和最后读取的原时间，均为 UTC ISO 8601 字符串或 null。新时间须在未来，传 null 清空。仅可编辑当前客户已指派、尚未尝试、处于 pending / enqueue 的执行单。在同一事务中写入 `planned_at`、`scheduled_at` 和 `updated_at`，清空时最早可执行时间恢复为当前时刻。响应返回 `{task_id, planned_at}`。相同值重放不重复写入。原时间不匹配或已不允许编辑时返回 409。
- 拖入模板确认建单时沿用建单接口的 `planned_at`。刷新后从 drafts 恢复当天的编排。自动保存不发起执行、不通知队列、不改变任务状态、设备或步骤。编排页只在用户确认下发时调用批量下发接口。每项可附带 `expected_planned_at` 校验上次读取的时间，已变更则整批拒绝，旧调用和已下发的幂等回执保持兼容。
- 管理入口 `POST /api/v1/execution-board/dispatch` 接收 `{tasks:[{task_id, planned_at}]}`，每次至多 100 张不同的已指派执行单。首次下发须为未来有效 UTC 时间，同一事务更新 `planned_at`、`scheduled_at` 和 `dispatch_mode: "immediate"`。已下发且计划相同的任务返回当前状态，计划不同则拒绝。成功后按设备通知 MCP 队列。插件到点领取，忙或离线时保留队列。现有单单发起入口继续支持立即入队或按原计划下发。
- DSH 执行器通过 `beacon_list_assigned_tasks` 读取当前设备的执行单状态摘要，接受可选 `task_id` 精确查询，或用 `limit`、`before` 翻页（默认 50、最大 100）。返回 `tasks` 与 `next_before`，含计划时间、排队方式、当前步骤、完成量、待人工原因及最后更新时间。凭据只能访问本客户指派给本机的执行单。插件发起指定任务用 `beacon_dispatch_task({task_id})`，复用同一派单事务并保留已有计划。插件以中台状态为准，首次连接、刷新或重连时重新读取。

### 单次执行的步骤快照兼容

- 新版管理端建单可传 `planned_at`（UTC ISO 8601，创建时须为将来的时间）及现有可选 `orchestration`。设备日程编辑只调整执行时间。已有步骤快照仍按原记录展示。快照最多 30 个动作，每一步仍包含 `id` 和 `action`（1 至 80 个字母、数字、下划线或连字符）、`label`（1 至 120 字符）及 `description`（1 至 400 字符）。
- 执行种类、目标和输入输出标准继续由 Beacon 的模板确定。DSH 若能接收编排，在 `beacon_register.supported_task_types` 对应版本上附带 `workflow_actions`（至多 50 个唯一的动作 ID），并声明并发协议 1。中台校验指定的执行器支持全部动作，领取时再核对实际会话的能力。未声明能力的现有 DSH 仍可执行未附带编排的定时单。
- 编排执行单的 `beacon_claim.task` 增加 `orchestration`，包含 `schema_version: 1` 和原样锁定的步骤。插件按顺序把 `action` 映射到同一模块的本机处理器，使用步骤 ID 作为 `step_id` 回写。中台已预设工作流，此类 `beacon_step` 省略 `workflow`。继续按现有规则回传进度、证据和结果。脚本、账号登录态、Profile 与本机工具实现留在 DSH，编排描述按文本处理。
- 管理端建单可传可选的 `step_waits`，数组最多 99 项。每项含唯一的非首步 `step_id`、非负整数 `min_ms` 与 `jitter_ms`，单次等待上限为 6 小时。步骤 ID 必须属于锁定编排或模板固定工作流。执行器通过并发协议 1 的 `beacon_register.step_waits: true` 声明支持，建单和领取均检查。领取返回已锁定的 `step_waits`，执行单详情也可读取。
- 单次建单可随 `planned_at` 传 `start_jitter_seconds`（0 到 86399 的整数）。在基础时间到基础时间加该上限之间取一个时刻，保存为本次锁定的计划时间。幂等重放沿用第一次保存的结果。

### 每日执行计划

- 管理员通过 `GET /daily-plans` 列出本客户计划；`POST /daily-plans` 保存固定的指派建单配置，另传 `local_time`、`time_zone` 和 `jitter_seconds`。重放原幂等键返回同一计划。复用建单校验，支持项目、角色、目标数量、编排和步骤等待。计划的目标不保存绝对截止时间，执行每次新建会话。计划时间窗口不得跨本地日期。
- `PATCH /daily-plans/{plan_id}` 传 `{enabled: boolean}` 暂停或启用。同一值重复提交不重设启用时间。新建或重新启用时开始下一次当地基准，正好处于基准可生成当天的单。中台按 02 文档自动生成并下发当天已到基准的单，复用定时队列及 MCP 通知。

## 入口 Agent

使用 Streamable HTTP 连接 `/api/v1/entry/mcp`，以客户管理 Bearer 令牌确定工作台。执行器凭据与浏览器会话不得调用。参数见[入口工具定义](../../task-center/entry-mcp.ts)和[共享字段](../../task-center/contracts.ts)。下表按用途分组，查询工具按需调用。

| 工具 | 用途与边界 |
|---|---|
| `beacon_list_templates` | 返回入口支持的模板、目标和计量单位。导入占位项目时可传 `include_drafts: true`，占位模板不能执行 |
| `beacon_list_projects` | 读取当前工作台与项目，可传 `task_type_id` 筛选。列表省略资料正文 |
| `beacon_list_agents` | 必传 `task_type_id`。项目执行附 `project_id` 核对账号绑定。互关 v2 未提供项目或项目缺资料时返回空列表。配置就绪的设备可能离线 |
| `beacon_import_project` | 传 `task_type_id`、`name`、`objective`、`idempotency_key` 和 `source_key`。来源只传 SHA-256 小写十六进制摘要。可选字段见[项目接口](#项目与员工运行) |
| `beacon_create_execution` | 必传 `task_type_id`、`task_name`、`target_executor_id`、`idempotency_key`。项目单另传 `project_id`、`role_name`，续接时传 `resume_from`。只有支持目标的模板可传 `goal` |
| `beacon_dispatch_execution` | 仅用户要求发起时传 `task_id`。发起已有单保留原计划。重发复用同一单 |
| `beacon_list_contents` | 列出本工作台已下发的运营数据名称、版本与摘要 |
| `beacon_put_content` | 传 `name`、递增正整数 `version` 与 JSON 字符串 `payload`，内容最多 512 KiB。名称限 `chat.jobs`、`chat.reply-templates`、`screening.job-companies`。执行脚本另走脚本接口 |

建单与发起复用中台事务，首次建单为 `pending` / `enqueue`。入口建单不接收浏览器配置、站点动作、模板变更、`dispatch_mode` 或 `planned_at`。业务截止时间 `goal.due_at` 不安排启动。查状态用管理端 `GET /tasks/{task_id}`，定时与批量下发见[日程接口](#任务执行看板和日程编排)。

### 入口 Agent 上传职位 JD

使用相同的入口凭据。中台按确定性规则解析并保存草稿，不调用模型，不创建或发起执行单。

- `beacon_upload_jd` 传 `text`（最多 100000 个 UTF-16 代码单元）或 `docx_base64`（原件最多 3 MiB）之一。成功返回 `jd_id`、`version`、`status=draft`、`format`、`sha256`、创建时间和结构化字段。重复上传返回原版本。指定本工作台的 `jd_id` 可追加版本。原件已属另一档案返回 409，无效输入返回 422。
- `beacon_list_jds` 按档案 ID 倒序返回最新版本摘要，`limit` 默认 20，最多 100，`before` 使用上一页 `next_before`。
- `beacon_get_jd` 按 `jd_id` 读取最新草稿或指定 `version`。只有显式 `include_source=true` 才附带 `source`（`text` 或 `docx_base64`）。越权与不存在均返回 404。

## 项目与员工运行

- `GET /projects` 可按 `task_type_id` 筛选，`GET /projects/{project_id}` 读取档案。`POST /projects` 接收 `task_type_id`、`name`、`objective`、`idempotency_key`，以及可选 `source_key`、`account_id`、`allow_parallel` 和适用的 `materials`。重导更新同一项目的名称和目标，显式提供时更新账号和并发开关。`PATCH /projects/{project_id}` 修改名称、目标、账号、并发开关或适用的项目资料。模板不可更换。
- 建单额外支持 `project_id`、`role_name` 和可选 `resume_from: {task_id, claim_id}`。项目执行必须填写角色，账号从项目带出，目标设备、账号和模板锁定在本次执行。旧建单保持有效。`GET /tasks` 支持 `project_id`，列表、统计、执行器按项目过滤。
- 客户的执行器列表提供当前执行记录，包括任务和项目名、角色名、当前步骤与业务完成量。会话记录从执行详情读取。普通 DSH 会话默认仅上报正在运行的数量。用户可明确批准观察本机的一条普通会话。

## 原生执行插件并发协议

- 在 `beacon_register` 增加可选 `plugin_id`、`protocol_version`、`max_concurrency` 和 `account_ids`。DSH 使用 `beacon.dsh`、版本 1。容量空值表示本机不设固定条数。账号只登记客户给的账号 ID。尚未声明协议的旧插件至少保持原串行接入行为。
- 协议 1 的 `beacon_claim` 提供 `available_account_ids` 和 `allow_unbound`，仅从此次插件报告资源允许的账号和无账号执行中领取。插件通过本地映射独占每个 Profile，将不同领取分别关联浏览器任务空间和 DSH 会话。登记、领取和重连不传 Profile 标识。
- `beacon_presence` 上报浏览器状态以及普通会话运行数量，连接断开或状态过期时显示未知。`beacon_session` 用持有的 `task_id`、`claim_id` 登记唯一 `session_id`。同一执行器上的同一会话只允许一个执行单持有。
- 经用户批准后，DSH 本机插件可配置一条明确的普通会话 ID 和展示名称。`beacon_presence.observed_session` 上报该会话的名称、`running` 或 `idle` 状态，以及 DSH 已有的待办步骤摘要和状态。该会话拥有运行中的后台作业时也视为运行中。当前暂无步骤时可显示最近一次已记录的待办，标记为历史步骤。员工卡将它显示为 DSH 观察，沿用实时状态过期规则。观察不创建执行单、不发指令，不上传对话、文件或工具参数。
- 用户单独批准的诚猎通上架批次，可在观察会话的本机配置增加 `actionTrace`。用绝对目录、文件名前缀和 UTC 起始时间限定批次，可指定截止时间。插件只读匹配的常规 JSONL 日志，不跟随文件符号链接。仍在观察的日志在本机聚合为浏览器上架或上架完成状态。截止时间已过的批次可通过 `beacon_presence.observed_session.action_runs` 回看最多 12 次历史记录，包含匿名 `run_id`、白名单动作状态和实测 `duration_ms`。逐动作只用于历史回看，保留脱敏回读判据。过期观察沿用既有规则。
- 未配置 `postingJournal` 时，本机 `observeSession.postingProgress: true` 为已批准的普通会话启用 DSH 工具 `beacon_posting_progress`。同一批次沿用一个本机 `run_key`，`position` 从 1 开始，目标已知时可提供 `total`。开始与中台确认资料及流程时报告 `preparing`，开始操作浏览器时报告 `publishing`，确认当前岗位提交成功时报告 `posted`。明确还有下一岗位时报告 `next`，下一岗位可从再次确认资料或浏览器上架开始。整个任务实际完成才报告 `finished`。正在执行的阶段可以报告 `waiting_human` 或 `failed`。重复报告不会重复计量。该工具只接收上述事件和数字，不操作招聘网站。
- `beacon_presence.observed_session.posting` 在实时视图同步 `phase`（`prepare` / `browser` / `posted`）、`state`、已确认时的 `decision`（`next` / `done`）和已知的岗位序号与累计数量 `job`（`position`、`completed`、可选 `total`）。准备、浏览器上架、上架完成和两个去向用同一横向画布显示。上架完成仅代表当前岗位。浏览器日志只可证明浏览器阶段和岗位提交结果。岗位总数、准备工作及批次去向按 DSH 工作流的实际报告显示。快照按客户和已观察会话展示。不上传原始回读、文件名、路径、截图、岗位资料或本机 `run_key`。
- 上架脚本可在 `beacon_posting_progress` 提供事件发生的 UTC `occurred_at`（带毫秒），省略时由插件在接收事件时记录。插件按当前岗位随已有 `posting` 上报最多 64 条有序 `timeline` 区间，包含类型、`started_at` 和已结束时的 `finished_at`。阶段切换结束上一段，重复事件保留原时间。中台验证区间顺序后计算 `timings`，合并同一阶段的多段执行耗时，按发生顺序保留独立风控区间。完成和继续分支在选择时记为即时节点。只读接口返回中台计算的耗时和运行中的计时起点。未记录的历史耗时显示为空。
- 已确认的浏览器风控使用 `risk_control` 上报。当前浏览器执行计时停止，并在其后插入红色「遇到风控」节点，显示待人工并开始等待计时。人工处理后再次报告 `publishing` 时结束等待，保留该节点和耗时并重新开始浏览器执行计时。通用失败、历史中断和普通待人工不会推断为风控。此观察事件不更改执行单状态，也不执行任何站点操作。
- 上架脚本提交后、等待平台结果前报告 `confirming`，此时 `phase: posted`、`state: running`，岗位数保持不变。平台明确确认后报告 `posted` 并结束核验计时。核验阶段遇风控时，区间的 `after: posted` 将红卡放在核验卡之后，恢复时须先用 `confirming` 恢复核验。仅当前实际执行的一个节点播放动效；风控待人工、决策与完成态使用静态状态。
- 上架暂时执行失败后，只读复查若实际发现平台验证码或安全限制，允许单独追加 `risk_control`。此事件记录复查时刻并开始人工等待，已结束的执行区间保留原结束时间。
- 已批准的本机会话可配置 `observeSession.postingJournal`，限定一个常规 JSONL 文件、批次 UUID 及已核对的历史完成数。脚本持久化连续 `seq`、`run_key`、`position`、可选 `total`、`event`、`occurred_at`。插件逐条校验、按序上报并在收到 MCP 确认后推进；断线重传保留原时间，启动时可从该文件恢复。启用该文件后，插件按脚本事件同步阶段，不再为该会话注册 `beacon_posting_progress`。`posting_history` 可携带最多 12 条批次内已确认的历史岗位快照。原始文件和本机批次标识留在设备。

## 小红书业务

验证和登录提示按[页面异常处理](../xiaohongshu-human-ops.md#页面异常处理)原页刷新一次后复核。部分检查可能直接上报异常，见[已知差异](../xiaohongshu-workflows.md#已知差异)。

### 小红书私信互关 v2
- 复用小红书账号登记、绑定、项目创建、编辑、详情和入口导入。项目列表省略资料。互关只接受 01 中对应的 materials。项目详情在已配置账号和资料时提供当日 daily_quota。
- 互关单须从项目创建，沿用定向建单、发起执行和每日计划。不得传入单次 goal 或覆盖项目参数。仅允许协议 1、明确声明 xiaohongshu_mutual_follow 版本 2 且 ready、绑定本项目有效账号的 DSH。建单和首次下发时校验，项目换绑后旧单不得发往新账号。领取时还须报告该账号可用。v1、评论能力和历史复盘均不能替代。
- beacon_claim 返回 params.objective、params.materials（keywords、talk_tracks），另附 daily_quota。后者含 date（北京时间 YYYY-MM-DD）、time_zone（Asia/Shanghai）、daily_follow_limit、daily_message_limit、followed_count、completed_count、remaining_follows、remaining_messages、stop。重放同一领取保持原额度基准，返回扣除本次已确认进度后的余量。跨日或 stop 为真时只允许收尾。
- 固定步骤 check、outreach、finish。仅在 outreach 步骤接受新增计数。beacon_progress 传 task_id、claim_id 及本次领取的绝对累计数 followed_count 和 completed_count，按 02 校验，返回两项本次累计及更新的 daily_quota。仅回读确认后逐个上报，等中台回执后再继续。预演、跳过和未确认均不计数。成功结果仅含 followed_count、completed_count 和 completed_unit（人），主指标为已确认私信触达。

### 小红书评论获客 v2
- 管理员 POST /api/v1/accounts 提交 site_id（xiaohongshu）、executor_id 和 label（业务别名）。按客户、站点、执行器和别名幂等登记，返回 account。GET /task-catalog 提供该客户账号。执行器只登记本机绑定的账号 ID。DSH 面板将账号 ID 绑定到本机可用 Profile，禁止不同小红书账号共用同一 Profile。未绑定时禁止回退到默认 Profile。
- 项目创建、编辑、详情和入口导入支持 01 中的 materials。项目列表不返回资料正文。执行只通过项目建单，目标按确认发布的评论条数计量。
- DSH 通过当前领取读取一次已绑定的脚本，按账号分开台账，按领取分开浏览器空间。按登录检查、搜索、读取笔记、读取评论、回复处理和收尾顺序回写，循环处理过程中只累计已确认的回复。无目标时如实标注跳过。插件仅允许选择当前项目的关键词及话术，本机未显式开启发送时仅预演。按[页面异常处理](../xiaohongshu-human-ops.md#页面异常处理)复核登录和验证提示。频控或发送未确认时停止并转人工，禁止自动重发。
- 原生插件的 beacon_account_list 只返回当前客户分配给该执行器的小红书账号 ID、别名和状态。DSH 面板从这里选择待绑定账号，绑定后刷新登记。
- 管理员在对应设备重新登录后，可通过 PATCH /api/v1/accounts/{id} 提交 status 为 active，恢复本客户已登录失效的小红书账号。重复请求返回当前账号，禁止恢复已停用账号。

## DSH 连接检测、同步与更新

- 面板和普通会话工具 beacon_maintenance 提供 check、sync、update。check 调用当前原生 MCP 会话的 beacon_status，校验设备身份及 online 回执，记录实际往返耗时、上次成功通信时间和最近检测结果。90 秒未确认即标为待检查。浏览器和任务能力与中台连接分别显示。
- sync 重新登记本机能力，刷新分配的账号、运营资料，调用原生 beacon_sync_status 核对本机已登记的模板及脚本可用性。只返回本客户本执行器相关的当前模板版本及脚本是否可用，不提供历史版本或脚本正文。资料、模板和脚本依旧按各自的建单与领取规则生效，不更换运行中的内容。
- update 执行检测和同步，立即检查签名发布。仅显式手动更新可覆盖普通手动策略。自动策略在启动和每五分钟检查。并发请求合并，升级前暂停领取，等待进行中的领取和任务完成，验签安装，安装失败尝试恢复旧包。使用宿主提供的 HMR 接口尝试加载；缺少接口、宿主要求重启或旧实例仍在运行时提示重启，不强制退出 DSH。仅新版重新登记才能确认运行版本变化。
- beacon_presence 可附带 maintenance，含 update（disabled、checking、unpublished、current、newer、available、drain、install、installing、reloading、restart_required、failed）、paused、可选 target（正式版本号）、sync（unknown、syncing、ok、partial、failed）和可选 latency_ms。工作台执行器页按原会话有效期显示。禁止包含令牌、本机路径、Profile 和原始错误。

### DSH 远程维护

- 管理员在当前工作台的执行器详情显式发起 `POST /api/v1/executors/{executor_id}/maintenance`，传 `request_id`（UUID）和 `action`（`reload_beacon` 或 `restart_dsh`）。沿用管理员鉴权、工作台隔离和浏览器写请求来源校验。仅向在线且已声明对应能力的指定设备发起，同设备同时至多一个操作。同设备的同一请求 ID 和动作在 24 小时内重放返回原状态，动作冲突拒绝。
- 设备通过原生 MCP `beacon_remote_maintenance` 上报本次插件实例及宿主进程的随机标识和可用动作。服务只接受当前登记的原生连接，通过轮询返回本机操作。远程指令只含动作及请求 ID，不接收脚本、路径、命令参数或凭据。工作台只显示可用动作和最近操作状态。
- 设备收到操作即暂停领取（包括手动领取），等现有领取、普通会话和后台作业空闲，且本机无并行安装，再向中台请求一次性执行许可。远程热重载优先通过 Cordis 实例重载接口重新加载 Beacon；有待激活的安装时使用原宿主 HMR 接口并指定 Beacon 插件；宿主要求重启则状态为 `restart_required`，未观察到替换则为失败。远程重启仅在宿主能查询会话和作业，且能识别为本机插件所在的 macOS 或 Windows 桌面 DSH，或本机管理员配置了可执行的绝对路径 `remoteRestartExecutable` 时开放。内置脚本通过系统正常关闭当前桌面 DSH，确认原进程退出后再用原可执行文件启动。配置的本机程序须遵守同样的正常重启约束。中台不能传命令、参数或路径，关闭超时终止本次操作。普通签名更新继续只提示重启。
- 操作状态为 `waiting`、`running`、`succeeded`、`restart_required`、`failed` 或 `expired`。中台以同机新插件实例的回连确认热重载，以同机新宿主进程的回连确认重启。仅 MCP 重连或启动程序退出不能确认成功。中台等待或回连超过 10 分钟标记过期；旧宿主在开始重启 90 秒后仍运行则报告失败。维护请求和回执仅保留在中台内存，中台重启后未完成的请求不能重新下发。设备断线、过期或许可回执不明确时不得猜测授权后执行。每台设备最多保留 64 条未过保留期的请求。

## 报错日志

- 管理员通过 `GET /api/v1/error-logs` 查询当前客户的报错日志。可选 `source`、`executor_id`、`task_id`、`code` 精确匹配，`from`、`until` 按 UTC 发生时间左闭右开。按发生时间、ID 倒序。limit 默认 50、最大 100，before 取上页 next_before。返回 logs 与 next_before，不返回客户标识或去重键。查询日志本身的错误不写入日志。
- 已注册的原生插件使用 `beacon_report_error` 上报一次故障。请求必填 request_id（UUID）、occurred_at（UTC ISO 8601）和固定 code，可选 cause（固定系统原因）、http_status、exit_code、target（目标版本）及 rollback（restored、failed）。仅接收 30 天内且不超过中台当前时间 5 分钟的记录。中台按已验证的会话补全客户、执行器、平台、当前版本，按错误码确定阶段，拒绝自由文本和多余字段。同一客户、设备和请求 ID 原样重发返回同一 log_id，内容冲突返回 409。
- 新插件在工具可用时以 `beacon_register.error_reports: true` 声明详细上报，断线期间仅在内存中暂存有界的脱敏记录，重连后按原键重传。旧插件不需要升级即可由中台按现有状态首次观察到的更新失败、同步失败和浏览器离线留痕，连续相同状态不重复记，不推测原因。原 presence 数据结构不变。
- 工作台提供「报错日志」，支持按时间、来源、设备、任务、错误码筛选和查看详情，支持跳转关联任务。没有上报的历史故障不补造。
- 在执行器详情进入「查看报错」默认带上该机 executor_id 和 scope=installation，仅查询该机插件安装与更新相关记录。rollback=failed 时可附带 rollback_cause 和 rollback_exit_code，取值范围与 cause 和 exit_code 相同。命令输出只在本机识别允许的系统错误码。旧插件需重启以及浏览器 Profile 未匹配按会话状态变化记录，不保存 Profile 标识。未接入中台的首次安装不在上报范围内。

## Windows DSH 定向复盘

- Windows 原生插件在并发协议 1 下、有可用 sessionQuery 服务时登记 dsh_ego_history_review@1 就绪。其他设备不登记此能力。复盘和原有文件盘点互相独立。正常检查 EGO 服务及可用 Profile 列表，复盘无需默认 Profile 或已绑定的业务账号。
- 管理员通过 POST /api/v1/tasks 指定任务名、模板、执行器和幂等键。可加 planned_at。仅复盘支持可选字段 review_scenario，取值为 xiaohongshu_mutual_follow、douyin_mutual_follow、xiaohongshu_leads、douyin_leads，锁定为 params.scenario。省略则核对全部四项。仍需发起执行，遵守原有领取时刻。
- 任务会话只开放 beacon_ego_history_review。collect 分页提供脱敏事实，按 Windows 的实际调用、回执和静态线索归并共用动作。check 在本机预检草案，仅给出脱敏的结构和证据提示，不提交结果。finish 只接受动作、流程和缺口。插件补入统计和证据编号，中台按锁定结构、站点、场景和证据关系校验。全量缺资料转人工，单场景测试确无证据时明确列出缺口。全程不执行历史脚本、不读取对话正文、不开站点、不发送、不关注、不改动历史文件。
- 管理员审定后用 PUT /api/v1/tasks/{task_id}/ego-rules 提交 version、actions、flows。仅完整复盘成功单可用，目标锁定为该执行器。动作必须来自本单并有对应成功回读，流程只能组合审定动作，逐步核对同站证据。相同版本相同摘要幂等，降版或同版不同内容返回 409。
- 已鉴权的目标 Windows 执行器通过 beacon_content_list/get 读取逻辑名 ego.rules。其他客户、设备和普通内容接口均不可见。验摘要后动态注册 beacon-ego-operations Skill，通过 beacon_presence.ego_rules 回报 version 和 sha256。规范只描述复用方式，不包含可执行代码或新增执行权限。缺少动作先停止、报告并等待人工批准，禁止另写临时脚本。

## 管理员实时看板与移动工作台

- 中台通过 beacon_presence 的输入结构声明可选 ego_profiles。插件只在中台支持时发送，复用本机探测结果。checked_at 为 UTC ISO 时间。items 每项包含 id、available、tasks、accounts 和可选 is_default。ID 在设备内唯一，每个任务类型和本机登记的账号至多关联一个 Profile。至多 200 项，优先保留已绑定项，有过滤或截断时标记 truncated。未收到清单不等同于检测到零个。
- 沿用 GET /api/v1/executors 的管理员鉴权、客户隔离、no-store 和当前连接状态过期规则。只在内存处理，清单不是任务输入，不能用它远程换绑。设备页在手机和桌面均可查看最近检测时间与各项绑定。
- GET /api/v1/execution-board 对正在运行且已知步骤的任务返回当前领取的 steps，只含锁定的步骤名称与回执状态。没有回执的步骤标记 pending。前台沿用两秒轮询，详情和今日看板动画只表达实际执行状态，禁止用时间推算完成度。
- 工作台可作为 PWA 添加到手机主屏幕，启动到今日看板。离线只缓存公开静态资源，禁止缓存 API、会话、任务、附件、Profile 和下载包。离线时标明离线并停止实时动画，恢复后重新读取。支持减少动态效果偏好。

## Windows 项目核对与自动化入口

- 复用管理员 POST /api/v1/tasks 定向创建 dsh_ego_project_review@1 和原有派发、回写接口。只有 Windows 原生协议 1 可注册此能力。独立单次执行，不含项目、业务参数、账号、脚本、编排、续接、等待配置或每日计划。专用会话只有一个只读采集工具。中台校验固定结构与来源键唯一性，结果只供核对，不能发布为动作规范。
- Windows 插件的「自动化任务」与设置列出四项业务。展示实际注册能力或草稿的差异、当前设备的明确 Profile 与来源候选的对应关系。未配置、不可用、待验证和就绪分别呈现。允许从本机核对候选，原名与历史 Profile 线索留在本机。显示入口不增加可领取能力，未就绪的模板不允许执行业务操作，原有小红书评论获客入口保留，复盘与项目盘点不混入业务任务。

## 两站业务规范的审阅

- GET /task-catalog 的四项社媒模板与 Windows 插件相应入口展示同一版待审规范。ego_standard 为可选的只读展示字段，含步骤、判断、EGO 可见动作与回读、跳过和停止条件、现有实现参照与待验证项。原动作审定及发布条件不变，展示不得新增执行能力或生成脚本。
- 项目候选单还可回传按业务、动作归并的匿名 Windows 证据数量，分为调用、失败、明确回读和静态线索。只取本客户最近一笔成功项目核对的相应数据，标识来源执行单及设备。无证据时明确列为待验证，禁止把其他设备、其他业务或共用代码的存在当作本站执行成功。已有实现名仅供审阅，不作为可执行输入。

## 工作台显示别名

- 管理员 GET /api/v1/display-aliases 只返回当前工作台的显示别名，禁止缓存。PUT /api/v1/display-aliases/{kind}/{target_id} 仅允许给当前工作台可见的模板或执行器设置 alias，传 null 清除。相同内容重复保存幂等。别名独立于原有模板改名接口，不写到注册、领取、执行、回写或 MCP 内容中。
- 工作台在模板和执行器入口支持设置、清除，前台轮询同步至手机与电脑。别名只在展示时与原名并列，标识符、表单值、调用和权限不变。

## 历史兼容示例

`liepin_access_check` 已从[当前模板目录](../../definitions/task-types/)移除，保留在[测试夹具](../../tests/fixtures/task-types/)中。以下内容供核对历史执行记录和回归测试。新增模块见 [DSH 接入](../dsh-posting-plugin-integration.md)。

- 猎聘通只读核对（`liepin_access_check`）依次准备浏览器、进入猎聘通、核对登录与可见的岗位管理入口、上传截图并回传结构化结果。登录失效或出现安全验证时立即转人工。v1 历史任务使用锁定的输入及账号绑定。v2 从 DSH 本机插件配置读取站点入口和 Ego Profile，成功回写 `completed_count: 1` 和 `completed_unit: "次核对"`。v2、v3 的浏览器入口和 Profile 按领取报告的本机账号绑定选取；领取带账号而该账号在本机没有绑定时直接转人工，不使用默认 Profile 顶替。
- 猎聘 v3 的模板定义业务目标、结果和指标。核对的动作、名称、顺序及浏览器参数由 DSH 插件定义。`beacon_step` 首次开始时附带有序 `workflow` 清单，每项含唯一 `id`、`label` 和 `description`。原样重报仍幂等，已经锁定的清单不可修改。结果中的截图必须来自本次领取的步骤证据。v1 与 v2 继续使用创建时锁定的定义。
