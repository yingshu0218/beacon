import type { ObservedActionRun, PostingClockNode, PostingInterval, PostingProgress } from '../../task-center/native-observation.d.ts';

const events = ['preparing', 'publishing', 'confirming', 'posted', 'next', 'finished', 'risk_control', 'waiting_human', 'failed'] as const;
const parameters = {
  run_key: { type: 'string', required: true, description: '本批次使用同一个 UUID。' },
  event: { type: 'string', required: true, enum: events },
  position: { type: 'integer', minimum: 1, required: true, description: '当前岗位序号，从 1 开始。' },
  total: { type: 'integer', minimum: 1, description: '已确认的岗位目标数。' },
  occurred_at: { type: 'string', description: '事件实际发生的 UTC 时间，带毫秒。省略时使用当前时间。' },
} as const;
type Update = { run_key: string; event: typeof events[number]; position: number; total?: number; occurred_at?: string };
type JobProgress = PostingProgress & { job: NonNullable<PostingProgress['job']> };
export type LocalPosting = { key: string; progress: JobProgress; timeline: PostingInterval[] };

const fail = (): never => { throw new Error('上架进度与当前执行阶段不匹配'); };

function readUpdate(input: unknown): Update {
  if (!input || typeof input !== 'object' || Object.keys(input).some(field => !Object.hasOwn(parameters, field))) return fail();
  const row = input as Partial<Update>;
  if (typeof row.run_key !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(row.run_key)
    || !row.event || !events.includes(row.event) || !Number.isSafeInteger(row.position) || row.position! < 1
    || (row.total !== undefined && (!Number.isSafeInteger(row.total) || row.total < row.position!))
    || (row.occurred_at !== undefined && (typeof row.occurred_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.occurred_at)
      || !Number.isFinite(Date.parse(row.occurred_at)) || new Date(row.occurred_at).toISOString() !== row.occurred_at))) return fail();
  return row as Update;
}

function nextPosting(previous: LocalPosting | undefined, { run_key: key, event, position, total }: Update, completedBefore?: number): JobProgress {
  const progress = previous?.key === key ? previous.progress : undefined;
  const old = progress?.job;
  if (old?.total !== undefined && total !== undefined && old.total !== total) return fail();
  const goal = old?.total ?? total;
  const job = { position, completed: position - 1, ...(goal === undefined ? {} : { total: goal }) };
  if (goal !== undefined && position > goal) return fail();
  if (!progress) {
    const starts = event === 'preparing' || (completedBefore !== undefined && event === 'publishing');
    if (!starts || position !== (completedBefore ?? 0) + 1 || (previous && previous.progress.decision !== 'done' && previous.progress.state !== 'failed')) return fail();
    return { phase: event === 'preparing' ? 'prepare' : 'browser', state: 'running', job };
  }
  if (position === old!.position + 1 && progress.decision === 'next' && (event === 'preparing' || event === 'publishing')) {
    return { phase: event === 'preparing' ? 'prepare' : 'browser', state: 'running', job };
  }
  if (position !== old!.position) return fail();
  if (progress.phase === 'posted' && progress.state === 'completed') {
    const decision = event === 'next' ? 'next' : event === 'finished' ? 'done' : undefined;
    if (event === 'posted') return progress;
    if (!decision || (progress.decision && progress.decision !== decision)
      || (goal !== undefined && (decision === 'done') !== (position === goal))) return fail();
    return { ...progress, decision, job: { ...job, completed: position } };
  }
  if (event === 'risk_control' && progress.phase !== 'prepare') return { phase: progress.phase, state: 'waiting_human', job };
  if (event === 'waiting_human' || event === 'failed') return { phase: progress.phase, state: event, job };
  if (event === 'preparing' && progress.phase === 'prepare') return { phase: 'prepare', state: 'running', job };
  if (event === 'publishing' && progress.phase !== 'posted') return { phase: 'browser', state: 'running', job };
  if (event === 'confirming' && (progress.phase === 'posted' || (progress.phase === 'browser' && progress.state === 'running'))) {
    return { phase: 'posted', state: 'running', job };
  }
  if (event === 'posted' && progress.phase !== 'prepare' && progress.state === 'running') {
    return { phase: 'posted', state: 'completed', job: { ...job, completed: position } };
  }
  return fail();
}

function timingNode(event: Update['event'], progress: JobProgress): PostingClockNode | undefined {
  if (event === 'risk_control') return 'risk';
  if (event === 'waiting_human' || event === 'failed') return;
  return progress.decision ?? progress.phase;
}

export function applyPostingUpdate(previous: LocalPosting | undefined, input: unknown, completedBefore?: number): LocalPosting {
  const update = readUpdate(input);
  const key = update.run_key;
  const progress = nextPosting(previous, update, completedBefore);
  const sameJob = previous?.key === key && previous.progress.job.position === update.position;
  const timeline = sameJob ? previous.timeline.slice() : [];
  const prior = timeline.at(-1);
  const before = sameJob ? previous.progress : undefined;
  const node = update.event === 'posted' && before?.phase === 'posted' && before.state === 'running' ? undefined : timingNode(update.event, progress);
  const unchanged = before && before.phase === progress.phase && before.state === progress.state && before.decision === progress.decision;
  if (unchanged && (update.event !== 'risk_control' || (prior?.node === 'risk' && !prior.finished_at))) return { key, progress, timeline };
  const occurred = update.occurred_at ?? new Date().toISOString();
  const last = prior?.finished_at ?? prior?.started_at;
  if (last && last > occurred) return fail();
  if (prior && !prior.finished_at) timeline[timeline.length - 1] = { ...prior, finished_at: occurred };
  if (node) {
    if (timeline.length >= 64) return fail();
    const instant = node === 'next' || node === 'done';
    timeline.push({ node, started_at: occurred, ...(instant ? { finished_at: occurred } : {}),
      ...(node === 'risk' && progress.phase === 'posted' ? { after: 'posted' as const } : {}) });
  }
  return { key, progress, timeline };
}

export function postingFromTrace(run: ObservedActionRun): PostingProgress {
  if (run.steps.submit?.status === 'completed') return { phase: 'posted', state: 'completed' };
  return { phase: 'browser', state: run.status === 'completed' ? 'stopped' : run.status };
}

type ToolAgent = { session: { id: string } };
export function postingProgressTool(sessionId: string, report: (input: unknown) => void) {
  return {
    options: { when: ({ agent }: { agent: ToolAgent }) => agent.session.id === sessionId },
    definition: {
      name: 'beacon_posting_progress', parameters,
      description: '诚猎通上架流程阶段上报。开始准备、操作浏览器、核验提交、平台确认时分别报告 preparing、publishing、confirming、posted。后续岗位用 next，整批结束用 finished。平台风控用 risk_control 并交给人工。其他等待或错误用 waiting_human 或 failed。同一批使用同一 UUID，只在换岗位时增加 position。',
      output: { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] },
      async execute(args: unknown, context: { agent?: ToolAgent; signal: AbortSignal }) {
        context.signal.throwIfAborted();
        if (context.agent?.session.id !== sessionId) throw new Error('此会话未开启 Beacon 上架进度上报');
        report(args);
        return '已记录阶段，Beacon 将同步进展。';
      },
    },
  };
}
