import type { PostingProgress, PostingTiming } from './native-observation.d.ts';

export function calculatePostingTiming(posting: PostingProgress): PostingProgress | undefined {
  const { timeline, ...display } = posting;
  if (!timeline) return display;
  if (!posting.job) return;
  const timings: PostingTiming[] = [];
  let latest = -Infinity;
  let open = false;
  let lastStage: PostingTiming['node'] | undefined;
  for (const [index, interval] of timeline.entries()) {
    const start = utcMillis(interval.started_at);
    const finish = interval.finished_at === undefined ? undefined : utcMillis(interval.finished_at);
    if (start === undefined || start < latest || open || (interval.finished_at !== undefined && (finish === undefined || finish < start))) return;
    if ((interval.node === 'done' || interval.node === 'next')
      && (interval.node !== posting.decision || index !== timeline.length - 1 || finish !== start)) return;
    if (interval.after && interval.node !== 'risk') return;
    if (interval.node === 'risk' && (interval.after ?? 'browser') !== lastStage) return;
    if (interval.node !== 'risk') lastStage = interval.node;
    open = finish === undefined;
    latest = finish ?? start;
    const existing = interval.node === 'risk' ? undefined : timings.find(row => row.node === interval.node);
    const row = existing ?? { node: interval.node, duration_ms: 0, ...(interval.after ? { after: interval.after } : {}) };
    if (!existing) timings.push(row);
    if (finish !== undefined) row.duration_ms += finish - start;
    else {
      const expected = posting.state === 'waiting_human' ? 'risk' : posting.phase;
      if (interval.node !== expected || posting.decision || posting.state === 'failed' || posting.state === 'stopped') return;
      row.running_since = interval.started_at;
    }
  }
  return { ...display, timings };
}

function utcMillis(value: string) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : undefined;
}
