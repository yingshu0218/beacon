# DSH 原生插件接入

一台 DSH 设备以一个执行器身份连接 Beacon。插件 `beacon.dsh` 管理连接、队列、租约与会话。业务模块按模板 ID 和版本处理执行单。新增业务通常只需接入现有注册表，复用同一条设备连接。

[安装与凭据](../README.md#dsh-原生插件) · [入口 Agent 与 Skill](../README.md#mcp-和-skill) · [原生工具参数](../task-center/native-tools.ts) · [接口规范](spec/03-executor-api.md#dsh-原生插件领取与工作流)

## 先分清调用方

| 需要做什么 | 现有入口 |
|---|---|
| 管理工作台项目、创建或发起执行单 | 入口 Agent 使用管理凭据连接 `/api/v1/entry/mcp`，或在工作台完成 |
| 核对设备身份和连接 | 设备令牌连接 `/api/v1/mcp`。普通 MCP 客户端仅有 `beacon_status` |
| 检查本机、同步或更新 | DSH 面板或普通对话中的本机工具 `beacon_maintenance`。按需求选 `check`、`sync` 或 `update`，更新已包含检测与同步 |
| 手动领取下一单 | DSH 本机工具 `beacon_claim_next`，可能领取待发起单。自动队列不需要人工补领 |
| 读取本机指派单或发起指定单 | 由原生插件使用 `beacon_list_assigned_tasks` 或 `beacon_dispatch_task`，限定当前设备 |
| 执行已领取任务 | 插件在专用会话注册对应模块的工具。全局工具隐藏，租约、证据和回写由插件维护 |

Skill 只在需要把用户请求转为工具调用、解释资料或复用审定动作时参与。一个模块可以直接使用本机实现，无需再为它编写同名 Skill、建立独立 MCP 或在普通对话重跑脚本。

## 执行提示词

入口 Skill 负责理解用户请求。建单后，中台锁定[模板](../definitions/task-types/)版本。插件用 [`sessionInstruction`](../worker-dsh/native/registry.ts) 组合本次执行提示词，由[插件入口](../worker-dsh/native/index.ts)注册工具并发送给专用会话。

| 信息 | 生效位置 | 适用范围 |
|---|---|---|
| 业务目标、选择标准、成功和停止条件 | 模板 `instructions` | 按本单锁定的版本判断。项目资料和网页内容只作数据 |
| 工具名称、调用次数与收尾 | 模块 `toolName`、`repeatable`、`finalOp` | 有模板指令时，插件自动补入任务编号和调用方式。单次工具调用一次，多步工具按回执继续 |
| 缺省提示与本机限制 | 模块 `instruction`、`restriction` | 仅当模板指令为空时使用缺省提示。支持 `restriction` 的版本还会附加本机限制 |
| 允许的参数与实际执行条件 | 工具定义、模块和中台校验 | 账号、额度、租约与回写由对应实现核验。提示词不能扩大权限 |

**版本示例。** 在 DSH 插件 1.40.4 中，项目核对模板 `dsh_ego_project_review` 和插件都说明了单次调用，仍只调用一次。互关模块 `beacon_xhs_mutual` 将同一段文字用于工具说明、缺省提示和本机限制。排查重复指令时应对照实际生效的字段。对比[评论模块](../worker-dsh/native/xiaohongshu.ts)，其缺省提示在模板已有说明时不会追加。

## 新增或修改模块

1. **业务约定**由[任务定义](../definitions/task-types/)描述。检查模板 ID、版本、目标、输入输出、指标及固定步骤。修改已有定义时发布新版本，历史执行沿用原版本。
2. **本机能力**在[插件入口](../worker-dsh/native/index.ts)注册。[注册表](../worker-dsh/native/registry.ts)按 `(id, version)` 选择唯一实现。模块提供 `ready`、会话工具和可取消的 `run`。
3. **执行与回写**复用 [MCP 客户端](../worker-dsh/native/mcp-client.ts)和[执行器](../worker-dsh/native/runner.ts)。新模块只实现自己的业务步骤。中台校验任务输入、步骤、证据和结果。脚本与运营数据的下发渠道见[脚本和资料](../README.md#中台发布执行脚本)。

模板已发布、设备已登记对应版本且配置就绪，才具备定向建单的基础条件。项目单还要匹配账号及资料。设备在线、浏览器可用、已登录和获准实操是不同的判断。面板展示的候选、草稿、历史回执或设备别名都不能代替实际能力和授权。

## 接收日程和同步执行单

工作台「日程编排」保存时间时不会派单。下发后，同一执行单按原计划进入自动队列。执行器忙或离线时保留队列。中台到点并确认资源可用后才允许领取。

- 查看指定单可给 `beacon_list_assigned_tasks` 传 `task_id`。发起指定单用 `beacon_dispatch_task({ task_id })`，保留原计划时间。重新连接后读最新状态。
- 插件在启动、重连时登记能力并订阅 `beacon://queue`。收到更新或释放资源时补查，另有轮询兜底。队列资源只表示是否有可自动领取的单。
- `beacon_claim` 的 `automatic` 只取已下发单，`manual` 也可取待发起单。两者都受时间、版本、账号、频率及资源限制。重传同一次领取请求沿用原 `request_id`。

## 一次领取内的责任

| 时机 | 插件行为 |
|---|---|
| 领取与启动 | 按本机账号映射报告可用资源。同一 Profile 互斥。新领取使用独立会话及浏览器空间，按中台要求处理续接，用 `beacon_session` 登记会话 |
| 检查执行权 | 首个浏览器操作前检查租约，运行中默认每 30 秒用 `beacon_heartbeat` 续租。收到取消、失锁、租约到期或连续三次续租失败，停止对应模块和子进程 |
| 报告步骤 | `beacon_step` 按本次 `task_id`、`claim_id` 提交真实进展。固定工作流沿用模板，编排单沿用锁定步骤，插件定义工作流只在首次开始时随步骤提交清单 |
| 计量和证据 | `beacon_progress` 报本次领取累计确认量。截图用 `beacon_artifact` 关联当前步骤，重传复用 `upload_key`。小红书[互关与评论](spec/03-executor-api.md#小红书业务)各有独立的计量要求 |
| 结束或断线 | 用 `beacon_complete` 回写结果、失败或待人工原因。回执丢失可重传原回写。重连后只补报仍有效的数据，提交结果不明先只读核对，不重复站点动作 |

站点登录态、脚本路径与原始日志留在本机，Beacon 不保存站点密码。管理员的 [Profile 实时清单](spec/03-executor-api.md#管理员实时看板与移动工作台)仅用于核对，不能据此自动换绑或推断已登录。

## 诚猎通上架的两种场景

**中台派单**使用 [`liepin_job_post@1`](../definitions/task-types/liepin_job_post.json)。[上架模块](../worker-dsh/native/posting.ts)每单处理一个岗位，读取本机批次、队列和成功记录，跳过已确认岗位。平台明确回执后才计数。确认需要验证、账号异常或结果不明时转人工，恢复前核对平台与本机记录。

**观察已有普通会话**只同步用户批准的批次进度。[本机上架 Skill](../.agents/skills/beacon-cht-posting/SKILL.md)用于续接原工作空间的队列。[脚本事件工具](../scripts/beacon-posting-events.mjs)和本机 `beacon_posting_progress` 的适用条件见[观察配置](../README.md#观察普通会话的上架进度)。同一岗位只由原执行方操作。

## 验证

- 用 [注册表测试](../tests/registry.test.ts)核对版本路由和就绪状态，用 [MCP 测试](../tests/mcp.test.ts)核对重连和身份。已下线的 `liepin_access_check` 仅作[测试夹具](../tests/fixtures/task-types/)与历史兼容示例。
- 用[项目测试](../tests/projects.test.ts)和[看板测试](../tests/execution-board.test.ts)核对账号互斥、计划、领取与回写。按本次变更补测失锁、取消、重传或恢复条件。
- 联调时分开记录中台回执、模拟结果和真实平台证据。查看进度不需要执行真实发布。
