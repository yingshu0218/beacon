# 01 核心对象

## 通用约定
- 实例主键是带前缀的 ULID，如 `task_01J...`。任务类型的复合主键和站点的名称主键见各表定义。
- 时间：UTC，ISO 8601 字符串，如 `2026-12-05T08:00:00Z`。
- 结构化字段：以 JSON 文本存储。
- 每张表都有 `created_at`、`updated_at`。
- `clients.id` 本身标识客户。sites、task_types、executors 为公共表。tasks、task_events、artifacts、accounts 必填 `client_id`，所有读写按客户过滤。
- 业务实体（线索、候选人、内容）不在本服务内。

## 第一里程碑要实现的表

### clients 客户
| 字段 | 类型 | 说明 |
|---|---|---|
| id | text | `cli_` 前缀 |
| name | text | 客户名称 |
| domains | json | 开通的业务域，如 `["leads"]` |
| status | text | `active` / `disabled` |

### task_types 任务类型
定义文件在 `/definitions/task-types/`，服务启动时载入本表。主键为 (id, version)。
| 字段 | 类型 | 说明 |
|---|---|---|
| id | text | 如 `xhs_fetch_messages` |
| version | integer | 定义每改一次加 1 |
| domain | text | 业务域 |
| definition | json | 完整定义：输入、输出结构、执行说明、所需执行器、站点 |

### tasks 任务
| 字段 | 类型 | 说明 |
|---|---|---|
| id | text | `task_` 前缀 |
| client_id | text | 必填 |
| task_type_id / task_type_version | text / integer | 创建时锁定版本 |
| status | text | 见 02 文档 |
| params | json | 本次执行的输入参数 |
| priority | integer | 默认 0，越大越先执行 |
| executor_kind | text | 要求的执行器类型，如 `dsh` |
| account_id | text | 要使用的账号，可为空 |
| idempotency_key | text | 与 client_id 联合唯一，防止重复创建 |
| source | json | 创建来源：`{"entry": "...", "user": "..."}` |
| attempt / max_attempts | integer | 已尝试次数 / 上限 |
| scheduled_at | text | 最早可执行时间 |
| executor_id | text | 当前持有者，可为空 |
| claim_id | text | 当前领取事件的 ID，离开 running 时清空 |
| lease_expires_at | text | 任务锁到期时间，可为空 |
| started_at / finished_at | text | 可为空 |
| result | json | 结构化结果，可为空 |
| error | json | `{"code": "...", "message": "..."}`，可为空 |
| wait_reason | text | 进入待人工的原因，可为空 |
| flow_run_id / flow_step | text | 预留，第一里程碑恒为空 |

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
| note | text | 可为空 |

### artifacts 证据
文件存磁盘目录，本表只存路径。
| 字段 | 类型 | 说明 |
|---|---|---|
| id | text | `art_` 前缀 |
| task_id / client_id | text | |
| kind | text | `screenshot` / `log` / `file` |
| path | text | 相对存储根目录的路径 |

### executors 执行器
| 字段 | 类型 | 说明 |
|---|---|---|
| id | text | `exe_` 前缀 |
| name | text | 机器名，唯一 |
| kinds | json | 可用的执行器类型，如 `["dsh","codex"]` |
| status | text | `online` / `offline` |
| last_heartbeat_at | text | |
| token_hash | text | 访问令牌的哈希，不存明文 |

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
