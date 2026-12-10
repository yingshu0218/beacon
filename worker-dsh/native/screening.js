/* 猎聘 · 每日人才筛选 · 本机任务模块
 *
 * 中台定义「今天要把各岗位推荐的人过一遍」这件业务；这台机器负责：
 *  - 通过 vendor/screen-flow.js 逐个动作驱动 ego（读卡 / 开详情 / 开聊 / 关标签 / 读额度）；
 *  - 把结构化结果交回任务会话，由模型逐卡判定「相关 / 存疑 / 跳过」；
 *  - 开聊前核对额度，开完记账；风控、额度耗尽一律停手。
 *
 * 与其他模块不同，这个任务的工具是可重复调用的（repeatable）：模型一次看完一屏 10 张卡，
 * 判完再逐个开聊。每次调用 = 一个 op，最终以 finish 收尾。
 */
import { spawn } from 'node:child_process';
import { readFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { egoLaunchEnv } from './ego.ts';

const pluginDirectory = dirname(fileURLToPath(import.meta.url));
/* 插件状态目录：台账、中台下发的运营数据都放这里，与工作区解耦。
 * 可用 config.stateDirectory 覆盖，默认 ~/.dsh/beacon。 */
function stateDirectory() {
    return config?.stateDirectory ?? join(homedir(), '.dsh', 'beacon');
}
const ops = new Set(['scan', 'open', 'read', 'greet', 'greetById', 'close', 'quota', 'finish']);
const workflows = [
    { id: 'open_job', label: '读取岗位与推荐', description: '打开首页，按岗位下拉逐个岗位读取推荐卡' },
    { id: 'screen_cards', label: '逐卡判定', description: '按工作经历、教育门槛判定相关 / 存疑 / 跳过' },
    { id: 'greet_candidate', label: '沟通候选人', description: '打开详情页，点立即沟通，关闭浮层并回列表' },
    { id: 'return_evidence', label: '回传结果与额度', description: '记录判定明细、开聊结果与剩余额度' },
];

const parameters = {
    type: 'object',
    required: ['op'],
    additionalProperties: false,
    properties: {
        op: { type: 'string', enum: [...ops] },
        job: { type: 'string', description: '岗位名，形如「整车成本管理专家·长春」' },
        resId: { type: 'string', description: '候选人 res_id_encode' },
        name: { type: 'string', description: '候选人显示名（写台账用）' },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
        pauseMs: { type: 'array', items: { type: 'integer' }, description: '开聊后停顿区间' },
        summary: { type: 'object', description: 'finish 时的汇总' },
    },
};

function messageOf(error) {
    return String(error?.message ?? error);
}

/** 把一个 op 渲染进 vendor 脚本：工作区与参数都随脚本送进去，不落临时文件。 */
export function renderScreeningScript(template, workspace, op, scriptsDirectory, stateDirectory) {
    return template
        .replaceAll('__BEACON_WORKSPACE__', workspace)
        .replaceAll('__BEACON_SCRIPTS_URL__', pathToFileURL(scriptsDirectory ?? dirname(fileURLToPath(import.meta.url)) + '/vendor').href)
        .replaceAll('__BEACON_STATE__', stateDirectory)
        .replaceAll('__BEACON_OP__', JSON.stringify(op ?? {}));
}

function lastJson(text) {
    const lines = String(text).split('\n').map(line => line.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith('{')) {
            try {
                return JSON.parse(lines[i]);
            }
            catch { /* keep looking */ }
        }
    }
    return null;
}

export function createScreeningModule({ config, command } = {}) {
    const workspace = config?.workspace;
    const timeoutMs = Math.max(30_000, Math.min(Number(config?.timeoutMs) || 240_000, 600_000));
    const states = new Map();
    const inflight = new Set();
    const stepIds = workflows.map(step => step.id);
    const labels = Object.fromEntries(workflows.map(step => [step.id, step.label]));

    async function runOp(op, signal) {
        const template = await readFile(join(pluginDirectory, 'vendor', 'screen-flow.js'), 'utf8');
        const script = renderScreeningScript(template, workspace, op, pluginDirectory + '/vendor', stateDirectory());
        return new Promise(resolveRun => {
            let settled = false;
            let stdout = '';
            let stderr = '';
            const finish = run => {
                if (settled) return;
                settled = true;
                resolveRun({ ...run, stdout, stderr });
            };
            let child;
            try {
                child = spawn(command, ['nodejs'], { cwd: workspace, env: egoLaunchEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
            }
            catch (error) {
                finish({ code: null, failedToStart: true, error: messageOf(error) });
                return;
            }
            const cap = (current, chunk) => (current + chunk.toString('utf8')).slice(-16_384);
            child.stdout.on('data', chunk => { stdout = cap(stdout, chunk); });
            child.stderr.on('data', chunk => { stderr = cap(stderr, chunk); });
            child.on('error', error => finish({ code: null, failedToStart: true, error: messageOf(error) }));
            child.on('close', code => finish({ code, timedOut: false }));
            const timer = setTimeout(() => {
                try { child.kill('SIGTERM'); } catch { /* gone */ }
                finish({ code: null, timedOut: true });
            }, timeoutMs);
            timer.unref();
            signal.addEventListener('abort', () => {
                try { child.kill('SIGTERM'); } catch { /* gone */ }
            }, { once: true });
            try { child.stdin.end(script); } catch { /* exited early */ }
        });
    }

    async function execute({ task, center, signal, args }) {
        if (!workspace || !command)
            return { outcome: 'failed', error: { code: 'CONFIG_MISSING', message: '本机未配置筛选工作区或 ego 命令', retryable: false } };
        const op = args?.op;
        if (!ops.has(op))
            return { outcome: 'failed', error: { code: 'EXECUTOR_ERROR', message: '未知的筛选动作：' + String(op), retryable: false } };

        /* 步骤进度：中台要求 workflow 的每一步都按顺序 running → completed，
         * 缺一步 complete 就会被判 OUTPUT_INVALID。 */
        const st = states.get(task.id) ?? { running: null, completed: new Set(), greeted: 0, quotaBefore: null, quotaAfter: null };
        states.set(task.id, st);
        const stepCall = (id, status, summary) => center.step(task, { step_id: id, status, summary }, signal);
        const advanceTo = async (to) => {
            for (const id of stepIds) {
                if (id === to) {
                    if (!st.completed.has(id) && st.running !== id) {
                        await stepCall(id, 'running', labels[id]);
                        st.running = id;
                    }
                    return;
                }
                if (st.completed.has(id)) continue;
                if (st.running === id) {
                    await stepCall(id, 'completed', '已完成');
                    st.completed.add(id);
                    st.running = null;
                }
                else if (st.running) {
                    /* 理论上不会发生：步骤只能按顺序推进 */
                    throw new Error('步骤顺序异常：' + st.running + ' 尚未结束');
                }
                else {
                    await stepCall(id, 'running', labels[id]);
                    await stepCall(id, 'completed', '已完成');
                    st.completed.add(id);
                }
            }
        };

        if (op === 'finish') {
            if (st.running) {
                await stepCall(st.running, 'completed', '已完成');
                st.completed.add(st.running);
                st.running = null;
            }
            for (const id of stepIds) {
                if (id === 'return_evidence') break;
                if (st.completed.has(id)) continue;
                await stepCall(id, 'running', labels[id]);
                await stepCall(id, 'completed', '本次未进入该步骤');
                st.completed.add(id);
            }
            /* 先读额度再关空间，保证 quota_after 是收尾时的真实值 */
            const quotaRun = await runOp({ op: 'quota' }, signal);
            const quotaInfo = lastJson(quotaRun.stdout) || lastJson(quotaRun.stderr);
            if (Number.isInteger(quotaInfo?.quota)) st.quotaAfter = quotaInfo.quota;
            const closedRun = await runOp({ op: 'end' }, signal);
            const info = lastJson(closedRun.stdout) || lastJson(closedRun.stderr);
            await stepCall('return_evidence', 'running', labels.return_evidence);
            await stepCall('return_evidence', 'completed', '已回传结果与额度');
            st.completed.add('return_evidence');
            states.delete(task.id);
            /* 额度差是最硬的口径：开跑额度 − 收尾额度。两者取大，避免漏计或重复计。 */
            const delta = Number.isInteger(st.quotaBefore) && Number.isInteger(st.quotaAfter) ? st.quotaBefore - st.quotaAfter : 0;
            const counted = Math.max(st.greeted, delta);
            const result = {
                finished: true,
                summary: args?.summary ?? null,
                completed_count: counted,
                completed_unit: '个候选人',
                quota_before: st.quotaBefore,
                quota_after: st.quotaAfter,
                space_closed: Boolean(info?.closed),
                space_id: info?.spaceId ?? null,
                space_error: info?.error ?? null,
                stopped_reason: args?.summary?.stopped_reason ?? null,
                finished_at: new Date().toISOString(),
            };
            /* 中台的 output_schema 不允许 null 落在已声明的数值/字符串字段上 */
            for (const key of Object.keys(result))
                if (result[key] === null || result[key] === undefined) delete result[key];
            return { outcome: 'succeeded', result };
        }

        await mkdir(join(workspace, 'data', 'screening'), { recursive: true }).catch(() => {});

        /* 硬上限：达到本单目标或额度估计用尽，直接拒绝继续开聊，不靠模型自觉 */
        if (op === 'greet' || op === 'greetById') {
            if (Number.isInteger(st.target) && st.greeted >= st.target)
                return { outcome: 'succeeded', result: { ok: false, code: 'targetReached', greeted: st.greeted, target_count: st.target } };
            if (Number.isInteger(st.quotaBefore) && st.quotaBefore - st.greeted <= 0)
                return { outcome: 'succeeded', result: { ok: false, code: 'quotaEmpty', greeted: st.greeted } };
        }

        if (op === 'scan') await advanceTo('open_job');
        else if (op === 'open' || op === 'read' || op === 'close') await advanceTo('screen_cards');
        else if (op === 'greet' || op === 'greetById') await advanceTo('screen_cards');

        const opArgs = { ...args };
        if (op === 'greet' && !opArgs.resId && st.lastResId) opArgs.resId = st.lastResId;
        const run = await runOp(opArgs, signal);
        const parsed = lastJson(run.stdout) || lastJson(run.stderr);
        if (!parsed) {
            const detail = (run.stderr || run.stdout || run.error || '').slice(-500);
            const reason = run.failedToStart ? '无法启动 Ego 浏览器' : run.timedOut ? '动作超过本机时限' : '脚本没有返回结果';
            return { outcome: 'failed', error: { code: /BLOCKED/.test(detail) ? 'RISK_CONTROL' : 'EXECUTOR_ERROR', message: reason, retryable: true, detail } };
        }
        if (parsed.ok === false && parsed.code === 'BLOCKED')
            return { outcome: 'waiting_human', wait_reason: 'RISK_CONTROL' };

        if (op === 'scan') {
            if (Number.isInteger(parsed.quota) && st.quotaBefore === null) st.quotaBefore = parsed.quota;
            const target = task.params?.goal?.target_count;
            if (Number.isInteger(target)) { parsed.target_count = target; st.target = target; }
            if (parsed.ok === false) parsed.next_step = '按 jobs 里的全等岗位名重试 scan，不要把旧列表当成"推荐池共享"';
        }
        if (op === 'open' && parsed.ok && args?.resId) st.lastResId = args.resId;
        if ((op === 'greet' || op === 'greetById') && parsed.ok && parsed.greeted) {
            await advanceTo('greet_candidate');
            st.greeted += 1;
            await center.progress(task, st.greeted, signal).catch(() => {});
        }
        if (Number.isInteger(parsed.quotaAfter)) st.quotaAfter = parsed.quotaAfter;
        return { outcome: 'succeeded', result: parsed };
    }

    return {
        id: 'liepin_screening',
        versions: [1, 2],
        session: {
            toolName: 'beacon_screening',
            toolDescription: '执行猎聘每日人才筛选的一个动作。可重复调用：scan 读一屏卡片，open/read 看详情，greet/greetById 开聊，close 关详情，quota 读额度，finish 收尾并关闭 ego 任务空间。',
            repeatable: true,
            finalOp: 'finish',
            parameters,
            timeoutMs: 10 * 60_000,
            instruction: taskId => `你在执行 Beacon 任务 ${taskId}：猎聘每日人才筛选。
按以下节奏调用 beacon_screening，每次一个 op：
1. 调 op=scan（job 传岗位名，limit=10）读一屏推荐卡，返回里的 target_count 是这一单要开聊的人数目标；按规则逐卡判定后，再调 op=greetById（resId/name）开聊通过的人；
2. 存疑的人调 op=open + op=read 看完整履历再定，开聊用 op=greet，不开聊用 op=close；
3. 一屏处理完继续 scan 下一屏（最多 20 张/岗位），再切下一个岗位；
4. 开聊成功后脚本会自动回到列表、点「继续沟通」并发第二句（岗位对应的真实企业 + 索要简历和联系方式）；返回 followUp.ok=false 时不要重试发消息，如实记录即可；
5. 每开聊 5 人停 3–6 分钟；读到的剩余额度 ≤0 或提示额度用完，立即停；
6. 全部结束后调 op=finish：会先关闭 ego 任务空间，再交汇总（岗位、候选、判定、开聊数、剩余额度）。
判定口径：最近 2 份工作经历都不可判为相关才跳过；只有本科时学校须 985/211（硕士、海外放宽）；
地产/医药/金融财务判不相关，整车/零部件成本直接通过，价格/采购/运营控制等相邻职能进详情页确认。
遇到验证码、账号行为异常，立刻停止并如实汇报，不要重试。`,
        },
        ready() {
            return Boolean(workspace && command);
        },
        async run(ctx) {
            /* 模型可能把多个开聊放在同一步里并发调用；并发会绕过停顿、抢同一个浏览器空间。
             * 这里直接拒绝第二个在途动作，模型收到 busy 后会顺序重试。 */
            const id = ctx.task.id;
            if (inflight.has(id))
                return { outcome: 'succeeded', result: { ok: false, code: 'busy', message: '上一个筛选动作还没结束，稍后重试同一个 op' } };
            inflight.add(id);
            try { return await execute(ctx); }
            finally { inflight.delete(id); }
        },
    };
}

export const screeningWorkflow = workflows.map(({ id, label, description }) => ({ id, label, description }));
export const defaultScreeningWorkspace = () => join(homedir(), '.dsh', 'beacon', 'screening');
export { isAbsolute, delay };
