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
        options, probing, onReprobe } = props;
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
          options, probing, onReprobe }) : null);
    }

    function TaskDetail(props) {
      const { t, task, lastRun, draft, onDraft, onSaveProfile, onResetProfile, busy, options, probing, onReprobe } = props;
      const tool = task.tool || {};
      const script = task.script || null;
      const steps = script && Array.isArray(script.workflow) ? script.workflow : [];
      const detected = Array.isArray(options) ? options : [];
      const current = task.profile;
      const listed = current && !detected.includes(current) ? [current, ...detected] : detected;
      const text = draft === undefined ? (current === null ? "" : current) : draft;
      const changed = draft !== undefined && draft !== (current === null ? "" : current);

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
      const [probing, setProbing] = React.useState(false);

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
      const tasks = Array.isArray(data.tasks) ? data.tasks : [];
      const active = Array.isArray(data.active) ? data.active : [];
      const history = Array.isArray(data.history) ? data.history.slice().reverse() : [];
      const accounts = Array.isArray(data.accounts) ? data.accounts : [];
      const lastRunOf = id => active.find(row => row.task_type_id === id)
        || history.find(row => row.task_type_id === id) || null;

      return h("div", { style: S.page },
        h("div", { style: S.header },
          h("div", { style: S.titleRow },
            h("h1", { style: S.title }, t("title")),
            data.plugin ? h("span", { style: S.versionChip }, "v" + data.plugin.version) : null),
          h("span", { style: S.grow }),
          h("span", { style: S.conn },
            h("span", { style: { ...S.dot, background: data.ready ? S.ok.color : S.warn.color } }),
            h("span", { style: S.endpoint }, data.plugin ? String(data.plugin.endpoint) : "—")),
          h("button", { style: S.button, onClick: load, disabled: busy }, t("refresh"))),

        h("div", { style: S.stats },
          h(Stat, { first: true, label: t("browser"), value: browserText(t, data.browser) }),
          h(Stat, { label: t("accounts"), value: accounts.length ? String(accounts.length) : "—" }),
          h(Stat, { label: t("concurrency"),
            value: data.maxConcurrency === null || data.maxConcurrency === undefined ? t("unlimited") : String(data.maxConcurrency) }),
          h(Stat, { label: t("running"), value: String(active.length) })),

        error ? h("p", { style: S.error }, error) : null,
        note ? h("p", { style: S.note }, note) : null,

        h("div", { style: S.section },
          h("div", { style: S.sectionHead },
            h("h2", { style: S.sectionTitle }, t("tasks")),
            tasks.length ? h("span", { style: S.count }, String(tasks.length)) : null),
          tasks.length
            ? h("div", { style: S.list }, tasks.map((task, index) => h(TaskRow, { key: task.id, t, task,
                first: index === 0, open: openTask === task.id, onToggle: toggleTask, lastRun: lastRunOf(task.id),
                draft: drafts[task.id], onDraft, onSaveProfile, onResetProfile, busy: saving === task.id,
                options: profiles, probing, onReprobe: () => probe(true) })))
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