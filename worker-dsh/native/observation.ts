import type { NativeObservation } from '../../task-center/native-observation.d.ts';
import type { ActionTrace } from './observed-actions.ts';
import type { PostingJournalConfig } from './posting-journal.ts';

export interface SessionWatch { sessionId: string; title: string; actionTrace?: ActionTrace; postingProgress?: true; postingJournal?: PostingJournalConfig }
export interface ObservedSession {
  id: string; seq?: number;
  eventAt?(seq: number): { type: string; data?: { todos?: unknown } } | undefined;
}
type LiveSession = { session: ObservedSession; status: 'running' | 'idle' };
export interface SessionProjections {
  snapshot(session: unknown, keys: string[]): { values: Record<string, unknown> };
}

export function observeSession(watch: SessionWatch, agent: LiveSession | undefined, projections?: SessionProjections,
  backgroundRunning = false): NativeObservation | undefined {
  if (!agent || agent.session.id !== watch.sessionId) return undefined;
  let todos = projections?.snapshot(agent.session, ['todos']).values.todos;
  let historical = false;
  if (!Array.isArray(todos) && agent.session.eventAt && agent.session.seq !== undefined) {
    const end = Math.max(0, agent.session.seq - 2048);
    for (let seq = agent.session.seq - 1; seq >= end; seq--) {
      const event = agent.session.eventAt(seq);
      if (event?.type === 'todo/write') { todos = event.data?.todos; historical = true; break; }
    }
  }
  const steps: NativeObservation['steps'] = [];
  for (const item of Array.isArray(todos) ? todos.slice(0, 20) : []) {
    if (!item || typeof item.content !== 'string') continue;
    const status = item.status;
    if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') continue;
    const summary = item.content.replace(/[\u0000-\u0020\s]+/g, ' ').trim().slice(0, 140);
    if (summary) steps.push({ summary, status });
  }
  return { title: watch.title, status: backgroundRunning ? 'running' : agent.status, steps,
    ...(historical && steps.length ? { historical_steps: true } : {}) };
}
