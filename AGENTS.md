# Beacon

工作台或入口 Agent 接收业务请求，中台建单、调度并保存回执，DSH 等执行器负责实际操作。业务判断写在对应模板或模块，接口已校验的条件无需模型逐项询问。

## 按需查阅

- [项目分工](README.md#从请求到结果) · [MCP 与 Skill](README.md#mcp-和-skill) · [执行提示词](docs/dsh-posting-plugin-integration.md#执行提示词)
- [数据与存储](docs/spec/01-core-objects.md) · [状态、重试与计量](docs/spec/02-task-state-machine.md) · [接口与权限](docs/spec/03-executor-api.md)
- [任务模板与站点](definitions/)定义业务约定。交接、盘点与设计稿供追溯，历史实例不代表当前能力或授权。

## 改动原则

- 保留已有修改。常规实现自行决定，涉及业务结果、兼容性或权限的关键歧义再向用户确认。对外行为变化时同步维护相关规范和测试。
- 沿用严格 TypeScript。数据库访问集中在[存储层](task-center/storage/)，通过 Knex 兼容 SQLite 和 PostgreSQL，保留 SQLite 的 WAL 和写入等待超时。
- 带 `client_id` 的读写按客户隔离。按状态机流转，选单与加锁原子完成，状态更新与事件写入同一事务。建单和回写幂等，执行器凭有效租约推进任务。
- 凭据不进代码、日志、测试或回复，不存储站点密码。开发、盘点和预演不授予实发权限。站点提交结果不明时只读核对，避免重复操作。
- 按影响范围验证，说明结果与未验证项。全量检查用 `npm test`，文档核对事实、链接及相关测试。
