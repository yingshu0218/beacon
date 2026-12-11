import { randomInt } from 'node:crypto';
import { invalid, type DailyAssignment, type DailyPlanRow } from './model.ts';

const dayMs = 86_400_000;

function localClock(timeZone: string) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone, calendar: 'iso8601', numberingSystem: 'latn', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
}

function localStamp(clock: Intl.DateTimeFormat, at: number) {
  return clock.format(at).replace(' ', 'T');
}

export function dailyTimeZone(timeZone: string, localTime: string, jitterSeconds: number) {
  // Pass only named time zones to the recurring calendar.
  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(timeZone)) throw invalid('请选择有效的 IANA 时区');
  let canonical: string;
  try { canonical = localClock(timeZone).resolvedOptions().timeZone; }
  catch { throw invalid('请选择有效的 IANA 时区'); }
  const [hours, minutes] = localTime.split(':').map(Number);
  if (hours! * 3600 + minutes! * 60 + jitterSeconds >= dayMs / 1000) throw invalid('每日启动窗口不得跨过当地午夜');
  return canonical;
}

export function dailyOccurrence(plan: DailyPlanRow, now: Date) {
  const clock = localClock(plan.time_zone);
  const localDate = localStamp(clock, now.getTime()).slice(0, 10);
  const wallBase = `${localDate}T${plan.local_time}:00`;
  const utcBase = Date.parse(wallBase + 'Z');
  const offsets = [utcBase - dayMs, utcBase, utcBase + dayMs].map(at =>
    Date.parse(localStamp(clock, at) + 'Z') - at);
  function resolve(wall: string, utc: number) {
    return offsets.map(offset => utc - offset).sort((a, b) => a - b).find(at => localStamp(clock, at) === wall);
  }
  const base = resolve(wallBase, utcBase);
  if (base === undefined || base > now.getTime() || plan.updated_at > new Date(base).toISOString()) return;
  return {
    localDate,
    plannedAt() {
      const utc = utcBase + randomInt(plan.jitter_seconds + 1) * 1000;
      const wall = new Date(utc).toISOString().slice(0, 19);
      // When the sampled local second is skipped on a clock change, use the valid baseline.
      return new Date(resolve(wall, utc) ?? base).toISOString();
    },
  };
}

export function publicDailyPlan({ idempotency_key: _key, assignment, enabled, ...row }: DailyPlanRow) {
  return { ...row, enabled: Boolean(enabled), assignment: JSON.parse(assignment) as DailyAssignment };
}
