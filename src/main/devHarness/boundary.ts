export interface HarnessBoundaryRecord {
  kind: 'error' | 'slow' | 'payload' | 'strict' | 'denied';
  channel: string;
  ms?: number;
  bytes?: number;
  errorName?: string;
}

let listener: ((record: HarnessBoundaryRecord) => void) | undefined;

export function setHarnessBoundarySink(next: ((record: HarnessBoundaryRecord) => void) | undefined): void {
  listener = next;
}

export function recordHarnessBoundary(record: HarnessBoundaryRecord): void {
  try {
    listener?.(record);
  } catch {
    /* 观测边界不得影响 IPC */
  }
}
