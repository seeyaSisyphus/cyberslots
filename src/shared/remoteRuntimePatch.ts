/**
 * Wire-boundary merge helper for `session.runtime` incremental updates (`partial: true`).
 *
 * JSON wire cannot carry `undefined`, so explicit field-clearing pushes encode cleared
 * optional fields as `null` (`{ retry: null }`, `{ towerSnapshot: null }`, etc.).
 * `goal` is the one field whose valid cleared wire representation is `null` itself, so
 * `'goal'` preserves `null` while every other `null`-valued property deletes the key.
 */
export function mergeRemoteRuntimeView<T extends object>(
  prev: T | undefined,
  incoming: Partial<T>,
  partial: boolean,
): T {
  const merged = (partial ? { ...(prev ?? {}), ...incoming } : { ...incoming }) as Record<string, unknown>;
  for (const key of Object.keys(merged)) {
    if (key !== 'goal' && merged[key] === null) {
      delete merged[key];
    }
  }
  return merged as T;
}
