export const PERF_WINDOW_MS = 5 * 60 * 1000;
export const PERF_MAIN_SAMPLE_MS = 30 * 1000;
export const PERF_RENDERER_PROJECTOR_WINDOW_MS = 30 * 1000;
export const PERF_SLOW_OPS_PER_WINDOW = 5;
export const PERF_MAX_WINDOW_KEYS = 64;
export const PERF_OBSERVATION_GAP_FACTOR = 3;

export const PERF_THROTTLE_MS = Object.freeze({
  mainEventLoop: 30_000,
  mainPressure: 60_000,
  rendererJank: 30_000,
  rendererResident: 60_000,
  rendererSwitch: 30_000,
  rendererFlush: 30_000,
  storeColdLoad: 30_000,
  storePrice: 30_000,
  ipcDrain: 30_000,
  mobile: 60_000,
  globalSlow: 1_000,
});

export const PERF_BUDGETS = Object.freeze({
  'main.eventLoopLag': { collectMs: 0, warnMs: 80, maxWarnMs: 200, eluWarn: 0.85 },
  'main.heapUsed': { warnMb: 512, growthMb: 150, growthSamples: 3 },
  'main.largeObject': { warnMb: 128 },
  'main.processCount': { warnCount: 24 },
  'renderer.longtask': { collectMs: 50, warnMs: 200 },
  'renderer.sessionSwitch': { collectMs: 0, warnMs: 300 },
  'renderer.droppedFrameRatio': { collectMs: 0, warnRatio: 0.2 },
  'renderer.projectorStorm': { warnSetCount: 600, warnEnvelopeRatio: 32, warnRehydrateCount: 1 },
  'renderer.residentThrash': { windowMs: 60_000, warnEvictions: 5, reloadWithinMs: 10_000 },
  'store.coldLoad': { collectMs: 0, warnMs: 150, warnBytes: 4 * 1024 * 1024 },
  'usage.price': { collectMs: 0, warnMs: 100 },
  'mobile.refreshAll': { collectMs: 0, warnMs: 1500 },
  'mobile.sessionSwitch': { collectMs: 0, warnMs: 1500 },
  'ipc.default': { collectMs: 0, warnMs: 150, responseWarnBytes: 512 * 1024 },
  'ipc.long': { collectMs: 0, warnMs: 2000, responseWarnBytes: 512 * 1024 },
  'rpc.default': { collectMs: 0, warnMs: 1000, responseWarnBytes: 512 * 1024 },
  'rpc.long': { collectMs: 0, warnMs: 5000, responseWarnBytes: 512 * 1024 },
} as const);

export const PERF_OP_NAMES = Object.freeze(Object.keys(PERF_BUDGETS));

export function perfLoggingEnabled(env?: { CS_PERF_LOG?: string }): boolean {
  const source = env ?? (globalThis as { process?: { env?: { CS_PERF_LOG?: string } } }).process?.env;
  const value = source?.CS_PERF_LOG?.trim().toLowerCase();
  if (value === '0' || value === 'off') return false;
  const search = (globalThis as { location?: { search?: string } }).location?.search ?? '';
  const flag = new URLSearchParams(search).get('csPerfLog')?.toLowerCase();
  return flag !== '0' && flag !== 'off';
}

export function mbFromBytes(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}
