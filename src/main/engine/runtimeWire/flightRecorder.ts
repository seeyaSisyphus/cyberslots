/**
 * runtimeWire/flightRecorder — P1.3 飞行记录仪自动化（有界内存环形缓冲 + 自动取证落盘）。
 *
 * 规则：
 *  1. 只在观察期版本（probation）与开发构建默认开启，设置项 `flightRecorder: false` 可关；
 *  2. 正常回合零写盘（只写有界脱敏内存缓冲 `RuntimeWireRecorder`）；
 *  3. 仅在异常触发器命中或用户「报告问题」时原子落盘至 `<userData>/engine-wire/<session>-<stamp>/`；
 *  4. 数据不出本机，所有字段经脱敏处理。
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { hasEngineProbation, isVersionAboveTestedBaseline } from '@shared/engineCertification';
import type { AppSettings, EngineId } from '@shared/types';
import { log } from '../../log/logger';
import type { ProtocolIssue } from '../ir/protocolIssue';
import { writeRuntimeWireFixture } from './exporter';
import { isRuntimeWireRecorderEnabled, RuntimeWireRecorder, sanitizeWireValue } from './recorder';

export type IncidentTriggerKind =
  | 'invariant-violation'
  | 'finalize-invariant'
  | 'protocol-issue'
  | 'watchdog-kill'
  | 'adapter-exit'
  | 'user-report';

export interface FlightRecorderEnableInput {
  engine: EngineId;
  settings: Pick<AppSettings, 'engineWireRuntime' | 'flightRecorder'>;
  /** 本机当前运行的 CLI 版本（可选；高于实测基线时自动开启零写盘内存缓冲护航）。 */
  engineVersion?: string;
  isDevBuild?: boolean;
  isProbation?: boolean;
  env?: NodeJS.ProcessEnv;
}

export function isFlightRecorderDevBuild(env: NodeJS.ProcessEnv = process.env, isPackaged?: boolean): boolean {
  if (Boolean(env.VITEST) || Boolean(env.VITEST_WORKER_ID)) return false;
  if (env.NODE_ENV === 'development') return true;
  if (isPackaged === false) return true;
  return false;
}

/** 判定某会话是否开启运行期 FlightRecorder（观察期 / 高于实测基线 / 开发构建默认开，设置项可关）。 */
export function shouldEnableFlightRecorder(input: FlightRecorderEnableInput): boolean {
  if (input.settings.flightRecorder === false) return false;
  if (input.settings.flightRecorder === true) return true;
  if (isRuntimeWireRecorderEnabled(input.env) || input.settings.engineWireRuntime === true) return true;
  const dev = input.isDevBuild ?? isFlightRecorderDevBuild(input.env);
  const probation = input.isProbation ?? hasEngineProbation(input.engine);
  const aboveBaseline =
    input.engineVersion !== undefined && isVersionAboveTestedBaseline(input.engine, input.engineVersion);
  return dev || probation || aboveBaseline;
}

export interface IncidentBundleInput {
  sessionId: string;
  trigger: IncidentTriggerKind;
  detail: string;
  codes?: readonly string[];
  issues?: readonly ProtocolIssue[];
}

export interface IncidentBundleResult {
  dir: string;
  wirePath: string;
  snapshotPath: string;
  incidentPath: string;
  frames: number;
  dropped: number;
}

export interface FlightRecorderHost {
  userDataDir: () => string;
  getRecorder: (sessionId: string) => RuntimeWireRecorder | undefined;
  getSessionInfo: (sessionId: string) => { engine: EngineId; engineVersion?: string; cwd?: string } | undefined;
  now?: () => number;
}

const MAX_BUNDLES_PER_SESSION = 5;
const MAX_DEDUPE_ENTRIES = 128;

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 64) || 'session';
}

function writeAtomicJson(path: string, data: unknown): void {
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup failure */
    }
    throw err;
  }
}

export class FlightRecorder {
  private readonly dedupe = new Set<string>();
  private readonly sessionBundleCounts = new Map<string, number>();
  private seq = 0;

  constructor(private readonly host: FlightRecorderHost) {}

  captureIncident(input: IncidentBundleInput): IncidentBundleResult | undefined {
    const recorder = this.host.getRecorder(input.sessionId);
    if (!recorder) return undefined;
    const count = this.sessionBundleCounts.get(input.sessionId) ?? 0;
    if (input.trigger !== 'user-report' && count >= MAX_BUNDLES_PER_SESSION) return undefined;

    const dedupeKey = `${input.sessionId}\u0000${input.trigger}\u0000${input.detail}`;
    if (input.trigger !== 'user-report' && this.dedupe.has(dedupeKey)) return undefined;
    if (input.trigger !== 'user-report') {
      this.dedupe.add(dedupeKey);
      while (this.dedupe.size > MAX_DEDUPE_ENTRIES) {
        const oldest = this.dedupe.values().next().value;
        if (oldest === undefined) break;
        this.dedupe.delete(oldest);
      }
    }

    const now = this.host.now?.() ?? Date.now();
    const stamp = `${new Date(now).toISOString().replace(/[:.]/g, '-')}-${++this.seq}`;
    const info = this.host.getSessionInfo(input.sessionId);
    const engine = info?.engine ?? (recorder.exportFixture({ scenario: 'incident' }).snapshot.engine as EngineId) ?? 'codex';
    const root = join(this.host.userDataDir(), 'engine-wire');
    const dir = join(root, `${sanitizeFileSegment(input.sessionId)}-${stamp}`);
    if (existsSync(dir)) return undefined;

    try {
      mkdirSync(root, { recursive: true });
      const pathTokens = info?.cwd ? [{ from: info.cwd, to: '<cwd>' }] : [];
      const written = writeRuntimeWireFixture({
        dir,
        recorder,
        scenario: `incident-${input.trigger}`,
        ...(info?.engineVersion ? { engineVersion: info.engineVersion } : {}),
        description: `FlightRecorder incident bundle (${input.trigger})`,
      });
      const incidentPath = join(dir, 'incident.json');
      const sanitizedIssues = (input.issues ?? []).map((issue) => ({
        kind: issue.kind,
        engine: issue.engine,
        detail: sanitizeWireValue(issue.detail, { pathTokens }),
        severity: issue.severity,
      }));
      writeAtomicJson(incidentPath, {
        version: 1,
        sessionId: sanitizeFileSegment(input.sessionId),
        engine,
        ...(info?.engineVersion ? { engineVersion: info.engineVersion } : {}),
        trigger: input.trigger,
        detail: sanitizeWireValue(input.detail, { pathTokens }),
        codes: [...(input.codes ?? [])],
        issues: sanitizedIssues,
        frames: written.frames,
        dropped: written.dropped,
        capturedAt: new Date(now).toISOString(),
      });
      this.sessionBundleCounts.set(input.sessionId, count + 1);
      log.warn('engine.flightRecorder', 'incident bundle captured', {
        sessionId: input.sessionId,
        engine,
        trigger: input.trigger,
        detail: input.detail.slice(0, 120),
        frames: written.frames,
        dir,
      });
      return {
        dir: written.dir,
        wirePath: written.wirePath,
        snapshotPath: written.snapshotPath,
        incidentPath,
        frames: written.frames,
        dropped: written.dropped,
      };
    } catch (err) {
      log.warn('engine.flightRecorder', 'failed to write incident bundle', {
        sessionId: input.sessionId,
        trigger: input.trigger,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  forgetSession(sessionId: string): void {
    this.sessionBundleCounts.delete(sessionId);
    for (const key of [...this.dedupe]) {
      if (key.startsWith(`${sessionId}\u0000`)) this.dedupe.delete(key);
    }
  }
}
