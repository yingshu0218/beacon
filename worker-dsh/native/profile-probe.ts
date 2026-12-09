/**
 * The Ego Profile list, probed on demand.
 *
 * Probing spawns the Ego CLI, so the result is cached briefly and concurrent
 * callers share one probe: opening several task rows must not fan out into
 * several processes.
 */
export interface ProfileProbe {
  (force?: boolean): Promise<{ profiles: string[]; at: number; cached: boolean }>;
}

export function createProfileProbe(load: (signal: AbortSignal) => Promise<string[]>,
  ttlMs = 10_000, timeoutMs = 8_000): ProfileProbe {
  let cached: { at: number; value: string[] } | undefined;
  let inflight: Promise<string[]> | undefined;
  return async (force = false) => {
    const now = Date.now();
    if (!force && cached && now - cached.at < ttlMs) {
      return { profiles: cached.value, at: cached.at, cached: true };
    }
    if (!inflight) {
      inflight = (async () => {
        const value = await load(AbortSignal.timeout(timeoutMs));
        cached = { at: Date.now(), value };
        return value;
      })().finally(() => { inflight = undefined; });
    }
    const profiles = await inflight;
    return { profiles, at: cached?.at ?? Date.now(), cached: false };
  };
}