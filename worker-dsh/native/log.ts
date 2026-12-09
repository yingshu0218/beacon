type Field = string | number | boolean;

/**
 * Writes one diagnostic line for the Beacon plugin.
 *
 * Only stable, non-sensitive facts belong here: never a token, an endpoint, a
 * local path, a Profile ID, a task parameter or page content. The line goes to
 * stderr so it reaches the DSH process log without changing task output.
 */
export function log(event: string, fields: Record<string, Field> = {}) {
  try {
    process.stderr.write('[beacon] ' + JSON.stringify({ event, ...fields }) + '\n');
  } catch { /* Logging must never fail a Beacon operation. */ }
}
