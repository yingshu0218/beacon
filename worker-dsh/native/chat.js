/* 猎聘 · 聊天跟进 · 本机任务模块
 *
 * 中台定义「把未读会话过一遍，拿到附件简历和手机号」；这台机器负责：
 *  - 通过 vendor/chat-flow.js 逐个动作驱动 ego（读列表 / 开会话 / 读消息 / 发消息 / 索要 / 下载附件 / 取号 / 收尾）；
 *  - 把结构化结果交回任务会话，由模型按 SOP 判定「跳过 / 回复 / 收尾」；
 *  - 附件与电话落 data/chat/ledger.json，最终以 finish 交汇总并关空间。
 *
 * 与 screening 一样，工具可重复调用，每次一个 op。
 */
import { spawn } from 'node:child_process';
import { readFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { egoLaunchEnv } from './ego.ts';

const pluginDirectory = dirname(fileURLToPath(import.meta.url));
/* 插件状态目录：台账、中台下发的运营数据都放这里，与工作区解耦。
 * 可用 config.stateDirectory 覆盖，默认 ~/.dsh/beacon。 */
function stateDirectory() {
    return config?.stateDirectory ?? join(homedir(), '.dsh', 'beacon');
}
const ops = new Set(['filter', 'list', 'open', 'read', 'send', 'request', 'saveResume', 'phone', 'finish']);
const workflows = [
    { id: 'open_im', label: '打开沟通页', description: '打开 h.liepin.com/im/showmsgnewpage，判风控' },
    { id: 'collect_unread', label: '收未读队列', description: '勾「未读」，读会话列表与角标' },
    { id: 'read_threads', label: '逐个读会话', description: '点开会话，读消息、简历卡、手机号、按钮状态' },
    { id: 'act', label: '判定并处理', description: '否定跳过；按规则回复、索要、下载附件、取号' },
    { id: 'record', label: '回传结果与台账', description: '记录附件路径、电话、索要记录与已发消息' },
];

const parameters = {
    type: 'object',
    required: ['op'],
    additionalProperties: false,
    properties: {
        op: { type: 'string', enum: [...ops] },
        imid: { type: 'string', description: '会话 id（data-tlg-ext.to_imid）' },
        name: { type: 'string', description: '会话显示名，写动作时用于核对，防发错人' },
        jobTitle: { type: 'string', description: '会话头里的岗位/头衔，写动作的第二因子' },
        text: { type: 'string', description: '要发送的文字（send）' },
        kind: { type: 'string', enum: ['resume', 'phone'], description: '索要简历还是手机号' },
        unread: { type: 'boolean', description: 'filter：是否只看未读' },
        tab: { type: 'string', description: 'filter：全部 / 有简历 / 新招呼 等分类' },
        maxScrolls: { type: 'integer', minimum: 1, maximum: 30 },
        summary: { type: 'object', description: 'finish 时的汇总' },
    },
};

function messageOf(error) {
    return String(error?.message ?? error);
}

export function renderChatScript(template, workspace, op, scriptsDirectory, stateDirectory) {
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

export function createChatModule({ config, command } = {}) {
    const workspace = config?.workspace;
    const timeoutMs = Math.max(30_000, Math.min(Number(config?.timeoutMs) || 240_000, 600_000));
    const states = new Map();
    const inflight = new Set();
    const stepIds = workflows.map(step => step.id);
    const labels = Object.fromEntries(workflows.map(step => [step.id, step.label]));

    async function runOp(op, signal) {
        const template = await readFile(join(pluginDirectory, 'vendor', 'chat-flow.js'), 'utf8');
        const script = renderChatScript(template, workspace, op, pluginDirectory + '/vendor', stateDirectory());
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
            return { outcome: 'failed', error: { code: 'CONFIG_MISSING', message: '本机未配置聊天跟进工作区或 ego 命令', retryable: false } };
        const op = args?.op;
        if (!ops.has(op))
            return { outcome: 'failed', error: { code: 'EXECUTOR_ERROR', message: '未知的聊天动作：' + String(op), retryable: false } };

        const st = states.get(task.id) ?? {
            running: null, completed: new Set(), threads: 0, replied: 0, skipped: 0,
            requests: { resume: 0, phone: 0 }, attachments: [], phones: [],
            target: Number.isInteger(task.params?.goal?.target_count) ? task.params.goal.target_count : null,
        };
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
                if (id === 'record') break;
                if (st.completed.has(id)) continue;
                await stepCall(id, 'running', labels[id]);
                await stepCall(id, 'completed', '本次未进入该步骤');
                st.completed.add(id);
            }
            const closedRun = await runOp({ op: 'end' }, signal);
            const info = lastJson(closedRun.stdout) || lastJson(closedRun.stderr);
            let ledger = null;
            try {
                ledger = JSON.parse(await readFile(join(workspace, 'data', 'chat', 'ledger.json'), 'utf8'));
            }
            catch { /* 还没落过台账 */ }
            const day = new Date().toISOString().slice(0, 10);
            const attachments = st.attachments.filter(row => row.file);
            const phones = st.phones.filter(row => row.phone);
            await stepCall('record', 'running', labels.record);
            await stepCall('record', 'completed', '已回传结果与台账');
            st.completed.add('record');
            states.delete(task.id);

            const summary = args?.summary ?? null;
            const result = {
                finished: true,
                summary,
                completed_count: st.threads,
                completed_unit: '个会话',
                threads_handled: st.threads,
                replied: st.replied,
                skipped_deny: Number(summary?.skipped_deny ?? 0),
                requests: {
                    resume: st.requests.resume,
                    phone: st.requests.phone,
                },
                attachments,
                phones,
                ledger_people: Object.keys(ledger?.people ?? {}).length,
                ledger_attachments: Object.values(ledger?.people ?? {}).filter(person => person?.attachment?.path).length,
                ledger_phones: Object.values(ledger?.people ?? {}).filter(person => person?.phone).length,
                ledger_updated_at: ledger?.updatedAt ?? null,
                day,
                space_closed: Boolean(info?.closed),
                space_id: info?.spaceId ?? null,
                space_error: info?.error ?? null,
                stopped_reason: summary?.stopped_reason ?? null,
                finished_at: new Date().toISOString(),
            };
            for (const key of Object.keys(result))
                if (result[key] === null || result[key] === undefined) delete result[key];
            return { outcome: 'succeeded', result };
        }

        await mkdir(join(workspace, 'data', 'chat'), { recursive: true }).catch(() => {});

        if (op === 'open' && Number.isInteger(st.target) && st.threads >= st.target)
            return { outcome: 'succeeded', result: { ok: false, code: 'targetReached', threads: st.threads, target_count: st.target } };

        if (op === 'filter' || op === 'list') await advanceTo('collect_unread');
        else if (op === 'open' || op === 'read') await advanceTo('read_threads');
        else await advanceTo('read_threads');

        const run = await runOp({ ...args }, signal);
        const parsed = lastJson(run.stdout) || lastJson(run.stderr);
        if (!parsed) {
            const detail = (run.stderr || run.stdout || run.error || '').slice(-500);
            const reason = run.failedToStart ? '无法启动 Ego 浏览器' : run.timedOut ? '动作超过本机时限' : '脚本没有返回结果';
            return { outcome: 'failed', error: { code: /BLOCKED/.test(detail) ? 'RISK_CONTROL' : 'EXECUTOR_ERROR', message: reason, retryable: true, detail } };
        }
        if (parsed.ok === false && parsed.code === 'BLOCKED')
            return { outcome: 'waiting_human', wait_reason: 'RISK_CONTROL' };
        if (Number.isInteger(st.target)) parsed.target_count = st.target;

        if (op === 'open' && parsed.ok) {
            /* 已经处理完的会话不算进度，免得目标数被"打开过"填满 */
            if (!parsed.conversation?.handled) st.threads += 1;
            await advanceTo('act');
        }
        if (op === 'send' && parsed.ok) {
            st.replied += 1;
            await advanceTo('act');
        }
        if (op === 'request' && parsed.ok) {
            const kind = args?.kind === 'phone' ? 'phone' : 'resume';
            st.requests[kind] += 1;
            await advanceTo('act');
        }
        if (op === 'saveResume' && parsed.ok) {
            st.attachments.push({ name: parsed.name ?? args?.name ?? null, file: parsed.file ?? null });
            await advanceTo('act');
        }
        if (op === 'phone' && parsed.ok) {
            st.phones.push({ name: parsed.name ?? args?.name ?? null, phone: parsed.phone });
            await advanceTo('act');
        }
        await center.progress(task, st.threads, signal).catch(() => {});
        return { outcome: 'succeeded', result: parsed };
    }

    return {
        id: 'liepin_chat_followup',
        versions: [1],
        session: {
            toolName: 'beacon_chat',
            toolDescription: '执行猎聘聊天跟进的一个动作。可重复调用：filter/list 收未读队列，open/read 读会话，send 发消息，request 索要简历或手机，saveResume 下载附件简历，phone 取手机号，finish 收尾关空间并交汇总。',
            repeatable: true,
            finalOp: 'finish',
            parameters,
            timeoutMs: 10 * 60_000,
            instruction: taskId => `你在执行 Beacon 任务 ${taskId}：猎聘聊天跟进。
你只有一个工具 beacon_chat，每次一个 op。不要试图读文件、跑脚本或调用别的工具——需要的业务口径都在 op 返回值里。
节奏：
1. op=filter {unread:true} → op=list，返回里的 unread[] 就是待办队列（含 imid/name/jobTitle/unreadCount/preview）。
2. 逐个 op=open {imid,name,jobTitle} → 返回 conversation（messages / resumeCard / phone / buttons）和 jobInfo（company 真实企业名 / city / salary / templates / deny_keywords / complex_keywords）。传 name+jobTitle 做双因子核对，返回 conversationChanged 或 threadMismatch 时不要重试，换下一个。
3. 先看 conversation.handled 与 conversation.material：handled=true（已收齐附件简历和手机号，且最后一句是我们说的）说明这个人本轮已经处理完，**直接跳过，不要再发任何消息**；只有 threadState=needsReply（对方又说了新话）才需要处理。
4. 判定按最后一条对方消息，优先级从高到低：
   - 否定（没兴趣/已联系过/不用投/不考虑/已入职/不合适/暂时不看）→ 跳过，一个字都不回；
   - 已有附件简历 + 手机号 → op=saveResume → op=phone → 发 templates.thanks_done；
   - 有简历缺电话 → op=saveResume → op=request {kind:"phone"} → 发 templates.thanks_need_phone；
   - 有电话缺简历（或只有在线简历）→ 直接发 templates.thanks_phone_need_resume 请对方补发附件；op=request {kind:"resume"} 若返回 alreadyProvided（对方只有在线简历），说明平台不支持索要，**不要再点第二次**；
   - 复杂问题（履历不符/问是否合适/问具体要求）→ 发 templates.ask_resume_complex → op=request {kind:"resume"} → op=request {kind:"phone"}；
   - 基础问题（哪家公司/在哪/还招吗/薪资）→ 用 jobInfo 回答：公司说 company 全名，城市说 city；还招就说在招；有 salary 才说薪资，没有就答「具体结合履历沟通」；顺手索要缺的材料；
   - 只打招呼/表达兴趣 → 发 templates.ask_resume_simple → op=request {kind:"resume"}。
5. 发消息用 op=send {imid,name,jobTitle,text}；一次只发一条，发完停 15–40 秒再动下一个；单轮最多 15 个会话、10 条回复；本轮目标 target_count 个会话，到数就收尾。
6. 未读清空后 op=filter {unread:false} → op=list，把当天有来有回但还没处理的会话点一遍；没有新东西就结束。
7. 调 op=finish {summary:{threads,replied,skipped_deny,requests,attachments,phones,stopped_reason}}：先关 ego 空间，再交汇总。
遇到验证码、账号行为异常、conversationChanged、send 回读失败，立即停止并如实汇报，不要重试；否定的人不要回复；不要索要微信。`,

        },
        ready() {
            return Boolean(workspace && command);
        },
        async run(ctx) {
            const id = ctx.task.id;
            if (inflight.has(id))
                return { outcome: 'succeeded', result: { ok: false, code: 'busy', message: '上一个聊天动作还没结束，稍后重试同一个 op' } };
            inflight.add(id);
            try { return await execute(ctx); }
            finally { inflight.delete(id); }
        },
    };
}

export const chatWorkflow = workflows.map(({ id, label, description }) => ({ id, label, description }));
export const defaultChatWorkspace = () => join(homedir(), '.dsh', 'beacon', 'chat');
