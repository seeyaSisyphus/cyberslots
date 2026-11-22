/**
 * P1.3 + P1.4 事故取证与回放回归套件：
 *   1. 支持 `CS_INCIDENT_DIR` 单包定向回放（供 `engine-doctor.mjs --incident <dir>` 调真实适配器复现）；
 *   2. 扫描并回放全部已固化夹具 `test/snapshots/<engine>/_incidents/<id>/`（显式非认证证据 `source:'incident'`）；
 *   3. 端到端验证：
 *      - 真实适配器违例（未结工具卡 `tool.open-at-turn-end`、未知帧 `unknown`）自动落 bundle 后经 `--incident` 真实适配器复现；
 *      - 场景骨架注入 `turn.ended.duplicate` -> FlightRecorder 自动出 bundle；
 *      - 事故夹具固化前隐私红线与人工确认校验。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineId } from '@shared/types';

const electronState = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? electronState.userData : '/tmp'),
    getVersion: () => 'test',
    isPackaged: false,
  },
}));
vi.mock('../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  logDir: () => electronState.userData,
  writeRendererLogs: vi.fn(),
  writeMobileLogs: vi.fn(),
  setLogRetentionDays: vi.fn(),
  sweepOldShards: vi.fn(),
  initLogger: vi.fn(),
}));

import { addProtocolIssueListener } from '../../src/main/engine/ir/protocolIssue';
import type { PiFrame } from '../../src/main/engine/pi/piProtocol';
import { PiAdapter } from '../../src/main/engine/pi/PiAdapter';
import { FakePiChannel } from '../../src/main/engine/pi/fixtures/fakeChannel';
import { createPiRuntimeTap } from '../../src/main/engine/runtimeWire/piTap';
import { FlightRecorder } from '../../src/main/engine/runtimeWire/flightRecorder';
import { RuntimeWireRecorder } from '../../src/main/engine/runtimeWire/recorder';
import { TurnInvariantMonitor } from '../../src/main/engine/turnInvariantMonitor';
import { scanText } from '../../scripts/engine-fixture-privacy-guard.mjs';
import { BASELINE_SNAPSHOTS_ROOT, isCertifiableSource, readMeta, type ScenarioSource } from './replay';
import { matchesIncidentCode, readIncidentMetadata, replayIncidentDir } from './incidentReplay';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'logs'), { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function listPromotedIncidentDirs(root: string = BASELINE_SNAPSHOTS_ROOT): Array<{ engine: string; id: string; dir: string }> {
  if (!existsSync(root)) return [];
  const out: Array<{ engine: string; id: string; dir: string }> = [];
  for (const engineEntry of readdirSync(root, { withFileTypes: true })) {
    if (!engineEntry.isDirectory() || engineEntry.name.startsWith('_')) continue;
    const incidentsRoot = join(root, engineEntry.name, '_incidents');
    if (!existsSync(incidentsRoot)) continue;
    for (const incidentEntry of readdirSync(incidentsRoot, { withFileTypes: true })) {
      if (!incidentEntry.isDirectory()) continue;
      const dir = join(incidentsRoot, incidentEntry.name);
      if (existsSync(join(dir, 'wire.jsonl'))) {
        out.push({ engine: engineEntry.name, id: incidentEntry.name, dir });
      }
    }
  }
  return out.sort((a, b) => `${a.engine}/${a.id}`.localeCompare(`${b.engine}/${b.id}`));
}

const targetedIncidentDir = process.env.CS_INCIDENT_DIR?.trim();
const targetedIncidentOut = process.env.CS_INCIDENT_OUT?.trim();

beforeEach(() => {
  electronState.userData = makeTempDir('cs-incident-reg-');
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('P1.4 事故取证回放与非认证回归', () => {
  if (targetedIncidentDir) {
    it(`定向 --incident 回放：${targetedIncidentDir}`, async () => {
      const result = await replayIncidentDir(resolve(targetedIncidentDir));
      if (targetedIncidentOut) {
        writeFileSync(targetedIncidentOut, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
      }
      expect(result.runner).toBe('real-adapter');
      expect(result.passed, `未复现违例码：missing=${result.missingCodes.join(',')} reproduced=${result.reproducedCodes.join(',')}`).toBe(true);
    });
  }

  const promoted = listPromotedIncidentDirs();
  for (const item of promoted) {
    it(`已固化事故夹具回归 [${item.engine}/_incidents/${item.id}]（非认证证据）`, async () => {
      const meta = readMeta({ engine: item.engine, scenario: `_incidents/${item.id}` }, BASELINE_SNAPSHOTS_ROOT);
      expect(meta.source).toBe('incident' satisfies ScenarioSource);
      expect(isCertifiableSource(meta.source)).toBe(false);
      const rawMeta = JSON.parse(readFileSync(join(item.dir, 'snapshot.json'), 'utf8')) as { certified?: boolean };
      expect(rawMeta.certified).toBe(false);
      for (const file of ['wire.jsonl', 'snapshot.json', 'incident.json']) {
        const p = join(item.dir, file);
        if (existsSync(p)) {
          expect(scanText(readFileSync(p, 'utf8')), `${item.engine}/_incidents/${item.id}/${file} 含隐私泄漏`).toEqual([]);
        }
      }
      const result = await replayIncidentDir(item.dir);
      expect(result.runner).toBe('real-adapter');
    });
  }

  it('真实适配器违例（tool.in-progress-at-turn-end）→ FlightRecorder 自动落 bundle → replayIncidentDir 真实适配器复现', async () => {
    const userData = electronState.userData;
    const cwd = join(userData, 'work');
    const sessionDir = join(userData, 'pi-sessions');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });

    const sessionId = 'sess-open-tool';
    const engine: EngineId = 'pi';
    const wireRecorder = new RuntimeWireRecorder({ engine, maxFrames: 500 });
    const capturedBundles: string[] = [];
    const flightRecorder = new FlightRecorder({
      userDataDir: () => userData,
      getRecorder: (sid) => (sid === sessionId ? wireRecorder : undefined),
      getSessionInfo: () => ({ engine, engineVersion: '1.6.0', cwd }),
    });
    const monitor = new TurnInvariantMonitor({
      consoleHighlight: false,
      onRuntimeViolation: (sid, _eng, v) => {
        const bundle = flightRecorder.captureIncident({
          sessionId: sid,
          trigger: 'invariant-violation',
          detail: v.code,
          codes: [v.code],
        });
        if (bundle) capturedBundles.push(bundle.dir);
      },
    });

    const channel = new FakePiChannel();
    const adapter = new PiAdapter(
      {
        cwd,
        sessionDir,
        permissionMode: 'default',
        turnTimeoutMin: 0,
        createChannel: createPiRuntimeTap(wireRecorder, (opts) => channel.attach(opts)),
        probeVersion: () => '1.6.0',
        resolveSpawn: (args) => ({ command: 'pi', args }),
      },
      (event: EngineEvent) => monitor.observe(sessionId, engine, event),
    );

    await adapter.start();
    const turn = adapter.prompt('open tool without settle');
    await Promise.resolve();
    channel.emit({ type: 'message_start', message: { role: 'assistant' } });
    channel.emit({ type: 'tool_execution_start', toolCallId: 'tc-unclosed', toolName: 'bash', args: { command: 'echo 1' } });
    channel.emit({ type: 'agent_settled', aborted: false });
    await turn;
    await adapter.dispose();

    expect(capturedBundles.length).toBeGreaterThanOrEqual(1);
    const bundleDir = capturedBundles[0]!;
    const meta = readIncidentMetadata(bundleDir);
    expect(meta.codes).toContain('tool.in-progress-at-turn-end');

    // 使用真实适配器回放 bundle：不注入任何故障，直接由 wire.jsonl 复现同一个违例码
    const replayed = await replayIncidentDir(bundleDir);
    expect(replayed.runner).toBe('real-adapter');
    expect(replayed.passed).toBe(true);
    expect(replayed.reproducedCodes).toContain('tool.in-progress-at-turn-end');
  });

  it('未知帧（unknown）→ FlightRecorder 自动落 bundle → replayIncidentDir 真实适配器复现', async () => {
    const userData = electronState.userData;
    const cwd = join(userData, 'work-unknown');
    const sessionDir = join(userData, 'pi-sessions-unknown');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });

    const sessionId = 'sess-unknown-frame';
    const engine: EngineId = 'pi';
    const wireRecorder = new RuntimeWireRecorder({ engine, maxFrames: 500 });
    const capturedBundles: string[] = [];
    const flightRecorder = new FlightRecorder({
      userDataDir: () => userData,
      getRecorder: (sid) => (sid === sessionId ? wireRecorder : undefined),
      getSessionInfo: () => ({ engine, engineVersion: '1.6.0', cwd }),
    });
    const off = addProtocolIssueListener((issue, severity) => {
      if (severity !== 'warn' && severity !== 'error') return;
      const bundle = flightRecorder.captureIncident({
        sessionId,
        trigger: 'protocol-issue',
        detail: issue.detail,
        codes: [issue.kind],
        issues: [issue],
      });
      if (bundle) capturedBundles.push(bundle.dir);
    });

    try {
      const channel = new FakePiChannel();
      const adapter = new PiAdapter(
        {
          cwd,
          sessionDir,
          permissionMode: 'default',
          turnTimeoutMin: 0,
          createChannel: createPiRuntimeTap(wireRecorder, (opts) => channel.attach(opts)),
          probeVersion: () => '1.6.0',
          resolveSpawn: (args) => ({ command: 'pi', args }),
        },
        () => undefined,
      );

      await adapter.start();
      const turn = adapter.prompt('unknown probe');
      await Promise.resolve();
      channel.emit({ type: 'future_pi_probe_event', probe: 1 } as unknown as PiFrame);
      channel.emit({ type: 'agent_settled', aborted: false });
      await turn;
      await adapter.dispose();

      expect(capturedBundles.length).toBeGreaterThanOrEqual(1);
      const replayed = await replayIncidentDir(capturedBundles[0]!);
      expect(replayed.passed).toBe(true);
      expect(replayed.reproducedCodes).toContain('unknown');
    } finally {
      off();
    }
  });

  it('场景骨架注入 turn.ended.duplicate → FlightRecorder 自动落 bundle 且匹配语义归一化别名', async () => {
    const userData = electronState.userData;
    const cwd = join(userData, 'work-dup');
    const sessionDir = join(userData, 'pi-sessions-dup');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });

    const sessionId = 'sess-dup-end';
    const engine: EngineId = 'pi';
    const wireRecorder = new RuntimeWireRecorder({ engine, maxFrames: 500 });
    const capturedBundles: string[] = [];
    const flightRecorder = new FlightRecorder({
      userDataDir: () => userData,
      getRecorder: (sid) => (sid === sessionId ? wireRecorder : undefined),
      getSessionInfo: () => ({ engine, engineVersion: '1.6.0', cwd }),
    });
    const monitor = new TurnInvariantMonitor({
      consoleHighlight: false,
      onRuntimeViolation: (sid, _eng, v) => {
        const bundle = flightRecorder.captureIncident({
          sessionId: sid,
          trigger: 'invariant-violation',
          detail: v.code,
          codes: [v.code],
        });
        if (bundle) capturedBundles.push(bundle.dir);
      },
    });

    const channel = new FakePiChannel();
    const adapter = new PiAdapter(
      {
        cwd,
        sessionDir,
        permissionMode: 'default',
        turnTimeoutMin: 0,
        createChannel: createPiRuntimeTap(wireRecorder, (opts) => channel.attach(opts)),
        probeVersion: () => '1.6.0',
        resolveSpawn: (args) => ({ command: 'pi', args }),
      },
      (event: EngineEvent) => monitor.observe(sessionId, engine, event),
    );

    await adapter.start();
    const turn = adapter.prompt('dup turn end');
    await Promise.resolve();
    channel.emit({ type: 'message_start', message: { role: 'assistant' } });
    channel.emit({ type: 'agent_settled', aborted: false });
    await turn;
    // 在场景骨架注入重复终态事件（模拟未去重的重复 turn.ended 缺陷）
    monitor.observe(sessionId, engine, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await adapter.dispose();

    expect(capturedBundles.length).toBeGreaterThanOrEqual(1);
    const meta = readIncidentMetadata(capturedBundles[0]!);
    expect(meta.trigger).toBe('invariant-violation');
    expect(meta.codes).toContain('turn.ended.duplicate');
    expect(matchesIncidentCode('turn.ended.duplicate', ['duplicate-turn-ended:1'])).toBe(true);
    expect(existsSync(join(capturedBundles[0]!, 'wire.jsonl'))).toBe(true);
    expect(existsSync(join(capturedBundles[0]!, 'incident.json'))).toBe(true);
    expect(existsSync(join(capturedBundles[0]!, 'snapshot.json'))).toBe(true);
  });
});
