---
name: beacon-cht-posting
description: 续接经授权的诚猎通岗位上架任务。用于核对暂停位置、运行已配置的发布脚本，并在 Beacon 查看阶段、耗时和风控状态。
---

1. 在当前授权工作空间中查看原队列、上次运行记录和本机 Beacon 事件文件。核对平台岗位列表和提交回执，选取原任务中首个明确未提交且可继续的岗位。跳过已提交及原队列标记暂缓的岗位。结果不明确时保持待人工。
2. 用当前已登录的原浏览器 Profile 只读检查平台状态。遇到验证码、账号异常或限制提示时停在待人工，等平台恢复后再复核。
3. 由原队列生成 `data/tasks/publish.json` 的现有任务参数，沿用本批次已配置的 `beacon.journal`、`beacon.runKey` 和 `beacon.total`，将当前岗位的批次序号写入 `beacon.position`。用 `ego-browser nodejs < runner/publish-job.js` 只运行该岗位一次。
4. 脚本负责记录 `preparing`、`publishing`、`confirming`、`posted`、`risk_control` 等实际阶段。上架结果以平台明确回执为准。已授权队列仍有岗位时报告 `next`，整批核对完成时报告 `finished`。插件用执行器 MCP 送达 Beacon。保持原相同批次、执行器和账号。
5. 在员工详情「诚猎通岗位上架」核对当前节点、岗位数与平台回执。中途断线等待插件重连补报。遇到无法确认的提交先做只读对账，再决定是否继续。
