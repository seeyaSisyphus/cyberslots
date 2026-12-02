import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineId } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS, resolvePluginProtocolProfile } from '../plugins';
import { DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE } from '../antigravity/AntigravityAdapter';
import { DEFAULT_CLAUDE_FALLBACK_PROFILE } from '../claude/ClaudeAdapter';
import { DEFAULT_CODEX_FALLBACK_PROFILE } from '../codex/CodexAdapter';
import { DEFAULT_DSH_FALLBACK_PROFILE } from '../dsh/DshAdapter';
import { DEFAULT_KIMI_FALLBACK_PROFILE } from '../kimi/KimiKapAdapter';
import { DEFAULT_OMP_FALLBACK_PROFILE } from '../omp/OmpAdapter';
import { DEFAULT_OPENCODE_FALLBACK_PROFILE } from '../opencode/OpencodeAdapter';
import { DEFAULT_PI_FALLBACK_PROFILE } from '../pi/PiAdapter';
import {
  EVIDENCE_FRAME_KINDS,
  ShadowDualRunComparator,
  validateEvidenceFrame,
} from './index';

const FALLBACK_PROFILES = {
  antigravity: DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE,
  claude: DEFAULT_CLAUDE_FALLBACK_PROFILE,
  codex: DEFAULT_CODEX_FALLBACK_PROFILE,
  dsh: DEFAULT_DSH_FALLBACK_PROFILE,
  kimi: DEFAULT_KIMI_FALLBACK_PROFILE,
  omp: DEFAULT_OMP_FALLBACK_PROFILE,
  opencode: DEFAULT_OPENCODE_FALLBACK_PROFILE,
  pi: DEFAULT_PI_FALLBACK_PROFILE,
} as const;
const PROFILE_SECTIONS = [
  'kernels',
  'background',
  'turnSettlement',
  'usage',
  'compaction',
  'retry',
  'question',
  'subagentCard',
  'steer',
] as const;
const ENGINE_ROOT = fileURLToPath(new URL('..', import.meta.url));

function productionSources(): string[] {
  const roots = [
    'antigravity',
    'claude',
    'codex',
    'dsh',
    'kimi',
    'omp',
    'opencode',
    'pi',
    'plugins',
  ].map((dir) => join(ENGINE_ROOT, dir));
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) walk(target);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) files.push(target);
    }
  };
  for (const root of roots) walk(root);
  return files;
}

describe('P2 ProtocolProfile, Evidence IR, and ShadowDualRunComparator', () => {
  it('attaches valid ProtocolProfile directly on all 8 MainEnginePlugins with version overrides', () => {
    const ids = Object.keys(ENGINE_PLUGINS) as EngineId[];
    expect(ids).toHaveLength(8);
    for (const id of ids) {
      const resolved = resolvePluginProtocolProfile(id);
      expect(resolved?.kernels.background).toBe('authoritative');
      expect(resolved?.kernels.turnSettlement).toBe('authoritative');
      expect(resolved?.kernels.usage).toBe('authoritative');
      expect(resolved?.kernels.compaction).toBe('authoritative');
      expect(resolved?.kernels.retry).toBe('authoritative');
      expect(resolved?.kernels.question).toBe('authoritative');
      expect(resolved?.kernels.subagentCard).toBe('authoritative');
      expect(resolved?.turnSettlement.quietWindowMs).toBeGreaterThan(0);
    }

    const claudeOld = resolvePluginProtocolProfile('claude', '2.1.200');
    expect(claudeOld?.versionGates?.goalCommand).toBe(true);
    expect(claudeOld?.versionGates?.forwardSubagentText).toBe(false);
    expect(claudeOld?.versionGates?.subagentModelOverridesAll).toBe(true);

    const claudeNew = resolvePluginProtocolProfile('claude', '2.1.251');
    expect(claudeNew?.versionGates?.forwardSubagentText).toBe(true);
    expect(claudeNew?.versionGates?.subagentModelOverridesAll).toBe(false);

    const dshOld = resolvePluginProtocolProfile('dsh', '0.1.3-alpha.1');
    expect(dshOld?.versionGates?.protocolCompatible).toBe(true);
    expect(dshOld?.versionGates?.nativeHandoverAvailable).toBe(false);
  });

  it('declares background.scenarioLifecycle across all 8 MainEnginePlugins', () => {
    const ids = Object.keys(ENGINE_PLUGINS) as EngineId[];
    const valid = new Set([
      'spontaneous-two-turn',
      'intra-or-spontaneous',
      'held-single-turn',
      'dispatch-pending',
      'subagent-intra-turn',
      'unsupported',
    ]);
    for (const id of ids) {
      const profileLifecycle = resolvePluginProtocolProfile(id)?.background.scenarioLifecycle;
      expect(profileLifecycle, `${id} missing background.scenarioLifecycle`).toBeTruthy();
      expect(valid.has(profileLifecycle!)).toBe(true);
    }
  });

  it('validates all Evidence IR kinds and rejects malformed frames', () => {
    const samples = [
      { kind: 'bg.evidence', action: 'dispatched', key: 'bg-1', atMs: 100 },
      { kind: 'turn.signal', phase: 'turn-finished', turnId: 1, stopReason: 'end_turn', origin: 'user', atMs: 200 },
      { kind: 'usage.sample', lane: 'main-step', timing: { genMs: 100 }, raw: { input: 10, output: 5 }, atMs: 300 },
      { kind: 'compaction.signal', phase: 'started', compactionId: 'c1', atMs: 400 },
      { kind: 'retry.signal', phase: 'scheduled', retryId: 'r1', attempt: 1, maxAttempts: 3, atMs: 500 },
      { kind: 'question.signal', phase: 'requested', flowId: 'q1', turnId: 1, atMs: 600 },
      { kind: 'subagent.signal', phase: 'opened', toolCallId: 'sub-1', turnId: 1, atMs: 700 },
    ] as const;

    expect(samples.map((s) => s.kind)).toEqual([...EVIDENCE_FRAME_KINDS]);
    for (const sample of samples) {
      expect(validateEvidenceFrame(sample)).toEqual({ ok: true });
    }
    expect(validateEvidenceFrame({ kind: 'usage.sample', lane: 'context-pressure', used: 10, size: 100 }).ok).toBe(true);
    expect(validateEvidenceFrame({ kind: 'usage.sample', lane: 'approx-chars', chars: 42 }).ok).toBe(true);
    expect(validateEvidenceFrame({ kind: 'usage.sample', lane: 'subagent', timing: { genMs: 50 }, samples: [] }).ok).toBe(true);

    expect(validateEvidenceFrame({ kind: 'subagent.signal', phase: 'opened', toolCallId: '' }).ok).toBe(false);
    expect(validateEvidenceFrame({ kind: 'turn.signal', phase: 'activity', atMs: Number.NaN }).ok).toBe(false);
    // 计费 lane 缺席或畸形 timing、以及非计费 lane 夹带 timing 必须被拒绝
    for (const lane of ['main-step', 'main-cumulative', 'subagent', 'background-pool'] as const) {
      expect(validateEvidenceFrame({ kind: 'usage.sample', lane, raw: { input: 1, output: 1 } }).ok).toBe(false);
      expect(validateEvidenceFrame({ kind: 'usage.sample', lane, timing: { genMs: Number.NaN } }).ok).toBe(false);
      expect(validateEvidenceFrame({ kind: 'usage.sample', lane, timing: { genMs: -1 } }).ok).toBe(false);
      expect(validateEvidenceFrame({ kind: 'usage.sample', lane, timing: { untimed: 'invalid' } }).ok).toBe(false);
      expect(validateEvidenceFrame({ kind: 'usage.sample', lane, timing: { genMs: 10, untimed: 'n/a' } }).ok).toBe(false);
    }
    expect(
      validateEvidenceFrame({ kind: 'usage.sample', lane: 'context-pressure', used: 10, timing: { untimed: 'n/a' } }).ok,
    ).toBe(false);
    expect(
      validateEvidenceFrame({ kind: 'usage.sample', lane: 'approx-chars', chars: 10, timing: { genMs: 5 } }).ok,
    ).toBe(false);
  });

  it('ShadowDualRunComparator filters conclusion subsequences per kernel with injected clock', () => {
    let clock = 10_000;
    const mismatches: Array<{ kernelId?: string; reason: string; observedAtMs?: number }> = [];
    const comparator = new ShadowDualRunComparator({
      sessionId: 'sess-p2-shadow',
      engine: 'claude',
      kernel: 'background',
      now: () => clock,
      onMismatch: (m) => mismatches.push({ kernelId: m.kernelId, reason: m.reason, observedAtMs: m.observedAtMs }),
    });

    // Interleaved unrelated events are ignored in per-kernel comparison
    const textEv: EngineEvent = { type: 'text.delta', turnId: 1, text: 'noise' };
    const bgStart: EngineEvent = { type: 'background.status', change: 'started', alive: 1, pending: 0, title: 'job' };
    const bgDoneLegacy: EngineEvent = { type: 'background.status', change: 'terminated', alive: 0, pending: 1 };
    const bgDoneKernel: EngineEvent = { type: 'background.status', change: 'terminated', alive: 0, pending: 0 };

    comparator.recordLegacy(textEv);
    comparator.recordLegacy(bgStart);
    comparator.recordKernel(bgStart);
    clock = 10_500;
    comparator.recordLegacy(bgDoneLegacy);
    comparator.recordKernel(bgDoneKernel);

    const summary = comparator.summary();
    expect(summary.matched).toBe(1);
    expect(summary.mismatched).toBe(1);
    expect(mismatches).toEqual([
      { kernelId: 'background', reason: 'pending:1!=0', observedAtMs: 10_500 },
    ]);
  });

  it('declares real question authority / settle / emit metadata on all 8 plugins', () => {
    for (const id of Object.keys(ENGINE_PLUGINS) as EngineId[]) {
      const question = resolvePluginProtocolProfile(id)?.question;
      expect(question, `${id}.question`).toBeDefined();
      expect(question?.emitResolvedOnSettleOpen, `${id}.emitResolvedOnSettleOpen`).toBe(true);
      expect(question?.flow, `${id}.flow`).toBeTruthy();
      expect(question?.authority, `${id}.authority`).toBe(
        id === 'kimi' ? 'interaction-channel' : 'tool-lifecycle',
      );
      if (id === 'omp') {
        expect(question?.settleOpenOnTurnEnd, 'omp.settleOpenOnTurnEnd').toBe(true);
      }
    }
  });

  it('declares K8 steer kernel mode and protocol facts on all 8 plugins', () => {
    const expected = {
      antigravity: { ackMode: 'unsupported', turnTopology: 'in-turn', cancelSupported: false, boundarySignalKind: 'none' },
      claude: { ackMode: 'confirmable', turnTopology: 'hybrid', cancelSupported: true, boundarySignalKind: 'protocol-ack' },
      codex: { ackMode: 'confirmable', turnTopology: 'in-turn', cancelSupported: false, boundarySignalKind: 'protocol-ack' },
      dsh: { ackMode: 'confirmable', turnTopology: 'in-turn', cancelSupported: true, boundarySignalKind: 'protocol-ack' },
      kimi: { ackMode: 'confirmable', turnTopology: 'hybrid', cancelSupported: false, boundarySignalKind: 'protocol-ack' },
      omp: { ackMode: 'boundary-emulated', turnTopology: 'in-turn', cancelSupported: false, boundarySignalKind: 'step-boundary' },
      opencode: { ackMode: 'confirmable', turnTopology: 'turn-splitting', cancelSupported: true, boundarySignalKind: 'protocol-ack' },
      pi: { ackMode: 'boundary-emulated', turnTopology: 'in-turn', cancelSupported: false, boundarySignalKind: 'step-boundary' },
    } as const;
    for (const id of Object.keys(ENGINE_PLUGINS) as EngineId[]) {
      const resolved = resolvePluginProtocolProfile(id);
      expect(resolved?.kernels.steer, `${id}.kernels.steer`).toBe('authoritative');
      expect(resolved?.steer, `${id}.steer`).toMatchObject(expected[id]);
      expect(resolved?.steer.handoffTimeoutMs, `${id}.steer.handoffTimeoutMs`).toBe(4_000);
    }
  });

  it('declares UsageTimingProfile on all 8 plugins matching P0 capabilities', () => {
    const expected = {
      omp: { main: 'per-call', subagent: 'transcript-clock' },
      opencode: { main: 'none', subagent: 'step-boundary' },
      codex: { main: 'wall-minus-busy', subagent: 'none' },
      pi: { main: 'per-call', subagent: 'none' },
      claude: { main: 'none', subagent: 'none' },
      kimi: { main: 'none', subagent: 'none' },
      dsh: { main: 'none', subagent: 'none' },
      antigravity: { main: 'none', subagent: 'transcript-clock' },
    } as const;
    for (const id of Object.keys(ENGINE_PLUGINS) as EngineId[]) {
      expect(resolvePluginProtocolProfile(id)?.usage.timing, `${id}.usage.timing`).toEqual(expected[id]);
    }
  });

  it('keeps every adapter fallback profile identical to its plugin profile', () => {
    for (const id of Object.keys(ENGINE_PLUGINS) as EngineId[]) {
      const plugin = resolvePluginProtocolProfile(id);
      expect(plugin, `${id} plugin profile`).toBeDefined();
      if (!plugin) continue;
      for (const section of PROFILE_SECTIONS) {
        expect(FALLBACK_PROFILES[id][section], `${id}.${section}`).toEqual(plugin[section]);
      }
    }
  });

  it('ratchets profile field budgets and rejects engine-specific property names', () => {
    const source = readFileSync(join(ENGINE_ROOT, 'ir/protocolProfile.ts'), 'utf8');
    const sf = ts.createSourceFile('protocolProfile.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const budgets = new Map([
      ['BackgroundKernelProfile', 9],
      ['TurnSettlementKernelProfile', 13],
      ['UsageKernelProfile', 7],
      ['CompactionKernelProfile', 14],
      ['RetryKernelProfile', 11],
      ['QuestionKernelProfile', 7],
      ['SubagentCardKernelProfile', 7],
      ['SteerKernelProfile', 5],
    ]);
    const seen = new Set<string>();
    const engineName = /(?:^|[A-Z_])(kimi|codex|opencode|omp|antigravity|claude|dsh|pi)(?=[A-Z_]|$)/;
    const visit = (node: ts.Node): void => {
      if (ts.isInterfaceDeclaration(node) && budgets.has(node.name.text)) {
        const name = node.name.text;
        seen.add(name);
        expect(node.members.length, `${name} field budget`).toBeLessThanOrEqual(budgets.get(name)!);
        for (const member of node.members) {
          if (!member.name) continue;
          expect(engineName.test(member.name.getText(sf)), `${name}.${member.name.getText(sf)}`).toBe(false);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(seen).toEqual(new Set(budgets.keys()));
  });

  it('keeps legacy kernel constructors and shadow comparators out of production adapters and plugins', () => {
    const offenders = productionSources().filter((file) => {
      const source = readFileSync(file, 'utf8');
      return source.includes('createLegacyKernelModes(') || source.includes('new ShadowDualRunComparator');
    });
    expect(offenders).toEqual([]);
  });
});
