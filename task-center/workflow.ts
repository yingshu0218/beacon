import { conflict, invalid, type Definition, type Status, type StepProgress, type StepUpdate, type TaskRow, type WorkflowRun } from './model.ts';

export function runsOf(task: TaskRow): WorkflowRun[] {
  return JSON.parse(task.workflow_runs);
}

export function currentRun(runs: WorkflowRun[], claimId: string | null) {
  const run = runs.at(-1);
  return run?.claim_id === claimId && run.status === 'running' ? run : undefined;
}

export function closeRun(task: TaskRow, status: Status, at: string, note: string | null) {
  const runs = runsOf(task);
  const run = currentRun(runs, task.claim_id);
  if (!run) return {};
  run.status = status;
  run.finished_at = at;
  const step = run.steps.at(-1);
  if (step?.status === 'running') {
    step.status = status === 'waiting_human' || status === 'canceled' ? status : 'failed';
    step.finished_at = at;
    step.summary = note;
  }
  return { workflow_runs: JSON.stringify(runs) };
}

export function applyStep(workflow: NonNullable<Definition['workflow']>, run: WorkflowRun, update: StepUpdate, at: string) {
  const { step_id, status, summary = null } = update;
  const index = workflow.findIndex(step => step.id === step_id);
  if (index < 0) throw invalid('该步骤不在任务锁定的工作流中');
  const existing = run.steps[index];
  if (existing && status === 'running') return { step: existing, changed: false };
  if (existing && existing.status === status) return { step: existing, changed: false };
  if (existing?.status === 'running') {
    existing.status = status;
    existing.finished_at = at;
    existing.summary = summary;
    return { step: existing, changed: true };
  }
  const previous = run.steps.at(-1);
  if (status !== 'running' || index !== run.steps.length || (previous && previous.status !== 'completed')) {
    throw conflict('步骤必须按任务定义依次开始和结束');
  }
  const step: StepProgress = { step_id, status, started_at: at, finished_at: null, start_summary: summary, summary: null, artifact_ids: [] };
  run.steps.push(step);
  return { step, changed: true };
}
