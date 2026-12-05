# 02 任务状态机

## 状态
| 值 | 含义 | 是否终态 |
|---|---|---|
| pending | 等待领取 | 否 |
| running | 已被某执行器锁定 | 否 |
| waiting_human | 等待人工处理 | 否 |
| succeeded | 结果通过校验 | 是 |
| failed | 重试用尽或不可重试 | 否（可手动重跑） |
| canceled | 人为终止 | 是 |

## 允许的流转
| 从 | 到 | 触发方 | 条件 |
|---|---|---|---|
| pending | running | worker 领取 | 满足 03 文档的匹配规则 |
| pending | canceled | 入口 / 人 | |
| running | succeeded | worker 回写 | 结果符合输出结构 |
| running | pending | worker 回写失败 / 系统 | 可重试且 attempt < max_attempts |
| running | failed | worker 回写失败 / 系统 | 不可重试，或次数用尽 |
| running | waiting_human | worker 回写 | 登录失效、验证码等 |
| running | canceled | 入口 / 人 | worker 在下次心跳得知并停止 |
| waiting_human | pending | 人 | 问题已处理，重新排队 |
| waiting_human | canceled | 人 | |
| failed | pending | 人 | 手动重跑，attempt 清零 |

表中没有的流转一律拒绝，返回 409。

## 规则
1. 任务锁：领取时写入 executor_id 和 lease_expires_at，心跳续期。
2. 锁超时：系统每 30 秒扫描一次，running 且锁已过期的任务按"可重试的失败"处理，错误码 `LEASE_EXPIRED`。
3. 只有当前持有者能回写；其他执行器的回写返回 409。
4. attempt 在每次领取时加 1。
5. 重试时 scheduled_at 设为当前时间加重试间隔。
6. 结果不符合输出结构时，按失败处理，错误码 `OUTPUT_INVALID`，可重试。
7. 任务进入 waiting_human 且原因为 `LOGIN_EXPIRED` 时，同时把对应账号置为 `login_expired`。
8. 每次流转写一条 task_events，与状态更新在同一个事务内。

## 默认数值
| 项目 | 默认值 |
|---|---|
| worker 轮询间隔 | 10 秒 |
| 心跳间隔 | 30 秒 |
| 任务锁时长 | 120 秒 |
| 最大尝试次数 | 3 |
| 重试间隔 | 5 分钟 |
| 单任务最长执行时间 | 30 分钟，超过按失败处理，错误码 `TIMEOUT` |
