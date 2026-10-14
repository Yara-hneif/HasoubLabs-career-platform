/**
 * Minimal shared type + helper used to validate the toolchain end-to-end.
 * Replace/extend as real shared domain types land under packages/types.
 */
export interface HealthStatus {
  service: string;
  ok: boolean;
  checkedAt: string;
}

export function makeHealthStatus(service: string, ok: boolean): HealthStatus {
  return { service, ok, checkedAt: new Date().toISOString() };
}
