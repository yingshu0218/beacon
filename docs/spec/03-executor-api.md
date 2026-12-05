# 03 执行器接口

## 通用约定
- 基础路径：`/api/v1`，请求和响应均为 JSON。
- 使用 Bearer 鉴权。执行器令牌绑定一个客户和一个执行器名，管理令牌绑定一个客户。绑定关系从环境变量载入。
- 错误响应：`{"error": {"code": "...", "message": "..."}}`。
- HTTP 状态：401 令牌无效，403 无权访问，404 不存在，409 状态冲突或锁已丢失，422 参数不合法。

## 1. 注册 `POST /executors/register`
worker 启动时调用，重复调用视为更新。
```json
请求 {"name": "pc-01", "kinds": ["dsh"], "version": "0.1.0"}
响应 {"executor_id": "exe_...", "poll_interval": 10, "heartbeat_interval": 30}
```

## 2. 领取 `POST /executors/{executor_id}/claim`
请求体为空对象。没有可领任务时返回 `{"task": null}`。
```json
响应 {
  "task": {
    "id": "task_...",
    "client_id": "cli_...",
    "task_type_id": "xhs_fetch_messages",
    "task_type_version": 1,
    "attempt": 1,
    "claim_id": "evt_...",
    "params": {"since_time": "2026-12-04T00:00:00Z", "max_items": 50},
    "definition": {"instructions": "...", "output_schema": {}},
    "account": {"id": "acc_...", "label": "..."},
    "site": {"id": "xiaohongshu", "notes": "..."},
    "lease_expires_at": "2026-12-05T08:02:00Z"
  }
}
```
匹配规则（全部满足，且在一个事务内完成选取和加锁）：
1. status 为 pending，scheduled_at 不晚于当前时间。
2. 任务的 executor_kind 在该执行器的 kinds 内。
3. 任务有 account_id 时：账号的 executor_id 是该执行器，且账号状态为 active。
4. 该账号当前 running 的任务数小于站点的并发上限。
5. 该账号最近一小时内开始的任务数小于站点上限，且距上次任务开始已超过最小间隔。
6. 多个任务满足时，按 priority 降序、scheduled_at 升序取第一个。

## 3. 心跳 `POST /tasks/{task_id}/heartbeat`
```json
请求 {"executor_id": "exe_...", "claim_id": "evt_...", "progress": "已读取 12 个会话"}
响应 {"lease_expires_at": "...", "cancel_requested": false}
```
- 锁已丢失或任务不在 running：返回 409，worker 必须立即停止该任务。
- cancel_requested 为 true：worker 必须停止并不再回写。
- 同时刷新执行器的 last_heartbeat_at。

## 4. 上传证据 `POST /tasks/{task_id}/artifacts`
multipart 表单包含 `executor_id`、`claim_id`、`kind`、`file`。响应为 `{"artifact_id": "art_..."}`。

## 5. 回写 `POST /tasks/{task_id}/complete`
```json
请求 {
  "executor_id": "exe_...",
  "claim_id": "evt_...",
  "outcome": "succeeded",
  "result": {"items": []},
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
| 错误码 | 含义 | 处理 |
|---|---|---|
| LOGIN_EXPIRED | 登录失效 | 用 waiting_human 回写 |
| CAPTCHA | 出现验证码或安全验证 | 用 waiting_human 回写 |
| PAGE_CHANGED | 页面结构与预期不符 | failed，不可重试 |
| TIMEOUT | 超过最长执行时间 | failed，可重试 |
| OUTPUT_INVALID | 输出不符合结构 | failed，可重试 |
| EXECUTOR_ERROR | 执行器自身异常 | failed，可重试 |

## worker 必须遵守的行为
1. 同一时间只执行一个任务。
2. 领取前检查浏览器在线；不在线则不领取。
3. 执行期间按间隔发心跳，心跳失败连续 3 次则停止任务。
4. 只把执行器输出的 JSON 作为结果提交，不做修改。

## 第一里程碑临时包含的接口
完整版见后续的入口接口文档，这里只保证能创建和查看任务。
- `POST /tasks` 接收 `client_id`、`task_type_id`、`params`、可空的 `account_id` 和 `idempotency_key`。客户与管理令牌一致，创建时锁定已载入的最高版本。首次返回 201，例如 `{"task_id":"task_...","status":"pending"}`。同一客户和幂等键再次提交返回 200、原任务 ID 和当前状态。
- `GET /tasks/{task_id}` 使用管理令牌确定客户，返回 `task`、按时间排列的 `events`、`artifacts`。一个新任务的详情外形为 `{"task":{"id":"task_...","status":"pending","params":{"text":"hello"},"result":null},"events":[],"artifacts":[]}`，其中 task 的完整字段见 01。查询不到该客户的任务时返回 404。
