import { PERF_BUDGETS } from '@shared/perfBudgets';

export type PerfLogStream = 'main' | 'renderer' | 'mobile';

export interface PerfLogEntry {
  ts: string;
  level?: string;
  scope: string;
  msg: string;
  data?: Record<string, unknown>;
}

export interface PerfAnalysisOptions {
  sessionId?: string;
  appOnly?: boolean;
  top?: number;
}

export interface PerfEventSummary {
  count: number;
  p50: number;
  p95: number;
  max: number;
  maxBytes: number;
  firstAt?: string;
  lastAt?: string;
  scenario?: string;
}

export interface IncidentTimelineCard {
  id: string;
  startAt: string;
  endAt: string;
  sessionIds: string[];
  labels: Array<'v8-heap-oom-risk' | 'main-thread-block' | 'renderer-jank' | 'ipc-or-rpc-slow' | 'process-bloat' | 'external-cpu-pressure' | 'inconclusive'>;
  evidenceLevel: 'high' | 'medium' | 'low';
  evidence: string[];
  eventCount: number;
  guidance: string[];
}

const APPLICATION_SCOPES = new Set(['perf.main', 'perf.ipc', 'perf.remote', 'perf.store', 'perf.renderer', 'perf.mobile', 'perf.refreshAll', 'messageStore', 'remote', 'app.window', 'mobile.boot', 'chat']);
const SLOW_SNAPSHOT_MSG = 'snapshot written (slow or large)';
const RESIDENT_ELEVATED_MSG = 'resident stats elevated';
const INCIDENT_WINDOW_MS = 120_000;

function numberOf(data: Record<string, unknown> | undefined, ...keys: string[]): number {
  for (const key of keys) {
    const value = Number(data?.[key]);
    if (Number.isFinite(value)) return value;
  }
  return 0;
}

function textOf(data: Record<string, unknown> | undefined, ...keys: string[]): string {
  for (const key of keys) {
    const value = data?.[key];
    if (typeof value === 'string' && value) return value;
  }
  return '';
}

function timeOf(entry: PerfLogEntry): number {
  return Date.parse(entry.ts);
}

function sessionOf(entry: PerfLogEntry): string {
  return textOf(entry.data, 'sessionId', 'session', 'sid');
}

function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * ratio) - 1)] ?? 0;
}

function summarize(entries: PerfLogEntry[], duration: (entry: PerfLogEntry) => number, bytes: (entry: PerfLogEntry) => number = () => 0, scenario?: string): PerfEventSummary {
  const sorted = [...entries].sort((a, b) => timeOf(a) - timeOf(b));
  const durations = entries.map(duration).filter(Number.isFinite);
  return {
    count: entries.length,
    p50: Math.round(percentile(durations, 0.5) * 10) / 10,
    p95: Math.round(percentile(durations, 0.95) * 10) / 10,
    max: Math.round(Math.max(0, ...durations) * 10) / 10,
    maxBytes: Math.max(0, ...entries.map(bytes)),
    firstAt: sorted[0]?.ts,
    lastAt: sorted.at(-1)?.ts,
    ...(scenario ? { scenario } : {}),
  };
}

function signatureOf(entry: PerfLogEntry): string {
  const operation = textOf(entry.data, 'channel', 'method', 'op');
  return `${entry.scope}:${entry.msg}${operation ? `:${operation}` : ''}`;
}

function scenarioOf(entry: PerfLogEntry): string {
  if (entry.msg === SLOW_SNAPSHOT_MSG) return 'stream-fold-and-journal';
  if (entry.msg === RESIDENT_ELEVATED_MSG) return 'resident-cap-and-cold-load';
  if (entry.msg === 'unoffloaded large field') return 'unknown-large-field-sidecar';
  if (entry.msg === 'large known subfields observed') return 'known-large-field-sidecar';
  if (entry.msg === 'payload bloat') return 'channel-payload-guard';
  if (entry.msg === 'push flood') return 'renderer-push-rate-guard';
  if (entry.msg === 'managed child soft quota exceeded') return 'managed-runtime-resources';
  if (entry.msg === 'perf.strict') return 'strict-performance-gate';
  if (entry.msg === 'usage pricing slow') return 'pricing-cache-n-to-2n';
  if (entry.msg === 'cold load slow') return 'sidecar-cold-load';
  if (entry.msg === 'projector storm') return 'multi-session-projector';
  if (entry.msg === 'renderer jank') return 'renderer-jank-budget';
  if (entry.msg === 'input latency slow') return 'renderer-input-latency';
  if (entry.msg === 'composer.expand slow') return 'renderer-composer-expand';
  if (entry.msg === 'quick-zoom-stream-summary' || entry.msg === 'searchHighlight-end') return 'renderer-jank-budget';
  if (entry.msg === 'session switch slow') return 'session-switch-budget';
  if (entry.msg === 'resident thrash') return 'resident-cap-and-cold-load';
  if (entry.msg === 'event loop stall' || entry.msg === 'event loop stall profile') return 'main-event-loop-budget';
  if (entry.msg === 'managed interval failed' || entry.msg === 'managed child cleanup failed') return 'managed-runtime-resources';
  if (entry.msg === 'memory pressure') return 'main-memory-budget';
  if (entry.msg === 'memory pressure relief' || entry.msg === 'memory pressure reclaimer failed') return 'main-memory-budget';
  if (entry.msg === 'process bloat' || entry.msg === 'child process bloat') return 'managed-runtime-resources';
  if (entry.scope === 'perf.refreshAll' && entry.msg === 'refreshAll 触发源分布') return 'mobile-refresh-distribution';
  if (entry.scope === 'perf.mobile' && entry.msg === 'refreshAll slow') return 'mobile-refresh-budget';
  if (entry.scope === 'remote' && /^relay connection (?:error|dead)/iu.test(entry.msg)) return 'relay-connectivity';
  if (entry.scope === 'perf.ipc' && entry.msg === 'ipc slow') return 'slow-ipc-budget';
  if (entry.scope === 'remote' && /slow|backpressure|rate limit/iu.test(entry.msg)) return 'slow-rpc-budget';
  return 'unmapped';
}

function isApplicationEvent(entry: PerfLogEntry): boolean {
  return APPLICATION_SCOPES.has(entry.scope);
}

function isInteresting(entry: PerfLogEntry): boolean {
  if (entry.level === 'warn' || entry.level === 'error') return true;
  if (entry.msg === 'window') {
    return numberOf(entry.data, 'heapUsedMb') >= PERF_BUDGETS['main.heapUsed'].warnMb ||
      numberOf(entry.data, 'largeObjectMb') >= PERF_BUDGETS['main.largeObject'].warnMb ||
      numberOf(entry.data, 'processCount') >= PERF_BUDGETS['main.processCount'].warnCount;
  }
  return entry.msg === SLOW_SNAPSHOT_MSG || entry.msg === RESIDENT_ELEVATED_MSG;
}

export function parsePerfLogLine(line: string): PerfLogEntry | null {
  try {
    const value = JSON.parse(line) as Partial<PerfLogEntry>;
    if (typeof value.ts !== 'string' || typeof value.scope !== 'string' || typeof value.msg !== 'string' || !Number.isFinite(Date.parse(value.ts))) return null;
    return {
      ts: value.ts,
      level: typeof value.level === 'string' ? value.level : 'info',
      scope: value.scope,
      msg: value.msg,
      ...(value.data && typeof value.data === 'object' && !Array.isArray(value.data) ? { data: value.data as Record<string, unknown> } : {}),
    };
  } catch {
    return null;
  }
}

function buildMainHealth(entries: PerfLogEntry[]) {
  const main = entries.filter((entry) => entry.scope === 'perf.main');
  const crashes = entries.filter((entry) => entry.scope === 'app.window' && /render-process-gone|renderer process gone|unresponsive/u.test(entry.msg));
  const heapEntries = main.filter((entry) => numberOf(entry.data, 'heapUsedMb') > 0).sort((a, b) => timeOf(a) - timeOf(b));
  const firstHeap = heapEntries[0];
  const lastHeap = heapEntries.at(-1);
  const heapDelta = firstHeap && lastHeap ? numberOf(lastHeap.data, 'heapUsedMb') - numberOf(firstHeap.data, 'heapUsedMb') : 0;
  const elapsedHours = firstHeap && lastHeap ? Math.max(0, timeOf(lastHeap) - timeOf(firstHeap)) / 3_600_000 : 0;
  return {
    eventLoopMaxMs: Math.max(0, ...main.map((entry) => numberOf(entry.data, 'maxLagMs') || numberOf((entry.data?.eventLoop as Record<string, unknown> | undefined), 'maxMs'))),
    eventLoopP95MaxMs: Math.max(0, ...main.map((entry) => numberOf(entry.data, 'p95LagMs') || numberOf((entry.data?.eventLoop as Record<string, unknown> | undefined), 'p95Ms'))),
    heapUsedPeakMb: Math.max(0, ...main.map((entry) => numberOf(entry.data, 'heapUsedMb'))),
    largeObjectPeakMb: Math.max(0, ...main.map((entry) => numberOf(entry.data, 'largeObjectMb'))),
    processCountPeak: Math.max(0, ...main.map((entry) => numberOf(entry.data, 'processCount'))),
    heapDeltaMb: Math.round(heapDelta * 10) / 10,
    heapSlopeMbPerHour: elapsedHours > 0 ? Math.round((heapDelta / elapsedHours) * 10) / 10 : null,
    crashCount: crashes.length,
    firstWindow: firstHeap ? summarize([firstHeap], (entry) => numberOf(entry.data, 'heapUsedMb')) : null,
    lastWindow: lastHeap ? summarize([lastHeap], (entry) => numberOf(entry.data, 'heapUsedMb')) : null,
  };
}

function buildHotPaths(entries: PerfLogEntry[], top: number) {
  const groups = new Map<string, PerfLogEntry[]>();
  for (const entry of entries) {
    if (!isApplicationEvent(entry) || !isInteresting(entry) || entry.msg === 'window' || entry.msg === 'resident stats') continue;
    const key = signatureOf(entry);
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  const recurrent = [...groups.entries()].map(([signature, group]) => ({
    signature,
    ...summarize(group, (entry) => numberOf(entry.data, 'ms', 'writeMs', 'maxSnapshotMs', 'switchMs', 'maxTaskMs', 'latencyMs'), (entry) => numberOf(entry.data, 'bytes', 'snapshotBytes', 'coldLoadBytes', 'estimatedBytes'), scenarioOf(group[0]!)),
  })).sort((a, b) => b.count - a.count || b.max - a.max || a.signature.localeCompare(b.signature)).slice(0, top);
  const snapshots = entries.filter((entry) => entry.msg === SLOW_SNAPSHOT_MSG);
  const resident = entries.filter((entry) => entry.msg === RESIDENT_ELEVATED_MSG);
  return {
    recurrent,
    snapshots: {
      slowLargeCount: snapshots.length,
      residentElevatedCount: resident.length,
      ...summarize(snapshots, (entry) => numberOf(entry.data, 'writeMs'), (entry) => numberOf(entry.data, 'bytes')),
      totalWriteMs: Math.round(snapshots.reduce((sum, entry) => sum + numberOf(entry.data, 'writeMs'), 0) * 10) / 10,
      totalStringifyMs: Math.round(snapshots.reduce((sum, entry) => sum + numberOf(entry.data, 'stringifyMs'), 0) * 10) / 10,
      maxStringifyMs: Math.max(0, ...snapshots.map((entry) => numberOf(entry.data, 'stringifyMs'))),
      maxWriteMs: Math.max(0, ...snapshots.map((entry) => numberOf(entry.data, 'writeMs'))),
    },
    ipcTop: summarize(entries.filter((entry) => entry.scope === 'perf.ipc' && entry.msg === 'ipc slow'), (entry) => numberOf(entry.data, 'ms')),
    rpcTop: summarize(entries.filter((entry) => entry.scope === 'remote' && /slow|backpressure|rate limit/iu.test(entry.msg)), (entry) => numberOf(entry.data, 'ms')),
    coldLoads: summarize(entries.filter((entry) => entry.msg === 'cold load slow'), (entry) => numberOf(entry.data, 'ms'), (entry) => numberOf(entry.data, 'bytes')),
    pricing: summarize(entries.filter((entry) => entry.msg === 'usage pricing slow'), (entry) => numberOf(entry.data, 'ms')),
  };
}

function buildRendererMobile(entries: PerfLogEntry[]) {
  const renderer = entries.filter((entry) => entry.scope === 'perf.renderer');
  const legacyRehydrate = entries.filter((entry) => entry.scope === 'chat' && /rehydrate|seq gap/iu.test(entry.msg));
  const mobile = entries.filter((entry) => entry.scope === 'perf.mobile' || entry.scope === 'perf.refreshAll' || entry.scope === 'mobile.boot');
  return {
    renderer: {
      jankCount: renderer.filter((entry) => entry.msg === 'renderer jank').length,
      inputLatencySlowCount: renderer.filter((entry) => entry.msg === 'input latency slow').length,
      maxInputLatencyMs: Math.max(0, ...renderer.filter((entry) => entry.msg === 'input latency slow').map((entry) => numberOf(entry.data, 'latencyMs'))),
      sessionSwitchSlowCount: renderer.filter((entry) => entry.msg === 'session switch slow').length,
      projectorStormCount: renderer.filter((entry) => entry.msg === 'projector storm').length,
      residentThrashCount: renderer.filter((entry) => entry.msg === 'resident thrash').length,
      rehydrateCount: legacyRehydrate.length + renderer.filter((entry) => /rehydrate|seq gap/iu.test(entry.msg)).length +
        renderer.reduce((sum, entry) => sum + numberOf(entry.data, 'forcedRehydrates'), 0),
      maxTaskMs: Math.max(0, ...renderer.map((entry) => numberOf(entry.data, 'maxTaskMs'))),
      maxSwitchMs: Math.max(0, ...renderer.map((entry) => numberOf(entry.data, 'switchMs'))),
    },
    mobile: {
      refreshAllWarnCount: mobile.filter((entry) => entry.scope === 'perf.refreshAll' || /refreshAll/iu.test(entry.msg)).length,
      sessionSwitchSlowCount: mobile.filter((entry) => entry.scope === 'perf.mobile' && /session switch/iu.test(entry.msg)).length,
      bootEventCount: mobile.filter((entry) => entry.scope === 'mobile.boot').length,
      maxMs: Math.max(0, ...mobile.map((entry) => numberOf(entry.data, 'ms', 'switchMs'))),
    },
  };
}

function incidentGuidance(labels: IncidentTimelineCard['labels']): string[] {
  const guidance = new Set<string>();
  for (const label of labels) {
    if (label === 'v8-heap-oom-risk') guidance.add('核查 BP-ENG-042 / 契约 778：父串剥离与 large_object_space');
    if (label === 'main-thread-block') guidance.add('核查契约 719 / 720：折叠快路径、全量快照与同步 I/O');
    if (label === 'renderer-jank') guidance.add('核查契约 686 / 757：序号合批、轻量投影与重水合');
    if (label === 'process-bloat') guidance.add('核查契约 758：进程内复用与子进程预算');
    if (label === 'ipc-or-rpc-slow') guidance.add('核查契约 708：缓存双戳、慢 IPC/RPC 与中继背压');
  }
  return [...guidance];
}

function buildIncidents(entries: PerfLogEntry[]): IncidentTimelineCard[] {
  const candidates = entries.filter(isInteresting).sort((a, b) => timeOf(a) - timeOf(b));
  const clusters: PerfLogEntry[][] = [];
  for (const entry of candidates) {
    const at = timeOf(entry);
    const sessionId = sessionOf(entry);
    const cluster = clusters.at(-1);
    const previous = cluster?.at(-1);
    if (!cluster || !previous || at - timeOf(previous) > INCIDENT_WINDOW_MS || (sessionId && sessionOf(previous) && sessionId !== sessionOf(previous))) {
      clusters.push([entry]);
    } else cluster.push(entry);
  }
  return clusters.map((cluster, index): IncidentTimelineCard => {
    const labels = new Set<IncidentTimelineCard['labels'][number]>();
    const evidence = new Set<string>();
    let score = 0;
    for (const entry of cluster) {
      const heap = numberOf(entry.data, 'heapUsedMb');
      const large = numberOf(entry.data, 'largeObjectMb');
      const processes = numberOf(entry.data, 'processCount');
      const lag = numberOf(entry.data, 'maxLagMs');
      if (heap >= PERF_BUDGETS['main.heapUsed'].warnMb || large >= PERF_BUDGETS['main.largeObject'].warnMb) {
        labels.add('v8-heap-oom-risk');
        evidence.add(`heap=${heap}MiB largeObject=${large}MiB`);
        score += 3;
      } else if (entry.msg === RESIDENT_ELEVATED_MSG || entry.msg === 'memory pressure') {
        labels.add('v8-heap-oom-risk');
        evidence.add('resident/memory pressure');
        score += 1;
      }
      if (entry.msg === 'event loop stall' || lag >= PERF_BUDGETS['main.eventLoopLag'].maxWarnMs || entry.msg === SLOW_SNAPSHOT_MSG) {
        labels.add('main-thread-block');
        evidence.add(entry.msg === SLOW_SNAPSHOT_MSG ? 'slow/large snapshot' : `eventLoopLag=${lag}ms`);
        score += entry.msg === 'event loop stall' ? 3 : 1;
      }
      if (entry.scope === 'perf.renderer' || (entry.scope === 'chat' && /rehydrate|seq gap/iu.test(entry.msg))) {
        labels.add('renderer-jank');
        evidence.add(entry.msg);
        score += 2;
      }
      if (entry.msg === 'process bloat' || entry.msg === 'child process bloat' || processes >= PERF_BUDGETS['main.processCount'].warnCount) {
        labels.add('process-bloat');
        evidence.add(entry.msg === 'child process bloat' ? 'child process bloat' : `processCount=${processes}`);
        score += 3;
      }
      if (entry.scope === 'perf.ipc' || entry.scope === 'remote' || entry.msg === 'usage pricing slow' || entry.msg === 'cold load slow') {
        labels.add('ipc-or-rpc-slow');
        evidence.add(signatureOf(entry));
        score += 1;
      }
      if (entry.scope === 'system.diag' && textOf(entry.data, 'verdict') === 'external-dominated') {
        labels.add('external-cpu-pressure');
        evidence.add('external-dominated/system overload');
        score += 2;
      }
    }
    if (labels.size === 0) {
      labels.add('inconclusive');
      evidence.add('only weak or unpaired signals');
    }
    const sessionIds = [...new Set(cluster.map(sessionOf).filter(Boolean))];
    return {
      id: `incident-${index + 1}`,
      startAt: cluster[0]!.ts,
      endAt: cluster.at(-1)!.ts,
      sessionIds,
      labels: [...labels],
      evidenceLevel: score >= 5 ? 'high' : score >= 2 ? 'medium' : 'low',
      evidence: [...evidence].slice(0, 8),
      eventCount: cluster.length,
      guidance: incidentGuidance([...labels]),
    };
  });
}

export function analyzePerfEvents(input: readonly PerfLogEntry[], options: PerfAnalysisOptions = {}) {
  const entries = input.filter((entry) => {
    if (options.sessionId && sessionOf(entry) !== options.sessionId) return false;
    if (options.appOnly && !isApplicationEvent(entry)) return false;
    return true;
  });
  const top = Math.max(1, Math.min(100, Math.trunc(options.top ?? 10)));
  const allHotPaths = buildHotPaths(entries, 100);
  const hotPaths = { ...allHotPaths, recurrent: allHotPaths.recurrent.slice(0, top) };
  return {
    mainHealth: buildMainHealth(entries),
    hotPaths,
    rendererMobile: buildRendererMobile(entries),
    incidents: buildIncidents(entries),
    unmappedSignatures: allHotPaths.recurrent.filter((item) => item.scenario === 'unmapped'),
  };
}

export type PerfEventAnalysis = ReturnType<typeof analyzePerfEvents>;
