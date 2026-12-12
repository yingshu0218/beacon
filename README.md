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

## DSH 原生插件

Mac 上可使用已发布的桌面安装脚本。在 DSH 中让它通过本机 Shell 执行以下一行命令，或直接在 Mac 终端运行。脚本会下载并校验安装包，再安装到 `desktop` Profile。安装完成后重启 DSH。

```sh
installer=$(curl -fsS https://test.fpigeon.fun/downloads/beacon-dsh/install.sh) && bash -c "$installer"
```

从源码构建时，在项目根目录执行以下命令。

```sh
npm run dsh:build
'/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh' \
  plugin --profile desktop add "$PWD/worker-dsh/dist/beacon-dsh-plugin-1.31.0.tgz"
```

Windows 上安装 Windows 版 Ego Browser，并使用当前 DSH 安装提供的 `dsh` 命令。可使用从源码构建并复制到 Windows 的安装包，也可在本机运行 `npm run dsh:build` 后安装。以下 PowerShell 命令从仓库根目录运行，`desktop` 换为实际使用的 Profile。

```powershell
$beaconBundle = (Resolve-Path .\worker-dsh\dist\beacon-dsh-plugin-1.31.0.tgz).Path
dsh plugin --profile desktop add $beaconBundle
```

插件不限定 DSH 版本，Host 须支持 Bundle 和原生任务会话。安装依赖需要可访问的包仓库或已有依赖缓存。Windows 默认使用 `%USERPROFILE%\.local\share\ego\active_version_dir\ego-browser.exe`，自定义安装可通过 `egoCommand` 填写实际的绝对路径。

插件面板的「本机环境」卡片会自检 ego：装没装、解析到的路径、版本与运行时（chromium/node），
并列出本机可用的 Ego Profile 数量与名称；找不到时给出已尝试的候选位置。
中台令牌可以直接在面板里填写（存在 `~/.dsh/beacon/credential.json`，权限 0600），
优先级为 面板 > 环境变量 > 自动注册。

运营数据（聊天话术、职位映射、职位对应公司）由中台下发：工作台用 `beacon_put_content` 写入，
执行器用 `beacon_content_list` / `beacon_content_get` 按版本与 sha256 增量拉取，
缓存在 `~/.dsh/beacon/content/`，脚本直接读本地文件。台账由插件托管在
`~/.dsh/beacon/ledger/<任务类型>.json`，首次运行会从工作区旧文件迁移一次。
`node worker-dsh/verify-content.mjs` 可以端到端验证这条链路。

安装包自带 DSH Bundle。在 `~/.dsh/profiles/desktop/cordis.patch.yml` 现有列表末尾添加配置，覆盖 Bundle 插入的插件条目。

```yaml
- id: beacon-native
  name: '@beacon/dsh-plugin'
  config:
    endpoint: 'https://test.fpigeon.fun/api/v1/mcp'
    credentialRef: 'BEACON_DSH_TOKEN'
```

若 DSH 日志出现 `config_endpoint_missing`，请检查当前启动的 Profile 是否加载了上面的配置。

启动 DSH 时通过环境提供 `BEACON_DSH_TOKEN`。令牌在服务端 `BEACON_CLIENTS.workers` 上绑定当前客户与设备并设置 `mcp_kind: "dsh"`。插件沿用该 DSH Profile 的默认业务模型。任务会话使用插件在该会话作用域注册的任务入口工具。

任务规范上报 Skill `beacon-task-report` 随插件安装和更新。重启 DSH 后，在启用了 Beacon 的 Profile 中开启普通会话，输入「用 beacon-task-report 上报本机已运行的任务」。

`egoProfileId` 在 DSH 插件本机配置中指定招聘浏览器 Profile。`liepinEntryUrl` 可设置猎聘入口，缺省使用 `https://h.liepin.com/job/showlistpage`。`egoCommand` 可覆盖 Ego Browser 命令的绝对路径。插件连接后登记支持的任务版本和本地配置状态，直接使用已有的 Ego 登录态。

任务对话开在哪个工作区由 `sessionDirectory` 决定，默认 `~/Documents/deepseek-harness/beacon-tasks`，与日常会话分开；可用 `sessionDirectories` 按任务类型覆盖（`{ liepin_job_post: '/path/to/工作区' }`），未配置的类型回落到默认目录。面板里每个任务只读显示当前生效目录。

续接由中台决定：只有领取带 `resume_session_id` 时才续接，插件会在续接后把会话标题改成当前任务 ID。`sessionPolicy: fresh` 是本机排障开关：带续接的单不再尝试原会话，直接以 `SESSION_REJECTED` 转人工，等在工作台改用新会话重新派发——中台首轮只接受原会话，插件不能私自换一个。

### 插件连接与维护

从 Beacon 1.31.0 开始，DSH 面板提供「测试连接」「立即同步」「一键更新」。普通会话可直接说「检查 Beacon 中台连接，立即同步并更新到最新版本」，使用 beacon_maintenance 工具。check 通过现有 MCP 连接查询设备在线回执。sync 刷新账号、模板兼容性、脚本可用性和运营资料。执行脚本仍在领取时加载，运行中的任务继续使用原脚本。update 先检测并同步，再从中台检查签名发布。旧插件需要先加载一次 1.31.0 才有这些入口。

插件安装时暂停领取，待已有任务完成后更新。仅安装成功且宿主支持时尝试热重载。出现「已安装，待重启」可重试热重载，仍待重启时请重启 DSH。工作台执行器页分别展示运行版本、插件维护状态和中台目标版本。连接绿灯依据中台回执，浏览器状态独立显示。

### 设备审批和签名更新

新安装包的默认服务为 `https://test.fpigeon.fun/api/v1/mcp`。自建服务需在 DSH Profile 的 Beacon 配置指定自己的 `endpoint` 和 `autoEnroll: true`。中台环境变量 `BEACON_ENROLLMENT_CLIENT_ID` 指向接收申请的一个已配置工作台，未设置时申请入口关闭。已有环境凭据优先。管理员在「执行器」核对机器名称和系统后批准。Windows 使用当前用户的服务专属环境变量复用设备身份。Mac 新申请暂只在当前进程保留，长期使用请沿用已有的设备令牌配置。

发布端和中台在环境中配置同一 Ed25519 公钥 PEM `BEACON_RELEASE_PUBLIC_KEY`。构建时会将该公钥打入插件，旧包可以在 DSH 环境中提供公钥。只有签名进程需要 `BEACON_RELEASE_PRIVATE_KEY`。正式发布使用新版本号，在构建前同步插件清单和 MCP 版本号。

```sh
npm run dsh:build
node worker-dsh/sign-package.ts https://example.org/downloads/beacon-dsh-plugin-1.31.0.tgz 1.22.0
```

替换示例网址和最低兼容版本。将同一份 tgz 放到可直接下载的 HTTPS 地址，再到工作台「执行器」上传生成的 `.tgz.json`。设备每五分钟检查一次，空闲时安装，安装失败会尝试重新安装原包。请保留原始 tgz 和 DSH Profile 中的本地文件依赖。安装完成后尝试由 DSH 热重载。如宿主要求重启，请按面板提示重启 DSH。以工作台执行器重新登记的版本为准。Windows 默认调用 `dsh.exe`，可通过 `BEACON_DSH_CLI` 提供 CLI 可执行文件的绝对路径。配置 `updatePolicy: manual` 可跳过普通自动升级，低于最低版本的设备仍须更新。

### 中台发布执行脚本

管理员可用 `scripts/upload-script.mjs` 发布新版并绑定模板。已有领取继续使用当次脚本，排队任务等当前脚本的旧领取结束后使用新版。执行器通过本次领取读取源码，历史脚本仅保留在中台内部。猎聘上架模板已接入此方式。

### 任务模块与路由

插件的任务实现通过 `worker-dsh/native/registry.ts` 的注册表登记，以 Beacon 的 `(id, version)` 为键。每个模块声明支持的版本、本机配置是否就绪（`ready`）、任务会话入口和执行入口。接入新任务时，在中台发布对应版本的任务定义，在 `worker-dsh/native/index.ts` 登记本机实现。注册表从模块生成能力清单并负责领取路由，执行器复用心跳、租约和结果回写。

### DSH 任务规范盘点

在 Windows 执行机上，将获准交给 DSH 任务模型处理的脱敏 Skill、脚本、任务说明和日志副本放到 `%USERPROFILE%\.dsh\beacon\task-inventory`。自定义 `stateDirectory` 时，使用该目录下的 `task-inventory`。插件只读取目录顶层的常规文本文件，最多读取 12 份，每份最多 8 KiB，报告标记被截断的来源。资料范围通过此本机目录管理。

执行器显示 `dsh_task_inventory@1` 就绪后，从工作台「任务执行看板 → 编排今日任务 → 创建待排班任务」选择「DSH 任务规范盘点」，选择目标设备，建单后发起。在执行单详情查看「结构化结果」，其中按任务列出成功判据、复用动作、项目配置、证据来源和待补事项。结果是待审定草案，原始资料不作为附件上传。

### 诚猎通岗位上架模块

`liepin_job_post@1` 把已授权的单岗发布脚本接入同一条领取、阶段、证据和回写链路。中台只定义「发布一个岗位」的业务目标、结果字段和四个阶段（`prepare_batch` → `publish_job` → `confirm_receipt` → `return_evidence`）；本机负责批次、脚本和登录态：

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

批次文件沿用脚本自己的口径，插件不另建一套编号：

```json
{ "journal": "/abs/path/batch-events.jsonl", "runKey": "<uuid>", "total": 6,
  "positions": { "5": 4, "6": 5 }, "completedBefore": 4 }
```

`positions` 是「Beacon 岗位序号 → 队列下标」，`journal` 里已有 `posted`/`next`/`finished` 的岗位会被跳过；序号不大于 `completedBefore` 的岗位算本批之前已确认，既不参与选岗也不会重发。写错路径或 `runKey` 在插件加载时直接报错。

执行时插件将单岗位参数原子写入 `data/tasks/publish.json`，调用本机 `runner/publish-job.js`，并用脚本日志推进提交及核验阶段。脚本新写入的 `data/runs/publish-last.json` 返回 `ok: true` 时，插件回传 1 个岗位，取得截图时同时上传证据。明确风控和结果待确认时转人工。已纳入批次完成数或已有确认事件的岗位会跳过。

`submit: false` 时该版本不上报就绪，中台无法把上架单派到本机；这是默认值，改配置为 `true` 后才真正提交。真实发布前请确认批次、队列和账号与操作 SOP 一致。

本机可用 `taskTypes` 白名单收窄上报和执行的版本，便于暂时停用某个版本而不用重新打包：

```yaml
- id: beacon-native
  name: '@beacon/dsh-plugin'
  config:
    endpoint: 'https://test.fpigeon.fun/api/v1/mcp'
    credentialRef: 'BEACON_DSH_TOKEN'
    taskTypes: ['liepin_access_check@2', 'liepin_access_check@3']
```

省略 `taskTypes` 时注册表声明的全部版本都会上报。白名单只接受已注册的 `id@version`，写错会在插件加载时直接报错。白名单之外的版本即使仍被中台派到本机也不会执行。

DSH 左侧「Beacon」面板显示设备状态、已注册任务版本和就绪状态、当前执行与最近完成。展开任务可以查看最近一次领取的中台指令和步骤、会话入口以及本机 Profile 绑定。中台可立即派单或按日程下发，DSH 普通对话仍支持「领取 Beacon 下一单」。

展开任务详情时插件探测本机 Ego，在下拉中列出可用的 Profile。探测结果缓存 10 秒，探测失败时可重新探测。绑定文件默认 `~/.dsh/beacon/task-profiles.json`，可用 `taskProfilesFile` 指定绝对路径。已绑定但当前探测不到的 Profile 会保留标记。

生效顺序为任务绑定 → 账号绑定（`accountProfiles`）→ 默认 Profile（`egoProfileId`）。绑定的 Profile 不在本机时任务转人工，不会退回默认 Profile 顶替。下拉选「不绑定」即清除本机绑定。

任务会话收到的指令取自中台锁定的任务定义，也就是 `definitions/task-types` 里的 `instructions`；插件只在后面补一句「调用哪个入口工具」，本地不保存指令文本。改措辞请改定义并发布新版本。

工作台从「任务」进入「猎聘职位管理核对」后创建项目并关联该客户的已登记账号。项目页可创建执行单并填写本次角色。创建后在列表点「发起执行」，也可在指定 DSH 的普通对话输入「领取 Beacon 下一单」。「AI 员工」按设备展开查看并行执行和当前步骤。

在模板页可以改**中文显示名**（`PATCH /api/v1/task-types/{task_type_id}`，名称 1–120 字，`null` 恢复定义自带名称）。改名只影响当前工作台的展示：模板 `id` 仍是唯一调用名，版本、已登记的执行器能力和已建执行单都不变；每个工作台各存一份，互不影响。任务列表、执行单详情、看板与入口 MCP 的模板列表都按改名后的中文名显示，`id` 仍作为 API / MCP 的调用名。

在「任务执行看板 → 编排今日任务」为已指定设备的执行单填写时间，批量下发今日计划。DSH 到点通过现有 MCP 队列领取。插件按具体任务发起及读取中台状态的协议见 [DSH 接入文档](docs/dsh-posting-plugin-integration.md#接收日程和同步执行单)。

给每台设备配置独立的 `BEACON_CLIENTS.workers` 绑定与机器令牌。项目账号的 ID 由环境中的 `accounts` 登记，在对应设备的插件配置中用 `accountProfiles` 将该 ID 映射为 `{ egoProfileId, liepinEntryUrl? }`。默认 Profile 继续用于已有的独立执行单。`maxConcurrency` 可配置设备并发数，省略或设为 `null` 时不设固定条数。

用户批准观察一条普通 DSH 会话后，在本机插件配置中设置 `observeSession: { sessionId, title }`。员工卡显示该会话的运行状态和待办摘要。

对单独获准的诚猎通上架批次，可在 `observeSession` 增加本机 `actionTrace: { directory, filenamePrefix, from, until? }`。`directory` 是该次日志目录的绝对路径，`filenamePrefix` 限定批次，`from` 和可选的 `until` 使用带毫秒的 UTC 时间。截止后的旧日志从「查看动作流」展开「逐动作明细」。实时浏览器日志只汇总上架阶段。

在已批准的上架会话配置 `observeSession.postingProgress: true` 后，执行流程可调用本机工具 `beacon_posting_progress`。开始与中台确认资料和流程时报 `preparing`，开始操作浏览器时报 `publishing`，确认当前岗位提交时报 `posted`，再按实际情况报 `next` 或 `finished`。工具按同一批次的 UUID 和岗位序号校验进展。工作台只接收阶段、岗位数量和去向。

接入真实脚本时，将 [诚猎通上架 Skill](.agents/skills/beacon-cht-posting/SKILL.md) 放入已批准工作空间的 `.agents/skills`。使用 `scripts/beacon-posting-events.mjs` 写入本机事件文件，并在同一观察会话设置 `postingJournal: { file, runKey, completedBefore }`。脚本的 `confirming` 在提交后的核验开始时切换画布，风控则显示红卡和等待时长。`file` 为绝对路径，`completedBefore` 只填本批开始记录前有成功回执的岗位数。

入口 Agent 配置 Streamable HTTP MCP，地址为 `https://test.fpigeon.fun/api/v1/entry/mcp`，使用环境变量提供当前客户的管理 Bearer 凭据，加载 [Beacon 项目导入 Skill](.agents/skills/beacon-project-import/SKILL.md) 和 [Beacon 执行 Skill](.agents/skills/beacon-execution/SKILL.md)。模板由管理员在 `definitions/task-types` 维护。

`npm run workbench:build` 将工作台编译到 `workbench/dist/`。部署时保持工作台和 `/api/v1` 同源，并让代理为 `/api/v1/mcp` 透传流式响应。

## 小红书评论获客

1. 在「账号」进入登记与项目表单。每个账号选定一台 DSH。不同项目可复用同一账号或选择其他账号。
2. 在相应设备的 DSH → Beacon → 小红书账号点击「同步账号」，将别名绑定到独立且已登录的 Ego Profile。Profile 不上传中台。
3. 在共享模板「小红书评论获客」下按业务分别创建项目。每个项目填写目标、关键词，导入参考文件与话术，保存后创建单次或每日执行单。修改资料只影响后续生成的新单。
4. 执行详情可查看六个阶段及已确认的回复数。插件默认仅预演，结果中 dry_run 为 true，发布数量为零。正式发布需在本机插件配置中显式启用 xiaohongshu.armed，任务和模型不能更改该值。遇到登录失效时，在原 Profile 重新登录，再从「账号」恢复。
5. 部署时需在中台绑定 xiaohongshu_leads@2 的当前脚本 xiaohongshu-leads，平台 any，入口 xhs-flow.js，接口版本 1。脚本来源为 worker-dsh/native/vendor/xhs-flow.js。新脚本只对新领取生效。
