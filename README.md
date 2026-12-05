# Beacon 任务中心

任务中心接收任务、向 worker 分配租约并保存执行结果。第一阶段提供本地 `sample_echo` 执行器，输入 `{"text":"hello"}` 会原样回写，并生成包含 `hello` 的文本证据。

## 本地验证

在项目根目录使用 Node.js 22.18 或以上版本和 npm。

```sh
npm ci
npm test
npm run demo
```

演示会在单独的临时目录启动 HTTP 服务和样例 worker。终端会打印任务 ID、状态流转、结果，以及本次 SQLite 数据库和证据文件的绝对路径。进程退出后可以直接打开证据文件。

## 分别启动服务和 worker

服务从环境变量 `BEACON_CLIENTS` 读取 JSON 数组。以下占位符表示需要在运行环境填写的值。

```json
[
  {
    "id": "cli_<ULID>",
    "name": "<客户名称>",
    "domains": ["sample"],
    "admin_token": "<客户管理令牌>",
    "workers": [{ "name": "<执行机名>", "token": "<执行器令牌>" }]
  }
]
```

设置好环境变量后运行 `npm start`。默认监听 `127.0.0.1:3000`，数据存放在 `.beacon/`。可通过 `BEACON_HOST`、`BEACON_PORT`、`BEACON_DATA_DIR` 和 `BEACON_DEFINITIONS_DIR` 指定监听地址、端口、存储和定义目录。

在执行机上设置 `BEACON_URL`、`BEACON_WORKER_NAME` 和 `BEACON_WORKER_TOKEN`，再运行 `npm run worker:sample`。名称和令牌取自同一客户的 worker 绑定。需要平台账号时，在该客户配置的 `accounts` 数组提供 `id`、`site_id`、`label`、`worker_name`，对应执行机注册时载入账号元数据。

## 接入任务

入口使用客户管理令牌向 `POST /api/v1/tasks` 提交任务，再以返回的 `task_id` 调用 `GET /api/v1/tasks/{task_id}` 读取任务、事件与证据。样例任务的类型是 `sample_echo`，执行器能力是 `sample`。

服务启动时从 `definitions/task-types/` 和 `definitions/sites/` 载入 JSON 定义。修改任务定义时递增版本，已创建的任务始终使用创建时锁定的版本。请求和响应示例见[执行器与入口接口](docs/spec/03-executor-api.md)。
