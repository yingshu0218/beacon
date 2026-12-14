# Beacon 任务中心

Beacon 让工作台和不同的 Agent 共用一套执行单、调度和回执。**模板**定义一类工作，**项目**保存可复用的目标、账号和资料，**执行单**记录一次安排。

本文涵盖多个发布版本。源码构建以[插件清单](worker-dsh/native/package.json)为准。连接已有部署时，按服务返回的工具、模板版本和设备就绪状态选择可用功能。

## 从请求到结果

| 环节 | 谁负责 | 可直接复用的结果 |
|---|---|---|
| 理解请求 | [工作台](workbench/)或[入口 Agent](#mcp-和-skill)识别目标、对象和授权范围 | 已知项目、设备或单号就沿用。只查状态走只读接口 |
| 建单 | [中台](task-center/service.ts)校验工作台、模板、设备和适用的项目资料，锁定模板版本 | 同一请求重试用原幂等键。小红书两项业务使用项目，设备盘点和 Windows 复盘可直接指派 |
| 调度 | [中台队列与计划](docs/spec/02-task-state-machine.md#规则)管理时间、资源和重试 | 保存日程不发起。发起后仍可能待领取，设备忙或离线无需再建单 |
| 领取和操作 | [DSH 插件](docs/dsh-posting-plugin-integration.md)维护租约，业务模块根据本次授权和页面回执执行 | 每次领取有独立 `claim_id`。设备已执行的动作由插件报告，入口无需重做 |
| 回写与核对 | 中台按领取保存步骤、计量、证据和结果，[工作台](docs/spec/03-executor-api.md#工作台任务)展示记录 | 回执丢失可幂等重传数据。站点提交结果未知时只读核对，不重复发送 |

## 按需求选入口

| 要做的事 | 直接入口 |
|---|---|
| 看进度、查失败 | 工作台「今日」「待人工」或执行单详情，也可按[任务 ID 查询](docs/spec/03-executor-api.md#工作台任务) |
| 停止指定项目单 | [取消范围与回执](#停止一笔项目执行单) |
| 新建项目、建单、发起 | 工作台「项目」「任务模板」，或下方的[入口 MCP](#mcp-和-skill) |
| 定时、批量下发 | 工作台「日程编排」或[日程接口](docs/spec/03-executor-api.md#任务执行看板和日程编排)。保存时间与下发分开 |
| 每日执行 | 「日程编排 → 每日计划」。中台按[计划](docs/spec/03-executor-api.md#每日执行计划)生成并下发当日执行单 |
| 接入或排查设备 | [DSH 安装与连接](#dsh-原生插件) · [本机维护](#插件连接与维护) · [安装错误](#排查执行器的插件安装错误) |
| 开发或验证 | [仓库约定](AGENTS.md) · [本地验证](#本地验证) · [接入 DSH 模块](docs/dsh-posting-plugin-integration.md) |
| 核对业务流程 | [诚猎通上架](#诚猎通岗位上架模块) · [小红书评论](#小红书评论获客) · [私信互关](docs/xiaohongshu-workflows.md#私信互关-v2) · [Windows 复盘](#windows-的-ego-动作复盘) |

## MCP 和 Skill

[入口 MCP](docs/spec/03-executor-api.md#入口-agent) 用客户管理令牌连接 `/api/v1/entry/mcp`。[设备 MCP](docs/spec/03-executor-api.md#设备-mcp-工具) 用设备令牌连接 `/api/v1/mcp`。两者使用 Streamable HTTP，权限不能互换。工作台另用管理员登录会话。

| 用户意图 | 调用方式 | 相关 Skill |
|---|---|---|
| 发起已有单 | 已知 `task_id` 时直接调用 `beacon_dispatch_execution`，保留原计划时间 | [beacon-execution](.agents/skills/beacon-execution/SKILL.md) |
| 创建新单 | 参数齐全用 `beacon_create_execution`。明确要求执行时，接着用返回的 ID 发起。只建单则到此为止 | 同上 |
| 导入或同步项目 | 确认工作台、模板和导入范围后，用 `beacon_import_project` 建档或更新。来源只传摘要，不触发执行 | [beacon-project-import](.agents/skills/beacon-project-import/SKILL.md) |
| 上传、修订或读取 JD | 上传用 `beacon_upload_jd`，修订附上原 ID。查目录用 `beacon_list_jds`，按 ID 读取用 `beacon_get_jd` | [beacon-jd-upload](.agents/skills/beacon-jd-upload/SKILL.md) |
| 核对或下发运营资料 | `beacon_list_contents` 查版本和摘要。明确要求下发时用 `beacon_put_content`，脚本另走[发布接口](#中台发布执行脚本) | 可直接使用入口 MCP |
| 汇报本机已有任务 | 用获准的脱敏文件做[任务规范盘点](#dsh-任务规范盘点)。只整理材料时无需发单 | [beacon-task-report](.agents/skills/beacon-task-report/SKILL.md)，随插件分发 |
| 续接已授权的本机上架批次 | 先核对原队列与平台回执。已由中台指派的单交给插件，避免手动再跑同一岗位 | [beacon-cht-posting](.agents/skills/beacon-cht-posting/SKILL.md)，仅用于原工作空间 |

**查询只补缺失信息。** `beacon-execution` 描述了从项目名称开始建单的完整流程。项目不明用 `beacon_list_projects`，模板或单位不明用 `beacon_list_templates`，设备不明用 `beacon_list_agents` 并传模板 ID，项目单再传项目 ID。显示别名只供辨认，多个候选无法区分时再请用户选择。项目单需要角色，独立单省略项目和角色。模板未声明 `goal` 时省略该字段。

**按操作选接口。** 当前入口 MCP 没有查单工具。只问进度用工作台或已授权的 `GET /api/v1/tasks/{task_id}`。按时间启动用日程，`goal.due_at` 表示业务截止时间。发起重试沿用原任务 ID。

**区分提示词的职责。** Skill 帮助理解请求和准备参数。[执行提示词](docs/dsh-posting-plugin-integration.md#执行提示词)来自锁定的模板和本机模块。DSH 普通 MCP 连接仅有 `beacon_status`。Windows 动态加载的 `beacon-ego-operations` 只提供已审定动作说明。

## 文档分工

[01 核心对象](docs/spec/01-core-objects.md)说明保存什么，[02 状态机](docs/spec/02-task-state-machine.md)说明何时可变更，[03 接口](docs/spec/03-executor-api.md)说明谁能调用什么。实际可派的任务取决于中台载入的[模板](definitions/task-types/)和设备登记的就绪版本。

[小红书项目流程](docs/xiaohongshu-workflows.md)说明两种 v2 业务的执行条件。[前端评审稿](docs/beacon-frontend-redesign-requirements.md)及历史盘点供追溯当时的决策与证据。历史实测不代表设备当前在线或本次已获授权。

## 本地验证

在项目根目录使用 Node.js 22.18 或以上版本和 npm。

```sh
npm ci
npm test
npm run demo
```

已安装依赖时可直接运行 `npm run demo`。它在临时目录启动服务和样例 worker，用 `sample_echo` 回写 `{"text":"hello"}`，打印任务 ID、状态变化、SQLite 数据库与文本证据路径，无需接入 DSH 或登录站点。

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

工作台使用 `BEACON_WEB_USERS` 配置[管理员登录与工作台授权](docs/spec/03-executor-api.md#工作台管理员登录)。`npm run workbench:build` 编译到 `workbench/dist/`。部署时保持工作台和 `/api/v1` 同源，让代理为 `/api/v1/mcp` 透传流式响应。

## 接入任务

- 通过 HTTP 跑样例时，向 `POST /api/v1/tasks` 提交 `sample_echo`，由 `sample` worker 领取。这个样例用于验证服务，不需要创建项目。
- 工作台项目单从「项目」选定档案，填写本次角色和目标设备。未定时的单可在详情中发起。多单排班在「日程编排」选定时间，核对后点「下发今日计划」。[日程与同步](docs/dsh-posting-plugin-integration.md#接收日程和同步执行单)
- 服务启动时载入[任务定义](definitions/task-types/)和[站点档案](definitions/sites/)。模板定义变更发布新版本，旧执行单沿用已锁定的版本。工作台改名和[显示别名](docs/spec/03-executor-api.md#工作台显示别名)不改变 ID。

## DSH 原生插件

在 Mac 终端或 DSH 本机 Shell 运行以下安装命令。脚本会下载并校验安装包，再安装到 `desktop` Profile。安装完成后重启 DSH。

```sh
installer=$(curl -fsS https://test.fpigeon.fun/downloads/beacon-dsh/install.sh) && bash -c "$installer"
```

源码安装时在项目根目录运行 `npm run dsh:build`。安装包版本取自[插件清单](worker-dsh/native/package.json)。`desktop` 替换为本机使用的 DSH Profile。

```sh
version=$(node -p "require('./worker-dsh/native/package.json').version")
'/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh' \
  plugin --profile desktop add "$PWD/worker-dsh/dist/beacon-dsh-plugin-$version.tgz"
```

Windows 安装 Ego Browser 后可用本机的 `dsh` 命令安装。以下 PowerShell 示例从仓库根目录读取同一版本的构建产物。

```powershell
$version = (Get-Content -Raw .\worker-dsh\native\package.json | ConvertFrom-Json).version
$beaconBundle = (Resolve-Path ".\worker-dsh\dist\beacon-dsh-plugin-$version.tgz").Path
dsh plugin --profile desktop add $beaconBundle
```

插件不限定 DSH 版本，Host 须支持 Bundle 和原生任务会话。安装依赖需要可访问的包仓库或已有依赖缓存。Windows 默认使用 `%USERPROFILE%\.local\share\ego\active_version_dir\ego-browser.exe`，自定义安装可通过 `egoCommand` 填写实际的绝对路径。

插件启动时自动检测一次。打开 DSH → Beacon →「本机环境」可查看检测时间、DSH 更新命令版本、宿主热重载支持、Ego 命令和运行时版本、浏览器服务响应、Profile 绑定及已同步的小红书账号匹配数量。点击「重新检测」或在普通会话中调用 `beacon_maintenance` 的 `check`，可重新检查本机工具和中台连接。账号尚未同步时点「同步账号」。

DSH 命令检测只执行 `--version`，热重载检测只检查宿主接口。Beacon 通过 Ego 查询浏览器服务和本机 Profile，检测过程不打开网页、不点击 DSH「网站操作」里的连接按钮，也不验证站点登录。服务已响应但 Profile 未匹配时，检查本机任务或账号的绑定。小红书账号需单独绑定。检测详情留在本机，普通会话的环境摘要不含路径、Profile 名称、账号标识或命令原始输出。

有任务待领取或手动领取时，插件会核实 Profile 列表和浏览器服务响应。服务无响应时保留队列中的任务，恢复后可再次领取。空队列不重复执行整套环境检测。

### 设备身份与账号

安装包自带 [DSH Bundle](worker-dsh/native/cordis.patch.yml)。使用预设服务并走设备审批时可沿用默认配置。自建服务或使用已有令牌时，在当前 DSH Profile 的 `cordis.patch.yml` 中覆盖相应插件配置，检查 `config_endpoint_missing` 时也从这里入手。

```yaml
- id: beacon-native
  name: '@beacon/dsh-plugin'
  config:
    endpoint: 'https://test.fpigeon.fun/api/v1/mcp'
    credentialRef: 'BEACON_DSH_TOKEN'
```

- 每台设备使用独立的客户绑定。手动配置时在服务端 `BEACON_CLIENTS.workers` 设 `mcp_kind: "dsh"`，在执行机环境提供 `BEACON_DSH_TOKEN`。凭据按面板保存值、环境变量、自动注册的顺序读取。面板默认保存到 `~/.dsh/beacon/credential.json`，权限 0600。
- 有账号的原生执行单使用该账号在本机的绑定。招聘账号可通过 `accountProfiles` 把账号 ID 映射为 `{ egoProfileId, liepinEntryUrl? }`。小红书在面板同步账号后逐个绑定。账号缺少绑定或绑定不可用时不能用默认 Profile 顶替。
- 允许无账号执行的浏览器任务优先用任务绑定，其次用 `egoProfileId`。面板读取 Profile 列表，探测结果缓存 10 秒。选择「不绑定」会清除任务绑定。任务绑定文件默认为 `~/.dsh/beacon/task-profiles.json`，可用 `taskProfilesFile` 指定绝对路径。
- `maxConcurrency` 省略或设为 `null` 时设备不设固定并发数，账号、项目和 Profile 限制仍生效。`liepinEntryUrl` 默认 `https://h.liepin.com/job/showlistpage`。

### 任务与会话

「任务」显示中台连接、运行版本、浏览器状态及业务就绪情况。「今日执行单」按设备本地日期显示今日安排、今日有进展和跨日仍在执行的业务单。刷新只读。普通会话里的「领取 Beacon 下一单」会实际领取，可能取到待发起单。

「设置」展示本机环境、账号同步、自动化任务及最近收到的模板指令。可用 `taskTypes` 限制本机登记和执行的版本，例如 `taskTypes: ['liepin_job_post@1', 'dsh_task_inventory@1']`。省略时登记本机注册表中的全部版本，填写未注册版本会导致加载失败。

任务使用专用会话，默认目录为 `~/Documents/deepseek-harness/beacon-tasks`。可用 `sessionDirectory` 设默认工作区，`sessionDirectories` 按模板覆盖。业务指令来自锁定的 `instructions`，模块提供工具说明、本机限制和缺省指令。

仅当领取带 `resume_session_id` 时续接原会话。会话标题更新为本次任务 ID。`sessionPolicy: fresh` 会拒绝续接并以 `SESSION_REJECTED` 转人工。需要新会话时在工作台另行安排。

### 插件连接与维护

DSH 面板和普通会话的本机工具 `beacon_maintenance` 提供三种操作（1.31.0 起）。

| 需要 | 操作 | 范围 |
|---|---|---|
| 核对连接 | 测试连接 `check` | 读取中台在线回执，刷新本机环境检测 |
| 同步配置 | 立即同步 `sync` | 刷新账号、模板兼容性、脚本可用性和运营资料。执行脚本在领取时加载 |
| 安装更新 | 一键更新 `update` | 已包含检测和同步，随后检查签名发布 |

插件安装时暂停领取，待已有任务完成后更新。安装成功后，若宿主支持热重载，插件先尝试一次。旧实例仍在运行或宿主临时出错时，分别等待 2 秒、5 秒再试，最多重试两次，期间不重复安装。旧实例退出即停止重试。宿主不支持热重载、明确要求重启，或最后一次尝试后再等 2 秒仍未切换时，面板显示「已安装，待重启」。可点「重试热重载」，仍待重启时请重启 DSH。工作台执行器页以新插件重新登记的版本为准。连接绿灯依据中台回执，浏览器状态独立显示。

### 设备审批和签名更新

新安装包的默认服务为 `https://test.fpigeon.fun/api/v1/mcp`。自建服务需在 DSH Profile 的 Beacon 配置指定自己的 `endpoint` 和 `autoEnroll: true`。中台环境变量 `BEACON_ENROLLMENT_CLIENT_ID` 指向接收申请的一个已配置工作台，未设置时申请入口关闭。已有环境凭据优先。管理员在「执行器」核对机器名称和系统后批准。Windows 使用当前用户的服务专属环境变量复用设备身份。Mac 新申请暂只在当前进程保留，长期使用请沿用已有的设备令牌配置。

发布端和中台在环境中配置同一 Ed25519 公钥 PEM `BEACON_RELEASE_PUBLIC_KEY`。构建时会将该公钥打入插件，旧包可以在 DSH 环境中提供公钥。只有签名进程需要 `BEACON_RELEASE_PRIVATE_KEY`。正式发布使用新版本号，在构建前同步插件清单和 MCP 版本号。

```sh
npm run dsh:build
version=$(node -p "require('./worker-dsh/native/package.json').version")
node worker-dsh/sign-package.ts "https://example.org/downloads/beacon-dsh-plugin-$version.tgz" 1.22.0
```

替换示例网址和最低兼容版本。将同一份 tgz 放到可直接下载的 HTTPS 地址，再到工作台「执行器」上传生成的 `.tgz.json`。设备每五分钟检查一次，空闲时安装，安装失败会尝试重新安装原包。请保留原始 tgz 和 DSH Profile 中的本地文件依赖。安装完成后尝试由 DSH 热重载。如宿主要求重启，请按面板提示重启 DSH。以工作台执行器重新登记的版本为准。Windows 默认调用 `dsh.exe`，可通过 `BEACON_DSH_CLI` 提供 CLI 可执行文件的绝对路径。配置 `updatePolicy: manual` 可跳过普通自动升级，低于最低版本的设备仍须更新。

### 排查执行器的插件安装错误

管理员打开「执行器」，展开目标设备，点「查看报错」。默认只查这台机器的插件安装与更新。先看当前版本、目标版本、失败阶段，再展开核对系统原因、命令退出码和回滚结果。若回滚也失败，请先确认本机实际安装版本，再决定是否重试。可复制脱敏诊断信息。左侧「报错日志」可跨设备查看当前工作台最近 30 天的记录。

从运行中的 1.34.0 插件开始，已接入设备通过原生 MCP 自动上报详细原因。旧版更新到 1.34.0 的过程仍由旧版处理，中台只能记录它提供的状态。短时断线在内存暂存最多 32 条，重连后重传，进程退出会丢失未上报的记录。尚未接入的首次安装不在范围内。中台不保存命令原文、本机路径、账号或凭据。

### 中台发布执行脚本

- [模块注册表](worker-dsh/native/registry.ts)按模板 ID 和版本路由。管理员可用 [upload-script.mjs](scripts/upload-script.mjs) 发布脚本并绑定模板。已有领取继续使用当次脚本，排队任务等旧领取结束后使用新版。
- 职位映射、聊天话术和职位对应公司走[运营数据接口](docs/spec/03-executor-api.md#入口-agent)。插件按版本和摘要增量拉取，默认缓存在 `~/.dsh/beacon/content/`。台账在 `~/.dsh/beacon/ledger/`，首次运行从工作区旧文件迁移。可用 `node worker-dsh/verify-content.mjs` 验证该流程。

### DSH 任务规范盘点

`beacon-task-report` 随插件安装。将获准处理的脱敏副本放在本机 `<stateDirectory>/task-inventory`，默认目录为 `~/.dsh/beacon/task-inventory`。插件最多读取顶层 12 份常规文本文件，每份最多 8 KiB，报告中会标明截断。避免混入其他任务的资料。

需要上报时选择已登记 `dsh_task_inventory@1` 的设备，用入口 MCP 或「日程编排」的「任务模板」创建独立单并发起。在详情查看结构化草案及证据来源。原始文件不作为附件上传。直接核对 Windows 本机历史或项目候选可用[专用复盘模板](#windows-的-ego-动作复盘)，无需先做文件盘点。

### 诚猎通岗位上架模块

`liepin_job_post@1` 每单发布一个岗位。中台记录 `prepare_batch` → `publish_job` → `confirm_receipt` → `return_evidence` 四个阶段。本机保管批次、脚本和登录态。

```yaml
- id: beacon-native
  name: '@beacon/dsh-plugin'
  config:
    # ...现有配置...
    posting:
      workspace: '/Users/<user>/.../猎聘操作'   # 必填，绝对路径，含 runner/ 与 data/
      # queueFile: 'data/tasks/publish-queue.json'        # 默认在 workspace 下
      # batchFile: '.dsh/beacon-posting/b2.json'          # 默认在 workspace 下
      submit: false                                      # 只有 true 才上报就绪并真正提交
```

批次文件沿用脚本的岗位序号。

```json
{ "journal": "/abs/path/batch-events.jsonl", "runKey": "<uuid>", "total": 6,
  "positions": { "5": 4, "6": 5 }, "completedBefore": 4 }
```

`positions` 把 Beacon 岗位序号映射到队列下标。已记入 `completedBefore` 或在 `journal` 里有 `posted`、`next`、`finished` 记录的岗位会跳过。写错路径或 `runKey` 在插件加载时直接报错。

执行时插件将单岗位参数原子写入 `data/tasks/publish.json`，调用本机 `runner/publish-job.js`，并用脚本日志推进提交及核验阶段。脚本新写入的 `data/runs/publish-last.json` 返回 `ok: true` 时，插件回传 1 个岗位，取得截图时同时上传证据。确认需要验证或结果不明时转人工。

默认 `submit: false`，中台无法派上架单到本机。获准发布且批次、队列和账号核对无误后，再在本机启用提交。

### 观察普通会话的上架进度

中台指派的岗位直接看执行单详情。只有观察已获授权的普通 DSH 会话时，才在本机设置 `observeSession: { sessionId, title }`。员工卡显示该会话的运行状态和待办摘要。

| 需要查看的内容 | 在 `observeSession` 中配置 |
|---|---|
| 已有脚本的批次事件 | `postingJournal: { file, runKey, completedBefore }`。使用[脚本事件工具](scripts/beacon-posting-events.mjs)写入指定 JSONL 文件，提供绝对路径、批次 UUID 和之前已确认的岗位数。插件按序同步，断线后补报 |
| 没有事件文件时由会话报告进度 | `postingProgress: true`。本机工具 `beacon_posting_progress` 按批次和岗位序号报告阶段。已配置 `postingJournal` 时插件不注册该工具，无需再报一次 |
| 只读查看已授权的浏览器日志 | `actionTrace: { directory, filenamePrefix, from, until? }`。用绝对目录、文件名前缀和含毫秒的 UTC 时间限定范围。截止后从「查看动作流」展开历史明细 |

[上架 Skill](.agents/skills/beacon-cht-posting/SKILL.md)适用于续接原工作空间的批次。单纯查看进度无需安装 Skill、领取任务或重跑发布。提交后进入 `confirming`，平台明确确认后才报 `posted` 并计数。详见[观察事件与计量](docs/spec/03-executor-api.md#原生执行插件并发协议)。

## 小红书评论获客

1. 在「账号」进入登记与项目表单。每个账号选定一台 DSH。不同项目可复用同一账号或选择其他账号。
2. 在相应设备的 DSH → Beacon → 小红书账号点击「同步账号」，将账号绑定到独立且已登录的 Ego Profile。登录态留在设备。管理员可在实时清单核对 Profile ID 和可用性。
3. 在共享模板「小红书评论获客」下按业务分别创建项目。每个项目填写目标、关键词，导入参考文件与话术，保存后创建单次或每日执行单。修改资料只影响后续生成的新单。
4. 执行详情可查看六个阶段及已确认的回复数。插件默认仅预演，结果中 `dry_run` 为 `true`，发布数量为零。正式发布需在本机插件配置中显式启用 `xiaohongshu.armed`，任务和模型不能更改该值。遇到验证或登录提示时按[页面异常处理](docs/xiaohongshu-human-ops.md#页面异常处理)先刷新一次再判断。确认登录失效后，在原 Profile 重新登录，再从「账号」恢复。
5. 部署时需在中台绑定 xiaohongshu_leads@2 的当前脚本 xiaohongshu-leads，平台 any，入口 xhs-flow.js，接口版本 1。脚本来源为 worker-dsh/native/vendor/xhs-flow.js。新脚本只对新领取生效。
6. 评论记录需要支持逐条上报的插件（自 1.32.0 起）。项目页「评论记录」展示本项目已确认发布的回复，执行单「结果与证据」的同名入口只看本单。可按账号、搜索词、发布日期和双方原文筛选，导出查询结果。旧插件只报数量，历史执行不会自动补齐。
7. 目标用户 ID 取自评论作者，日期标签保留页面显示的文字。发布时间按执行器首次确认时刻记录。笔记链接不含临时访问参数，访问权限以小红书为准。遇到 COMMENT_SYNC_FAILED 时先核对中台记录与本单执行目录内的 pending-reply.json，勿重复发送。仅在原领取有效时自动重试数据传输。

## Windows 的 EGO 动作复盘

1. 在执行器页确认 Windows DSH 注册 `dsh_ego_history_review@1` 并就绪。Mac 不提供该项能力。文件盘点另见 [DSH 任务规范盘点](#dsh-任务规范盘点)。
2. 在任务模板选择「Windows EGO 拟人动作复盘」，创建单次完整复盘，或选择一个场景定时核对。发起执行后才可领取。插件只比较已有记录和当前 EGO Profile 列表，测试不代表业务模板可用、已登录或获准发送。
3. 看执行单的结果与证据。按动作、站点流程、脚本摘要和缺口审定。只读查看时不会发布。只有完整复盘允许管理员通过 `PUT /api/v1/tasks/{task_id}/ego-rules` 提交经确认的 version、actions、flows。先核对回读证据和既有实现，再递增版本。不得填入路径、账号、原文或代码。
4. 比较执行器页上报的版本和 SHA-256 与发布回执。加载后的 `beacon-ego-operations` 是 Windows 会话的操作指引，不拦截其他会话的工具。

## 手机看板和设备上的 EGO Profile

1. 用手机打开 HTTPS 工作台。iPhone 用 Safari 的「分享 → 添加到主屏幕」，Android 用浏览器安装入口。安装后启动到「今日」。
2. 进入「正在执行」查看已完成和当前步骤。前台每两秒读取一次中台回执，只有实际运行中的步骤有动画。断网会暂停显示，重新联网后刷新。离线缓存只含公开的工作台静态文件。
3. 管理员在「执行器」展开设备，核对 Profile 的检测时间、ID、可用性和任务关联。DSH 插件从 1.37.0 起支持实时清单。「未绑定」和「暂无有效探测结果」含义不同。默认 Profile 不作为任务绑定。手机看板不修改设备设置。

## 从工作台核对 Windows 原任务

1. Windows Beacon 自 1.38.1 起在「自动化任务」提供小红书、抖音各自的私信互关和留言获客入口。展开可看本机可用 Profile、明确绑定、已有业务线索和待审动作。草稿不领取正式任务。
2. 管理员在「任务模板」打开 Windows 项目核对模板 `dsh_ego_project_review@1`，定向到对应 Windows 执行器发起只读复盘。按结果中的来源编号与插件本机显示逐项核对。工作区或计划仅作为候选，用户逐项确认后才可以建档。缺失来源、静态脚本和历史调用不能证明任务正在运行。
3. 四个业务模板提供同一版待审步骤、判断、EGO 可见动作、回读、跳过和停止条件。已有实现、Windows 调用及明确回读分别展示。待审内容不能触发站点操作或生成新脚本。
4. 「任务模板」详情和「执行器」的设备详情中均可设置、编辑或清除中文别名。别名与原名并列，独立按工作台保存。手机和电脑登录同一工作台即可同步。编辑原模板名称仍走原有入口。

## 停止一笔项目执行单

在「今日」、项目的「执行记录」或最新执行单详情，找到目标单。运行中选择「停止执行」，未开始或待人工选择「取消此单」。核对弹窗中的名称和执行单编号后确认。中台立即取消本单，执行器在下一次心跳失去执行权。先前已发生的站点动作无法撤回，提交结果未确认时应先人工核对。历史、其他单和每日计划保留。
