# 01 核心对象

## 通用约定
- 实例主键是带前缀的 ULID，如 `task_01J...`。任务类型的复合主键和站点的名称主键见各表定义。
- 时间：UTC，ISO 8601 字符串，如 `2026-12-05T08:00:00Z`。
- 结构化字段：以 JSON 文本存储。
- 每张表都有 `created_at`、`updated_at`。
- `clients.id` 本身标识客户。sites、task_types、executors 为公共表。projects、tasks、task_events、artifacts、accounts 必填 `client_id`，所有读写按客户过滤。
- 除下述职位 JD 档案外，业务实体（线索、候选人、内容）不在本服务内。

## 第一里程碑要实现的表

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
| flow_run_id / flow_step | text | 预留，第一里程碑恒为空 |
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

## 后续阶段的表（现在不实现）
- decisions：每次判断的输入、结论、置信度、是否被人工改判。
- flows / flow_runs：流程定义和流程实例。

## 职位 JD 档案

三张表均按 client_id 隔离。原件、不可变版本与档案指针在同一事务写入。
- job_descriptions 使用 jd_ULID，保存最新 version、title、company 和 city。仅表示待核对的职位草稿。
- job_documents 使用 doc_ULID，保存 format（text 或 docx）、原件字节的 sha256 和 Base64 内容。按客户、格式及摘要唯一。
- job_description_versions 使用 jdv_ULID，关联 jd_id、document_id，保存从 1 递增的 version 和解析快照 JSON。每个客户的同一原件仅对应一个版本，历史版本可回读。内部寻访说明和公司简介与公开描述分开保存。

### 小红书评论项目
- 一个 xiaohongshu_leads 模板服务多个项目。每个项目绑定一个账号。同一账号可关联多个项目，单账号同一时刻只执行一单，每小时最多 12 单。
- projects.materials 为可空 JSON 文本。对外为对象，含 keywords 字符串数组、references 文件数组（name、text）和 talk_tracks 话术数组。仅此模板可配置。文件限 UTF-8 的 txt、md、csv、json，最多 8 份。关键词最多 50 个，话术最多 100 条，资料合计不超过 32 KiB。只保存文本，不保存本机路径或登录凭据。
- 导入可以先建空项目。执行须有账号、目标、关键词、参考文件和话术。创建执行单时由服务写入 params.objective 与 params.materials 副本，执行和重试沿用该副本，后续每日生成的单按生成当时的项目取值。
