# 01 核心对象

## 通用约定
- 实例主键是带前缀的 ULID，如 `task_01J...`。任务类型的复合主键和站点的名称主键见各表定义。
- 时间：UTC，ISO 8601 字符串，如 `2026-12-05T08:00:00Z`。
- 结构化字段：以 JSON 文本存储。
- 每张表都有 `created_at`、`updated_at`。
- `clients.id` 本身标识客户。sites、task_types、executors 为公共表。projects、tasks、task_events、artifacts、accounts 必填 `client_id`，所有读写按客户过滤。
- 中台保存执行数据及本规范定义的业务记录，包括职位 JD 档案和评论互动记录。各类业务记录都按客户隔离。

## 任务与执行数据

### clients 客户
| 字段 | 类型 | 说明 |
|---|---|---|
| id | text | `cli_` 前缀 |
| name | text | 客户名称 |
| domains | json | 开通的业务域，如 `["leads"]` |
| status | text | `active` / `disabled` |

### task_types 任务（模板）
定义文件在 `/definitions/task-types/`，服务启动时载入本表。主键为 (id, version)。
管理员预先定义模板。相同 ID 的不同版本属于同一模板，工作台在该模板下展示历史执行单。
`draft: true` 的定义用于占位，可创建项目，不能创建或发起执行单。
| 字段 | 类型 | 说明 |
|---|---|---|
| id | text | 如 `xhs_fetch_messages` |
| version | integer | 定义每改一次加 1 |
| domain | text | 业务域 |
| definition | json | 业务目标、输入输出结构、指标单位、所需执行器和站点。`executor_configured: true` 表示由已登记的插件持有运行参数。新模板的具体操作由插件定义。旧版本的 `workflow`、默认输入和执行说明继续随原版本保存 |

### script_packages 执行脚本包
每个逻辑脚本只发布一份当前版。同一 `name + version + platform` 的内容不可原地修改。历史源码仅在中台内部备份。
| 字段 | 类型 | 说明 |
|---|---|---|
| id / client_id | text | `scr_` 前缀，按客户隔离 |
| name | text | 逻辑脚本名，如 `liepin-publish-job` |
| version | integer | 从 1 递增 |
| platform | text | `any` / `darwin` / `win32` / `linux` |
| entry | text | 入口文件名，如 `publish-flow.js` |
| source | text | UTF-8 源码，最大 1 MiB |
| sha256 | text | 源码摘要 |
| api_version | integer | 执行器脚本接口版本，当前为 1 |
`(client_id, name, version, platform)` 唯一。中台按目标执行器上报的平台优先选精确平台，找不到时回退 `any`。

### task_type_scripts 模板脚本绑定
把一个模板版本绑定到一个逻辑脚本。绑定不改变模板定义和 `(id, version)`。
| 字段 | 类型 | 说明 |
|---|---|---|
| client_id / task_type_id / task_type_version | text / integer | 与模板版本对应 |
| script_name | text | 引用的脚本名 |
| api_version | integer | 要求的脚本接口版本 |
| pinned_version | integer | 旧数据库保留字段。新绑定留空，已有值不参与选择。 |
领取时按当前发布版本和执行器平台选择脚本包，把 `{name, version, platform, entry, sha256, api_version}` 锁进执行单的 `script`。已有的在途领取继续使用当次脚本。

### projects 项目
一个任务模板可创建多个项目，每个项目对应一项具体工作，不随每次执行重建。

| 字段 | 类型 | 说明 |
|---|---|---|
| id / client_id | text | `prj_` 前缀，按客户授权 |
| task_type_id | text | 单个模板 ID，创建后固定 |
| name / objective | text | 项目名称和业务目标 |
| account_id | text | 已登记账号，可在导入占位时留空，执行前须绑定 |
| allow_parallel | boolean | 默认 true。关闭仅限制同项目同时执行的记录 |
| source_key | text | 可空。导入来源的稳定 SHA-256 摘要。与客户和模板联合唯一 |
项目请求回执 `project_requests` 按客户和幂等键唯一，引用项目并保存请求时间。重放旧请求返回同一项目的当前档案。

### tasks 执行单
| 字段 | 类型 | 说明 |
|---|---|---|
| id | text | `task_` 前缀 |
| client_id | text | 必填 |
| task_type_id / task_type_version | text / integer | 创建时锁定版本 |
| task_name | text | 用户录入的任务名称。旧单为空时显示任务类型名称 |
| project_id / role_name | text | 项目和当次执行角色名称。历史无项目执行保留空值 |
| resume_session_id | text | 可选。由同一项目、同一设备上已经结束的历史执行推导。仅首次领取续接 |
| target_executor_id | text | 指定执行器 ID，创建后固定。旧单可为空 |
| status | text | 见 02 文档 |
| dispatch_mode | text | `immediate` 唤起执行器 / `enqueue` 等待主动领取。旧任务和未指定此字段的 API 调用默认为 `enqueue` |
| params | json | 本次执行的业务输入。支持设定目标的模板可保存 `goal`（目标数量 `target_count`、可选截止时间 `due_at`）；实际动作与站点登录配置由执行器提供 |
| priority | integer | 默认 0，越大越先执行 |
| executor_kind | text | 要求的执行器类型，如 `dsh` |
| account_id | text | 要使用的账号，可为空 |
| idempotency_key | text | 与 client_id 联合唯一，防止重复创建 |
| source | json | 创建来源：`{"entry": "...", "user": "..."}` |
| attempt / max_attempts | integer | 已尝试次数 / 上限 |
| scheduled_at | text | 最早可执行时间 |
| planned_at | text | 原计划执行时间，可空。定时执行单可在创建时设定，也可以在首次下发前通过日程设定或更新。未定时的指派单首次发起时设为发起时间。重试和人工重新排队保留原值。已有记录留空。 |
| orchestration | json | 可空。由 Beacon 在创建执行单时锁定的单任务编排快照，随锁定模板版本使用，格式为 `{schema_version: 1, steps: [{id, label, description, action}]}`。节点有序，ID 唯一，action 为执行器为该模板版本登记的本机动作。 |
| step_waits | json | 可空。建单时锁定的步骤等待参数，格式为 `[{step_id, min_ms, jitter_ms}]`。按后一步的 ID 配置，首步使用任务计划时间。历史单视为空。 |
| script | json | 可空。每次领取时按目标执行器平台锁定的脚本引用 `{name, version, platform, entry, sha256, api_version}`。为空表示执行器使用插件内置脚本。 |
| executor_id | text | 当前持有者，可为空 |
| claim_id | text | 当前领取事件的 ID，离开 running 时清空 |
| lease_expires_at | text | 任务锁到期时间，可为空 |
| started_at / finished_at | text | 可为空 |
| result | json | 结构化结果，可为空 |
| error | json | `{"code": "...", "message": "..."}`，可为空 |
| wait_reason | text | 进入待人工的原因，可为空 |
| flow_run_id / flow_step | text | 预留，当前为空 |
| workflow_runs | json | 按领取保存进展，以 `claim_id` 区分重试和人工重跑。记录执行器、领取时间、结束时间、当次状态和插件登记的 `session_id`，各步时间、状态、摘要和证据，以及有计量时的 `completed_count`。对于插件定义流程的版本，另存本次领取由插件声明的 `workflow` 快照 |

### task_events 任务日志
每次状态变化写一条，只增不改。
| 字段 | 类型 | 说明 |
|---|---|---|
| id | text | `evt_` 前缀 |
| task_id / client_id | text | |
| from_status / to_status | text | |
| actor_type | text | `system` / `worker` / `entry` / `human` |
| actor_id | text | 执行器、入口或人的标识 |
| claim_id | text | 离开 running 的事件记录对应的领取事件 ID，每次领取至多一条结束事件。其他事件为空 |
| request_id | text | 原生插件的领取幂等键。仅领取事件可填，按客户及设备唯一 |
| note | text | 可为空 |

### daily_plans 每日执行计划

| 字段 | 类型 | 说明 |
|---|---|---|
| id / client_id | text | `dpl_` 前缀，按客户授权 |
| idempotency_key | text | 与客户联合唯一，重放建计划返回原计划 |
| enabled | boolean | 是否自动生成执行单，默认启用 |
| local_time / time_zone | text | 每日基准时分 `HH:mm` 和 IANA 时区 |
| jitter_seconds | integer | 启动时间允许额外延后的秒数，窗口在计划本地日期内 |
| assignment | json | 待重复执行的已指派建单配置，包含模板、执行器以及适用的项目和步骤等待 |

每日生成的执行单在 `source` 保存计划 ID 和当地日期，使用计划 ID 与日期派生的执行单幂等键。模板版本和账号仍在每张执行单创建时锁定。

### artifacts 证据
文件存磁盘目录，本表只存路径。
| 字段 | 类型 | 说明 |
|---|---|---|
| id | text | `art_` 前缀 |
| task_id / client_id | text | |
| kind | text | `screenshot` / `log` / `file` |
| path | text | 相对存储根目录的路径 |
| claim_id / upload_key | text | 原生步骤截图记领取 ID 与上传幂等键，按客户、任务、领取及键唯一。原有证据可以为空 |

### executors 执行器
在客户视图中，一台执行器对应一张 AI 员工卡。每条执行单的角色名称随运行展示。
| 字段 | 类型 | 说明 |
|---|---|---|
| id | text | `exe_` 前缀 |
| name | text | 机器名，唯一 |
| kinds | json | 可用的执行器类型，如 `["dsh","codex"]` |
| status | text | `online` / `offline` |
| last_heartbeat_at | text | |
| token_hash | text | 访问令牌的哈希，不存明文 |
| native_registration | json | 原生插件最近一次登记的版本、支持的任务类型版本和相应配置状态；可包含执行器平台 `platform`、架构 `arch` 与脚本接口版本 `script_api`。任务能力可包含支持编排的本机动作 ID。旧设备可为空。 |

### sites 站点档案
定义文件在 `/definitions/sites/`。
| 字段 | 类型 | 说明 |
|---|---|---|
| id | text | 如 `xiaohongshu` |
| max_concurrency_per_account | integer | 默认 1 |
| max_tasks_per_hour | integer | 每个账号每小时上限 |
| min_interval_seconds | integer | 同账号两次任务的最小间隔 |
| notes | text | 页面要点和常见异常，供执行器参考 |

### accounts 账号
不存密码，登录态只在执行机的浏览器里。
| 字段 | 类型 | 说明 |
|---|---|---|
| id | text | `acc_` 前缀 |
| client_id / site_id | text | |
| label | text | 便于识别的名称 |
| executor_id | text | 登录态所在的执行机 |
| status | text | `active` / `login_expired` / `disabled` |

## 预留设计

以下对象尚未启用。当前单次编排与执行历史由 [执行单](#tasks-执行单) 的 `orchestration` 和 `workflow_runs` 保存。
- decisions：每次判断的输入、结论、置信度、是否被人工改判。
- flows / flow_runs：流程定义和流程实例。

## 职位 JD 档案

三张表均按 client_id 隔离。原件、不可变版本与档案指针在同一事务写入。
- job_descriptions 使用 jd_ULID，保存最新 version、title、company 和 city。仅表示待核对的职位草稿。
- job_documents 使用 doc_ULID，保存 format（text 或 docx）、原件字节的 sha256 和 Base64 内容。按客户、格式及摘要唯一。
- job_description_versions 使用 jdv_ULID，关联 jd_id、document_id，保存从 1 递增的 version 和解析快照 JSON。每个客户的同一原件仅对应一个版本，历史版本可回读。内部寻访说明和公司简介与公开描述分开保存。

## 小红书私信互关项目
- `xiaohongshu_mutual_follow@1` 保持占位。v2 复用项目、定向执行单、每日计划和领取记录。同一客户的同一小红书账号只对应一个互关项目，串行执行。其他模板的项目独立。允许先建档，配置齐全后才可建单。
- 项目 objective 写业务介绍和目标人群。互关的 projects.materials 为可空 JSON 文本，配置时同时给出 keywords（1 至 50 个关键词）、talk_tracks（1 至 100 条完整私信话术）、daily_follow_limit（每日新增关注上限）、daily_message_limit（每日私信触达上限）。资料合计至多 32 KiB，两个上限均为非负安全整数，0 表示当天停用，不设默认数值。不使用评论参考文件。
- 建单固定项目、账号、objective 和 materials 中的关键词及话术。两项上限只在中台项目中设置，领取时读取最新值。每次领取在 workflow_runs 保存初始 daily_quota、本次新增关注数 followed_count、本次私信触达数 completed_count 和最近一次新增关注是否还可计一次私信。只统计数量，不存收件人、消息记录或回关状态，不查评论表。

## 小红书评论项目
- 一个 xiaohongshu_leads 模板服务多个项目。每个项目绑定一个账号。同一账号可关联多个项目，单账号同一时刻只执行一单，每小时最多 12 单。
- projects.materials 为可空 JSON 文本。对外为对象，含 keywords 字符串数组、references 文件数组（name、text）和 talk_tracks 话术数组。仅此模板可配置参考文件。文件限 UTF-8 的 txt、md、csv、json，最多 8 份。关键词最多 50 个，话术最多 100 条，资料合计不超过 32 KiB。只保存文本，不保存本机路径或登录凭据。
- 导入可以先建空项目。执行须有账号、目标、关键词、参考文件和话术。创建执行单时由服务写入 params.objective 与 params.materials 副本，执行和重试沿用该副本，后续每日生成的单按生成当时的项目取值。

### comment_interactions 评论互动记录

第一期仅记录小红书评论获客中已发布、经页面回读确认的回复，每条回复一行。未选中的评论、跳过、预演、发送失败及未确认的尝试不进入本表。未确认沿用待人工和禁止自动重发规则。

| 字段 | 说明 |
|---|---|
| id / client_id | 主键前缀 `cmt_`，所有读写按客户隔离 |
| site_id / project_id / task_id / claim_id / account_id / executor_id | 中台从登录身份和本次领取确定归属，历史记录不随项目换绑变化 |
| completed_count | 本次领取内该条发布的累计序号，从 1 开始 |
| keyword / note_id / note_title / note_url | 本单搜索词、来源笔记 ID、标题（无标题可为空串）及笔记链接 |
| user_id / nickname / profile_url | 目标评论作者的平台用户 ID、昵称及主页链接。平台用户 ID 取自评论作者，和小红书号分开 |
| comment_id / parent_comment_id / comment_text / comment_date_text | 目标评论 ID、所属主评论 ID（主评论时为空）、页面原文、页面日期标签（可空，保留“昨天”等原始文字） |
| our_comment_id / reply_text / posted_at / status | 回读到的我方新回复 ID、页面原文、执行器确认发布的 UTC 时间、固定为 `posted` |

- 发送前从目标评论节点读取原文与作者，核对回复对象。排除发送前已有回复，回读确认归属和内容后才上报，保留原文的空格、换行和表情。中台按站点与 ID 生成笔记和用户主页 HTTPS 链接，不接收页面 URL、凭据或 Profile。
- 沿用 03 的 `beacon_progress`。小红书 v2 插件逐条附加可选对象 `interaction`，字段为上表从 keyword 到 status 的业务字段（去掉两个链接）。关键词和回复须与建单时的资料一致。仅接受有效持有者在回复步骤提交的新记录。新记录的序号为当前累计数加一，和计量在同一事务写入。响应含 `interaction_id` 和累计数。旧插件只报数量时沿用原规则，最终结果结构不变。
- `(client_id, site_id, our_comment_id)` 和 `(client_id, claim_id, completed_count)` 分别唯一。有效领取内原样重报返回原记录和当前数量，冲突拒绝。传输重试只重传数据，持续失败保留本机待核对文件并转人工。退出运行后已接收记录保留，失锁禁止写入。
- 管理员通过 `GET /api/v1/projects/{project_id}/comment-interactions` 读取当前客户的项目记录。支持 task_id、account_id、keyword、q（昵称、用户 ID 或双方原文）、from、until（posted_at 的 UTC 左闭右开区间）。按记录 ID 倒序分页，limit 默认 50、最大 100，before 取上页 next_before。返回 interactions 和 next_before。工作台从项目和执行单进入，可查看双方原文、打开笔记和主页、按筛选条件导出 Excel。

## error_logs 报错日志

- 每个客户独立保存最近 30 天的故障记录。主键 `log_ULID`，必填 `client_id`、`source`（api、task、executor）、`code`、`stage`、`occurred_at`、`dedupe_key` 和 JSON 文本 `details`。可选 `executor_id`、`task_id`。时间使用 UTC，`created_at` 为中台接收时间。按客户和发生时间索引，`(client_id, dedupe_key)` 唯一。
- 任务从运行中转入失败、重试或待人工时，在同一事务内按事件留痕。保存实际执行器、领取 ID、尝试次数和已知原因码，未知原因只存分类。任务之后重试或成功不覆盖旧记录。日志写入失败不得改变任务状态、阻断原请求或递归记录。
- 接口只记录已鉴权并能确定客户的错误。详情限服务端路由模板或已注册工具名、状态码、已知版本、平台、失败阶段、固定原因码、退出码、回滚结果及上述任务关联字段。禁止记录账号、凭据、Profile、原始异常和堆栈、路径、实际请求 URL、请求与响应正文、业务原文。
- 按发生时间计算保留期。过期记录立即不可查，由中台巡检按客户清理。只用于诊断，不触发执行、补发、重试或状态变更。
- 已接入执行器安装插件时，按获取清单、验签、准备、下载、验包、写入、安装、版本复核、热重载分别定位。回滚结果附在原始故障上，回滚失败可另外保存固定系统原因码和退出码，不覆盖安装失败原因。工作流可记录当时失败步骤的序号，不保存步骤原文。

## Windows EGO 历史复盘与动作规范

- 使用 `dsh_ego_history_review@1`，只向同一客户已登记此能力的 Windows DSH 指派独立单次任务。默认同时检查小红书和抖音的私信互关、留言获客。可选择其中一种场景做单次定时只读测试。沿用已有任务状态、工作流、定时和幂等机制，禁止绑定业务账号、项目、续接、下发脚本、编排、步骤等待或每日计划。
- 结果为待审草案。有界读取本机历史的工具调用及其结果、相关工作区的脚本和运行记录。原始记录、会话标识、路径、原文、账号、Profile 和凭据留在本机。仅上报匿名证据、脚本摘要与依赖、扫描范围、跳过和截断数、动作与站点流程、失败原因与缺口。脚本静态线索、尝试、失败和明确回读分开。脚本建议不能触发文件操作。
- 对每个场景只报告可用 Profile 数、历史显式引用数、两者交集数和任务绑定状态。未绑定、已失效、与历史冲突、没有历史依据和已匹配分别记录。不得据此推断登录状态、换绑或使用默认 Profile 代替。
- 正式动作目录复用 `executor_contents`，按客户和执行器独立存储 `ego.rules.<executor_id>`。内容仅含经人工选择、有回读证据的通用动作和站点流程。版本是正整数，摘要为内容 JSON 文本的 SHA-256。完整复盘与单场景测试均不自动发布。

## 管理员实时查看 EGO Profile

- 复盘结果继续只保存匿名统计。每台 DSH 将当前探测到的 EGO Profile ID、可用性、是否默认、明确配置的任务类型与本机已登记的账号绑定单独放入当前 MCP 连接的实时状态。已绑定但未探测到的 Profile 标为不可用。不可用、未上报和未绑定是不同状态，默认 Profile 不视作业务任务的明确绑定。
- 清单仅供所属客户的管理员核对。禁止写入数据库、日志、任务结果或离线缓存。不上传浏览器目录、登录信息、Cookie、令牌、网页内容或会话正文。探测失败、设备断线、超时后不继续展示过期清单。不依据清单自动创建绑定或换绑。

## Windows 两站项目候选

- dsh_ego_project_review@1 是面向指定 Windows DSH 的只读单次项目盘点。业务范围只有小红书和抖音的私信互关、留言获客。沿用独立复盘的权限、领取和状态规则。任务结果为待确认的候选清单，禁止自动建档、编辑项目、发起原计划或更换账号及 Profile。
- 仅在本机用 DSH 计划元数据、关联的工作区登记、根目录项目说明、历史工具事件及相关脚本线索核对。不读取聊天正文，不执行历史脚本，不访问站点。排除本次及 Beacon 自己的指派任务，静态文件不能证明运行。计划启用、暂停、结束、仅见运行线索与仅见静态线索分别展示，不把计划投递时间当作业务执行成功时间。
- 中台仅接收固定业务分类和来源类别、脱敏代号、来源 SHA-256、状态、最近工具执行及计划投递时间、数量和缺失信息。按设备内的计划或工作区稳定来源与业务分类去重。工作区存在多条同类计划时不得把无明确归属的历史任意分配。原计划、项目原名、指令、路径、ID 原值、账号和 Profile 不进入候选结果，管理员逐项核对后才可另行使用原有项目导入接口。

## 模板和执行器的前端别名

- display_aliases 仅保存给真人识别的显示偏好，使用 (client_id, kind, target_id) 作为唯一键，kind 为 template 或 executor。alias 为 1 到 60 字的单行显示名，保留 UTC 创建和更新时间。按工作台隔离，同一用户的手机与电脑均读取当前工作台的设置。
- 不覆盖既有名称、模板名称覆盖项、ID、版本、历史快照或认证信息。相同别名可以存在，展示时同时保留原名或唯一编号。禁止按别名寻址、派单、认证、修改执行绑定或改变模板。
