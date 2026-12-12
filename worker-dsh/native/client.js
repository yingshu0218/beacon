/* Beacon · Client 侧
 *
 * 定位：插件是 Beacon 的接收端。任务由中台派发，本页只呈现执行器的接收状态，
 *       以及唯一必须在本机决定的事项——任务用哪个 Ego Profile。
 *
 * 结构：顶部执行器状态 → 已注册任务（可展开详情）→ 执行中 / 最近完成。
 *
 * 与 Host 通信：自定义 Host 服务不会自动暴露给 Client，统一走 Host 注册的
 * slash 命令 /beacon <json>，返回 JSON 文本。传输层封装在 callHost() 一处。
 */
window.__ModuleLoader__.load({
  id: "@beacon/dsh-plugin",
  factory(require) {
    const React = require("react");
    const h = React.createElement;

    const NS = "beacon";
    const PANEL_ID = "beacon";
    const ORDER = 20;

    const DICT = {
      zh: {
        nav: "Beacon",
        title: "Beacon",
        refresh: "刷新",
        plugin: "插件",
        browser: "浏览器",
        accounts: "账号",
        concurrency: "并发",
        tasks: "已注册任务",
        noTasks: "本机还没有注册任何任务模块。",
        current: "当前版本",
        ready: "就绪",
        notReady: "未就绪",
        view: "详情",
        hide: "收起",
        tool: "入口工具",
        sessionDir: "会话目录",
        sessionPolicy: "会话策略",
        policyFollow: "跟随中台续接",
        policyFresh: "强制新建",
        script: "执行脚本",
        scriptNone: "尚未领取到脚本。中台派发第一单后在此显示。",
        workflow: "步骤",
        lastRun: "最近执行",
        profileBinding: "Profile 绑定",
        sessionDirectory: "会话目录",
        sessionSourceLocal: "已自定义",
        sessionSourceConfig: "来自插件配置",
        sessionSourceDefault: "默认目录",
        sessionHint: "任务对话开在哪个工作区",
        environment: "本机环境",
        egoLabel: "Ego 浏览器",
        egoReady: "可用",
        egoMissing: "未找到",
        egoVersion: "版本",
        egoPath: "路径",
        egoRuntime: "运行时",
        egoTried: "已尝试的位置",
        egoRescan: "重新检测",
        profilesLabel: "Profile",
        profileCount: "数量",
        profileNone: "（未探测到）",
        tokenLabel: "连接令牌",
        tokenSourcePanel: "面板填入",
        tokenSourceEnv: "环境变量",
        tokenSourceAuto: "自动注册",
        tokenPlaceholder: "粘贴中台生成的执行器令牌",
        tokenSave: "保存并重连",
        tokenClear: "清除",
        tokenSaved: "令牌已保存，正在重连",
        tokenInvalid: "令牌格式不正确",
        ledger: "台账",
        ledgerNone: "暂无记录",
        contentLabel: "中台数据",
        contentMissing: "未下发",
        postingScriptsDeps: "依赖",
        postingScriptsHint: "内置在插件里，不需要配置任何路径；换机器装插件即可",
        scriptEntry: "入口",
        scriptPackage: "随插件版本",
        inputSource: "岗位来源",
        inputCenter: "中台任务参数",
        inputLocal: "本地队列",
        inputQueueCount: "队列岗位数",
        flow: "执行流程",
        logic: "判断规则",
        lastDecision: "最近一次实际判断",
        decisionCompany: "企业名",
        decisionCategory: "职位类目",
        decisionSalary: "薪资档位",
        decisionDuration: "耗时",
        decisionNone: "还没有执行记录",
        scriptReady: "就绪",
        scriptMissing: "缺文件",
        scriptUnexpected: "有多余脚本",
        sessionDefaultOption: "默认目录",
        sessionMissingOption: "不在工作区列表",
        save: "保存",
        saving: "保存中…",
        reset: "恢复",
        saved: "已保存",
        noBinding: "不绑定（用默认）",
        probing: "探测中…",
        reprobe: "重新探测",
        probeFailed: "未探测到 Ego Profile。",
        profileMissing: "本机没有",
        running: "执行中",
        recent: "最近完成",
        noRunning: "空闲",
        noRecent: "暂无",
        task: "任务",
        step: "步骤",
        progress: "完成",
        profile: "Profile",
        received: "接收",
        duration: "耗时",
        outcome: "结果",
        reason: "原因",
        succeeded: "成功",
        failed: "失败",
        waiting_human: "待人工",
        stateRunning: "执行中",
        noStep: "未开始",
        unlimited: "不限",
        offline: "离线",
        unconfigured: "配置不匹配",
        crash: "面板出错：",
        channel: "通道不可用：",
      },
      en: {
        nav: "Beacon",
        title: "Beacon",
        refresh: "Refresh",
        plugin: "Plugin",
        browser: "Browser",
        accounts: "Accounts",
        concurrency: "Concurrency",
        tasks: "Registered tasks",
        noTasks: "No task module is registered on this machine yet.",
        current: "Current version",
        ready: "ready",
        notReady: "not ready",
        view: "Details",
        hide: "Collapse",
        tool: "Entry tool",
        sessionDir: "Session folder",
        sessionPolicy: "Session policy",
        policyFollow: "Resume when Beacon asks",
        policyFresh: "Always start a new one",
        script: "Script",
        scriptNone: "No script received yet. It appears after the center dispatches the first task.",
        workflow: "Steps",
        lastRun: "Last run",
        profileBinding: "Profile binding",
        sessionDirectory: "Session folder",
        sessionSourceLocal: "custom",
        sessionSourceConfig: "from plugin config",
        sessionSourceDefault: "default folder",
        sessionHint: "Workspace the task conversation opens in",
        environment: "Environment",
        egoLabel: "Ego browser",
        egoReady: "ready",
        egoMissing: "not found",
        egoVersion: "Version",
        egoPath: "Path",
        egoRuntime: "Runtime",
        egoTried: "Tried",
        egoRescan: "Rescan",
        profilesLabel: "Profiles",
        profileCount: "Count",
        profileNone: "(none detected)",
        tokenLabel: "Connection token",
        tokenSourcePanel: "entered here",
        tokenSourceEnv: "environment",
        tokenSourceAuto: "auto-enrolled",
        tokenPlaceholder: "Paste the executor token from Beacon",
        tokenSave: "Save and reconnect",
        tokenClear: "Clear",
        tokenSaved: "Token saved, reconnecting",
        tokenInvalid: "Token format is invalid",
        ledger: "Ledger",
        ledgerNone: "no records",
        contentLabel: "Center data",
        contentMissing: "not delivered",
        postingScriptsDeps: "Dependencies",
        postingScriptsHint: "Bundled in the plugin; nothing to configure. Install the plugin on any machine",
        scriptEntry: "Entry",
        scriptPackage: "From package",
        inputSource: "Job source",
        inputCenter: "center task params",
        inputLocal: "local queue",
        inputQueueCount: "jobs in queue",
        flow: "Workflow",
        logic: "Decision rules",
        lastDecision: "Last run decisions",
        decisionCompany: "Company",
        decisionCategory: "Category",
        decisionSalary: "Salary",
        decisionDuration: "Duration",
        decisionNone: "No run yet",
        scriptReady: "ready",
        scriptMissing: "missing files",
        scriptUnexpected: "unexpected script",
        sessionDefaultOption: "default folder",
        sessionMissingOption: "not in the workspace list",
        save: "Save",
        saving: "Saving…",
        reset: "Reset",
        saved: "Saved",
        noBinding: "Not bound (use default)",
        probing: "Probing…",
        reprobe: "Probe again",
        probeFailed: "No Ego Profile detected.",
        profileMissing: "missing",
        running: "Running",
        recent: "Recent",
        noRunning: "Idle",
        noRecent: "None",
        task: "Task",
        step: "Step",
        progress: "Completed",
        profile: "Profile",
        received: "Received",
        duration: "Took",
        outcome: "Outcome",
        reason: "Reason",
        succeeded: "succeeded",
        failed: "failed",
        waiting_human: "waiting for a human",
        stateRunning: "running",
        noStep: "not started",
        unlimited: "unlimited",
        offline: "offline",
        unconfigured: "misconfigured",
        crash: "Panel error: ",
        channel: "Channel unavailable: ",
      },
    };

    const browserText = (t, value) => ({
      ready: t("ready"), offline: t("offline"), unconfigured: t("unconfigured"),
    })[value] || (value ? String(value) : "—");

    const clock = iso => {
      if (!iso) return "—";
      try { return new Date(iso).toLocaleTimeString(undefined, { hour12: false }); } catch (e) { return String(iso); }
    };
    const elapsed = record => {
      if (!record || !record.finished_at || !record.received_at) return "—";
      const ms = Date.parse(record.finished_at) - Date.parse(record.received_at);
      if (!Number.isFinite(ms) || ms < 0) return "—";
      return ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`;
    };
    const outcomeTone = (state, S) => state === "succeeded" ? S.ok : state === "failed" ? S.bad
      : state === "waiting_human" ? S.warn : S.run;

    const S = {
      page: { display: "flex", flexDirection: "column", height: "100%", minHeight: 0, overflow: "auto",
        padding: "28px 32px 36px", gap: 26, background: "var(--dsw-alias-bg-base)", color: "var(--dsw-alias-label-primary)" },

      // 顶部
      header: { display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" },
      titleRow: { display: "flex", alignItems: "center", gap: 10 },
      title: { margin: 0, fontSize: 20, fontWeight: 650, letterSpacing: "0.2px", color: "var(--dsw-alias-label-primary)" },
      versionChip: { display: "inline-flex", alignItems: "center", height: 20, padding: "0 7px", borderRadius: 6,
        fontSize: 11, fontWeight: 600, letterSpacing: "0.2px", color: "var(--dsw-alias-label-tertiary)",
        border: "1px solid var(--dsw-alias-border-l2)" },
      grow: { flex: 1 },
      conn: { display: "inline-flex", alignItems: "center", gap: 7, height: 28, padding: "0 12px",
        borderRadius: 14, border: "1px solid var(--dsw-alias-border-l2)",
        background: "var(--dsw-alias-button-elevated-fill)", fontSize: 12,
        color: "var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary))" },
      dot: { width: 6, height: 6, borderRadius: 3, flex: "0 0 auto" },
      endpoint: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 },
      button: { height: 28, padding: "0 12px", font: "inherit", fontSize: 12, cursor: "pointer",
        borderRadius: 7, border: "1px solid var(--dsw-alias-border-l2)",
        background: "var(--dsw-alias-button-elevated-fill)", color: "var(--dsw-alias-label-primary)" },
      primary: { height: 28, padding: "0 12px", font: "inherit", fontSize: 12, fontWeight: 500, cursor: "pointer",
        borderRadius: 7, border: "1px solid var(--dsw-alias-brand-primary)",
        background: "var(--dsw-alias-brand-primary)", color: "var(--dsw-alias-bg-base)" },
      ghost: { height: 28, padding: "0 10px", font: "inherit", fontSize: 12, cursor: "pointer",
        borderRadius: 7, border: "1px solid transparent", background: "transparent",
        color: "var(--dsw-alias-label-tertiary)" },

      // 状态条
      stats: { display: "flex", alignItems: "center", gap: 0, flexWrap: "wrap",
        border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 10,
        background: "var(--dsw-alias-button-elevated-fill)", overflow: "hidden" },
      stat: { display: "flex", flexDirection: "column", gap: 3, padding: "11px 18px", flex: "1 1 120px", minWidth: 108,
        borderLeft: "1px solid var(--dsw-alias-border-l2)" },
      statFirst: { borderLeft: "none" },
      statKey: { fontSize: 11, letterSpacing: "0.3px", color: "var(--dsw-alias-label-tertiary)" },
      statValue: { fontSize: 14, fontWeight: 600, color: "var(--dsw-alias-label-primary)" },

      // 区块
      section: { display: "flex", flexDirection: "column", gap: 10 },
      sectionHead: { display: "flex", alignItems: "center", gap: 8 },
      sectionTitle: { margin: 0, fontSize: 12, fontWeight: 650, letterSpacing: "0.6px",
        color: "var(--dsw-alias-label-tertiary)" },
      count: { display: "inline-flex", alignItems: "center", justifyContent: "center", minWidth: 18, height: 18,
        padding: "0 5px", borderRadius: 9, fontSize: 11, fontWeight: 600,
        background: "var(--dsw-alias-border-l2)", color: "var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary))" },

      // 任务行
      list: { display: "flex", flexDirection: "column", border: "1px solid var(--dsw-alias-border-l2)",
        borderRadius: 10, overflow: "hidden", background: "var(--dsw-alias-bg-base)" },
      row: { display: "flex", alignItems: "center", gap: 10, width: "100%", padding: "0 14px", height: 52,
        font: "inherit", textAlign: "left", cursor: "pointer", border: "none", borderTop: "1px solid var(--dsw-alias-border-l2)",
        background: "transparent", color: "var(--dsw-alias-label-primary)" },
      rowFirst: { borderTop: "none" },
      rowOpen: { background: "var(--dsw-alias-button-elevated-fill)" },
      taskName: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 13, fontWeight: 600 },
      verChip: { display: "inline-flex", alignItems: "center", height: 20, padding: "0 7px", borderRadius: 5,
        fontSize: 11, fontWeight: 700, letterSpacing: "0.2px", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        color: "var(--dsw-alias-bg-base)", background: "var(--dsw-alias-brand-primary)" },
      pill: { display: "inline-flex", alignItems: "center", gap: 5, height: 20, padding: "0 8px", borderRadius: 10,
        fontSize: 11, border: "1px solid var(--dsw-alias-border-l2)",
        color: "var(--dsw-alias-label-tertiary)" },
      profileChip: { display: "inline-flex", alignItems: "center", height: 20, padding: "0 8px", borderRadius: 5,
        fontSize: 11, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        border: "1px solid var(--dsw-alias-border-l2)", color: "var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary))" },
      chevron: { fontSize: 11, color: "var(--dsw-alias-label-tertiary)" },

      // 详情
      detail: { display: "flex", flexDirection: "column", gap: 16, padding: "18px 18px 20px",
        borderTop: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-button-elevated-fill)" },
      kvGrid: { display: "grid", gap: "12px 24px", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))" },
      kv: { display: "flex", flexDirection: "column", gap: 4, minWidth: 0 },
      kvKey: { fontSize: 11, letterSpacing: "0.3px", color: "var(--dsw-alias-label-tertiary)" },
      kvValue: { fontSize: 13, fontWeight: 500, color: "var(--dsw-alias-label-primary)", wordBreak: "break-word" },
      mono: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 },
      block: { display: "flex", flexDirection: "column", gap: 7 },
      code: { margin: 0, padding: "11px 13px", borderRadius: 8, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        fontSize: 12.5, lineHeight: 1.65, whiteSpace: "pre-wrap", wordBreak: "break-word",
        border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-base)",
        color: "var(--dsw-alias-label-primary)" },
      codeEmpty: { padding: "11px 13px", borderRadius: 8, fontSize: 12,
        border: "1px dashed var(--dsw-alias-border-l2)", color: "var(--dsw-alias-label-tertiary)" },
      inline: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
      flowList: { margin: "4px 0 0", padding: 0, listStyle: "none" },
    flowItem: { display: "flex", gap: 8, padding: "4px 0", alignItems: "flex-start" },
    flowIndex: { fontSize: 11, width: 16, flexShrink: 0, textAlign: "center", borderRadius: 999,
      background: "var(--dsw-alias-fill-secondary)", color: "var(--dsw-alias-label-secondary)", lineHeight: "16px" },
    flowLabel: { fontSize: 12.5, color: "var(--dsw-alias-label-primary)" },
    flowDesc: { fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)", marginTop: 1 },
    logicList: { display: "flex", flexDirection: "column", gap: 6, marginTop: 4 },
    logicRow: { display: "flex", gap: 10, alignItems: "flex-start" },
    logicTitle: { fontSize: 12, minWidth: 64, flexShrink: 0, color: "var(--dsw-alias-label-secondary)" },
    logicDetail: { fontSize: 12, color: "var(--dsw-alias-label-primary)", lineHeight: 1.5 },
    scriptRow: { display: "flex", alignItems: "center", gap: 10, padding: "5px 0",
      borderTop: "1px solid var(--dsw-alias-divider)" },
    scriptName: { fontFamily: "ui-monospace, SFMono-Regular, monospace", fontSize: 12,
      color: "var(--dsw-alias-label-primary)", minWidth: 150 },
    scriptMeta: { fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)", minWidth: 64 },
    scriptHash: { fontFamily: "ui-monospace, SFMono-Regular, monospace", fontSize: 11.5,
      color: "var(--dsw-alias-label-secondary)" },
    pillOk: { fontSize: 11, padding: "2px 8px", borderRadius: 999, background: "rgba(22,163,74,.12)", color: "#16a34a" },
    pillWarn: { fontSize: 11, padding: "2px 8px", borderRadius: 999, background: "rgba(220,38,38,.12)", color: "#dc2626" },
    select: { height: 30, minWidth: 210, padding: "0 9px", font: "inherit", fontSize: 13,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", borderRadius: 7,
        border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-base)",
        color: "var(--dsw-alias-label-primary)", cursor: "pointer" },

      // 活动
      columns: { display: "grid", gap: 24, gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))" },
      empty: { margin: 0, padding: "16px 2px", fontSize: 12, color: "var(--dsw-alias-label-tertiary)" },
      activity: { display: "flex", flexDirection: "column", gap: 8 },
      activityRow: { display: "flex", alignItems: "stretch", gap: 12, padding: "11px 14px", borderRadius: 8,
        border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-base)" },
      accent: { width: 3, borderRadius: 2, flex: "0 0 auto" },
      activityBody: { display: "flex", flexDirection: "column", gap: 7, minWidth: 0, flex: 1 },
      activityHead: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
      activityMeta: { display: "flex", gap: "6px 18px", flexWrap: "wrap" },
      meta: { display: "inline-flex", alignItems: "baseline", gap: 5, fontSize: 11.5,
        color: "var(--dsw-alias-label-tertiary)" },
      metaValue: { fontSize: 12, color: "var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary))",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" },

      error: { margin: 0, fontSize: 12, color: "var(--dsw-alias-state-error-primary)", whiteSpace: "pre-wrap" },
      note: { margin: 0, fontSize: 12, color: "var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary))" },

      ok: { color: "var(--dsw-alias-state-success-primary, #3fb950)" },
      warn: { color: "var(--dsw-alias-state-warning-primary, #d29922)" },
      bad: { color: "var(--dsw-alias-state-error-primary, #f85149)" },
      run: { color: "var(--dsw-alias-brand-primary)" },
    };

    class Boundary extends React.Component {
      constructor(props) { super(props); this.state = { err: null }; }
      static getDerivedStateFromError(err) { return { err: String((err && err.message) || err) }; }
      render() {
        if (this.state.err) return h("p", { style: S.error }, `${this.props.fallback}${this.state.err}`);
        return this.props.children;
      }
    }

    function pickSessionId(ctx) {
      try {
        const snap = ctx.sessions && ctx.sessions.list && ctx.sessions.list.getSnapshot();
        const ids = (snap && snap.ids) || [];
        return ids.length ? ids[0] : null;
      } catch (e) { return null; }
    }

    async function callHost(ctx, req) {
      const commands = ctx.remote && ctx.remote.commands;
      if (!commands || typeof commands.execute !== "function") throw new Error("remote.commands 不可用");
      const sessionId = pickSessionId(ctx);
      if (!sessionId) throw new Error("需要至少一个会话作为通道（先开一个会话再回来）");
      const res = await commands.execute(sessionId, `/beacon ${JSON.stringify(req)}`, []);
      if (res && res.ok === false) {
        const er = res.error || {};
        throw new Error(`${er.code || "remote"} ${er.message || ""}`.trim());
      }
      const exec = res && res.ok === true ? res.value : res;
      const result = exec && exec.result ? exec.result : exec;
      if (!result) throw new Error("命令没有返回结果");
      if (result.kind === "error") throw new Error(result.text || "命令执行失败");
      if (typeof result.text !== "string" || !result.text) throw new Error("命令返回内容为空");
      return JSON.parse(result.text);
    }

    const Stat = ({ label, value, first }) => h("div", { style: { ...S.stat, ...(first ? S.statFirst : null) } },
      h("span", { style: S.statKey }, label),
      h("span", { style: S.statValue }, value));

    const KV = ({ label, value, mono }) => h("div", { style: S.kv },
      h("span", { style: S.kvKey }, label),
      h("span", { style: { ...S.kvValue, ...(mono ? S.mono : null) } },
        value === null || value === undefined || value === "" ? "—" : String(value)));

    const Meta = ({ label, value }) => h("span", { style: S.meta },
      label, h("span", { style: S.metaValue }, value === null || value === undefined || value === "" ? "—" : String(value)));

    const outcomeText = (t, state) => ({
      succeeded: t("succeeded"), failed: t("failed"), waiting_human: t("waiting_human"), running: t("stateRunning"),
    })[state] || String(state);

    /** 已注册任务的一行；展开后是任务详情。 */
    function TaskRow(props) {
      const { t, task, open, first, onToggle, lastRun, draft, onDraft, onSaveProfile, onResetProfile, busy,
        options, probing, onReprobe, dirDraft, onDraftDirectory, onSaveDirectory, onResetDirectory,
        workspaceOptions, postingScripts } = props;
      return h("div", null,
        h("button", { style: { ...S.row, ...(first ? S.rowFirst : null), ...(open ? S.rowOpen : null) },
          onClick: () => onToggle(task.id), "aria-expanded": open ? "true" : "false" },
          h("span", { style: S.taskName }, task.id),
          h("span", { style: S.verChip }, "v" + task.currentVersion),
          h("span", { style: { ...S.pill, ...(task.ready ? S.ok : S.warn) } },
            h("span", { style: { ...S.dot, background: "currentColor" } }),
            task.ready ? t("ready") : t("notReady")),
          task.profile ? h("span", { style: S.profileChip }, task.profile) : null,
          h("span", { style: S.grow }),
          h("span", { style: S.chevron }, open ? "▴ " + t("hide") : "▾ " + t("view"))),
        open ? h(TaskDetail, { t, task, lastRun, draft, onDraft, onSaveProfile, onResetProfile, busy,
          options, probing, onReprobe, dirDraft, onDraftDirectory, onSaveDirectory, onResetDirectory,
          workspaceOptions, postingScripts }) : null);
    }

    function TaskDetail(props) {
      const { t, task, lastRun, draft, onDraft, onSaveProfile, onResetProfile, busy, options, probing, onReprobe,
        dirDraft, onDraftDirectory, onSaveDirectory, onResetDirectory, workspaceOptions, postingScripts } = props;
      const tool = task.tool || {};
      const script = task.script || null;
      const steps = script && Array.isArray(script.workflow) ? script.workflow : [];
      const detected = Array.isArray(options) ? options : [];
      const current = task.profile;
      const listed = current && !detected.includes(current) ? [current, ...detected] : detected;
      const text = draft === undefined ? (current === null ? "" : current) : draft;
      const changed = draft !== undefined && draft !== (current === null ? "" : current);
      const dirChanged = dirDraft !== undefined && dirDraft !== (task.sessionDirectory || "");

      return h("div", { style: S.detail },
        h("div", { style: S.kvGrid },
          h(KV, { label: t("current"), value: "v" + task.currentVersion, mono: true }),
          h(KV, { label: t("tool"), value: tool.name, mono: true }),
          h(KV, { label: t("sessionDir"), value: task.sessionDirectory, mono: true }),
          h(KV, { label: t("sessionPolicy"),
            value: task.sessionPolicy === "fresh" ? t("policyFresh") : t("policyFollow") })),

        h("div", { style: S.block },
          h("div", { style: { ...S.sectionHead, gap: 8 } },
            h("span", { style: S.kvKey }, t("script")),
            script ? h("span", { style: { ...S.meta, fontSize: 11 } },
              h("span", { style: S.metaValue }, `v${script.version} · ${clock(script.received_at)}`)) : null),
          script
            ? h("pre", { style: S.code }, script.instructions || t("scriptNone"))
            : h("div", { style: S.codeEmpty }, t("scriptNone")),
          steps.length ? h("div", { style: S.kvGrid },
            h(KV, { label: t("workflow"), value: steps.map(step => step.label || step.id).join(" → ") })) : null),

        task.id === "liepin_job_post" && postingScripts ? h("div", { style: S.block },
          h("div", { style: S.sectionHead },
            h("span", { style: S.kvKey }, t("postingScripts")),
            h("span", { style: S.grow }),
            h("span", { style: postingScripts.missing.length ? S.pillWarn : S.pillOk },
              postingScripts.missing.length ? t("scriptMissing") : t("scriptReady"))),
          h("div", { style: S.logicList },
            h("div", { style: S.logicRow },
              h("span", { style: S.logicTitle }, t("scriptEntry")),
              h("span", { style: S.logicDetail },
                String(postingScripts.entry || "").split("/").pop())),
            h("div", { style: S.logicRow },
              h("span", { style: S.logicTitle }, t("postingScriptsDeps")),
              h("span", { style: S.logicDetail }, postingScripts.files.join("、"))),
            postingScripts.missing.length ? h("div", { style: S.logicRow },
              h("span", { style: S.logicTitle }, t("scriptMissing")),
              h("span", { style: S.logicDetail }, postingScripts.missing.join("、"))) : null)) : null,

        task.flow && task.flow.length ? h("div", { style: S.block },
          h("span", { style: S.kvKey }, t("flow")),
          h("ol", { style: S.flowList },
            task.flow.map((step, index) => h("li", { key: step.id, style: S.flowItem },
              h("span", { style: S.flowIndex }, String(index + 1)),
              h("div", null,
                h("div", { style: S.flowLabel }, step.label),
                step.description ? h("div", { style: S.flowDesc }, step.description) : null))))) : null,

        task.logic && task.logic.length ? h("div", { style: S.block },
          h("span", { style: S.kvKey }, t("logic")),
          h("div", { style: S.logicList },
            task.logic.map(rule => h("div", { key: rule.title, style: S.logicRow },
              h("span", { style: S.logicTitle }, rule.title),
              h("span", { style: S.logicDetail }, rule.detail))))) : null,

        task.lastDecision ? h("div", { style: S.block },
          h("span", { style: S.kvKey }, t("lastDecision")),
          h("div", { style: S.logicList },
            h("div", { style: S.logicRow },
              h("span", { style: S.logicTitle }, t("decisionCompany")),
              h("span", { style: S.logicDetail },
                `${task.lastDecision.company.mode || "—"} · ${task.lastDecision.company.picked || "—"}`
                + (task.lastDecision.company.score === null ? "" : ` · ${task.lastDecision.company.score}`))),
            h("div", { style: S.logicRow },
              h("span", { style: S.logicTitle }, t("decisionCategory")),
              h("span", { style: S.logicDetail },
                `${task.lastDecision.category.picked || "—"}`
                + (task.lastDecision.category.tried.length ? ` · ${task.lastDecision.category.tried.join(" / ")}` : ""))),
            h("div", { style: S.logicRow },
              h("span", { style: S.logicTitle }, t("decisionSalary")),
              h("span", { style: S.logicDetail },
                (task.lastDecision.salary.picked.join(" - ") || "—")
                + (task.lastDecision.salary.adjusted.length ? ` · ${task.lastDecision.salary.adjusted.join(" / ")}` : ""))),
            h("div", { style: S.logicRow },
              h("span", { style: S.logicTitle }, t("decisionDuration")),
              h("span", { style: S.logicDetail },
                task.lastDecision.durationMs === null ? "—" : `${(task.lastDecision.durationMs / 1000).toFixed(1)} 秒`)))) : null,

        h("div", { style: S.block },
          h("span", { style: S.kvKey }, t("profileBinding")),
          h("div", { style: S.inline },
            h("select", { style: S.select, value: text, disabled: probing,
              onChange: event => onDraft(task.id, event.target.value) },
              h("option", { value: "" }, t("noBinding")),
              listed.map(name => h("option", { key: name, value: name },
                current && name === current && !detected.includes(name) ? `${name} · ${t("profileMissing")}` : name))),
            h("button", { style: S.button, disabled: probing, onClick: onReprobe },
              probing ? t("probing") : t("reprobe")),
            h("button", { style: S.primary, disabled: busy || probing || !changed, onClick: () => onSaveProfile(task.id, text) },
              busy ? t("saving") : t("save")),
            h("button", { style: S.button, disabled: busy || current === null, onClick: () => onResetProfile(task.id) },
              t("reset")),
            !probing && detected.length === 0 ? h("span", { style: { fontSize: 11.5, ...S.warn } }, t("probeFailed")) : null)),

        h("div", { style: S.block },
          h("div", { style: S.sectionHead },
            h("span", { style: S.kvKey }, t("sessionDirectory")),
            h("span", { style: S.grow }),
            h("span", { style: { fontSize: 11, color: "var(--dsw-alias-label-tertiary)" } },
              task.sessionDirectorySource === "local" ? t("sessionSourceLocal")
                : task.sessionDirectorySource === "config" ? t("sessionSourceConfig") : t("sessionSourceDefault"))),
          h("div", { style: S.inline },
            h("select", { style: S.select, value: dirDraft === undefined ? (task.sessionDirectory || "") : dirDraft,
              onChange: event => onDraftDirectory(task.id, event.target.value) },
              workspaceOptions.map(option => h("option", { key: option.value, value: option.value }, option.label))),
            h("button", { style: S.primary, disabled: busy || !dirChanged, onClick: () => onSaveDirectory(task.id, dirDraft) },
              busy ? t("saving") : t("save")),
            h("button", { style: S.button, disabled: busy || task.sessionDirectorySource !== "local",
              onClick: () => onResetDirectory(task.id) }, t("reset")))),

        h("div", { style: S.block },
          h("span", { style: S.kvKey }, t("lastRun")),
          lastRun
            ? h("div", { style: S.activityMeta },
                h(Meta, { label: t("outcome"), value: outcomeText(t, lastRun.state) }),
                h(Meta, { label: t("step"), value: lastRun.step || t("noStep") }),
                h(Meta, { label: t("progress"), value: lastRun.completed_count }),
                h(Meta, { label: t("duration"), value: elapsed(lastRun) }),
                h(Meta, { label: t("received"), value: clock(lastRun.received_at) }))
            : h("span", { style: { fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" } }, t("noRecent"))));
    }

    function ActivityRow(props) {
      const { t, record, running } = props;
      const tone = running ? S.run : outcomeTone(record.state, S);
      return h("div", { style: S.activityRow },
        h("span", { style: { ...S.accent, background: tone.color || "currentColor" } }),
        h("div", { style: S.activityBody },
          h("div", { style: S.activityHead },
            h("span", { style: S.taskName }, record.task_id),
            h("span", { style: { ...S.pill, ...tone } }, running ? t("stateRunning") : outcomeText(t, record.state)),
            h("span", { style: { fontSize: 11, ...S.mono, color: "var(--dsw-alias-label-tertiary)" } },
              `${record.task_type_id}@v${record.task_type_version}`)),
          h("div", { style: S.activityMeta },
            running ? h(Meta, { label: t("step"), value: record.step || t("noStep") }) : null,
            h(Meta, { label: t("progress"), value: record.completed_count }),
            h(Meta, { label: t("profile"), value: record.profile }),
            running ? h(Meta, { label: t("received"), value: clock(record.received_at) })
              : h(Meta, { label: t("duration"), value: elapsed(record) }),
            running ? null : h(Meta, { label: t("reason"), value: record.reason }))));
    }

    function BeaconPanel(props) {
      const { t } = props;
      const ctx = props.ctx;
      const [state, setState] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [openTask, setOpenTask] = React.useState(null);
      const [drafts, setDrafts] = React.useState({});
      const [saving, setSaving] = React.useState(null);
      const [note, setNote] = React.useState(null);
      const [profiles, setProfiles] = React.useState([]);
      const [dirDrafts, setDirDrafts] = React.useState({});
      const [probing, setProbing] = React.useState(false);
      const [tokenDraft, setTokenDraft] = React.useState("");

      const load = React.useCallback(async () => {
        setBusy(true); setError(null);
        try {
          setState(await callHost(ctx, { op: "get_state" }));
        } catch (e) {
          setError(`${t("channel")}${String((e && e.message) || e)}`);
        } finally {
          setBusy(false);
        }
      }, [ctx, t]);

      React.useEffect(() => { load(); }, [load]);

      /* 环境与令牌：保存令牌后立即重连，并把新的面板状态取回来。 */
      const rerun = React.useCallback(async (request, okText) => {
        setBusy(true); setError(null); setNote(null);
        try {
          setState(await callHost(ctx, request));
          if (okText) setNote(okText);
          return true;
        } catch (e) {
          setError(String((e && e.message) || e));
          return false;
        } finally {
          setBusy(false);
        }
      }, [ctx]);

      // 不做定时轮询：每次 /beacon 调用都会往会话日志写一对 command 生命周期事件。
      const probe = React.useCallback(async force => {
        setProbing(true);
        try {
          const answer = await callHost(ctx, { op: "list_profiles", force: Boolean(force) });
          setProfiles(Array.isArray(answer && answer.profiles) ? answer.profiles : []);
        } catch (e) {
          setProfiles([]);
          setError(String((e && e.message) || e));
        } finally {
          setProbing(false);
        }
      }, [ctx]);

      const toggleTask = id => {
        const opening = openTask !== id;
        setOpenTask(opening ? id : null);
        if (opening && !profiles.length) probe(false);
      };
      const onDraft = React.useCallback((id, value) => setDrafts(current => ({ ...current, [id]: value })), []);
      const dropDraft = id => setDrafts(current => { const next = { ...current }; delete next[id]; return next; });

      const onDraftDirectory = React.useCallback((id, value) =>
        setDirDrafts(current => ({ ...current, [id]: value })), []);
      const dropDirDraft = id => setDirDrafts(current => { const next = { ...current }; delete next[id]; return next; });
      // 会话目录只影响下次领取开在哪个工作区，保存即时生效
      const onSaveDirectory = React.useCallback(async (id, directory) => {
        setSaving(id); setError(null); setNote(null);
        try {
          setState(await callHost(ctx, { op: "set_session_directory", id, directory }));
          dropDirDraft(id);
          setNote(t("saved"));
        } catch (e) {
          setError(String((e && e.message) || e));
        } finally {
          setSaving(null);
        }
      }, [ctx, t]);
      const onResetDirectory = React.useCallback(async id => {
        setSaving(id); setError(null); setNote(null);
        try {
          setState(await callHost(ctx, { op: "reset_session_directory", id }));
          dropDirDraft(id);
        } catch (e) {
          setError(String((e && e.message) || e));
        } finally {
          setSaving(null);
        }
      }, [ctx]);

      const onSaveProfile = React.useCallback(async (id, profile) => {
        setSaving(id); setError(null); setNote(null);
        try {
          // 选择「不绑定」即清除本机绑定，交给账号绑定或默认 Profile。
          const op = profile.trim() ? "set_task_profile" : "reset_task_profile";
          setState(await callHost(ctx, { op, id, profile }));
          dropDraft(id);
          setNote(t("saved"));
        } catch (e) {
          setError(String((e && e.message) || e));
        } finally {
          setSaving(null);
        }
      }, [ctx, t]);

      const onResetProfile = React.useCallback(async id => {
        setSaving(id); setError(null); setNote(null);
        try {
          setState(await callHost(ctx, { op: "reset_task_profile", id }));
          dropDraft(id);
        } catch (e) {
          setError(String((e && e.message) || e));
        } finally {
          setSaving(null);
        }
      }, [ctx]);

      const data = state || {};
      const connection = data.connection || {};
      const update = data.update || {};
      const sync = data.sync || {};
      const [now, setNow] = React.useState(Date.now);
      const working = ["install", "installing", "reloading", "drain", "checking"].includes(update.status);
      React.useEffect(() => {
        if (!connection.last_success || connection.status !== "online") return;
        const remaining = Date.parse(connection.last_success) + 90000 - Date.now();
        const timer = setTimeout(() => {
          setNow(Date.now());
          if (!document.hidden) void load();
        }, Math.max(0, remaining));
        return () => clearTimeout(timer);
      }, [connection.last_success, connection.status, load]);
      React.useEffect(() => {
        if (busy || (!working && sync.status !== "syncing")) return;
        const timer = setTimeout(load, update.status === "drain" ? 15000 : 3500);
        return () => clearTimeout(timer);
      }, [busy, working, update.status, sync.status, load]);
      const connectionState = connection.status === "online" && Math.max(now, Date.now()) - Date.parse(connection.last_success) >= 90000
        ? "stale" : connection.status;
      const connected = connectionState === "online";
      const connText = ({ online: "已连接", offline: "连接失败", unauthorized: "认证失败", stale: "等待重新检测" })[connectionState] || "尚未检测";
      const updateText = ({ disabled: "未配置验签公钥", checking: "检查中", unpublished: "中台暂无发布", current: "已是最新版",
        newer: "运行版本高于发布版本", available: "有新版本", drain: "等待任务完成", install: "准备安装", installing: "安装中",
        reloading: "尝试热重载", restart_required: "已安装，待重启", failed: "更新失败" })[update.status] || "尚未检查";
      const syncText = ({ syncing: "同步中", partial: "部分未同步", ok: "已同步", failed: "同步失败" })[sync.status] || "尚未同步";
      const templates = sync.templates || [];
      const problems = templates.filter(row => !row.compatible || row.script === "unavailable");
      const actionButton = (title, op, disabled) => h("button", { style: S.button, disabled: busy || disabled,
        onClick: () => rerun({ op }) }, title);
      const tasks = Array.isArray(data.tasks) ? data.tasks : [];
      const active = Array.isArray(data.active) ? data.active : [];
      const history = Array.isArray(data.history) ? data.history.slice().reverse() : [];
      const accounts = Array.isArray(data.accounts) ? data.accounts : [];
      /* 会话目录从 DSH 的工作区列表里选，不让人手填路径。
       * useWorkspaces 是槽位注入的标准 prop；拿不到时退回「默认目录」一项。 */
      const snapshot = typeof props.useWorkspaces === "function" ? props.useWorkspaces(value => value) : null;
      const workspaces = Array.isArray(snapshot?.items) ? snapshot.items : [];
      const defaultDirectory = data.sessionDirectory || "";
      const workspaceOptions = [
        ...(defaultDirectory ? [{ value: defaultDirectory, label: `${t("sessionDefaultOption")} · ${defaultDirectory}` }] : []),
        ...workspaces.filter(w => w && w.path && w.path !== defaultDirectory)
          .map(w => ({ value: w.path, label: w.title ? `${w.title} · ${w.path}` : w.path })),
      ];
      // 已保存的目录若不在当前工作区列表里，也要留一项，避免下拉静默改绑
      const currentDirs = tasks.map(task => task.sessionDirectory).filter(Boolean);
      for (const path of new Set(currentDirs)) {
        if (!workspaceOptions.some(option => option.value === path)) {
          workspaceOptions.push({ value: path, label: `${t("sessionMissingOption")} · ${path}` });
        }
      }
      const lastRunOf = id => active.find(row => row.task_type_id === id)
        || history.find(row => row.task_type_id === id) || null;

      return h("div", { style: S.page },
        h("div", { style: S.header },
          h("div", { style: S.titleRow },
            h("h1", { style: S.title }, t("title")),
            data.plugin ? h("span", { style: S.versionChip }, "v" + data.plugin.version) : null),
          h("span", { style: S.grow }),
          h("span", { style: S.conn },
            h("span", { style: { ...S.dot, background: connected ? S.ok.color : S.warn.color } }),
            h("span", null, connText),
            h("span", { style: S.endpoint }, data.plugin ? String(data.plugin.endpoint) : "—")),
          h("button", { style: S.button, onClick: load, disabled: busy }, t("refresh"))),

        h("div", { style: S.section },
          h("div", { style: { ...S.sectionHead, flexWrap: "wrap" } },
            h("h2", { style: S.sectionTitle }, "中台连接与更新"),
            h("span", { style: S.grow }),
            actionButton("测试连接", "check", false), actionButton("立即同步", "sync", working),
            actionButton(update.status === "restart_required" ? "重试热重载" : "一键更新", "update", working)),
          h(KV, { label: "最近确认", value: clock(connection.last_success) + (connected && connection.latency_ms != null
            ? " · 检测往返 " + connection.latency_ms + " ms" : "") }),
          h(KV, { label: "插件版本", value: "运行 " + (data.version || "—") + " · 中台 " + (update.target || "—") + " · " + updateText }),
          h(KV, { label: "同步状态", value: syncText + (sync.at ? " · " + clock(sync.at) : "") }),
          sync.templates ? h(KV, { label: "模板与脚本", value: (templates.length - problems.length) + " / " + templates.length
            + " 可用 · 执行脚本在领取时加载" }) : null,
          problems.length ? h("p", { style: S.note }, problems.map(r => r.id + (r.version == null ? " 中台未启用" : r.compatible ? " 缺少可用脚本" : " 模板版本不匹配")).join("，")) : null,
          update.paused ? h("p", { style: S.note }, "已暂停领取新任务，运行中的任务继续执行。") : null),
        h("div", { style: S.stats },
          h(Stat, { first: true, label: t("browser"), value: browserText(t, data.browser) }),
          h(Stat, { label: t("accounts"), value: accounts.length ? String(accounts.length) : "—" }),
          h(Stat, { label: t("concurrency"),
            value: data.maxConcurrency === null || data.maxConcurrency === undefined ? t("unlimited") : String(data.maxConcurrency) }),
          h(Stat, { label: t("running"), value: String(active.length) })),

        h("div", { style: S.section },
          h("div", { style: S.sectionHead },
            h("h2", { style: S.sectionTitle }, "小红书账号 · " + (data.xhsArmed ? "允许发送" : "仅预演")),
            h("span", { style: S.grow }),
            h("button", { style: S.button, disabled: busy, onClick: () => { probe(true); rerun({ op: "refresh_accounts" }); } }, "同步账号")),
          !data.xhsAccounts?.length ? h("p", { style: S.note }, "在中台项目中登记本机账号后，点击同步账号。") : null,
          ...(data.xhsAccounts || []).map(row => h("label", { key: row.id, style: S.titleRow },
            h("span", null, row.label),
            h("select", { style: S.select, value: row.profile, disabled: busy || row.fixed || active.length > 0 || row.status !== "active",
              onChange: event => rerun({ op: "set_account_profile", id: row.id, profile: event.target.value }, "本机绑定已同步") },
              h("option", { value: "" }, "未绑定"),
              ...[...new Set([row.profile, ...profiles, ...(data.profiles?.ids || [])].filter(Boolean))]
                .map(p => h("option", { key: p, value: p }, p)))))),
        data.update?.status === "restart_required"  ? h("p", { style: S.note },
          "Beacon " + data.update.target + " 已安装，请重启 DSH 以加载新版。") : null,
        data.update?.status === "failed" ? h("p", { style: S.error },
          data.update.paused ? "更新失败，领取已暂停，请检查更新配置。" : "版本检查或安装失败，请检查更新配置。") : null,
        error ? h("p", { style: S.error }, error) : null,
        note ? h("p", { style: S.note }, note) : null,

        h("div", { style: S.section },
          h("div", { style: S.sectionHead },
            h("h2", { style: S.sectionTitle }, t("environment")),
            h("span", { style: S.grow }),
            data.ego ? h("span", { style: data.ego.found ? S.pillOk : S.pillWarn },
              data.ego.found ? t("egoReady") : t("egoMissing")) : null,
            h("button", { style: S.button, disabled: busy, onClick: () => rerun({ op: "rescan_environment" }) },
              t("egoRescan"))),
          h("div", { style: S.kvGrid },
            h(KV, { label: t("egoLabel"), value: data.ego && data.ego.found ? (data.ego.version || "—") : (data.ego && data.ego.error) || "—" }),
            h(KV, { label: t("egoPath"), value: data.ego && data.ego.path ? data.ego.path : "—" }),
            h(KV, { label: t("profilesLabel"),
              value: data.profiles ? `${t("profileCount")} ${data.profiles.count}` : t("profileNone") }),
            h(KV, { label: t("egoRuntime"),
              value: data.ego && data.ego.found
                ? [data.ego.chromium ? `chromium ${data.ego.chromium}` : null, data.ego.node || null].filter(Boolean).join(" · ")
                : "—" })),
          data.ego && !data.ego.found && Array.isArray(data.ego.tried) && data.ego.tried.length
            ? h("div", { style: S.logicList },
                h("div", { style: S.logicRow },
                  h("span", { style: S.logicTitle }, t("egoTried")),
                  h("span", { style: S.logicDetail }, data.ego.tried.join(" · "))))
            : null,
          Array.isArray(data.content) && data.content.length
            ? h("div", { style: S.logicList }, data.content.map(row => h("div", { style: S.logicRow, key: row.name },
                h("span", { style: S.logicTitle }, t("contentLabel")),
                h("span", { style: S.logicDetail }, row.version === null
                  ? `${row.name} · ${t("contentMissing")}`
                  : `${row.name} · v${row.version}`))))
            : null,
          Array.isArray(data.ledgers) && data.ledgers.length
            ? h("div", { style: S.logicList }, data.ledgers.map(row => h("div", { style: S.logicRow, key: row.file },
                h("span", { style: S.logicTitle }, t("ledger")),
                h("span", { style: S.logicDetail }, row.exists
                  ? `${String(row.file).split("/").pop()} · ${row.entries}`
                  : `${String(row.file).split("/").pop()} · ${t("ledgerNone")}`))))
            : null,
          data.profiles && data.profiles.ids && data.profiles.ids.length
            ? h("div", { style: S.logicList },
                h("div", { style: S.logicRow },
                  h("span", { style: S.logicTitle }, t("profilesLabel")),
                  h("span", { style: S.logicDetail }, data.profiles.ids.join(" · "))))
            : null,
          h("div", { style: S.inline },
            h("span", { style: { fontSize: 12, color: "var(--dsw-alias-label-secondary)" } },
              `${t("tokenLabel")} · ${data.token ? (data.token.source === "panel" ? t("tokenSourcePanel")
                : data.token.source === "auto" ? t("tokenSourceAuto") : t("tokenSourceEnv")) : t("tokenSourceEnv")}`),
            h("input", { style: S.input, type: "password", value: tokenDraft, spellCheck: false,
              placeholder: t("tokenPlaceholder"),
              onChange: event => setTokenDraft(event.target.value) }),
            h("button", { style: S.primary, disabled: busy || !tokenDraft.trim(),
              onClick: async () => {
                const ok = await rerun({ op: "set_token", token: tokenDraft.trim() }, t("tokenSaved"));
                if (ok) setTokenDraft("");
              } }, t("tokenSave")),
            h("button", { style: S.button, disabled: busy || !(data.token && data.token.saved),
              onClick: () => rerun({ op: "clear_token" }) }, t("tokenClear")))),

        h("div", { style: S.section },
          h("div", { style: S.sectionHead },
            h("h2", { style: S.sectionTitle }, t("tasks")),
            tasks.length ? h("span", { style: S.count }, String(tasks.length)) : null),
          tasks.length
            ? h("div", { style: S.list }, tasks.map((task, index) => h(TaskRow, { key: task.id, t, task,
                first: index === 0, open: openTask === task.id, onToggle: toggleTask, lastRun: lastRunOf(task.id),
                draft: drafts[task.id], onDraft, onSaveProfile, onResetProfile, busy: saving === task.id,
                options: profiles, probing, onReprobe: () => probe(true),
                dirDraft: dirDrafts[task.id], onDraftDirectory, onSaveDirectory, onResetDirectory,
                workspaceOptions, postingScripts: data.postingScripts })))
            : h("p", { style: S.empty }, t("noTasks"))),

        h("div", { style: S.columns },
          h("div", { style: S.section },
            h("div", { style: S.sectionHead },
              h("h2", { style: S.sectionTitle }, t("running")),
              h("span", { style: S.count }, String(active.length))),
            active.length
              ? h("div", { style: S.activity }, active.map(record =>
                  h(ActivityRow, { key: record.claim_id, t, record, running: true })))
              : h("p", { style: S.empty }, t("noRunning"))),
          h("div", { style: S.section },
            h("div", { style: S.sectionHead },
              h("h2", { style: S.sectionTitle }, t("recent")),
              h("span", { style: S.count }, String(history.length))),
            history.length
              ? h("div", { style: S.activity }, history.map(record =>
                  h(ActivityRow, { key: record.claim_id, t, record, running: false })))
              : h("p", { style: S.empty }, t("noRecent")))),);
    }

    function PanelGlyph({ size = 20, active }) {
      return h("svg", {
        width: size, height: size, viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round",
        style: { color: active ? "var(--dsw-alias-brand-primary)" : "var(--dsw-alias-label-secondary)" },
        "aria-hidden": true,
      },
        h("path", { d: "M12 3v3.2" }),
        h("path", { d: "M6.8 7.6 9.2 9.4M17.2 7.6 14.8 9.4" }),
        h("path", { d: "M8.6 9.6h6.8l1.8 11H6.8z" }),
        h("path", { d: "M10.6 13.2h2.8" }),
        h("circle", { cx: 12, cy: 16.6, r: 1.2 }));
    }

    function apply(ctx) {
      ctx.effect(() => {
        const offs = [ctx.locale.register(NS, "zh", DICT.zh), ctx.locale.register(NS, "en", DICT.en)];
        return () => { for (const off of offs) off(); };
      }, "beacon: locale");

      const Body = (props) => h(Boundary, { fallback: ctx.locale.bind(NS)("crash") }, h(BeaconPanel, { ...props, ctx }));

      ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: PANEL_ID, locale: NS }, Body));

      ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
        name: "sidebar.panellist",
        id: PANEL_ID,
        order: ORDER,
        label: () => ctx.locale.bind(NS)("nav"),
        locale: NS,
      }, PanelGlyph));
    }

    return { inject: ["slots", "locale", "remote", "remote.commands", "sessions"], apply };
  },
});